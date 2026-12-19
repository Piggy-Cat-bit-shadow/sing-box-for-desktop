/**
 * The daemon session -> Box identity binding over a REAL gRPC transport.
 *
 * The shared `DaemonScope` unit test proves the state machine. This one proves the production
 * `consumeDaemonStatusSession` path: a real HTTP/2 server with the kernel's StartedService
 * definition, a real connect-node client, gated status sessions, and the real TraySelection /
 * buildGroupsSubmenu handlers. It exercises the things a mock cannot honestly cover:
 *
 *   - a transport reconnect (status subscription ends and is reopened) against the same Box
 *     keeps the scope, the in-flight tray selection and its revision baseline;
 *   - an observed reload (STARTED -> STARTING) and the new startedAt at STARTED move the scope
 *     exactly once, and a handler from the pre-reload menu is refused;
 *   - a reload that happened while the stream was down is detected from the changed startedAt;
 *   - a daemon without GetStartedAt answers the real gRPC Unimplemented and the conservative
 *     fresh-subscription rule still moves the scope.
 *
 * The generated service module contains TypeScript enums, so this suite skips under a runtime
 * that can only strip types; run it with `--experimental-transform-types`.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http2";
import { describe, it } from "node:test";

import { create } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { connectNodeAdapter, createGrpcTransport } from "@connectrpc/connect-node";

import { DaemonScope } from "../shared/daemonScope";
import type { Group, SelectOutboundResponse } from "../shared/gen/daemon/started_service_pb";
import type { DesktopMessageKey } from "../shared/translations";
import { buildGroupsSubmenu } from "./trayGroups";
import { TraySelection, type SelectionRequest } from "./traySelection";

async function loadGeneratedService() {
  try {
    return await import("../shared/gen/daemon/started_service_pb");
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as { code?: string }).code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"
    ) {
      return null;
    }
    throw error;
  }
}

const generated = await loadGeneratedService();
const suite = generated === null ? describe.skip : describe;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for the daemon status session");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

interface TestMenuItem {
  label?: string;
  type?: string;
  checked?: boolean;
  submenu?: TestMenuItem[];
  click?: () => void;
}

function makeGroup(selected: string): Group {
  return {
    tag: "group-a",
    type: "Selector",
    selectable: true,
    selected,
    isExpand: true,
    items: ["a", "b", "c"].map((tag) => ({
      tag,
      type: "Shadowsocks",
      urlTestTime: 0n,
      urlTestDelay: 0,
    })),
  } as unknown as Group;
}

const translate = (key: DesktopMessageKey): string => key;

function radio(menu: TestMenuItem[], groupTag: string): Map<string, boolean> {
  const entry = menu.find((item) => item.label === groupTag);
  assert.ok(entry?.submenu, "the group submenu must exist");
  return new Map(
    entry.submenu
      .filter((item) => item.type === "radio")
      .map((item) => [item.label ?? "", item.checked === true]),
  );
}

function radioClick(menu: TestMenuItem[], groupTag: string, label: string): void {
  const entry = menu.find((item) => item.label === groupTag);
  const item = entry?.submenu?.find((candidate) => candidate.label === label);
  assert.ok(item?.click, `the radio ${groupTag}/${label} must exist`);
  item.click();
}

suite("daemon Box scope over real gRPC status sessions", () => {
  it("keeps a pending selection and revision across a same-Box reconnect and moves the scope once per reload", async () => {
    const { consumeDaemonStatusSession } = await import("./daemonStatusSession");
    const {
      ServiceStatus_Type,
      ServiceStatusSchema,
      StartedAtSchema,
      SelectOutboundResponseSchema,
    } = generated!;
    const started = (errorMessage: string) =>
      create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED, errorMessage });
    const starting = (errorMessage: string) =>
      create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTING, errorMessage });

    let startedAt = 1_700_000_000_000n;
    let sessions = 0;
    let releaseReconnect!: () => void;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });

    const selectRequests: SelectionRequest[] = [];
    const firstSelection = deferred<SelectOutboundResponse>();

    const server = createServer(
      connectNodeAdapter({
        routes: (router) => {
          router.service(generated!.StartedService, {
            async *subscribeServiceStatus(_request, context) {
              const index = sessions;
              sessions += 1;
              if (index === 0) {
                yield started("initial");
              } else if (index === 1) {
                yield started("same-box-reconnected");
                await Promise.race([reconnectGate, waitForAbort(context.signal)]);
                if (context.signal.aborted) {
                  return;
                }
                yield starting("reloading");
                await Promise.race([reloadGate, waitForAbort(context.signal)]);
                if (context.signal.aborted) {
                  return;
                }
                yield started("reloaded");
              } else if (index === 2) {
                yield started("reloaded-while-disconnected");
              } else if (index === 3) {
                yield started("same-box-after-disconnected-reload");
              } else {
                yield started("same-box-again");
              }
              await waitForAbort(context.signal);
            },
            async getStartedAt() {
              return create(StartedAtSchema, { startedAt });
            },
            selectOutbound(request) {
              selectRequests.push({
                groupTag: request.groupTag,
                outboundTag: request.outboundTag,
                requestId: request.requestId,
                expectedRevision: request.expectedRevision,
              });
              if (selectRequests.length === 1) {
                return firstSelection.promise;
              }
              return create(SelectOutboundResponseSchema, {
                requestId: request.requestId,
                appliedOutboundTag: request.outboundTag,
                appliedRevision: selectRequests.length === 2 ? 10n : 1n,
                stale: false,
              });
            },
          });
        },
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const client = createClient(
      generated!.StartedService,
      createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` }),
    );

    const scope = new DaemonScope();
    const events: string[] = [];
    const changedFlags: boolean[] = [];
    let menu: TestMenuItem[] = [];
    const groups: Group[] = [makeGroup("a")];
    let selection!: TraySelection;
    const rebuildMenu = () => {
      menu = buildGroupsSubmenu(
        groups,
        translate,
        selection,
        () => scope.current,
        { urlTest: () => {}, closeAllConnections: () => {} },
      ) as unknown as TestMenuItem[];
    };
    selection = new TraySelection({
      selectOutbound: (request) => {
        const answer = client.selectOutbound(request);
        return answer.then((response) => ({
          requestId: response.requestId,
          appliedOutboundTag: response.appliedOutboundTag,
          appliedRevision: response.appliedRevision,
          stale: response.stale,
        }));
      },
      changed: () => rebuildMenu(),
      logger: { warn() {}, error() {} },
    });
    const openSession = () => {
      const controller = new AbortController();
      const done = consumeDaemonStatusSession(
        client,
        scope,
        controller.signal,
        (message, changed) => {
          events.push(message.errorMessage ?? "");
          changedFlags.push(changed);
          rebuildMenu();
        },
      ).catch(() => {});
      return { controller, done };
    };

    let active: { controller: AbortController; done: Promise<void> } | null = null;
    try {
      active = openSession();
      await waitFor(() => events.at(-1) === "initial");
      assert.deepEqual(changedFlags, [true]);
      const firstScope = scope.current;
      assert.notEqual(firstScope, "0");
      rebuildMenu();
      assert.deepEqual(
        radio(menu, "group-a"),
        new Map([
          ["a", true],
          ["b", false],
          ["c", false],
        ]),
      );

      radioClick(menu, "group-a", "b");
      await waitFor(() => selectRequests.length === 1);
      assert.equal(selectRequests[0].expectedRevision, 0n);
      assert.equal(selection.pendingSelection("group-a")?.outboundTag, "b");

      // Transport drop: the subscription ends and a fresh one is opened against the same Box.
      active.controller.abort();
      await active.done;
      active = openSession();
      await waitFor(() => events.at(-1) === "same-box-reconnected");
      assert.equal(scope.current, firstScope);
      assert.equal(changedFlags.at(-1), false);
      assert.equal(selection.pendingSelection("group-a")?.outboundTag, "b");
      rebuildMenu();
      assert.equal(radio(menu, "group-a").get("b"), true);

      // The in-flight attempt is still the live owner and settles with its original revision.
      firstSelection.resolve(
        create(SelectOutboundResponseSchema, {
          requestId: selectRequests[0].requestId,
          appliedOutboundTag: "b",
          appliedRevision: 9n,
          stale: false,
        }),
      );
      await flush();
      await waitFor(
        () =>
          selection.pendingSelection("group-a") === null &&
          selection.appliedRevision("group-a") === 9n,
      );

      // The same Box keeps the revision baseline: the next attempt sends expectedRevision 9n.
      rebuildMenu();
      radioClick(menu, "group-a", "c");
      await waitFor(() => selectRequests.length === 2);
      assert.equal(selectRequests[1].expectedRevision, 9n);
      await waitFor(() => selection.appliedRevision("group-a") === 10n);
      const menuBeforeReload = menu;

      // Observed reload: STARTED -> STARTING opens exactly one new scope.
      const beforeReload = scope.current;
      releaseReconnect();
      await waitFor(() => events.at(-1) === "reloading");
      assert.notEqual(scope.current, beforeReload);
      assert.equal(changedFlags.at(-1), true);
      const afterReload = scope.current;

      // The new startedAt is learned at STARTED without a second bump.
      startedAt = 1_700_000_002_000n;
      releaseReload();
      await waitFor(() => events.at(-1) === "reloaded");
      assert.equal(scope.current, afterReload);
      assert.equal(changedFlags.at(-1), false);
      assert.equal(selection.pendingSelection("group-a"), null);
      assert.equal(selection.appliedRevision("group-a"), 0n);

      // New Box: selection starts from revision zero.
      radioClick(menu, "group-a", "a");
      await waitFor(() => selectRequests.length === 3);
      assert.equal(selectRequests[2].expectedRevision, 0n);
      await waitFor(() => selection.appliedRevision("group-a") === 1n);

      // The pre-reload menu's handler is still refused by the currentScope guard.
      radioClick(menuBeforeReload, "group-a", "c");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(selectRequests.length, 3);
      assert.equal(selection.pendingSelection("group-a"), null);
      assert.equal(selection.appliedRevision("group-a"), 1n);

      // Reload while the status stream is down: the changed startedAt opens a new scope.
      active.controller.abort();
      await active.done;
      startedAt = 1_700_000_003_000n;
      active = openSession();
      await waitFor(() => events.at(-1) === "reloaded-while-disconnected");
      assert.notEqual(scope.current, afterReload);
      assert.equal(changedFlags.at(-1), true);
      const afterDisconnectedReload = scope.current;

      // Resubscribing that same Box does not move the scope again.
      active.controller.abort();
      await active.done;
      active = openSession();
      await waitFor(() => events.at(-1) === "same-box-after-disconnected-reload");
      assert.equal(scope.current, afterDisconnectedReload);
      assert.equal(changedFlags.at(-1), false);

      active.controller.abort();
      await active.done;
      active = null;
    } finally {
      // Let a still-held first selection RPC finish, so a failing assertion cannot leave the
      // server waiting on the deferred forever.
      firstSelection.resolve(create(generated!.SelectOutboundResponseSchema, {}));
      if (active !== null) {
        active.controller.abort();
        await active.done;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("keeps the conservative fresh-subscription bump when the daemon predates GetStartedAt", async () => {
    const { consumeDaemonStatusSession } = await import("./daemonStatusSession");
    const { ServiceStatus_Type, ServiceStatusSchema } = generated!;
    let sessions = 0;
    const server = createServer(
      connectNodeAdapter({
        routes: (router) => {
          router.service(generated!.StartedService, {
            async *subscribeServiceStatus(_request, context) {
              const index = sessions;
              sessions += 1;
              yield create(ServiceStatusSchema, {
                status: ServiceStatus_Type.STARTED,
                errorMessage: index === 0 ? "legacy-initial" : "legacy-reconnected",
              });
              await waitForAbort(context.signal);
            },
            // getStartedAt is deliberately absent: the router answers the real Unimplemented.
          });
        },
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const client = createClient(
      generated!.StartedService,
      createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` }),
    );

    const scope = new DaemonScope();
    const events: string[] = [];
    const runSession = () => {
      const controller = new AbortController();
      const done = consumeDaemonStatusSession(
        client,
        scope,
        controller.signal,
        (message) => {
          events.push(message.errorMessage ?? "");
        },
      ).catch(() => {});
      return { controller, done };
    };
    let active = runSession();
    try {
      await waitFor(() => events.at(-1) === "legacy-initial");
      const first = scope.current;
      active.controller.abort();
      await active.done;
      active = runSession();
      await waitFor(() => events.at(-1) === "legacy-reconnected");
      assert.notEqual(scope.current, first, "a legacy peer keeps the conservative fresh rule");
      active.controller.abort();
      await active.done;
    } finally {
      active.controller.abort();
      await active.done;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
