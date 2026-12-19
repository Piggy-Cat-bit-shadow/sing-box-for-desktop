import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DaemonScope } from "./daemonScope";

describe("DaemonScope", () => {
  it("bumps once per real Box boundary, not on a same-startedAt resubscription", () => {
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(true, 100n, true), true);
    const first = scope.current;
    assert.notEqual(first, "0");

    // Repeated status updates and a transport reconnect against the same Box: same startedAt.
    assert.equal(scope.observeStatus(true, 100n, false), false);
    assert.equal(scope.observeStatus(true, 100n, true), false);
    assert.equal(scope.current, first);

    // Observed reload: leaving STARTED opens the new scope; the STARTED that names the new Box
    // is adopted into it without bumping a second time.
    assert.equal(scope.observeStatus(false, undefined, false), true);
    const afterReload = scope.current;
    assert.notEqual(afterReload, first);
    assert.equal(scope.observeStatus(true, 200n, false), false);
    assert.equal(scope.current, afterReload);
    assert.equal(scope.observeStatus(true, 200n, true), false);

    // A reload that happened while the status stream was down is named by the changed stamp.
    assert.equal(scope.observeStatus(true, 300n, true), true);
    const afterDisconnectedReload = scope.current;
    assert.notEqual(afterDisconnectedReload, afterReload);
    assert.equal(scope.observeStatus(true, 300n, true), false);
  });

  it("opens one scope when the Box stops/restarts and does not double-count its new stamp", () => {
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(true, 100n, true), true);
    const running = scope.current;

    // STARTED -> STOPPING -> IDLE: one scope for the end of the Box.
    assert.equal(scope.observeStatus(false, undefined, false), true);
    const stopped = scope.current;
    assert.notEqual(stopped, running);
    assert.equal(scope.observeStatus(false, undefined, false), false);
    assert.equal(scope.current, stopped);

    // A fresh status subscription while idle keeps that scope.
    assert.equal(scope.observeStatus(false, null, true), false);
    assert.equal(scope.current, stopped);

    // The next Box (STARTING -> STARTED) is adopted into the scope the stop already opened.
    assert.equal(scope.observeStatus(false, null, false), false);
    assert.equal(scope.observeStatus(true, 700n, false), false);
    assert.equal(scope.current, stopped);
    assert.equal(scope.observeStatus(true, 700n, true), false);
  });

  it("starts at the first observation and detects reloads from then on", () => {
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(false, undefined, true), true);
    const idle = scope.current;
    // First STARTING/STARTED after an idle start is not another instance.
    assert.equal(scope.observeStatus(false, undefined, false), false);
    assert.equal(scope.observeStatus(true, 500n, false), false);
    assert.equal(scope.current, idle);

    assert.equal(scope.observeStatus(false, undefined, false), true);
    const stopped = scope.current;
    assert.notEqual(stopped, idle);
    assert.equal(scope.observeStatus(true, 600n, false), false);
    assert.equal(scope.current, stopped);
  });

  it("falls back to the conservative fresh-subscription rule when the peer cannot name its Box", () => {
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(true, undefined, true), true);
    const first = scope.current;
    // Same subscription: ordinary status changes still follow STARTED leaving rules only.
    assert.equal(scope.observeStatus(true, undefined, false), false);
    assert.equal(scope.observeStatus(false, undefined, false), true);
    const stopped = scope.current;
    assert.notEqual(stopped, first);
    assert.equal(scope.observeStatus(true, undefined, false), false);
    assert.equal(scope.current, stopped);

    // Without an instance name each fresh subscription is conservatively a new scope.
    assert.equal(scope.observeStatus(true, undefined, true), true);
    assert.notEqual(scope.current, stopped);
    assert.equal(scope.observeStatus(true, undefined, true), true);
  });

  it("ignores non-positive stamps (a zero time) and reports whether the Box is named", () => {
    const scope = new DaemonScope();
    assert.equal(scope.observeStatus(true, 100n, true), true);
    assert.equal(scope.instanceNamed, true);
    assert.equal(scope.observeStatus(false, undefined, false), true);
    assert.equal(scope.instanceNamed, false);
    // Negative is Go's time.Time{}.UnixMilli() while no Box runs.
    assert.equal(scope.observeStatus(false, -62135596800000n, false), false);
    assert.equal(scope.instanceNamed, false);
    assert.equal(scope.observeStatus(true, 200n, false), false);
    assert.equal(scope.instanceNamed, true);
  });
});
