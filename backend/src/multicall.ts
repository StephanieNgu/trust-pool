// Reads contract views in batches through Multicall3, so a hosted RPC sees one eth_call where it used
// to see dozens.
//
// A claim view takes about 30 view calls, and the claims list, the jury queue and the notifications
// read every claim. On Alchemy's free tier each eth_call costs the same compute units however much it
// does, so that fan-out was what hit the per-second limit on Sepolia. This runner collects the view
// calls made in the same tick (Promise.all fans them out together) and sends them as one
// Multicall3.aggregate3 call. Contracts connected to it behave exactly as before:
//
// - a call that reverts inside the batch is sent again on its own, so the caller gets the same error
//   (and revert data) a direct call would give;
// - if the batch call itself fails, every call in it is sent on its own;
// - a call with anything besides `to` and `data` (a sender, a value, a block tag) skips the batch.
//
// Multicall3 is deployed at the same address on Sepolia, mainnet and most other chains. The server only
// uses this runner when there is code at that address, so a local Hardhat chain reads as before.
import { Interface, type ContractRunner, type Provider, type TransactionRequest } from "ethers";

export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

export const multicall3 = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

export interface BatchOptions {
  /** Most calls in one aggregate3 call. */
  maxBatch?: number;
  /** Multicall3's address, if not the usual one. */
  address?: string;
}

interface Pending {
  to: string;
  data: string;
  tx: TransactionRequest;
  resolve: (value: string) => void;
  reject: (reason: unknown) => void;
}

/** True when `tx` is a plain view call: a string target, calldata, and nothing else set. */
function batchable(tx: TransactionRequest): tx is TransactionRequest & { to: string; data: string } {
  if (typeof tx.to !== "string" || typeof tx.data !== "string" || tx.data === "0x") return false;
  return Object.entries(tx).every(([key, value]) => key === "to" || key === "data" || value === undefined || value === null);
}

/** Whether Multicall3 is deployed on the provider's chain. */
export async function hasMulticall3(provider: Provider, address = MULTICALL3_ADDRESS): Promise<boolean> {
  return (await provider.getCode(address)) !== "0x";
}

export class BatchingRunner implements ContractRunner {
  private queue: Pending[] = [];
  private scheduled = false;
  private readonly maxBatch: number;
  private readonly address: string;

  constructor(
    readonly provider: Provider,
    options: BatchOptions = {},
  ) {
    this.maxBatch = options.maxBatch ?? 50;
    this.address = options.address ?? MULTICALL3_ADDRESS;
  }

  call(tx: TransactionRequest): Promise<string> {
    if (!batchable(tx)) return this.provider.call(tx);
    return new Promise<string>((resolve, reject) => {
      this.queue.push({ to: tx.to, data: tx.data, tx, resolve, reject });
      if (!this.scheduled) {
        this.scheduled = true;
        // A macrotask, not a microtask: ethers takes a few awaits to build each call, so calls started
        // together by Promise.all reach here over several microtasks.
        setTimeout(() => this.flush(), 0);
      }
    });
  }

  estimateGas(tx: TransactionRequest): Promise<bigint> {
    return this.provider.estimateGas(tx);
  }

  resolveName(name: string): Promise<string | null> {
    return this.provider.resolveName(name);
  }

  private flush(): void {
    const queued = this.queue;
    this.queue = [];
    this.scheduled = false;
    for (let i = 0; i < queued.length; i += this.maxBatch) void this.send(queued.slice(i, i + this.maxBatch));
  }

  private direct(item: Pending): void {
    this.provider.call(item.tx).then(item.resolve, item.reject);
  }

  private async send(batch: Pending[]): Promise<void> {
    if (batch.length === 1) return this.direct(batch[0]);
    let results: { success: boolean; returnData: string }[];
    try {
      const data = multicall3.encodeFunctionData("aggregate3", [batch.map((p) => ({ target: p.to, allowFailure: true, callData: p.data }))]);
      const raw = await this.provider.call({ to: this.address, data });
      [results] = multicall3.decodeFunctionResult("aggregate3", raw) as unknown as [{ success: boolean; returnData: string }[]];
      if (results.length !== batch.length) throw new Error("Multicall3 returned the wrong number of results.");
    } catch {
      // Rate limited past the provider's retries, out of gas, or anything else: fall back to one call
      // each, which is what the app did before batching.
      batch.forEach((item) => this.direct(item));
      return;
    }
    batch.forEach((item, i) => {
      // A revert is sent again on its own so the caller sees the error a direct call gives.
      if (results[i].success) item.resolve(results[i].returnData);
      else this.direct(item);
    });
  }
}
