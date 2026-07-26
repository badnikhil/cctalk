import type { SafetyConfig } from '../config/schema.js';
import type { RateLimitPolicy, Store } from '../store/Store.js';

/**
 * The global daily cap.
 *
 * Per-contact rate limits bound one conversation; this bounds the **account**.
 * It is the last line of defence against the volume pattern that gets a number
 * banned (ADR-006), so it is a hard stop, not a soft warning.
 *
 * It reuses the store's rate-limit primitive with the reserved key `'global'` —
 * one mechanism, one set of durability guarantees.
 */
export const GLOBAL_RATE_KEY = 'global';

/** Day-only policy: the cap has no per-minute dimension. */
export function globalCapPolicy(safety: SafetyConfig): RateLimitPolicy {
  return { perMinute: Number.POSITIVE_INFINITY, perDay: safety.globalDailyCap };
}

export function checkGlobalCap(store: Store, safety: SafetyConfig) {
  return store.checkRateLimit(GLOBAL_RATE_KEY, globalCapPolicy(safety));
}

export function consumeGlobalCap(store: Store, safety: SafetyConfig) {
  return store.consumeRateLimit(GLOBAL_RATE_KEY, globalCapPolicy(safety));
}
