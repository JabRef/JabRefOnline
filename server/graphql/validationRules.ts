import type { ApolloServerPlugin, GraphQLRequestContextDidResolveOperation } from '@apollo/server'
import {
  type ASTVisitor,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLField,
  type GraphQLSchema,
  type InlineFragmentNode,
  Kind,
  type SelectionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
  getNamedType,
  isCompositeType,
  isListType,
  isNonNullType,
} from 'graphql'
import type { Context } from '../context'

const INTROSPECTION_FIELDS = new Set(['__schema', '__type', '__typename'])
const DEFAULT_LIST_FACTOR = 10

function collectFragments(
  definitions: readonly { kind: string; name?: { value: string } }[],
): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION && def.name) {
      fragments.set(def.name.value, def as FragmentDefinitionNode)
    }
  }
  return fragments
}

function measureSelectionSetDepth(
  selectionSet: SelectionSetNode | undefined,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
): number {
  if (!selectionSet) {
    return 0
  }

  let maxChildDepth = 0
  for (const selection of selectionSet.selections) {
    const depth = measureSelectionDepth(selection, fragments, visitedFragments)
    if (depth > maxChildDepth) {
      maxChildDepth = depth
    }
  }
  return maxChildDepth
}

function measureSelectionDepth(
  selection: SelectionNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
): number {
  if (selection.kind === Kind.FIELD) {
    if (INTROSPECTION_FIELDS.has(selection.name.value)) {
      return 0
    }
    if (!selection.selectionSet) {
      return 1
    }
    return (
      1 +
      measureSelectionSetDepth(
        selection.selectionSet,
        fragments,
        visitedFragments,
      )
    )
  }

  if (selection.kind === Kind.INLINE_FRAGMENT) {
    return measureSelectionSetDepth(
      selection.selectionSet,
      fragments,
      visitedFragments,
    )
  }

  if (selection.kind === Kind.FRAGMENT_SPREAD) {
    const name = selection.name.value
    if (visitedFragments.has(name)) {
      return 0
    }
    const fragment = fragments.get(name)
    if (!fragment) {
      return 0
    }
    const nextVisited = new Set(visitedFragments)
    nextVisited.add(name)
    return measureSelectionSetDepth(
      fragment.selectionSet,
      fragments,
      nextVisited,
    )
  }

  return 0
}

/**
 * GraphQL validation rule that rejects operations exceeding `maxDepth` selection levels.
 * Introspection fields (`__schema`, `__type`, `__typename`) are excluded.
 */
export function createDepthLimitRule(maxDepth: number): ValidationRule {
  return (context: ValidationContext): ASTVisitor => {
    const fragments = collectFragments(context.getDocument().definitions)

    return {
      OperationDefinition(node) {
        const depth = measureSelectionSetDepth(
          node.selectionSet,
          fragments,
          new Set(),
        )
        if (depth > maxDepth) {
          context.reportError(
            new GraphQLError(
              `Query depth of ${depth} exceeds maximum allowed depth of ${maxDepth}.`,
              {
                nodes: [node],
                extensions: {
                  code: 'QUERY_DEPTH_LIMIT_EXCEEDED',
                  depth,
                  maxDepth,
                },
              },
            ),
          )
        }
      },
    }
  }
}

