import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DaemonScope } from "./daemonScope";

describe("DaemonScope", () => {
  it("advances on reload status and empty-groups edges, not on ordinary group updates", () => {
    const scope = new DaemonScope();
    const initial = scope.current;
    assert.equal(scope.sessionStarted(), true);
    const session = scope.current;
    assert.notEqual(session, initial);

    // A running Box: repeated group snapshots and STARTED status updates do not move the scope.
    assert.equal(scope.statusChanged(true, true), false);
    assert.equal(scope.groupsChanged(true, true), false);
    assert.equal(scope.current, session);

    // Reload: STARTED -> STARTING, then the empty groups baseline. Either boundary alone is
    // enough, so a coalesced UI render cannot lose the identity change.
    assert.equal(scope.statusChanged(true, false), true);
    const afterStatus = scope.current;
    assert.notEqual(afterStatus, session);
    assert.equal(scope.groupsChanged(true, false), true);
    assert.notEqual(scope.current, afterStatus);

    // The new Box reaching STARTED/populating groups does not create a third identity.
    const reloaded = scope.current;
    assert.equal(scope.statusChanged(false, true), false);
    assert.equal(scope.groupsChanged(false, true), false);
    assert.equal(scope.current, reloaded);
  });

  it("gives every new daemon session a distinct scope (restart/reconnect/remote switch)", () => {
    const scope = new DaemonScope();
    const seen = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        scope.sessionEnded();
      }
      scope.sessionStarted();
      seen.add(scope.current);
    }
    assert.equal(seen.size, 3);
  });
});
