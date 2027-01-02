import { prefixStorage, type Storage } from 'unstorage'

interface RateLimitBucket {
  count: number
  resetAt: number
}

export interface RateLimitResult {
  allowed: boolean
  limit: number
  remaining: number
  resetAt: number
  retryAfterSeconds: number
}

const RATE_LIMIT_NAMESPACE = 'rate-limit:graphql'

export class GraphqlRateLimiter {
  private storage: Storage<RateLimitBucket>

  constructor(redisClient: Storage) {
    this.storage = prefixStorage<RateLimitBucket>(
      redisClient as Storage<RateLimitBucket>,
      RATE_LIMIT_NAMESPACE,
    )
  }

  async consume(
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): Promise<RateLimitResult> {
    const existing = await this.storage.getItem(key)
    const isWindowActive = existing !== null && existing.resetAt > now

    const bucket: RateLimitBucket = isWindowActive
      ? { count: existing.count + 1, resetAt: existing.resetAt }
      : { count: 1, resetAt: now + windowMs }

    const ttlSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
    await this.storage.setItem(key, bucket, { ttl: ttlSeconds })

    const remaining = Math.max(0, limit - bucket.count)
    const allowed = bucket.count <= limit

    return {
      allowed,
      limit,
      remaining,
      resetAt: bucket.resetAt,
      retryAfterSeconds: allowed ? 0 : ttlSeconds,
    }
  }
}
