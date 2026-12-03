// The Multicall3 runner batches view calls and gives callers the same results and errors as direct calls.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AbiCoder, Contract, Interface, type Provider, type TransactionRequest } from "ethers";
import { BatchingRunner, MULTICALL3_ADDRESS, multicall3 } from "../src/multicall";

const abi = new Interface([
  "function value(uint256 n) view returns (uint256)",
  "function broken() view returns (uint256)",
  "error Nope(uint256 code)",
]);
const coder = AbiCoder.defaultAbiCoder();
const TARGET = "0x00000000000000000000000000000000000000aa";
const NOPE = abi.encodeErrorResult("Nope", [7]);

/** Answers one view call the way the fake contract would: value(n) = n * 10, broken() reverts. */
function answer(data: string): { success: boolean; returnData: string } {
  const parsed = abi.parseTransaction({ data });
  if (parsed?.name === "value") return { success: true, returnData: coder.encode(["uint256"], [parsed.args[0] * 10n]) };
  return { success: false, returnData: NOPE };
}

function revertError(data: string) {
  return Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION", data, action: "call", reason: null, revert: null, invocation: null, transaction: { to: TARGET, data } });
}

/** A provider that runs Multicall3.aggregate3 itself and counts what reaches it. */
function fakeProvider({ multicallFails = false } = {}) {
  const seen = { multicalls: 0, direct: 0, batchSizes: [] as number[] };
  const provider = {
    async call(tx: TransactionRequest): Promise<string> {
      if (tx.to === MULTICALL3_ADDRESS) {
        seen.multicalls++;
        if (multicallFails) throw new Error("rate limited");
        const [calls] = multicall3.decodeFunctionData("aggregate3", tx.data as string);
        seen.batchSizes.push(calls.length);
        return multicall3.encodeFunctionResult("aggregate3", [calls.map((c: { callData: string }) => answer(c.callData))]);
      }
      seen.direct++;
      const result = answer(tx.data as string);
      if (!result.success) throw revertError(result.returnData);
      return result.returnData;
    },
  };
  return { provider: provider as unknown as Provider, seen };
}

describe("BatchingRunner", () => {
  it("sends calls made together as one Multicall3 call, with each caller's own result", async () => {
    const { provider, seen } = fakeProvider();
    const contract = new Contract(TARGET, abi, new BatchingRunner(provider));
    const values = await Promise.all(Array.from({ length: 12 }, (_, i) => contract.value(i)));
    assert.deepEqual(values, Array.from({ length: 12 }, (_, i) => BigInt(i * 10)));
    assert.equal(seen.multicalls, 1);
    assert.equal(seen.direct, 0);
  });

  it("splits a large set of calls into batches of maxBatch", async () => {
    const { provider, seen } = fakeProvider();
    const contract = new Contract(TARGET, abi, new BatchingRunner(provider, { maxBatch: 5 }));
    const values = await Promise.all(Array.from({ length: 11 }, (_, i) => contract.value(i)));
    assert.equal(values[10], 100n);
    assert.deepEqual(seen.batchSizes, [5, 5]);
    assert.equal(seen.direct, 1, "a batch of one goes out as a plain call");
  });

  it("gives a reverting call the same decoded error a direct call gives, without failing the others", async () => {
    const { provider } = fakeProvider();
    const batched = new Contract(TARGET, abi, new BatchingRunner(provider));
    const direct = new Contract(TARGET, abi, provider);
    const [ok, failed] = await Promise.allSettled([batched.value(3), batched.broken()]);
    assert.deepEqual(ok, { status: "fulfilled", value: 30n });
    assert.equal(failed.status, "rejected");
    const directError = await direct.broken().catch((e: unknown) => e);
    const batchedError = (failed as PromiseRejectedResult).reason;
    assert.equal(batchedError.revert?.name, "Nope");
    assert.equal(batchedError.revert?.name, directError.revert?.name);
    assert.deepEqual([...batchedError.revert.args], [7n]);
  });

  it("falls back to one call each when the Multicall3 call fails", async () => {
    const { provider, seen } = fakeProvider({ multicallFails: true });
    const contract = new Contract(TARGET, abi, new BatchingRunner(provider));
    const values = await Promise.all([contract.value(1), contract.value(2), contract.value(3)]);
    assert.deepEqual(values, [10n, 20n, 30n]);
    assert.equal(seen.multicalls, 1);
    assert.equal(seen.direct, 3);
  });

  it("sends a call with a sender or block tag on its own", async () => {
    const { provider, seen } = fakeProvider();
    const contract = new Contract(TARGET, abi, new BatchingRunner(provider));
    const values = await Promise.all([
      contract.value(1, { from: "0x00000000000000000000000000000000000000bb" }),
      contract.value(2, { blockTag: 5 }),
    ]);
    assert.deepEqual(values, [10n, 20n]);
    assert.equal(seen.multicalls, 0);
    assert.equal(seen.direct, 2);
  });
});
