import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginLandingPageLocalDefault } from '@apollo/server/plugin/landingPage/default'
import { InMemoryLRUCache } from '@apollo/utils.keyvaluecache'
import { startServerAndCreateH3Handler } from '@as-integrations/h3'
import {
  getHeader,
  getRequestIP,
  handleCors,
  readRawBody,
  setResponseHeader,
  setResponseStatus,
  type H3Event,
} from 'h3'
import http from 'http'
import 'json-bigint-patch' // Needed for bigint support in JSON
import type { GraphqlLimitsConfig } from '~/config'
import { buildContext, type Context } from '../context'
import {
  GraphqlRateLimiter,
  type RateLimitResult,
} from '../graphql/rateLimiter'
import {
  createComplexityLimitPlugin,
  createDepthLimitRule,
} from '../graphql/validationRules'
import { loadSchemaWithResolvers } from '../schema'
import { resolve } from '../tsyringe'

// Workaround for issue with Azure deploy: https://github.com/unjs/nitro/issues/351
// Original code taken from https://github.com/nodejs/node/blob/main/lib/_http_outgoing.js
http.OutgoingMessage.prototype.setHeader = function setHeader(name, value) {
  // @ts-expect-error: Is workaround anyway
  if (this._header) {
    // CHANGED: Don't throw an error in this case, as workaround for https://github.com/unjs/h3/issues/21
    // throw new Error('Cannot set headers after they are sent to the client')
  }
  // CHANGED: No idea where to find these methods
  // validateHeaderName(name)
  // validateHeaderValue(name, value)

  // CHANGED: Extra logic to find kOutHeaders symbol in `this`
  const kOutHeaders = Object.getOwnPropertySymbols(this).find(
    (sym) => sym.toString() === 'Symbol(kOutHeaders)',
  )

  // @ts-expect-error: Is workaround anyway
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  let headers = this[kOutHeaders]
  // CHANGED: === to == to cover undefined case
  if (headers == null) {
    // @ts-expect-error: Is workaround anyway
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    this[kOutHeaders] = headers = Object.create(null)
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  headers[name.toLowerCase()] = [name, value]
  return this
}

// Workaround for issue with Azure deploy: https://github.com/unjs/nitro/issues/351
// Original code taken from https://github.com/nodejs/node/blob/main/lib/internal/streams/readable.js
http.IncomingMessage.Readable.prototype.unpipe = function (dest) {
  // CHANGED: Add fallback if not existing
  // @ts-expect-error: is workaround anyway
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  const state = (this._readableState as any) ?? { pipes: [] }
  const unpipeInfo = { hasUnpiped: false }

  // If we're not piping anywhere, then do nothing.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  if (state.pipes.length === 0) return this

  if (!dest) {
    // remove all.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const dests = state.pipes as any[]
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    state.pipes = []
    this.pause()

    // eslint-disable-next-line @typescript-eslint/prefer-for-of
    for (let i = 0; i < dests.length; i++)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
      dests[i].emit('unpipe', this, { hasUnpiped: false })
    return this
  }

  // Try to find the right one.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
  const index = state.pipes.indexOf(dest)
  if (index === -1) return this

  // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
  state.pipes.splice(index, 1)
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  if (state.pipes.length === 0) this.pause()

  dest.emit('unpipe', this, unpipeInfo)

  return this
}

async function resolveRateLimitIdentity(
  event: H3Event,
  config: GraphqlLimitsConfig['rateLimit'],
): Promise<{ key: string; limit: number }> {
  try {
    const session = await getUserSession(event)
    if (session?.user?.id) {
      return {
        key: `user:${session.user.id}`,
        limit: config.maxRequestsAuthenticated,
      }
    }
  } catch {
    // Fall back to IP-based limiting if session lookup fails
  }

  const clientIp =
    getRequestIP(event, { xForwardedFor: config.trustProxy }) ?? 'unknown'
  return {
    key: `ip:${clientIp}`,
    limit: config.maxRequestsAnonymous,
  }
}

function applyRateLimitHeaders(event: H3Event, result: RateLimitResult): void {
  setResponseHeader(event, 'X-RateLimit-Limit', String(result.limit))
  setResponseHeader(event, 'X-RateLimit-Remaining', String(result.remaining))
  setResponseHeader(
    event,
    'X-RateLimit-Reset',
    String(Math.ceil(result.resetAt / 1000)),
  )
  if (!result.allowed) {
    setResponseHeader(event, 'Retry-After', result.retryAfterSeconds)
  }
}

class ExecutionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`GraphQL execution timed out after ${timeoutMs}ms`)
  }
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (timeoutMs <= 0) {
    return await promise
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ExecutionTimeoutError(timeoutMs)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

async function exceedsBodyLimit(
  event: H3Event,
  maxBodyBytes: number,
): Promise<boolean> {
  if (maxBodyBytes <= 0) {
    return false
  }
  const contentLengthHeader = getHeader(event, 'content-length')
  if (contentLengthHeader !== undefined) {
    const contentLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      return true
    }
  }
  if (event.method === 'POST' && contentLengthHeader === undefined) {
    const rawBody = await readRawBody(event, false)
    if (rawBody && rawBody.byteLength > maxBodyBytes) {
      return true
    }
  }
  return false
}

