import { describe, expect, it, beforeEach } from 'vitest'
import type { PrismaClient } from '../generated/prisma'
import { getPrismaClient } from './client'
import { upsertAccountsBulk, type AccountProfileInput } from './account-repository'

function makeInput(id: string, overrides: Partial<AccountProfileInput> = {}): AccountProfileInput {
  return {
    id,
    screenName: `user_${id}`,
    displayName: `User ${id}`,
    bio: null,
    profileImageUrl: null,
    followersCount: 0,
    followingCount: 0,
    tweetCount: 0,
    accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
    location: null,
    url: null,
    isBlueVerified: false,
    verifiedType: null,
    professionalType: null,
    parodyCommentaryFanLabel: null,
    ...overrides,
  }
}

async function clearAccountTables(prisma: PrismaClient): Promise<void> {
  // 他の integration test ファイルが同じ DB に Account 参照行を残していると、
  // account の外部キー制約により削除が失敗するため先に消しておく。
  await prisma.analysisWorkItem.deleteMany()
  await prisma.analysisWorkItemDone.deleteMany()
  await prisma.accountClassificationObservation.deleteMany()
  await prisma.accountActiveLabel.deleteMany()
  await prisma.accountLabelState.deleteMany()
  await prisma.crawlAccountLabelRun.deleteMany()
  await prisma.block.deleteMany()
  await prisma.accountCrawlState.deleteMany()
  await prisma.account.deleteMany()
}

// Prisma のバージョンアップで raw query 失敗時の error.meta.code の形状が変わった場合に検出できるよう、
// モックではなく実際の Postgres に対して SQLSTATE 抽出の前提を固定する。
describe.skipIf(!process.env.DATABASE_URL)(
  'upsertAccountsBulk SQLSTATE extraction (integration)',
  () => {
    const prisma = getPrismaClient()

    beforeEach(async () => {
      await clearAccountTables(prisma)
    })

    it('bisects past a row-local NOT NULL violation and still upserts the valid row', async () => {
      const badInput = {
        ...makeInput('900002'),
        screenName: null,
      } as unknown as AccountProfileInput

      const result = await upsertAccountsBulk(prisma, [makeInput('900001'), badInput])

      expect(result).toEqual(new Set(['900001']))
      const persisted = await prisma.account.findUnique({ where: { id: '900001' } })
      expect(persisted).not.toBeNull()
      const missing = await prisma.account.findUnique({ where: { id: '900002' } })
      expect(missing).toBeNull()
    })
  },
)

describe.skipIf(!process.env.DATABASE_URL)(
  'upsertAccountsBulk relabel enqueue (integration)',
  () => {
    const prisma = getPrismaClient()

    beforeEach(async () => {
      await clearAccountTables(prisma)
    })

    async function relabelTriggerIds(): Promise<string[]> {
      const items = await prisma.analysisWorkItem.findMany({
        where: { kind: 'account_relabel', triggerType: 'account' },
        orderBy: { triggerId: 'asc' },
      })
      expect(items.every((item) => item.status === 'queued')).toBe(true)
      return items.map((item) => item.triggerId)
    }

    it('requests a relabel for each newly inserted account in the same statement', async () => {
      await upsertAccountsBulk(prisma, [makeInput('910001'), makeInput('910002')])

      expect(await relabelTriggerIds()).toEqual(['910001', '910002'])
    })

    it('does not add another work item when the same account is upserted again, changed or not', async () => {
      await upsertAccountsBulk(prisma, [makeInput('910001')])
      await upsertAccountsBulk(prisma, [makeInput('910001')])
      await upsertAccountsBulk(prisma, [makeInput('910001', { displayName: 'Changed' })])

      expect(await relabelTriggerIds()).toEqual(['910001'])
    })

    it('does not request a relabel when only existing accounts are updated', async () => {
      await upsertAccountsBulk(prisma, [makeInput('910001')])
      await prisma.analysisWorkItem.deleteMany()

      await upsertAccountsBulk(prisma, [makeInput('910001', { displayName: 'Changed' })])

      expect(await relabelTriggerIds()).toEqual([])
    })

    it('requests a relabel only for the new accounts in a mixed batch', async () => {
      await upsertAccountsBulk(prisma, [makeInput('910001')])
      await prisma.analysisWorkItem.deleteMany()

      await upsertAccountsBulk(prisma, [
        makeInput('910001', { displayName: 'Changed' }),
        makeInput('910002'),
      ])

      expect(await relabelTriggerIds()).toEqual(['910002'])
    })
  },
)
