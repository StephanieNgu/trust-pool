export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let onUnauthorized: ((token: string) => void) | null = null;

/** Called with the bearer token of any request the backend answers with 401. */
export function setUnauthorizedHandler(handler: (token: string) => void) {
  onUnauthorized = handler;
}

function bearerToken(headers: HeadersInit | undefined): string | null {
  if (!headers) return null;
  const value = new Headers(headers).get("authorization");
  return value?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
}

interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
}

export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  // 30 s: on a rate-limited public RPC (Alchemy's free tier) reads that fan out over every claim take
  // well over 10 s, and a request cut off early is retried by the next refresh and never finishes.
  const { timeoutMs = 30_000, headers, ...requestOptions } = options;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(path, {
      ...requestOptions,
      headers: {
        Accept: "application/json",
        ...headers,
      },
      signal: options.signal ?? controller.signal,
    });

    const body = (await response.json().catch(() => null)) as { error?: string } | T | null;
    if (!response.ok) {
      const message = body && typeof body === "object" && "error" in body && body.error
        ? body.error
        : `Request failed with status ${response.status}.`;
      const token = response.status === 401 ? bearerToken(headers) : null;
      if (token) onUnauthorized?.(token);
      throw new ApiError(message, response.status);
    }
    if (body === null) throw new ApiError("The backend returned an empty response.", response.status);
    return body as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ApiError("The backend request timed out.", 0);
    }
    throw new ApiError("Could not reach the TrustPool backend. Start it with npm run dev:backend.", 0);
  } finally {
    window.clearTimeout(timer);
  }
}
