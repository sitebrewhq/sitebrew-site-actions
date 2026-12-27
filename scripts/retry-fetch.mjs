/**
 * Wrap a `fetch`-like function so transient storage failures are retried:
 * HTTP 429, HTTP 5xx and thrown network errors. Other responses (including
 * 4xx) are returned at once. Bounded: `attempts` tries, exponential backoff
 * with jitter from `baseDelayMs`, each wait capped at `maxDelayMs`; a
 * `Retry-After` header (seconds or HTTP date) is honoured, also capped.
 */
export function retryingFetch(fetchImpl, {
  attempts = 5,
  baseDelayMs = 1000,
  maxDelayMs = 20000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  now = Date.now,
  log = () => {},
} = {}) {
  return async function retrying(url, options = {}) {
    const label = `${options.method ?? "GET"} ${url}`;
    for (let attempt = 1; ; attempt++) {
      let response, error;
      try {
        response = await fetchImpl(url, options);
      } catch (cause) {
        error = cause;
      }
      const transient = error !== undefined || response.status === 429 || response.status >= 500;
      if (!transient) return response;
      const outcome = error ? `network error: ${error?.message ?? error}` : `status ${response.status}`;
      if (attempt >= attempts) {
        log(`giving up on ${label}: ${outcome} after ${attempt} attempts`);
        if (error) throw new Error(`${label} failed after ${attempt} attempts: ${outcome}`, { cause: error });
        return response;
      }
      let delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1) * (0.5 + random() / 2));
      const retryAfter = response?.headers?.get?.("retry-after");
      if (retryAfter != null && retryAfter !== "") {
        const seconds = /^\d+(\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : (Date.parse(retryAfter) - now()) / 1000;
        if (Number.isFinite(seconds) && seconds > 0) delay = Math.max(delay, Math.min(maxDelayMs, seconds * 1000));
      }
      log(`retrying ${label}: ${outcome} (attempt ${attempt}/${attempts}), waiting ${Math.round(delay)} ms`);
      // Drain the failed body so the connection can be reused.
      try { await response?.arrayBuffer?.(); } catch {}
      await sleep(delay);
    }
  };
}
