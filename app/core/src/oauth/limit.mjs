// Small in-memory buckets for the OAuth endpoints (design §6). One process,
// one map: the same shape as the login limiter, but keyed per endpoint so a
// noisy /token caller does not close /register for everyone.
//
// A bucket is a fixed window: the first hit starts it, the (max+1)th hit inside
// the window is refused with the seconds left. Entries are dropped when the
// window expires; a Map of IPs cannot grow without bound.

export function createRateLimiter({ max, windowMs, now = Date.now } = {}) {
  const limit = Number(max);
  const window = Number(windowMs);
  if (!Number.isFinite(limit) || limit < 1) throw new TypeError("max must be a positive number");
  if (!Number.isFinite(window) || window < 1) throw new TypeError("windowMs must be a positive number");
  const hits = new Map();

  function prune(at) {
    for (const [key, entry] of hits) {
      if (entry.resetAt <= at) hits.delete(key);
    }
  }

  return {
    take(key) {
      const at = now();
      // Pruning on every take keeps a long-lived process from remembering every
      // address that ever called once.
      if (hits.size > 256) prune(at);
      const current = hits.get(key);
      if (!current || current.resetAt <= at) {
        hits.set(key, { count: 1, resetAt: at + window });
        return { limited: false, remaining: limit - 1, retryAfterMs: 0 };
      }
      if (current.count >= limit) {
        return { limited: true, remaining: 0, retryAfterMs: current.resetAt - at };
      }
      current.count += 1;
      return { limited: false, remaining: limit - current.count, retryAfterMs: 0 };
    },
    reset(key) {
      hits.delete(key);
    },
    get size() {
      return hits.size;
    },
  };
}

// The three published limits. /authorize is a browser page and also gets a
// bucket so a script cannot fill the consent path; the other two are strictly
// server-to-server.
export function createOAuthLimiters({ now = Date.now } = {}) {
  return {
    register: createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000, now }),
    token: createRateLimiter({ max: 60, windowMs: 60 * 1000, now }),
    authorize: createRateLimiter({ max: 30, windowMs: 60 * 1000, now }),
  };
}