function resolveFirstArgument(
  fieldNode: FieldNode,
  variables: Record<string, unknown> | undefined,
): number | undefined {
  const firstArg = fieldNode.arguments?.find((arg) => arg.name.value === 'first')
  if (!firstArg) {
    return undefined
  }
  if (firstArg.value.kind === Kind.INT) {
    const parsed = Number.parseInt(firstArg.value.value, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  if (firstArg.value.kind === Kind.VARIABLE && variables) {
    const value = variables[firstArg.value.name.value]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value
    }
  }
  return undefined
}

function unwrapListType(type: unknown): boolean {
  let current = type
  while (isNonNullType(current as never)) {
    current = (current as { ofType: unknown }).ofType
  }
  return isListType(current as never)
}

function calculateSelectionSetComplexity(
  selectionSet: SelectionSetNode | undefined,
  parentTypeName: string,
  schema: GraphQLSchema,
  fragments: Map<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> | undefined,
  defaultPageSize: number,
  maxPageSize: number,
  visitedFragments: Set<string>,
): number {
  if (!selectionSet) {
    return 0
  }

  const parentType = schema.getType(parentTypeName)
  const fieldsMap: Record<string, GraphQLField<unknown, unknown>> =
    parentType && 'getFields' in parentType
      ? (parentType.getFields() as Record<
          string,
          GraphQLField<unknown, unknown>
        >)
      : {}

  let total = 0

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const fieldName = selection.name.value
      if (INTROSPECTION_FIELDS.has(fieldName)) {
        continue
      }

      const fieldDef = fieldsMap[fieldName]
      if (!fieldDef) {
        total += 1
        continue
      }

      const namedReturnType = getNamedType(fieldDef.type)
      const childCost = selection.selectionSet
        ? calculateSelectionSetComplexity(
            selection.selectionSet,
            namedReturnType.name,
            schema,
            fragments,
            variables,
            defaultPageSize,
            maxPageSize,
            visitedFragments,
          )
        : 0

      const isList = unwrapListType(fieldDef.type)
      const isConnection = namedReturnType.name.endsWith('Connection')
      const isConnectionEdgeList =
        parentTypeName.endsWith('Connection') &&
        (fieldName === 'edges' || fieldName === 'nodes')

      if (isConnection) {
        const first = resolveFirstArgument(selection, variables)
        const multiplier = Math.min(first ?? defaultPageSize, maxPageSize)
        total += 1 + multiplier * Math.max(1, childCost)
      } else if (isList && !isConnectionEdgeList) {
        const first = resolveFirstArgument(selection, variables)
        const multiplier =
          first !== undefined ? Math.min(first, maxPageSize) : DEFAULT_LIST_FACTOR
        total += 1 + multiplier * Math.max(1, childCost)
      } else {
        total += 1 + childCost
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const inlineNode = selection as InlineFragmentNode
      const typeName = inlineNode.typeCondition?.name.value ?? parentTypeName
      total += calculateSelectionSetComplexity(
        inlineNode.selectionSet,
        typeName,
        schema,
        fragments,
        variables,
        defaultPageSize,
        maxPageSize,
        visitedFragments,
      )
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value
      if (visitedFragments.has(fragName)) {
        continue
      }
      const fragment = fragments.get(fragName)
      if (!fragment) {
        continue
      }
      const nextVisited = new Set(visitedFragments)
      nextVisited.add(fragName)
      const typeName = fragment.typeCondition.name.value
      if (isCompositeType(schema.getType(typeName))) {
        total += calculateSelectionSetComplexity(
          fragment.selectionSet,
          typeName,
          schema,
          fragments,
          variables,
          defaultPageSize,
          maxPageSize,
          nextVisited,
        )
      }
    }
  }

  return total
}

export function calculateOperationComplexity(options: {
  requestContext: Pick<
    GraphQLRequestContextDidResolveOperation<Context>,
    'document' | 'operation' | 'schema' | 'request'
  >
  defaultPageSize: number
  maxPageSize: number
}): number {
  const { requestContext, defaultPageSize, maxPageSize } = options
  const { operation, schema, document, request } = requestContext
  if (!operation) {
    return 0
  }

  const rootType =
    operation.operation === 'mutation'
      ? schema.getMutationType()
      : operation.operation === 'subscription'
        ? schema.getSubscriptionType()
        : schema.getQueryType()

  if (!rootType) {
    return 0
  }

  const fragments = collectFragments(document.definitions)
  return calculateSelectionSetComplexity(
    operation.selectionSet,
    rootType.name,
    schema,
    fragments,
    request.variables,
    defaultPageSize,
    maxPageSize,
    new Set(),
  )
}

/**
 * Apollo Server plugin that enforces a maximum query complexity budget after operation resolution.
 */
export function createComplexityLimitPlugin(options: {
  maxComplexity: number
  defaultPageSize: number
  maxPageSize: number
}): ApolloServerPlugin<Context> {
  const { maxComplexity, defaultPageSize, maxPageSize } = options

  return {
    async requestDidStart() {
      return {
        async didResolveOperation(requestContext) {
          const complexity = calculateOperationComplexity({
            requestContext,
            defaultPageSize,
            maxPageSize,
          })
          if (complexity > maxComplexity) {
            throw new GraphQLError(
              `Query complexity of ${complexity} exceeds maximum allowed complexity of ${maxComplexity}.`,
              {
                extensions: {
                  code: 'QUERY_COMPLEXITY_LIMIT_EXCEEDED',
                  complexity,
                  maxComplexity,
                  http: { status: 400 },
                },
              },
            )
          }
        },
      }
    },
  }
}
