import { GraphQLError } from 'graphql'

export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100
export const MAX_GROUPS_LIMIT = 200
export const MAX_CITATION_INFO_LIMIT = 200

/**
 * Validates and normalizes a GraphQL connection `first` argument.
 * Returns `defaultSize` when `first` is omitted (`null` or `undefined`).
 * Throws a `BAD_USER_INPUT` `GraphQLError` if `first` is not an integer in `[1, maxSize]`.
 */
export function normalizePageSize(
  first: number | null | undefined,
  defaultSize = DEFAULT_PAGE_SIZE,
  maxSize = MAX_PAGE_SIZE,
): number {
  if (first === null || first === undefined) {
    return defaultSize
  }
  if (!Number.isInteger(first) || first < 1) {
    throw new GraphQLError(
      `Pagination argument "first" must be a positive integer, received ${first}.`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    )
  }
  if (first > maxSize) {
    throw new GraphQLError(
      `Pagination argument "first" exceeds maximum allowed page size of ${maxSize}.`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    )
  }
  return first
}
