import type {
  AddPersonInput,
  DocumentFilters,
  UserChangesCursorInput,
  UserDocumentsConnection,
} from '#graphql/resolver'
import {
  ContributorRole,
  EntityType,
  type DocumentContributor,
  type Entity,
  type Journal,
  type JournalIssue,
  type UserDocument as PlainUserDocument,
  type Prisma,
  type PrismaClient,
  type User,
  type UserDocumentOtherField,
} from '../database'
import { unsecureHash } from '../utils/crypto'
import { normalizePageSize } from '../utils/pagination'
import { inject, injectable } from './../tsyringe'

export type UserDocument = PlainUserDocument & {
  other?: UserDocumentOtherField[]
  journalIssue:
    | (JournalIssue & {
        journal: Journal | null
      })
    | null
  contributors: (DocumentContributor & {
    entity: Entity
  })[]
}

interface UserDocumentsAndPageInfo {
  documents: UserDocument[]
  hasNextPage: boolean
}

export type UserDocumentsResult = Omit<UserDocumentsConnection, 'edges'> & {
  edges: { node: UserDocument }[]
}

export type UserDocumentCreateInput = Omit<
  Prisma.UserDocumentCreateInput,
  'revisionHash' | 'contributors'
> & {
  authors?: AddPersonInput[]
  editors?: AddPersonInput[]
  translators?: AddPersonInput[]
}

export type UserDocumentUpdateInput = Omit<
  Prisma.UserDocumentUpdateInput,
  'contributors'
> & {
  authors?: AddPersonInput[]
  editors?: AddPersonInput[]
  translators?: AddPersonInput[]
}

@injectable()
export class UserDocumentService {
  constructor(@inject('PrismaClient') private prisma: PrismaClient) {}

  getRevisionHash(
    document:
      | UserDocument
      | (UserDocumentCreateInput & { revisionHash?: string }),
  ): string {
    // oxlint-disable-next-line @typescript-eslint/no-unused-vars
    const { revisionNumber, revisionHash, ...documentWithoutRevision } =
      document
    return unsecureHash(documentWithoutRevision)
  }

  async getDocumentById(
    id: string,
    includeOtherFields = false,
  ): Promise<UserDocument | null> {
    const document = await this.prisma.userDocument.findUnique({
      where: {
        id,
      },
      include: createInclude(includeOtherFields),
    })
    return document
  }

  async getDocumentsOf(
    user: User | string,
    filterBy: DocumentFilters | null = null,
    first: number | null = null,
    after: string | null = null,
    includeOtherFields = false,
  ): Promise<UserDocumentsAndPageInfo> {
    const userId = typeof user === 'string' ? user : user.id
    const effectiveFirst = normalizePageSize(first)
    const cursor = after ? { id: after } : null
    const documents = await this.prisma.userDocument.findMany({
      where: {
        users: {
          some: {
            id: userId,
          },
        },
        ...(filterBy?.groupId != null && {
          explicitGroups: {
            some: {
              id: filterBy.groupId,
            },
          },
        }),
      },

      take: effectiveFirst + 1,
      ...(cursor && {
        cursor,
        skip: 1,
      }),
      include: createInclude(includeOtherFields),
    })

    const hasNextPage = documents.length > effectiveFirst
    const boundedDocuments = documents.slice(0, effectiveFirst)

    if (filterBy?.query) {
      // Filtering documents by hand until Prisma.findMany supports full text search
      // TODO: https://github.com/prisma/prisma/issues/1684
      const query = new RegExp(filterBy.query, 'i')
      const searchResult = boundedDocuments.filter((document) => {
        return (
          query.test(document.title ?? '') ||
          document.contributors.some((contributor) =>
            query.test(
              contributor.entity.name ?? contributor.entity.family ?? '',
            ),
          )
        )
      })
      return {
        documents: searchResult,
        hasNextPage,
      }
    } else {
      return {
        documents: boundedDocuments,
        hasNextPage,
      }
    }
  }

  async getChangedDocumentsOf(
    user: User | string,
    first: number | null = null,
    after: UserChangesCursorInput | null = null,
    includeOtherFields = false,
  ): Promise<UserDocumentsAndPageInfo> {
    const userId = typeof user === 'string' ? user : user.id
    const effectiveFirst = normalizePageSize(first)
    const documents = await this.prisma.userDocument.findMany({
      where: {
        users: {
          some: {
            id: userId,
          },
        },
      },
      orderBy: [{ lastModified: 'asc' }, { id: 'asc' }],
      take: effectiveFirst + 1,
      ...(after && { cursor: { checkpoint: after } }),
      skip: 1,
      include: createInclude(includeOtherFields),
    })

    return {
      documents: documents.slice(0, effectiveFirst),
      hasNextPage: documents.length > effectiveFirst,
    }
  }

  async addDocument(
    document: UserDocumentCreateInput,
  ): Promise<UserDocument | null> {
    const data = {
      ...document,
      revisionHash: this.getRevisionHash(document),
      contributors: {
        create: document.authors?.map((author, index) => ({
          entity: {
            create: {
              ...author,
              type: EntityType.PERSON,
            },
          },
          position: index,
          role: ContributorRole.AUTHOR,
        })),
      },
    }
    delete data.authors
    delete data.editors
    delete data.translators
    return await this.prisma.userDocument.create({
      data,
      include: createInclude(false),
    })
  }

  async updateDocument(
    id: string,
    document: UserDocumentUpdateInput,
  ): Promise<UserDocument | null> {
    await this.prisma.documentContributor.deleteMany({
      where: {
        documentId: id,
      },
    })
    const data = {
      ...document,
      contributors: {
        create: document.authors?.map((author, index) => ({
          entity: {
            create: {
              ...author,
              type: EntityType.PERSON,
            },
          },
          position: index,
          role: ContributorRole.AUTHOR,
        })),
      },
    }
    delete data.authors
    delete data.editors
    delete data.translators
    return await this.prisma.userDocument.update({
      where: {
        id,
      },
      data,
      include: createInclude(false),
    })
  }
}

function createInclude(includeOtherFields: boolean): {
  contributors: { include: { entity: true } }
  other: boolean
  journalIssue: { include: { journal: true } }
} {
  return {
    contributors: {
      include: {
        entity: true,
      },
    },
    other: includeOtherFields,
    journalIssue: {
      include: {
        journal: true,
      },
    },
  }
}
