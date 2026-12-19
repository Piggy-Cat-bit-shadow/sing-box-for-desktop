import type { Client } from "@connectrpc/connect";

import type { DaemonScope } from "../shared/daemonScope";
import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import type { ServiceStatus, StartedService } from "../shared/gen/daemon/started_service_pb";

export type DaemonStatusClient = Pick<
  Client<typeof StartedService>,
  "subscribeServiceStatus" | "getStartedAt"
>;

/**
 * Consumes ONE `SubscribeServiceStatus` session for the main-process daemon state.
 *
 * The status stream can be reopened by a transport reconnect without the Box changing. The
 * daemon names its running Box with GetStartedAt(); `DaemonScope` uses that name so a same-Box
 * resubscription keeps the scope (an in-flight tray selection and its revision survive) while a
 * reload / restart / reload-while-disconnected opens a new one. Leaving STARTED opens the new
 * scope at once; the STARTED that follows only teaches the scope the new Box's start stamp.
 *
 * A daemon that predates GetStartedAt answers Unimplemented: `startedAt` stays undefined and the
 * scope keeps the conservative rule of treating every fresh subscription as a possible new Box.
 */
export async function consumeDaemonStatusSession(
  client: DaemonStatusClient,
  scope: DaemonScope,
  signal: AbortSignal,
  onStatus: (message: ServiceStatus, scopeChanged: boolean) => void,
): Promise<void> {
  let freshSubscription = true;
  for await (const message of client.subscribeServiceStatus({}, { signal })) {
    const status = message.status ?? ServiceStatus_Type.IDLE;
    const isStarted = status === ServiceStatus_Type.STARTED;
    let startedAt: bigint | null | undefined;
    if (freshSubscription || (isStarted && !scope.instanceNamed)) {
      try {
        const read = (await client.getStartedAt({}, { signal })).startedAt;
        startedAt = read > 0n ? read : null;
      } catch {
        if (signal.aborted) {
          return;
        }
        // A peer that predates GetStartedAt cannot name its Box: leave startedAt undefined so
        // observeStatus keeps the conservative fallback.
        startedAt = undefined;
      }
      if (signal.aborted) {
        return;
      }
    }
    const changed = scope.observeStatus(isStarted, startedAt, freshSubscription);
    freshSubscription = false;
    onStatus(message, changed);
  }
}
