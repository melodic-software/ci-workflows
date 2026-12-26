import {
  FEEDBACK_LIMITS,
  type FeedbackRateLimitDecision,
  type FeedbackRateLimiter,
  type KvNamespacePort,
} from "./feedback-contract.ts";

export interface RateLimiterConfig {
  readonly maxRequests?: number | undefined;
  readonly windowMs?: number | undefined;
}

export function createMemoryRateLimiter(config: RateLimiterConfig = {}): FeedbackRateLimiter {
  const maxRequests = Math.max(1, config.maxRequests ?? FEEDBACK_LIMITS.defaultRateLimitPerWindow);
  const windowMs = Math.max(1_000, config.windowMs ?? FEEDBACK_LIMITS.defaultRateLimitWindowMs);
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  return {
    async checkAndConsume(identityKey: string, nowMs: number): Promise<FeedbackRateLimitDecision> {
      const existing = buckets.get(identityKey);
      if (!existing || nowMs >= existing.resetAtMs) {
        const resetAtMs = nowMs + windowMs;
        buckets.set(identityKey, { count: 1, resetAtMs });
        return {
          allowed: true,
          remaining: maxRequests - 1,
          resetAtMs,
          retryAfterSeconds: 0,
        };
      }
      if (existing.count >= maxRequests) {
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: existing.resetAtMs,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
        };
      }
      existing.count += 1;
      return {
        allowed: true,
        remaining: maxRequests - existing.count,
        resetAtMs: existing.resetAtMs,
        retryAfterSeconds: 0,
      };
    },
  };
}

const DEFAULT_QUEUE_TIMEOUT_MS = 2_000;

export interface KvRateLimiterConfig extends RateLimiterConfig {
  readonly kv: KvNamespacePort;
  readonly keyPrefix?: string | undefined;
  readonly queueTimeoutMs?: number | undefined;
}

function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    promise.then(done, done);
  });
}

export function createKvRateLimiter(config: KvRateLimiterConfig): FeedbackRateLimiter {
  const maxRequests = Math.max(1, config.maxRequests ?? FEEDBACK_LIMITS.defaultRateLimitPerWindow);
  const windowMs = Math.max(1_000, config.windowMs ?? FEEDBACK_LIMITS.defaultRateLimitWindowMs);
  const queueTimeoutMs = Math.max(10, config.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS);
  const prefix = (config.keyPrefix ?? "feedback-rl").trim() || "feedback-rl";
  const inFlight = new Map<string, Promise<unknown>>();

  const consumeSerialized = async (
    identityKey: string,
    nowMs: number,
  ): Promise<FeedbackRateLimitDecision> => {
    const bucketId = Math.floor(nowMs / windowMs);
    const resetAtMs = (bucketId + 1) * windowMs;
    const key = `${prefix}:${bucketId}:${identityKey}`;
    const raw = await config.kv.get(key);
    const current = raw ? Number.parseInt(raw, 10) : 0;
    const count = Number.isFinite(current) && current > 0 ? current : 0;
    if (count >= maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      };
    }
    const next = count + 1;
    const ttlSeconds = Math.max(60, Math.ceil(windowMs / 1000) + 60);
    await config.kv.put(key, String(next), { expirationTtl: ttlSeconds });
    return {
      allowed: true,
      remaining: maxRequests - next,
      resetAtMs,
      retryAfterSeconds: 0,
    };
  };

  return {
    checkAndConsume(identityKey: string, nowMs: number): Promise<FeedbackRateLimitDecision> {
      const prior = inFlight.get(identityKey);
      const ready =
        prior === undefined ? Promise.resolve() : waitWithTimeout(prior, queueTimeoutMs);
      const nextRun = ready.then(() => consumeSerialized(identityKey, nowMs));
      const release = () => {
        if (inFlight.get(identityKey) === cleanup) {
          inFlight.delete(identityKey);
        }
      };
      const cleanup = nextRun.then(release, release);
      inFlight.set(identityKey, cleanup);
      return nextRun;
    },
  };
}

export function createCompositeRateLimiter(
  limiters: readonly FeedbackRateLimiter[],
): FeedbackRateLimiter {
  return {
    async checkAndConsume(identityKey: string, nowMs: number): Promise<FeedbackRateLimitDecision> {
      let lastAllowed: FeedbackRateLimitDecision = {
        allowed: true,
        remaining: Number.MAX_SAFE_INTEGER,
        resetAtMs: nowMs,
        retryAfterSeconds: 0,
      };
      for (const limiter of limiters) {
        const decision = await limiter.checkAndConsume(identityKey, nowMs);
        if (!decision.allowed) return decision;
        if (decision.remaining < lastAllowed.remaining) {
          lastAllowed = decision;
        }
      }
      return lastAllowed;
    },
  };
}
