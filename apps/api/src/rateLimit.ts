/* apps/api/src/rateLimit.ts */

// Small in-memory fixed-window limiter used per tRPC procedure call.
// The HTTP-level limiter (@fastify/rate-limit) counts requests, but one batched
// tRPC request can carry several calls, so auth procedures are limited here too.
// In-memory is fine for a single API container; move to Redis if you scale out.

type Window = { count: number; resetAt: number };

export function createLimiter(max: number, windowMs: number) {
  const windows = new Map<string, Window>();

  // Drop expired entries so the map can't grow without bound.
  setInterval(() => {
    const now = Date.now();
    for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
  }, windowMs).unref();

  return function hit(key: string): { ok: boolean; retryAfterSec: number } {
    const now = Date.now();
    let w = windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + windowMs };
      windows.set(key, w);
    }
    w.count++;
    return { ok: w.count <= max, retryAfterSec: Math.ceil((w.resetAt - now) / 1000) };
  };
}
