import { fetch, setup } from '@nuxt/test-utils'
import { gql as gqlNotVerified } from 'graphql-tag'
import { describe, expect, it } from 'vitest'
import { api } from '~/test/api-e2e/graphqlClient'

await setup({ host: process.env.TEST_URL })

describe('invalid query', () => {
  it('returns an error', async () => {
    const { errors, rawResponse } = await api().query({
      query: gqlNotVerified`
          query WrongQueryE2E($id: String) {
            user(id: $id) {
              id
              # eslint-disable-next-line @graphql-eslint/fields-on-correct-type
              name
            }
          }
        `,
      variables: { id: '' },
    })

    expect(rawResponse.status).toBe(400)
    expect(rawResponse.headers.get('content-type')).toContain(
      'application/json',
    )
    expect(errors?.map((error) => error.message)).toMatchInlineSnapshot(`
      [
        "Cannot query field "name" on type "User".",
        "Variable "$id" of type "String" used in position expecting type "ID!".",
      ]
    `)
  })
})

describe('request without query', () => {
  it('returns an error', async () => {
    const response = await fetch('/api', {
      headers: { 'Apollo-Require-Preflight': 'True' },
    })

    expect(await response.text()).toContain(
      'GraphQL operations must contain a non-empty `query`',
    )
    expect(response.status).toBe(400)
  })
})

describe('preflight', () => {
  it('works', async () => {
    const response = await fetch('/api', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://studio.apollographql.com',
        'Access-Control-Request-Method': 'POST',
      },
    })
    expect(response.body).toBeNull()
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-methods')).toBe(
      'GET,POST,OPTIONS',
    )
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://studio.apollographql.com',
    )
    expect(response.headers.get('access-control-allow-headers')).toBe(
      'Content-Type',
    )
  })

  it('works on route with slash', async () => {
    const response = await fetch('/api/', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://studio.apollographql.com',
        'Access-Control-Request-Method': 'POST',
      },
    })

    expect(response.body).toBeNull()
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-methods')).toBe(
      'GET,POST,OPTIONS',
    )
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://studio.apollographql.com',
    )
    expect(response.headers.get('access-control-allow-headers')).toBe(
      'Content-Type',
    )
  })
})

describe('resource limits', () => {
  it('includes rate-limit headers on responses', async () => {
    const response = await fetch('/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: '{ __typename }',
      }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('x-ratelimit-limit')).toBeTruthy()
    expect(response.headers.get('x-ratelimit-remaining')).toBeTruthy()
    expect(response.headers.get('x-ratelimit-reset')).toBeTruthy()
  })

  it('rejects queries exceeding maximum depth', async () => {
    const { errors, rawResponse } = await api().query({
      query: gqlNotVerified`
        query TooDeepE2E {
          me {
            groups {
              children {
                children {
                  children {
                    children {
                      children {
                        children {
                          children {
                            children {
                              children {
                                id
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      `,
    })

    expect(rawResponse.status).toBe(400)
    expect(errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED')
    expect(errors?.[0]?.message).toContain('exceeds maximum allowed depth')
  })

  it('rejects requests exceeding the maximum body size', async () => {
    const oversizedQuery = `{ __typename # ${'a'.repeat(110 * 1024)} }`
    const response = await fetch('/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: oversizedQuery }),
    })

    expect(response.status).toBe(413)
    const json = (await response.json()) as {
      errors?: { extensions?: { code?: string } }[]
    }
    expect(json.errors?.[0]?.extensions?.code).toBe('PAYLOAD_TOO_LARGE')
  })
})
