export const httpTuning = { maxAttempts: 4, baseBackoffMs: 1_000, defaultMinGapMs: 120 };

export interface HttpOpts {
  timeoutMs?: number;
  /** Minimum spacing between calls to the same host; public APIs here rate-limit bursts. */
  minGapMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Per host: when the next call may start. Calls queue behind each other. */
const nextSlot = new Map<string, number>();

async function throttle(host: string, minGapMs: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + minGapMs);
  if (at > now) await sleep(at - now);
}

/**
 * GET JSON with a timeout, per-host spacing, and retries on 429 and 5xx (honouring Retry-After).
 * Errors name the host and path only, never the query string, which may carry an API key.
 */
export async function getJson(url: string, fetchFn: typeof fetch = fetch, opts: HttpOpts = {}): Promise<unknown> {
  const { timeoutMs = 10_000, minGapMs = httpTuning.defaultMinGapMs, sleep = realSleep } = opts;
  const u = new URL(url);
  const where = `${u.origin}${u.pathname}`;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= httpTuning.maxAttempts; attempt++) {
    await throttle(u.host, minGapMs, sleep);
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (res.ok) return res.json();
    lastStatus = res.status;
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === httpTuning.maxAttempts) break;
    const retryAfter = Number(res.headers.get("retry-after"));
    const backoff = httpTuning.baseBackoffMs * 2 ** (attempt - 1);
    await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.max(retryAfter * 1000, backoff) : backoff);
  }
  throw new Error(`GET ${where} failed: HTTP ${lastStatus}`);
}
