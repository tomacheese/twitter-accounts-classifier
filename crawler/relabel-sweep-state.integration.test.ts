import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from './generated/prisma'
import { getPrismaClient } from './db/client'
import { ALL_LABEL_RULES } from './labels/all-rules'
import { computeRulesetSignature } from './relabel-sweep-state'
import { createRelabelWorkerContext, runRelabelWorkerCycleOnce } from './relabel-worker'

const ACCOUNT_IDS = ['920001', '920002', '920003']

describe.skipIf(!process.env.DATABASE_URL)('relabel の全件スイープの条件 (integration)', () => {
  const base = getPrismaClient()
  let scanReads = 0
  // 全件スイープの走査は select: { id: true } だけの findMany で、評価時の読み取り (include 付き) とは区別できる。
  const prisma = base.$extends({
    query: {
      account: {
        findMany({ args, query }) {
          if (args.select?.id === true && args.include === undefined) scanReads += 1
          return query(args)
        },
      },
    },
  }) as unknown as PrismaClient
  const signature = computeRulesetSignature(ALL_LABEL_RULES)

  beforeEach(async () => {
    vi.stubEnv('RELABELER_PRODUCER_BATCH_SIZE', '2')
    scanReads = 0
    await base.analysisWorkItem.deleteMany()
    await base.analysisWorkItemDone.deleteMany()
    await base.accountClassificationObservation.deleteMany()
    await base.accountActiveLabel.deleteMany()
    await base.accountLabelState.deleteMany()
    await base.crawlAccountLabelRun.deleteMany()
    await base.block.deleteMany()
    await base.accountCrawlState.deleteMany()
    await base.account.deleteMany()
    await base.relabelScanCursor.deleteMany()
    const measuredAt = new Date()
    await base.storageCapacityState.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        availableGib: 500,
        usedPercent: 10,
        measuredAt,
        relabelBlocked: false,
      },
      update: { availableGib: 500, usedPercent: 10, measuredAt, relabelBlocked: false },
    })
    for (const id of ACCOUNT_IDS) {
      await base.account.create({
        data: {
          id,
          screenName: `synthetic_${id}`,
          displayName: 'Synthetic account',
          followersCount: 0,
          followingCount: 0,
          tweetCount: 0,
          accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
        },
      })
    }
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function runUntilSweepCompletes(): Promise<void> {
    const context = await createRelabelWorkerContext(prisma)
    for (let cycle = 0; cycle < 10; cycle++) {
      await runRelabelWorkerCycleOnce(prisma, context)
      if (context.sweepState.completedSignature === signature) return
    }
    throw new Error('the sweep did not complete within 10 cycles')
  }

  it('初回は全件を走査して完了し、状態を持たない account が評価される', async () => {
    await runUntilSweepCompletes()

    const cursor = await base.relabelScanCursor.findUniqueOrThrow({ where: { id: 'singleton' } })
    expect(cursor.completedSignature).toBe(signature)
    expect(cursor.sweepSignature).toBeNull()
    expect(cursor.lastSweepCompletedAt).not.toBeNull()
    const states = await base.accountLabelState.findMany({ orderBy: { accountId: 'asc' } })
    expect(states.map((state) => state.accountId)).toEqual(ACCOUNT_IDS)
  })

  it('完了後は、プロセスを作り直しても Account を走査しない', async () => {
    await runUntilSweepCompletes()
    const readsAfterSweep = scanReads

    const restarted = await createRelabelWorkerContext(prisma)
    await runRelabelWorkerCycleOnce(prisma, restarted)
    await runRelabelWorkerCycleOnce(prisma, restarted)

    expect(scanReads).toBe(readsAfterSweep)
  })

  it('進行中のスイープは、プロセスを作り直しても保存された位置から続く', async () => {
    const first = await createRelabelWorkerContext(prisma)
    await runRelabelWorkerCycleOnce(prisma, first)
    expect(first.sweepState.sweepSignature).toBe(signature)
    expect(first.sweepState.lastScannedAccountId).toBe('920002')

    const restarted = await createRelabelWorkerContext(prisma)
    expect(restarted.sweepState).toEqual(first.sweepState)
    const readsBefore = scanReads
    await runRelabelWorkerCycleOnce(prisma, restarted)

    expect(scanReads).toBe(readsBefore + 1)
    expect(restarted.sweepState.lastScannedAccountId).toBe('920003')
  })

  it('ルール集合のシグネチャが変わると、完了後でもスイープをやり直す', async () => {
    await runUntilSweepCompletes()
    await base.relabelScanCursor.update({
      where: { id: 'singleton' },
      data: { completedSignature: 'signature-before-a-rule-version-bump' },
    })
    const readsBefore = scanReads

    const context = await createRelabelWorkerContext(prisma)
    await runRelabelWorkerCycleOnce(prisma, context)

    expect(scanReads).toBeGreaterThan(readsBefore)
    expect(context.sweepState.sweepSignature).toBe(signature)
  })

  it('安全網の時間が経つと、同じシグネチャでもスイープをやり直す', async () => {
    vi.stubEnv('RELABELER_FULL_SWEEP_INTERVAL_HOURS', '1')
    await runUntilSweepCompletes()
    await base.relabelScanCursor.update({
      where: { id: 'singleton' },
      data: { lastSweepCompletedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    })
    const readsBefore = scanReads

    const context = await createRelabelWorkerContext(prisma)
    await runRelabelWorkerCycleOnce(prisma, context)

    expect(scanReads).toBeGreaterThan(readsBefore)
  })
})
