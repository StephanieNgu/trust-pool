// A JSON-RPC provider that stays inside a hosted RPC's per-second limit.
//
// ethers batches concurrent calls into one HTTP request by default. Loading the claims list fans out
// into dozens of eth_calls at once, and Alchemy's free tier answers a big batch with per-request 429
// errors ("exceeded its compute units per second capacity") inside an HTTP 200, which ethers does not
// retry. The API then turned those into 502s. This provider sends requests one per HTTP call, with
// a few in flight at a time, and retries any request the RPC rate-limits, with backoff. With a
// fallback URL (a second free RPC on the same chain), a rate-limited request is tried there first.
import { JsonRpcProvider, type JsonRpcPayload, type JsonRpcResult } from "ethers";
import { isRateLimited } from "./history";

export interface RateLimitOptions {
  /** Most requests in flight at once. */
  maxConcurrency?: number;
  /** Retries of a rate-limited request before giving up. */
  maxRetries?: number;
  /** First backoff; doubles on each retry. */
  baseDelayMs?: number;
  /** A second RPC on the same chain, tried before backing off when the main one rate-limits a request. */
  fallbackUrl?: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class RateLimitedProvider extends JsonRpcProvider {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly limits: Required<Omit<RateLimitOptions, "fallbackUrl">>;
  /** Only its transport is used (`_send`), so it never polls or detects the network by itself. */
  private readonly fallback: JsonRpcProvider | null;

  constructor(url: string, limits: RateLimitOptions = {}) {
    // One request per HTTP call, so a rate-limited answer affects one request, not a batch of 100.
    super(url, undefined, { batchMaxCount: 1 });
    const { fallbackUrl, ...rest } = limits;
    this.limits = { maxConcurrency: 4, maxRetries: 6, baseDelayMs: 500, ...rest };
    this.fallback = fallbackUrl ? new JsonRpcProvider(fallbackUrl, undefined, { batchMaxCount: 1 }) : null;
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    for (let attempt = 0; ; attempt++) {
      let results = await this.slot(() => super._send(payload));
      if (this.fallback && limitedIn(results)) {
        // Keep the main RPC's answer if the fallback is down; the backoff below then retries as before.
        const fallback = this.fallback;
        results = await this.slot(() => fallback._send(payload)).catch(() => results);
      }
      const limited = limitedIn(results);
      if (!limited || attempt >= this.limits.maxRetries) return results;
      // Jitter keeps several waiting requests from retrying in the same instant.
      await sleep(this.limits.baseDelayMs * 2 ** attempt * (0.75 + Math.random() / 2));
    }
  }

  override destroy(): void {
    this.fallback?.destroy();
    super.destroy();
  }

  private async slot<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= this.limits.maxConcurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await run();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

function limitedIn(results: JsonRpcResult[]): boolean {
  return results.some((r) => "error" in r && isRateLimited((r as { error?: unknown }).error));
}
