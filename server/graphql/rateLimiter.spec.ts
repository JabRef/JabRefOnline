import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { describe, expect, it } from 'vitest'
import { GraphqlRateLimiter } from './rateLimiter'

describe('GraphqlRateLimiter', () => {
  it('allows requests up to the limit and blocks excess requests', async () => {
    const storage = createStorage({ driver: memoryDriver() })
    const limiter = new GraphqlRateLimiter(storage)
    const now = 1_000_000

    const first = await limiter.consume('ip:127.0.0.1', 2, 60_000, now)
    expect(first.allowed).toBe(true)
    expect(first.remaining).toBe(1)

    const second = await limiter.consume('ip:127.0.0.1', 2, 60_000, now + 1000)
    expect(second.allowed).toBe(true)
    expect(second.remaining).toBe(0)

    const third = await limiter.consume('ip:127.0.0.1', 2, 60_000, now + 2000)
    expect(third.allowed).toBe(false)
    expect(third.remaining).toBe(0)
    expect(third.retryAfterSeconds).toBeGreaterThan(0)
  })

  it('resets the counter once the window expires', async () => {
    const storage = createStorage({ driver: memoryDriver() })
    const limiter = new GraphqlRateLimiter(storage)
    const now = 1_000_000

    await limiter.consume('user:u1', 1, 60_000, now)
    const blocked = await limiter.consume('user:u1', 1, 60_000, now + 5000)
    expect(blocked.allowed).toBe(false)

    const reset = await limiter.consume('user:u1', 1, 60_000, now + 60_001)
    expect(reset.allowed).toBe(true)
    expect(reset.remaining).toBe(0)
  })
})
