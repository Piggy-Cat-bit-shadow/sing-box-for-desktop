import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DaemonScope } from "../shared/daemonScope";
import type { Group } from "../shared/gen/daemon/started_service_pb";
import type { SelectionResponse } from "../shared/selectionIdentity";
import type { DesktopMessageKey } from "../shared/translations";
import { buildGroupsSubmenu } from "./trayGroups";
import { TraySelection, type SelectionRequest } from "./traySelection";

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

interface Call {
  request: SelectionRequest;
  deferred: Deferred<SelectionResponse>;
}

interface TestMenuItem {
  label?: string;
  type?: string;
  checked?: boolean;
  submenu?: TestMenuItem[];
  click?: () => void;
}

function response(
  requestId: bigint,
  appliedOutboundTag: string,
  appliedRevision: bigint,
  stale = false,
): SelectionResponse {
  return { requestId, appliedOutboundTag, appliedRevision, stale };
}

function harness(options: { onChange?: () => void } = {}) {
  const calls: Call[] = [];
  const warnings: string[] = [];
  const errors: unknown[][] = [];
  let changed = 0;
  const selection = new TraySelection({
    selectOutbound: (request) => {
      const pending = deferred<SelectionResponse>();
      calls.push({ request, deferred: pending });
      return pending.promise;
    },
    changed: () => {
      changed += 1;
      options.onChange?.();
    },
    logger: {
      warn: (message) => warnings.push(message),
      error: (...args) => errors.push(args),
    },
  });
  return {
    selection,
    calls,
    warnings,
    errors,
    changed: () => changed,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function group(selected: string): Group {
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

describe("TraySelection (the native tray's real selection action)", () => {
  it("keeps B pending when slow A fails and only logs the failure that still owns the row", async () => {
    const h = harness();
    h.selection.select("group-a", "a", "1");
    h.selection.select("group-a", "b", "1");
    assert.equal(h.calls.length, 2);
    assert.equal(h.selection.pendingSelection("group-a")?.outboundTag, "b");

    h.calls[0].deferred.reject(new Error("late failure from A"));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a")?.outboundTag, "b");
    assert.equal(h.errors.length, 0);
    assert.equal(h.warnings.length, 0);

    h.calls[1].deferred.resolve(response(h.calls[1].request.requestId, "b", 7n));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.selection.appliedRevision("group-a"), 7n);
    assert.equal(h.errors.length, 0);
  });

  it("keeps the newest attempt across rapid A -> B -> A and ignores both old answers and old failures", async () => {
    const h = harness();
    h.selection.select("group-a", "a", "1");
    h.selection.select("group-a", "b", "1");
    h.selection.select("group-a", "a", "1");
    assert.deepEqual(
      h.calls.map((call) => call.request.outboundTag),
      ["a", "b", "a"],
    );
    assert.equal(new Set(h.calls.map((call) => call.request.requestId)).size, 3);
    assert.equal(h.selection.pendingSelection("group-a")?.requestId, h.calls[2].request.requestId);

    h.calls[0].deferred.resolve(response(h.calls[0].request.requestId, "b", 1n));
    h.calls[1].deferred.resolve(response(h.calls[1].request.requestId, "b", 2n));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a")?.requestId, h.calls[2].request.requestId);
    assert.equal(h.selection.appliedRevision("group-a"), 0n);

    h.calls[1].deferred.reject(new Error("late failure from B"));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a")?.requestId, h.calls[2].request.requestId);
    assert.equal(h.errors.length, 0);

    h.calls[2].deferred.resolve(response(h.calls[2].request.requestId, "a", 3n));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.selection.appliedRevision("group-a"), 3n);
  });

  it("rebases the revision counter after an ignored-older-revision answer from a rebuilt Box", async () => {
    const h = harness();
    h.selection.select("group-a", "b", "1");
    h.calls[0].deferred.resolve(response(h.calls[0].request.requestId, "b", 9n));
    await flush();
    assert.equal(h.selection.appliedRevision("group-a"), 9n);

    h.selection.select("group-a", "a", "1");
    h.calls[1].deferred.resolve(response(h.calls[1].request.requestId, "a", 1n));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.selection.appliedRevision("group-a"), 0n);
    assert.equal(h.warnings.length, 1);

    h.selection.select("group-a", "a", "1");
    assert.equal(h.calls[2].request.expectedRevision, 0n);
    h.calls[2].deferred.resolve(response(h.calls[2].request.requestId, "a", 2n));
    await flush();
    assert.equal(h.selection.appliedRevision("group-a"), 2n);
  });

  it("scopes pending/revisions to the observed reload boundary and refuses late old answers", async () => {
    const h = harness();
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(true, 100n, true), true);
    const firstScope = scope.current;
    assert.notEqual(firstScope, "0");
    assert.equal(h.selection.adoptScope(firstScope), true);
    h.selection.select("group-a", "b", firstScope);
    const oldRequest = h.calls[0];
    assert.equal(h.selection.pendingSelection("group-a")?.outboundTag, "b");

    // A transport reconnect against the same Box names the same startedAt: no new scope, so the
    // legitimate pending attempt and its revision baseline survive.
    assert.equal(scope.observeStatus(true, 100n, true), false);
    assert.equal(scope.current, firstScope);
    assert.equal(h.selection.pendingSelection("group-a")?.outboundTag, "b");

    // Reload: STARTED -> STARTING opens the new scope.
    assert.equal(scope.observeStatus(false, undefined, false), true);
    const afterReload = scope.current;
    assert.notEqual(afterReload, firstScope);
    assert.equal(h.selection.adoptScope(afterReload), true);
    assert.equal(h.selection.pendingSelection("group-a"), null);
    // The STARTED that names the new Box is adopted without bumping again.
    assert.equal(scope.observeStatus(true, 200n, false), false);
    assert.equal(scope.current, afterReload);

    // The old Box's answer/failure arrives after the reload: neither may repopulate the row.
    oldRequest.deferred.resolve(response(oldRequest.request.requestId, "b", 7n));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.selection.appliedRevision("group-a"), 0n);

    // Another observed restart/reload (STARTED -> STARTING) is another scope even with the same
    // tags, and the next Box again starts from revision zero.
    assert.equal(scope.observeStatus(false, undefined, false), true);
    assert.notEqual(scope.current, afterReload);
    assert.equal(h.selection.adoptScope(scope.current), true);

    h.selection.select("group-a", "c", scope.current);
    assert.equal(h.calls[1].request.expectedRevision, 0n);
    h.calls[1].deferred.reject(new Error("failed on the new session"));
    await flush();
    assert.equal(h.errors.length, 1);
    assert.equal(h.selection.pendingSelection("group-a"), null);
  });

  it("rebuilds real tray radio state from the scoped ledger and releases it after a late failure", async () => {
    const h = harness();
    const scope = new DaemonScope();
    let currentGroups: Group[] = [group("a")];
    let menu: TestMenuItem[] = [];
    const rebuild = () => {
      menu = buildGroupsSubmenu(
        currentGroups,
        translate,
        h.selection,
        () => scope.current,
        { urlTest: () => {}, closeAllConnections: () => {} },
      ) as unknown as TestMenuItem[];
    };

    assert.equal(scope.observeStatus(true, 100n, true), true);
    h.selection.adoptScope(scope.current);
    rebuild();
    assert.deepEqual(radio(menu, "group-a"), new Map([["a", true], ["b", false], ["c", false]]));

    // Click through the real menu item handler with the old Box at revision 9 applied first.
    radioClick(menu, "group-a", "b");
    assert.equal(h.calls.length, 1);
    h.calls[0].deferred.resolve(response(h.calls[0].request.requestId, "b", 9n));
    await flush();
    rebuild();
    // The stream has not emitted the new selected yet, so the ledger's applied state would be
    // shown only after the groups stream; here a stale stream snapshot still holds "a".
    assert.equal(radio(menu, "group-a").get("a"), true);

    // Reload: the next groups baseline has the new Box's selection. The old pending must not pin it.
    radioClick(menu, "group-a", "c");
    assert.equal(h.calls.length, 2);
    rebuild();
    assert.equal(radio(menu, "group-a").get("c"), true);
    assert.equal(scope.observeStatus(false, undefined, false), true);
    assert.equal(scope.observeStatus(true, 200n, false), false);
    currentGroups = [];
    rebuild();
    assert.equal(menu.some((item) => item.label === "group-a"), false);
    currentGroups = [group("a")];
    rebuild();
    assert.deepEqual(radio(menu, "group-a"), new Map([["a", true], ["b", false], ["c", false]]));

    // Old attempt's failure is silent; a new attempt on the new Box starts from revision zero.
    h.calls[1].deferred.reject(new Error("aborted by reload"));
    await flush();
    assert.equal(h.errors.length, 0);
    rebuild();
    assert.equal(radio(menu, "group-a").get("a"), true);

    radioClick(menu, "group-a", "b");
    assert.equal(h.calls[2].request.expectedRevision, 0n);
    h.calls[2].deferred.resolve(response(h.calls[2].request.requestId, "b", 1n));
    await flush();
    rebuild();
    // Still the old stream snapshot ("a") until the groups stream updates; the ledger has no
    // pending entry left that could pin "b" over the stream truth.
    assert.equal(h.selection.pendingSelection("group-a"), null);
    currentGroups = [group("b")];
    rebuild();
    assert.equal(radio(menu, "group-a").get("b"), true);
  });

  it("refuses a radio handler left over from a retired menu instead of rolling the scope back", async () => {
    const h = harness();
    const scope = new DaemonScope();
    const build = (groups: Group[]) =>
      buildGroupsSubmenu(
        groups,
        translate,
        h.selection,
        () => scope.current,
        { urlTest: () => {}, closeAllConnections: () => {} },
      ) as unknown as TestMenuItem[];

    assert.equal(scope.observeStatus(true, 100n, true), true);
    const oldMenu = build([group("a")]);
    radioClick(oldMenu, "group-a", "b");
    h.calls[0].deferred.resolve(response(h.calls[0].request.requestId, "b", 9n));
    await flush();
    assert.equal(h.selection.appliedRevision("group-a"), 9n);

    // Reload: new scope, rebuilt menu. The new Box starts its revision counter at zero.
    assert.equal(scope.observeStatus(false, undefined, false), true);
    assert.equal(scope.observeStatus(true, 200n, false), false);
    const newMenu = build([group("a")]);
    radioClick(newMenu, "group-a", "a");
    assert.equal(h.calls[1].request.expectedRevision, 0n);
    h.calls[1].deferred.resolve(response(h.calls[1].request.requestId, "a", 1n));
    await flush();
    assert.equal(h.selection.appliedRevision("group-a"), 1n);

    // The menu from before the reload is clicked now (a native menu can keep its old handlers
    // while open). It belongs to the retired Box: it must not adopt the old scope, drop the
    // new scope's pending/revision state, or send the old member.
    radioClick(oldMenu, "group-a", "c");
    assert.equal(h.calls.length, 2);
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.selection.appliedRevision("group-a"), 1n);

    // The rebuilt menu still works and builds on the new Box's revision baseline.
    radioClick(newMenu, "group-a", "c");
    assert.equal(h.calls[2].request.expectedRevision, 1n);
    h.calls[2].deferred.reject(new Error("late failure"));
    await flush();
    assert.equal(h.selection.pendingSelection("group-a"), null);
    assert.equal(h.errors.length, 1);
  });
});
