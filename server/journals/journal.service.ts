import type { PrismaClient } from '../database'
import { MAX_CITATION_INFO_LIMIT } from '../utils/pagination'
import { inject, injectable } from '../tsyringe'

@injectable()
export class JournalService {
  constructor(@inject('PrismaClient') private prisma: PrismaClient) {}

  async getJournalById(id: string) {
    return (
      (await this.prisma.journal.findUnique({
        where: {
          id,
        },
      })) ?? null
    )
  }

  async getJournalByIssn(issn: string) {
    return (
      (await this.prisma.journal.findFirst({
        where: {
          issn: {
            has: issn.replaceAll('-', '').toLowerCase(),
          },
          isCustom: false,
        },
      })) ?? null
    )
  }

  async getJournalByName(name: string) {
    return (
      (await this.prisma.journal.findFirst({
        where: {
          name: {
            equals: name,
            mode: 'insensitive',
          },
          isCustom: false,
        },
      })) ?? null
    )
  }

  async getCitationInfoYearly(id: string) {
    return await this.prisma.journalCitationInfoYearly.findMany({
      where: {
        journalId: id,
      },
      take: MAX_CITATION_INFO_LIMIT,
    })
  }
}
