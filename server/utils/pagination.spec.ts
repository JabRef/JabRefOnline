import { GraphQLError } from 'graphql'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  normalizePageSize,
} from './pagination'

describe('normalizePageSize', () => {
  it('returns default page size when omitted', () => {
    expect(normalizePageSize(null)).toBe(DEFAULT_PAGE_SIZE)
    expect(normalizePageSize(undefined)).toBe(DEFAULT_PAGE_SIZE)
  })

  it('returns valid positive integer within max bounds', () => {
    expect(normalizePageSize(1)).toBe(1)
    expect(normalizePageSize(25)).toBe(25)
    expect(normalizePageSize(MAX_PAGE_SIZE)).toBe(MAX_PAGE_SIZE)
  })

  it('throws BAD_USER_INPUT for zero, negative, or non-integer values', () => {
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(() => normalizePageSize(invalid)).toThrow(GraphQLError)
      try {
        normalizePageSize(invalid)
      } catch (error) {
        expect((error as GraphQLError).extensions.code).toBe('BAD_USER_INPUT')
      }
    }
  })

  it('throws BAD_USER_INPUT when exceeding max page size', () => {
    expect(() => normalizePageSize(MAX_PAGE_SIZE + 1)).toThrow(GraphQLError)
    try {
      normalizePageSize(MAX_PAGE_SIZE + 1)
    } catch (error) {
      expect((error as GraphQLError).extensions.code).toBe('BAD_USER_INPUT')
    }
  })
})
