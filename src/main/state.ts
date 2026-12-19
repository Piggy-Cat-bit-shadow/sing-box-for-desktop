import { ConnectError } from "@connectrpc/connect";
import { EventEmitter } from "node:events";

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import type { Group } from "../shared/gen/daemon/started_service_pb";
import { DaemonOwnership } from "../shared/gen/experimental/boxdd/desktop_service_pb";
import { DaemonScope } from "../shared/daemonScope";
import type { DaemonConnectionState } from "../shared/ipc";
import { desktopService, startedService } from "./daemon";
import { preferredLocale } from "./locale";
import { onPreferenceChanged } from "./preferences";
import { bundledDaemonVersion, probeService } from "./repair";

const RECONNECT_DELAY = 3000;
const HANDSHAKE_TIMEOUT = 3000;
const MAXIMUM_BACKOFF = 5000;
const SESSION_RESTART_DELAY = 1000;

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

class DaemonState extends EventEmitter {
  connection: DaemonConnectionState = { phase: "connecting" };
  status: ServiceStatus_Type | null = null;
  groups: Group[] = [];

  private started = false;
  private wakeRetry: (() => void) | null = null;
  private readonly instanceScope = new DaemonScope();

  /**
   * Which service instance selection attempts belong to.
   *
   * The tray is process-lifetime state, while selector revisions and pending answers belong to
   * one daemon session and one Box. Every new session, every transition out of STARTED (a reload
   * passes through STARTING) and every cleared groups baseline advances this scope.
   */
  get selectionScope(): string {
    return this.instanceScope.current;
  }

  start() {
    if (this.started) {
      return;
    }
    this.started = true;
    if (desktopService === null || startedService === null) {
      this.setConnection({ phase: "unavailable", errorMessage: "daemon socket is not configured" });
      return;
    }
    onPreferenceChanged((name) => {
      if (name === "language" && this.connection.phase === "connected") {
        void this.syncLocale();
      }
    });
    void this.loopConnection();
  }

  private async syncLocale(): Promise<void> {
    try {
      await desktopService!.setLocale(
        { locale: preferredLocale() },
        { timeoutMs: HANDSHAKE_TIMEOUT },
      );
    } catch {}
  }

  retryConnection() {
    this.wakeRetry?.();
  }

  private setConnection(connection: DaemonConnectionState) {
    this.connection = connection;
    this.emit("connection");
    this.emit("change");
  }

  private interruptibleSleep(durationMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeRetry = null;
        resolve();
      }, durationMs);
      this.wakeRetry = () => {
        clearTimeout(timer);
        this.wakeRetry = null;
        resolve();
      };
    });
  }

  private async loopConnection(): Promise<void> {
    let attempt = 0;
    for (;;) {
      try {
        const info = await desktopService!.getDaemonInfo({}, { timeoutMs: HANDSHAKE_TIMEOUT });
        const bundledVersion = await bundledDaemonVersion();
        if (bundledVersion !== null && info.version !== bundledVersion) {
          this.setConnection({
            phase: "version-mismatch",
            daemonVersion: info.version,
            bundledDaemonVersion: bundledVersion,
          });
          attempt = 0;
          await this.interruptibleSleep(RECONNECT_DELAY);
          continue;
        }
        if (info.ownership === DaemonOwnership.AVAILABLE) {
          await desktopService!.claimService({}, { timeoutMs: HANDSHAKE_TIMEOUT });
          continue;
        }
        if (info.ownership === DaemonOwnership.OTHER) {
          this.status = null;
          this.groups = [];
          this.setConnection({
            phase: "owned-by-other-user",
            daemonVersion: info.version,
          });
          attempt = 0;
          await this.interruptibleSleep(RECONNECT_DELAY);
          continue;
        }
        if (info.ownership !== DaemonOwnership.CALLER) {
          throw new Error("daemon returned an invalid ownership state");
        }
        await this.syncLocale();
        attempt = 0;
        this.instanceScope.sessionStarted();
        this.setConnection({ phase: "connected", daemonVersion: info.version });
      } catch (error) {
        attempt++;
        const probe = await probeService();
        if (probe === "not-installed" || probe === "not-running") {
          this.setConnection({ phase: probe });
        } else {
          this.setConnection({
            phase: "unavailable",
            errorMessage: ConnectError.from(error).rawMessage,
          });
        }
        await this.interruptibleSleep(Math.min(1000 * attempt, MAXIMUM_BACKOFF));
        continue;
      }
      const session = new AbortController();
      void this.loopGroups(session.signal);
      this.emit("session", session.signal);
      try {
        for await (const message of startedService!.subscribeServiceStatus(
          {},
          { signal: session.signal },
        )) {
          const previous = this.status;
          this.status = message.status ?? ServiceStatus_Type.IDLE;
          // STARTED -> STARTING/STOPPING/IDLE is the daemon rebuilding or ending the Box. Its
          // selection counters and any in-flight answers are about to belong to the old one.
          this.instanceScope.statusChanged(
            previous === ServiceStatus_Type.STARTED,
            this.status === ServiceStatus_Type.STARTED,
          );
          this.emit("change");
        }
      } catch {}
      session.abort();
      this.status = null;
      this.groups = [];
      this.instanceScope.sessionEnded();
      this.emit("change");
      await sleep(SESSION_RESTART_DELAY);
    }
  }

  private async loopGroups(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const message of startedService!.subscribeGroups({}, { signal })) {
          const hadGroups = this.groups.length > 0;
          this.groups = message.group;
          // The kernel publishes an empty groups message while a Box is starting/reloading.
          this.instanceScope.groupsChanged(hadGroups, this.groups.length > 0);
          this.emit("change");
        }
      } catch {}
      if (this.groups.length > 0) {
        this.groups = [];
        this.instanceScope.groupsChanged(true, false);
        this.emit("change");
      }
      if (!signal.aborted) {
        await sleep(RECONNECT_DELAY);
      }
    }
  }
}

export const daemonState = new DaemonState();
