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
const DEFAULT_KV_MIN_WRITE_INTERVAL_MS = 1_000;
const MAX_LOCAL_BUCKETS = 256;

export interface KvRateLimiterConfig extends RateLimiterConfig {
  readonly kv: KvNamespacePort;
  readonly keyPrefix?: string | undefined;
  readonly queueTimeoutMs?: number | undefined;
  readonly minWriteIntervalMs?: number | undefined;
}

interface LocalKvBucket {
  readonly count: number;
  readonly lastWriteAtMs: number;
  readonly resetAtMs: number;
}

function isKvWriteLimitError(error: unknown): boolean {
  if (error && typeof error === "object" && "status" in error && error.status === 429) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b429\b|too many requests|write limit/iu.test(message);
}

function pruneExpiredBuckets(buckets: Map<string, LocalKvBucket>, nowMs: number): void {
  if (buckets.size <= MAX_LOCAL_BUCKETS) return;
  for (const [k, entry] of buckets) {
    if (nowMs >= entry.resetAtMs) buckets.delete(k);
  }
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
  const minWriteIntervalMs = Math.max(
    0,
    config.minWriteIntervalMs ?? DEFAULT_KV_MIN_WRITE_INTERVAL_MS,
  );
  const prefix = (config.keyPrefix ?? "feedback-rl").trim() || "feedback-rl";
  const inFlight = new Map<string, Promise<unknown>>();
  const localBuckets = new Map<string, LocalKvBucket>();

  const persistKvCount = async (
    key: string,
    next: number,
    ttlSeconds: number,
    nowMs: number,
    resetAtMs: number,
  ): Promise<void> => {
    try {
      await config.kv.put(key, String(next), { expirationTtl: ttlSeconds });
    } catch (error) {
      if (!isKvWriteLimitError(error)) throw error;
    }
    localBuckets.set(key, { count: next, lastWriteAtMs: nowMs, resetAtMs });
  };

  const consumeSerialized = async (
    identityKey: string,
    nowMs: number,
  ): Promise<FeedbackRateLimitDecision> => {
    pruneExpiredBuckets(localBuckets, nowMs);
    const bucketId = Math.floor(nowMs / windowMs);
    const resetAtMs = (bucketId + 1) * windowMs;
    const key = `${prefix}:${bucketId}:${identityKey}`;
    const raw = await config.kv.get(key);
    const parsedKv = raw ? Number.parseInt(raw, 10) : 0;
    const kvCount = Number.isFinite(parsedKv) && parsedKv > 0 ? parsedKv : 0;
    const existing = localBuckets.get(key);
    const localCount = existing && existing.resetAtMs === resetAtMs ? existing.count : 0;
    const count = Math.max(kvCount, localCount);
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
    const withinWriteWindow =
      existing !== undefined &&
      existing.resetAtMs === resetAtMs &&
      minWriteIntervalMs > 0 &&
      nowMs - existing.lastWriteAtMs < minWriteIntervalMs;
    if (withinWriteWindow) {
      localBuckets.set(key, { count: next, lastWriteAtMs: existing.lastWriteAtMs, resetAtMs });
    } else {
      await persistKvCount(key, next, ttlSeconds, nowMs, resetAtMs);
    }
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
