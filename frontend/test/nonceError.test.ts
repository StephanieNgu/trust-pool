// A wallet that reuses a spent nonce gets a sentence that says what to do, not "nonce has already been used".
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { contractErrorMessage, isStaleNonce, STALE_NONCE_MESSAGE } from "../src/contracts/errors";

describe("stale wallet nonce", () => {
  it("recognises the wallet and RPC wordings, nested or not", () => {
    assert.ok(isStaleNonce({ code: "NONCE_EXPIRED" }));
    assert.ok(isStaleNonce(new Error("nonce has already been used")));
    assert.ok(isStaleNonce({ code: -32603, message: "Internal JSON-RPC error.", data: { message: "nonce too low: next nonce 12, tx nonce 11" } }));
    assert.ok(isStaleNonce({ code: "UNKNOWN_ERROR", error: { message: "Nonce already used" } }));
  });

  it("leaves other errors alone", () => {
    assert.equal(isStaleNonce(new Error("insufficient funds for gas")), false);
    assert.equal(isStaleNonce({ code: "ACTION_REJECTED" }), false);
    assert.equal(isStaleNonce(null), false);
    assert.equal(contractErrorMessage(new Error("insufficient funds for gas")), null);
  });

  it("explains it in the message every transaction panel shows", () => {
    assert.equal(contractErrorMessage(new Error("nonce has already been used")), STALE_NONCE_MESSAGE);
  });
});