export default defineLazyEventHandler(async () => {
  const config = resolve('Config')
  const redisClient = resolve('RedisClient')
  const graphqlConfig = config.graphql
  const rateLimiter = new GraphqlRateLimiter(redisClient)

  const server = new ApolloServer<Context>({
    schema: await loadSchemaWithResolvers(),
    introspection: true,
    validationRules: [createDepthLimitRule(graphqlConfig.maxQueryDepth)],
    plugins: [
      // Enable Apollo Studio in development, and also in production (at least for now)
      ApolloServerPluginLandingPageLocalDefault({ footer: false }),
      createComplexityLimitPlugin({
        maxComplexity: graphqlConfig.maxQueryComplexity,
        defaultPageSize: graphqlConfig.defaultPageSize,
        maxPageSize: graphqlConfig.maxPageSize,
      }),
      // TODO: Gracefully shutdown HTTP server when Apollo server terminates
      // ApolloServerPluginDrainHttpServer({ httpServer }),
    ],
    // Only reply to requests with a Content-Type header to prevent CSRF and XS-Search attacks
    // https://www.apollographql.com/docs/apollo-server/security/cors/#preventing-cross-site-request-forgery-csrf
    csrfPrevention: true,
    cache: new InMemoryLRUCache(),
    includeStacktraceInErrorResponses: true,
  })
  const serverHandler = startServerAndCreateH3Handler(server, {
    context: buildContext,
  })
  const corsMiddleware = defineRequestMiddleware((event) => {
    handleCors(event, {
      methods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
      // Allow requests from Apollo Studio: https://www.apollographql.com/docs/studio/explorer/connecting-authenticating/
      origin: ['https://studio.apollographql.com'],
      credentials: true,
    })
  })

  return eventHandler({
    onRequest: corsMiddleware,
    handler: async (event) => {
      if (event.method === 'OPTIONS') {
        return await serverHandler(event)
      }

      if (await exceedsBodyLimit(event, graphqlConfig.maxBodyBytes)) {
        setResponseStatus(event, 413, 'Payload Too Large')
        return {
          errors: [
            {
              message: 'Request body exceeds maximum allowed size.',
              extensions: { code: 'PAYLOAD_TOO_LARGE' },
            },
          ],
        }
      }

      if (graphqlConfig.rateLimit.enabled) {
        const identity = await resolveRateLimitIdentity(
          event,
          graphqlConfig.rateLimit,
        )
        const rateLimitResult = await rateLimiter.consume(
          identity.key,
          identity.limit,
          graphqlConfig.rateLimit.windowMs,
        )
        applyRateLimitHeaders(event, rateLimitResult)
        if (!rateLimitResult.allowed) {
          setResponseStatus(event, 429, 'Too Many Requests')
          return {
            errors: [
              {
                message: 'Rate limit exceeded. Please try again later.',
                extensions: { code: 'RATE_LIMIT_EXCEEDED' },
              },
            ],
          }
        }
      }

      try {
        return await runWithTimeout(
          serverHandler(event),
          graphqlConfig.executionTimeoutMs,
        )
      } catch (error) {
        if (error instanceof ExecutionTimeoutError) {
          setResponseStatus(event, 504, 'Gateway Timeout')
          return {
            errors: [
              {
                message: 'GraphQL execution timed out.',
                extensions: { code: 'EXECUTION_TIMEOUT' },
              },
            ],
          }
        }
        throw error
      }
    },
  })
})
