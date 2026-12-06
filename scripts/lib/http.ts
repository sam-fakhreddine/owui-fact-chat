// Small fetch helpers: every call has a timeout, and safe calls retry a few times with backoff.
// Keys only ever go into request headers; error messages name the host and status, never a key.

export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

export interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  /** Retry on connection errors, timeouts and 429/502/503/504. Only for calls that are safe to repeat. */
  retry: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One HTTP call; returns the Response when the status is 2xx, throws HttpError otherwise. */
export async function request(url: string, options: RequestOptions): Promise<Response> {
  const method = options.method ?? "GET";
  const attempts = options.retry ? MAX_ATTEMPTS : 1;
  const host = new URL(url).host;
  let failure = "";
  let failureStatus = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(Math.min(1000 * 2 ** (attempt - 2), 4000));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { "content-type": "application/json", ...options.headers },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      failure = timedOut ? `${method} ${url}: no answer within ${options.timeoutMs / 1000} s` : `${method} ${url}: cannot connect to ${host}`;
      failureStatus = 0;
      continue;
    }
    if (res.ok) return res;
    const detail = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
    failure = `${method} ${url}: HTTP ${res.status}${detail ? ` (${detail})` : ""}`;
    failureStatus = res.status;
    if (!RETRY_STATUS.has(res.status)) break;
  }
  throw new HttpError(failure, failureStatus);
}

export async function requestJson(url: string, options: RequestOptions): Promise<any> {
  const res = await request(url, options);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(`${options.method ?? "GET"} ${url}: the answer is not JSON`, res.status);
  }
}
