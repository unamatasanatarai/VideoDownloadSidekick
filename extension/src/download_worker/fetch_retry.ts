export interface FetchRetryOptions {
  maxAttempts?: number;
  initialRetryDelayMs?: number;
  perAttemptTimeoutMs?: number;
  signal?: AbortSignal;
  isRangeResume?: boolean;
  carryGetParamsFrom?: string;
  onSourceRefresh?: (expiredUrl: string) => Promise<string | undefined>;
  onRetry?: (attempt: number, delayMs: number) => void;
  fetchFn?: typeof fetch;
}

export class FetchError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code: "http_404" | "source_expired" | "network" | "eof_416" | "aborted" = "network"
  ) {
    super(message);
  }
}

export function applyCarryGetParams(targetUrl: string, manifestUrl?: string): string {
  if (!manifestUrl) return targetUrl;
  try {
    const manifest = new URL(manifestUrl);
    if (!manifest.search) return targetUrl;
    const target = new URL(targetUrl);
    for (const [k, v] of manifest.searchParams.entries()) {
      if (!target.searchParams.has(k)) {
        target.searchParams.set(k, v);
      }
    }
    return target.toString();
  } catch {
    return targetUrl;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FetchError("Aborted", undefined, "aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FetchError("Aborted", undefined, "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  rawUrl: string,
  init: RequestInit = {},
  opts: FetchRetryOptions = {}
): Promise<Response> {
  const maxAttempts = opts.maxAttempts ?? 6;
  const initialDelay = opts.initialRetryDelayMs ?? 500;
  const timeoutMs = opts.perAttemptTimeoutMs ?? 30000;
  const doFetch = opts.fetchFn ?? fetch;

  let currentUrl = applyCarryGetParams(rawUrl, opts.carryGetParamsFrom);
  let refreshedOnce = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      throw new FetchError("Aborted", undefined, "aborted");
    }

    const attemptCtrl = new AbortController();
    const timer = setTimeout(() => attemptCtrl.abort(), timeoutMs);
    const combinedSignal = opts.signal
      ? AbortSignal.any([opts.signal, attemptCtrl.signal])
      : attemptCtrl.signal;

    try {
      const resp = await doFetch(currentUrl, {
        ...init,
        credentials: init.credentials ?? "include",
        signal: combinedSignal
      });
      clearTimeout(timer);

      if (resp.ok || resp.status === 206) {
        return resp;
      }

      if (resp.status === 404) {
        throw new FetchError(`HTTP 404 for ${currentUrl}`, 404, "http_404");
      }

      if (resp.status === 416) {
        if (opts.isRangeResume) {
          throw new FetchError("Range EOF (416)", 416, "eof_416");
        }
        throw new FetchError(`HTTP 416 for ${currentUrl}`, 416, "network");
      }

      if ((resp.status === 403 || resp.status === 410) && !refreshedOnce && opts.onSourceRefresh) {
        refreshedOnce = true;
        const fresh = await opts.onSourceRefresh(currentUrl);
        if (fresh) {
          currentUrl = applyCarryGetParams(fresh, opts.carryGetParamsFrom);
          continue;
        }
        throw new FetchError(`Source expired (${resp.status})`, resp.status, "source_expired");
      }

      if (resp.status === 403 || resp.status === 410) {
        throw new FetchError(`Source expired (${resp.status})`, resp.status, "source_expired");
      }

      // Retryable: 429 or 5xx
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt === maxAttempts - 1) {
          throw new FetchError(`HTTP ${resp.status}`, resp.status, "network");
        }
        const retryAfterRaw = resp.headers.get("Retry-After");
        let delayMs = Math.pow(2, attempt) * initialDelay + Math.random() * 250;
        if (retryAfterRaw) {
          const secs = Number(retryAfterRaw);
          if (Number.isFinite(secs) && secs >= 0) {
            delayMs = secs * 1000;
          }
        }
        opts.onRetry?.(attempt + 1, delayMs);
        await sleep(delayMs, opts.signal);
        continue;
      }

      throw new FetchError(`HTTP ${resp.status}`, resp.status, "network");
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof FetchError) {
        if (
          err.code === "http_404" ||
          err.code === "source_expired" ||
          err.code === "eof_416" ||
          err.code === "aborted"
        ) {
          throw err;
        }
      }
      if (opts.signal?.aborted) {
        throw new FetchError("Aborted", undefined, "aborted");
      }
      if (attempt === maxAttempts - 1) {
        throw err instanceof Error ? err : new FetchError(String(err), undefined, "network");
      }
      const delayMs = Math.pow(2, attempt) * initialDelay + Math.random() * 250;
      opts.onRetry?.(attempt + 1, delayMs);
      await sleep(delayMs, opts.signal);
    }
  }

  throw new FetchError("Max retry attempts reached", undefined, "network");
}

export const BODY_STALL_TIMEOUT_MS = 30_000;

/**
 * Reads a whole response body, failing with a retryable "network" FetchError when no bytes arrive
 * for stallMs. fetch()'s own timeout ends once headers arrive, so without this a server that
 * stops sending mid-body hangs the download forever.
 */
export async function readBodyWithStallGuard(
  resp: Response,
  stallMs = BODY_STALL_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const reader = resp.body?.getReader();
  if (!reader) return new Uint8Array(await resp.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new FetchError("Aborted", undefined, "aborted");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stall = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FetchError("Download stalled", undefined, "network")), stallMs);
      });
      let res: ReadableStreamReadResult<Uint8Array>;
      try {
        res = await Promise.race([reader.read(), stall]);
      } finally {
        clearTimeout(timer);
      }
      if (res.done) break;
      if (res.value && res.value.byteLength > 0) {
        chunks.push(res.value);
        total += res.value.byteLength;
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** fetchWithRetry plus a stall-guarded body read; a stalled body is fetched again from scratch. */
export async function fetchBodyWithRetry(
  rawUrl: string,
  init: RequestInit = {},
  opts: FetchRetryOptions = {},
  bodyAttempts = 4,
  stallMs = BODY_STALL_TIMEOUT_MS
): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    const resp = await fetchWithRetry(rawUrl, init, opts);
    try {
      return await readBodyWithStallGuard(resp, stallMs, opts.signal);
    } catch (err) {
      const retryable = err instanceof FetchError ? err.code === "network" : !opts.signal?.aborted;
      if (!retryable || attempt >= bodyAttempts) throw err;
      opts.onRetry?.(attempt, 0);
    }
  }
}
