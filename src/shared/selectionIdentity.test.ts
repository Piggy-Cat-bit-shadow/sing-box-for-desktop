import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SelectionLedger } from "./selectionIdentity";

function readBack(requestId: bigint, outboundTag = "member-b", appliedRevision = 7n, stale = false) {
  return { requestId, appliedOutboundTag: outboundTag, appliedRevision, stale };
}

describe("SelectionLedger", () => {
  it("applies the member the group holds, not the member that was requested", () => {
    const ledger = new SelectionLedger();
    const snapshot = ledger.begin("group-a", "member-b");
    const settlement = ledger.settle(snapshot, readBack(snapshot.requestId, "member-c", 7n));
    assert.deepEqual(settlement, { kind: "applied", outboundTag: "member-c", revision: 7n, stale: false });
    assert.equal(ledger.pendingSelection("group-a"), null);
    assert.equal(ledger.appliedRevision("group-a"), 7n);
  });

  it("carries the last applied revision as the next attempt's expectation", () => {
    const ledger = new SelectionLedger();
    const first = ledger.begin("group-a", "member-b");
    ledger.settle(first, readBack(first.requestId, "member-b", 9n));
    const second = ledger.begin("group-a", "member-c");
    assert.equal(second.expectedRevision, 9n);
    assert.notEqual(second.requestId, first.requestId);
  });

  it("ignores the answer of a replaced attempt", () => {
    const ledger = new SelectionLedger();
    const first = ledger.begin("group-a", "member-b");
    const second = ledger.begin("group-a", "member-c");
    const late = ledger.settle(first, readBack(first.requestId, "member-b"));
    assert.deepEqual(late, { kind: "ignored-older-request", latestRequestId: second.requestId });
    assert.equal(ledger.pendingSelection("group-a")?.outboundTag, "member-c");
  });

  it("ignores an answer whose revision is older than one already applied", () => {
    const ledger = new SelectionLedger();
    const first = ledger.begin("group-a", "member-b");
    ledger.settle(first, readBack(first.requestId, "member-b", 9n));
    const second = ledger.begin("group-a", "member-c");
    const late = ledger.settle(second, readBack(second.requestId, "member-c", 8n));
    assert.deepEqual(late, { kind: "ignored-older-revision", latestRevision: 9n });
    // The answer is refused, but the retired Box's high-water mark is dropped so it cannot
    // suppress the next selection on the rebuilt Box.
    assert.equal(ledger.appliedRevision("group-a"), 0n);
    assert.equal(ledger.pendingSelection("group-a"), null);
  });

  it("treats an answer without identity as unconfirmed, never as success", () => {
    const ledger = new SelectionLedger();
    const snapshot = ledger.begin("group-a", "member-b");
    // An old daemon ignores the fields it does not know and answers id 0.
    const settlement = ledger.settle(snapshot, readBack(0n, "", 0n));
    assert.equal(settlement.kind, "unconfirmed");
    assert.equal(ledger.pendingSelection("group-a"), null);
    assert.equal(ledger.appliedRevision("group-a"), 0n);
  });

  it("does not let a failure for a replaced attempt clear the newer one", () => {
    const ledger = new SelectionLedger();
    const first = ledger.begin("group-a", "member-b");
    const second = ledger.begin("group-a", "member-c");
    assert.deepEqual(ledger.fail(first, "connection reset"), { kind: "ignored-older-request", latestRequestId: second.requestId });
    assert.equal(ledger.pendingSelection("group-a")?.requestId, second.requestId);
  });

  it("clears the pending overlay when the latest attempt fails", () => {
    const ledger = new SelectionLedger();
    const snapshot = ledger.begin("group-a", "member-b");
    assert.deepEqual(ledger.fail(snapshot, "timeout"), { kind: "failed", reason: "timeout" });
    assert.equal(ledger.pendingSelection("group-a"), null);
  });

  it("starts a rebuilt Box at revision zero when the service scope moves", () => {
    const ledger = new SelectionLedger();
    const before = ledger.begin("group-a", "member-b", "session-1");
    ledger.settle(before, readBack(before.requestId, "member-b", 9n));
    assert.equal(ledger.adoptScope("session-2"), true);
    assert.equal(ledger.pendingSelection("group-a"), null);
    assert.equal(ledger.appliedRevision("group-a"), 0n);
    const after = ledger.begin("group-a", "member-b", "session-2");
    assert.equal(after.expectedRevision, 0n);
    assert.deepEqual(ledger.settle(after, readBack(after.requestId, "member-b", 1n)), {
      kind: "applied",
      outboundTag: "member-b",
      revision: 1n,
      stale: false,
    });
  });

  it("rejects late successes and failures from the retired service instance", () => {
    const ledger = new SelectionLedger();
    const oldSuccess = ledger.begin("group-a", "member-b", "session-1");
    ledger.adoptScope("session-2");
    assert.equal(ledger.pendingSelection("group-a"), null);
    assert.deepEqual(ledger.settle(oldSuccess, readBack(oldSuccess.requestId, "member-b", 7n)), {
      kind: "ignored-older-request",
      latestRequestId: oldSuccess.requestId,
    });
    assert.equal(ledger.pendingSelection("group-a"), null);
    assert.equal(ledger.appliedRevision("group-a"), 0n);

    const oldFailure = ledger.begin("group-a", "member-c", "session-2");
    ledger.adoptScope("session-3");
    assert.deepEqual(ledger.fail(oldFailure, "aborted by reload"), {
      kind: "ignored-older-request",
      latestRequestId: oldFailure.requestId,
    });
    assert.equal(ledger.pendingSelection("group-a"), null);
  });
});
