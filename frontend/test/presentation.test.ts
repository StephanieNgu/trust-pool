// The claim list filter and juror labels.
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import type { ClaimState } from "../src/api";
import { claimStatusLabel, jurorLabel, matchesClaimFilter } from "../src/claims/presentation";

describe("claim list filter", () => {
  const open: ClaimState[] = ["Submitted", "JuryPending", "Voting", "Offered", "Approved"];
  const closed: ClaimState[] = ["Rejected", "Paid", "Cancelled", "Withdrawn", "Expired"];

  it("puts live claims under Open and finished ones under Closed", () => {
    for (const state of open) {
      assert.ok(matchesClaimFilter(state, "Open"), state);
      assert.ok(!matchesClaimFilter(state, "Closed"), state);
    }
    for (const state of closed) {
      assert.ok(matchesClaimFilter(state, "Closed"), state);
      assert.ok(!matchesClaimFilter(state, "Open"), state);
    }
  });

  it("shows every claim under All", () => {
    for (const state of [...open, ...closed]) assert.ok(matchesClaimFilter(state, "All"), state);
  });
});

describe("juror labels", () => {
  it("names jurors by seat, not wallet", () => {
    assert.deepEqual([0, 1, 2, 3, 4].map(jurorLabel), ["Juror A", "Juror B", "Juror C", "Juror D", "Juror E"]);
    assert.equal(jurorLabel(-1), "Juror");
  });
});

describe("covered events", () => {
  it("lists exactly the events the backend accepts on a claim", async () => {
    const { COVERED_EVENTS } = await import("../src/claims/coverageTerms");
    const { CLAIM_EVENTS } = await import("../../backend/src/evidence");
    assert.deepEqual(COVERED_EVENTS.map((event) => event.id), [...CLAIM_EVENTS]);
  });
});

describe("demo-only randomness label", async () => {
  const { isLocalRandomness } = await import("../src/claims/DemoRandomnessNote");

  it("labels local chains, where the VRF coordinator is a mock", () => {
    assert.ok(isLocalRandomness("31337"));
    assert.ok(isLocalRandomness("1337"));
  });

  it("does not label public networks, or an unknown chain", () => {
    assert.ok(!isLocalRandomness("11155111"), "Sepolia uses the real coordinator");
    assert.ok(!isLocalRandomness("1"));
    assert.ok(!isLocalRandomness(null));
  });
});

test("a Voting claim whose votes can be tallied reads as tallying, not voting", () => {
  assert.equal(claimStatusLabel({ state: "Voting", jury: { canTally: false } }), "Voting");
  assert.equal(claimStatusLabel({ state: "Voting", jury: { canTally: true } }), "Tallying votes");
  assert.equal(claimStatusLabel({ state: "Voting", jury: { canTally: false, revealOpen: true } }), "Revealing votes");
  assert.equal(claimStatusLabel({ state: "Voting", jury: { canTally: true, revealOpen: true } }), "Tallying votes");
  assert.equal(claimStatusLabel({ state: "Offered", jury: { canTally: false } }), "Offer made");
  assert.equal(claimStatusLabel({ state: "JuryPending", jury: null }), "Selecting jury");
});
