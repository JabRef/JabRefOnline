import { buildSchema, getOperationAST, parse, validate } from 'graphql'
import { describe, expect, it } from 'vitest'
import {
  calculateOperationComplexity,
  createDepthLimitRule,
} from './validationRules'

const testSchema = buildSchema(`
  type Query {
    user(id: ID!): User
  }

  type User {
    id: ID!
    email: String!
    groups: [Group!]!
    documents(first: Int): UserDocumentsConnection!
  }

  type Group {
    id: ID!
    name: String!
    children: [Group!]!
  }

  type UserDocumentsConnection {
    edges: [UserDocumentsEdge!]!
  }

  type UserDocumentsEdge {
    node: Document
  }

  type Document {
    id: ID!
    title: String
  }
`)

describe('createDepthLimitRule', () => {
  it('allows queries within the maximum depth', () => {
    const doc = parse(`
      query {
        user(id: "1") {
          id
          groups {
            id
            name
          }
        }
      }
    `)
    const errors = validate(testSchema, doc, [createDepthLimitRule(3)])
    expect(errors).toHaveLength(0)
  })

  it('rejects queries exceeding the maximum depth', () => {
    const doc = parse(`
      query {
        user(id: "1") {
          groups {
            children {
              children {
                id
              }
            }
          }
        }
      }
    `)
    const errors = validate(testSchema, doc, [createDepthLimitRule(4)])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.extensions.code).toBe('QUERY_DEPTH_LIMIT_EXCEEDED')
  })

  it('tracks depth across fragment spreads', () => {
    const doc = parse(`
      fragment GroupFields on Group {
        children {
          id
        }
      }
      query {
        user(id: "1") {
          groups {
            ...GroupFields
          }
        }
      }
    `)
    const errors = validate(testSchema, doc, [createDepthLimitRule(3)])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.extensions.code).toBe('QUERY_DEPTH_LIMIT_EXCEEDED')
  })
})

describe('calculateOperationComplexity', () => {
  it('scales connection complexity by first argument without double-counting edges', () => {
    const doc = parse(`
      query($first: Int) {
        user(id: "1") {
          documents(first: $first) {
            edges {
              node {
                id
                title
              }
            }
          }
        }
      }
    `)
    const operation = getOperationAST(doc)!
    const complexity = calculateOperationComplexity({
      requestContext: {
        document: doc,
        operation,
        schema: testSchema,
        request: { variables: { first: 10 } },
      },
      defaultPageSize: 50,
      maxPageSize: 100,
    })
    // user (1) + documents (1 + 10 * (edges: 1 + node: 1 + id: 1 + title: 1 = 4)) = 42
    expect(complexity).toBe(42)
  })

  it('amplifies complexity for deeply nested recursive lists', () => {
    const doc = parse(`
      query {
        user(id: "1") {
          groups {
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
    `)
    const operation = getOperationAST(doc)!
    const complexity = calculateOperationComplexity({
      requestContext: {
        document: doc,
        operation,
        schema: testSchema,
        request: {},
      },
      defaultPageSize: 50,
      maxPageSize: 100,
    })
    expect(complexity).toBeGreaterThan(5000)
  })
})
