import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  selectBlockCandidates as selectBlockCandidatesWith,
  type BlockSelectionOptions,
} from './candidate-repository'
import { createSyntheticId } from 'id-boundary'
import { getPrismaClient } from './client'
import { seedTrueLabel } from './label-test-support'

const DEFAULT_SELECTION: BlockSelectionOptions = {
  frequencyWindowDays: 90,
  frequencyPoolSize: 500,
  starvationSlots: 0,
}

type SelectParams = Parameters<typeof selectBlockCandidatesWith>

function selectBlockCandidates(
  prisma: SelectParams[0],
  blockerId: SelectParams[1],
  rule: SelectParams[2],
  maxCount: SelectParams[3],
  maxAttempts: SelectParams[4],
  cooldownSeconds: SelectParams[5],
) {
  return selectBlockCandidatesWith(
    prisma,
    blockerId,
    rule,
    maxCount,
    maxAttempts,
    cooldownSeconds,
    DEFAULT_SELECTION,
  )
}

function fakePrismaReturning(rows: unknown[]) {
  return {
    $queryRaw: vi.fn().mockResolvedValue(rows),
  }
}

describe('selectBlockCandidates', () => {
  it('returns rows ordered by confidence desc, capped at maxCount', async () => {
    const prisma = fakePrismaReturning([
      { accountId: 'spam-1', labelDefinitionId: 3, confidence: 0.99 },
      { accountId: 'spam-2', labelDefinitionId: 3, confidence: 0.85 },
    ])

    const result = await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      {
        targetLabels: [
          { label: 'spam', confidenceThreshold: 0.8 },
          { label: 'bot', confidenceThreshold: 0.8 },
        ],
      },
      50,
      3,
      21_600,
    )

    expect(result).toEqual([
      { accountId: 'spam-1', labelDefinitionId: 3, confidence: 0.99 },
      { accountId: 'spam-2', labelDefinitionId: 3, confidence: 0.85 },
    ])
  })

  it('passes each label with its own confidenceThreshold, blockerId and the cap as query parameters', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      {
        targetLabels: [
          { label: 'spam', confidenceThreshold: 0.9 },
          { label: 'bot', confidenceThreshold: 0.5 },
        ],
      },
      10,
      3,
      21_600,
    )

    const [, ...values] = prisma.$queryRaw.mock.calls[0]
    expect(values).toContain('blocker-1')
    expect(values).toEqual(expect.arrayContaining([['spam', 'bot'], [0.9, 0.5], 10]))
  })

  it('filters non-blocking reply-farming labels out of the SQL parameters', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      {
        targetLabels: [
          { label: 'spam', confidenceThreshold: 0.8 },
          { label: 'reply_farming', confidenceThreshold: 0.5 },
          { label: 'generic_reply_farming', confidenceThreshold: 0.5 },
        ],
      },
      50,
      3,
      21_600,
    )

    const [, ...values] = prisma.$queryRaw.mock.calls[0]
    expect(values).toEqual(expect.arrayContaining([['spam'], [0.8]]))
    expect(values).not.toContainEqual(['reply_farming', 'generic_reply_farming'])
  })

  it('filters the non-blocking contextual_reply_marketing label out of the SQL parameters', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      {
        targetLabels: [
          { label: 'spam', confidenceThreshold: 0.8 },
          { label: 'contextual_reply_marketing', confidenceThreshold: 0.5 },
        ],
      },
      50,
      3,
      21_600,
    )

    const [, ...values] = prisma.$queryRaw.mock.calls[0]
    expect(values).toEqual(expect.arrayContaining([['spam'], [0.8]]))
    expect(values).not.toContainEqual(['spam', 'contextual_reply_marketing'])
  })

  it('returns without querying when every configured target label is non-blocking', async () => {
    const prisma = fakePrismaReturning([])

    const result = await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      {
        targetLabels: [
          { label: 'reply_farming', confidenceThreshold: 0.5 },
          { label: 'generic_reply_farming', confidenceThreshold: 0.5 },
          { label: 'contextual_reply_marketing', confidenceThreshold: 0.5 },
        ],
      },
      50,
      3,
      21_600,
    )

    expect(result).toEqual([])
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
  })

  it('returns an empty array when no row satisfies the rule', async () => {
    const prisma = fakePrismaReturning([])

    const result = await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.9 }] },
      50,
      3,
      21_600,
    )

    expect(result).toEqual([])
  })
})

describe('selectBlockCandidates SQL shape', () => {
  it('uses AccountActiveLabel confidence without scanning the evaluation state of every account', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('active."confidence"')
    expect(sql).toContain('FROM "AccountActiveLabel" active')
    expect(sql).not.toContain('"AccountLabelState"')
  })

  it('excludes rows via NOT EXISTS against Block, BlockAction, and Follow', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('"Block"')
    expect(sql).toContain('"BlockAction"')
    expect(sql).toContain('"Follow"')
    expect(sql).toContain(`ba."result" = 'success'`)
  })

  it('requires AccountActiveLabel.ruleVersionNo to match LabelDefinition.currentRuleVersionNo', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'bot', confidenceThreshold: 0.5 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('"ruleVersionNo" = rl."currentRuleVersionNo"')
  })

  it('未解決 outbox entry がある候補を BlockOutboxEntry への NOT EXISTS で除外する', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('"BlockOutboxEntry"')
    expect(sql).toContain(`oe."status" IN ('pending_remote', 'remote_succeeded')`)
  })

  it('remote_skipped の terminal skip / cooldown 条件を BlockOutboxEntry への NOT EXISTS に含める', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings, ...values] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain(`oe."status" = 'remote_skipped'`)
    expect(sql).toContain('oe."remoteSkipCount"')
    expect(sql).toContain('oe."lastRemoteSkippedAt"')
    expect(values.slice(-6)).toEqual([3, 21_600, 0, 500, 90, 50])
  })

  it('頻出度を LEFT JOIN LATERAL で Tweet.collectedAt の窓内の件数として数え、0 件の候補も残す', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('LEFT JOIN LATERAL')
    expect(sql).toContain('FROM "Tweet" t')
    expect(sql).toContain('t."collectedAt" >= now()')
    expect(sql).toContain('COALESCE(c.cnt, 0) DESC, p."confidence" DESC, p."accountId" ASC')
  })

  it('除外条件を MATERIALIZED の eligible に集約し、starved と pool がそれを共有する', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    const eligibleStart = sql.indexOf('eligible AS MATERIALIZED')
    const starvedStart = sql.indexOf('starved AS')
    expect(eligibleStart).toBeGreaterThan(-1)
    expect(starvedStart).toBeGreaterThan(eligibleStart)
    const eligibleSql = sql.slice(eligibleStart, starvedStart)
    for (const table of ['"Block"', '"BlockAction"', '"Follow"', '"BlockOutboxEntry"']) {
      expect(eligibleSql).toContain(table)
    }
    expect(sql).toContain('FROM eligible e')
    expect(sql).toContain('active."confidence" DESC, active."labelDefinitionId" ASC')
  })

  it('starved は labeledAt 昇順、最終結果は frequent の後ろに starved を並べる', async () => {
    const prisma = fakePrismaReturning([])

    await selectBlockCandidates(
      prisma as never,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
    )

    const [strings] = prisma.$queryRaw.mock.calls[0]
    const sql = (strings as readonly string[]).join('')
    expect(sql).toContain('ORDER BY e."labeledAt" ASC, e."accountId" ASC')
    expect(sql).toContain('ORDER BY r.stage, r.rn')
  })
})

describe('selectBlockCandidates の選定設定の補正', () => {
  const rule = { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] }

  async function tailValues(maxCount: number, selection: BlockSelectionOptions) {
    const prisma = fakePrismaReturning([])
    await selectBlockCandidatesWith(
      prisma as never,
      'blocker-1',
      rule,
      maxCount,
      3,
      21_600,
      selection,
    )
    const [, ...values] = prisma.$queryRaw.mock.calls[0] as unknown[]
    return values.slice(-6)
  }

  it('飢餓対策枠が maxCount を超える場合は maxCount に切り詰める', async () => {
    expect(
      await tailValues(5, { frequencyWindowDays: 30, frequencyPoolSize: 500, starvationSlots: 8 }),
    ).toEqual([3, 21_600, 5, 500, 30, 5])
  })

  it('頻出度を数える件数が maxCount を下回る場合は maxCount に引き上げる', async () => {
    expect(
      await tailValues(50, { frequencyWindowDays: 90, frequencyPoolSize: 20, starvationSlots: 10 }),
    ).toEqual([3, 21_600, 10, 50, 90, 50])
  })

  it('飢餓対策枠 0 を渡すと starved の LIMIT は 0 になる', async () => {
    expect(
      await tailValues(50, { frequencyWindowDays: 90, frequencyPoolSize: 500, starvationSlots: 0 }),
    ).toEqual([3, 21_600, 0, 500, 90, 50])
  })
})

describe.skipIf(!process.env.DATABASE_URL)('selectBlockCandidates (DB integration)', () => {
  const prisma = getPrismaClient()

  beforeEach(async () => {
    await prisma.tweet.deleteMany()
    await prisma.follow.deleteMany()
    await prisma.blockOutboxEntry.deleteMany()
    await prisma.blockAction.deleteMany()
    await prisma.block.deleteMany()
    await prisma.blockAccountRun.deleteMany()
    await prisma.blockRun.deleteMany()
    await prisma.accountActiveLabel.deleteMany()
    await prisma.accountLabelState.deleteMany()
    await prisma.labelRuleVersion.deleteMany()
    await prisma.accountCrawlState.deleteMany()
    await prisma.account.deleteMany()
    await prisma.labelDefinition.deleteMany()
  })

  it('未解決 outbox entry がある候補を除外する', async () => {
    const blockerId = createSyntheticId()
    const blockedId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    await prisma.account.create({
      data: {
        id: blockedId,
        screenName: 'bob',
        displayName: 'Bob',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })
    await seedTrueLabel(prisma, {
      accountId: blockedId,
      labelDefinitionId: labelDefinition.id,
      confidence: 0.9,
    })
    const blockRun = await prisma.blockRun.create({
      data: { startedAt: new Date(), lastHeartbeatAt: new Date(), status: 'running' },
    })
    const accountRun = await prisma.blockAccountRun.create({
      data: {
        blockRunId: blockRun.id,
        username: 'alice',
        startedAt: new Date(),
        status: 'running',
      },
    })
    await prisma.blockOutboxEntry.create({
      data: {
        blockAccountRunId: accountRun.id,
        blockerId,
        blockedId,
        labelDefinitionId: labelDefinition.id,
        confidence: 0.9,
        status: 'pending_remote',
      },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      10,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).not.toContain(blockedId)
  })

  it('remoteSkipCount が上限未満でも cooldown 中なら候補から除外する', async () => {
    const blockerId = createSyntheticId()
    const blockedId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    await prisma.account.create({
      data: {
        id: blockedId,
        screenName: 'bob',
        displayName: 'Bob',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })
    await seedTrueLabel(prisma, {
      accountId: blockedId,
      labelDefinitionId: labelDefinition.id,
      confidence: 0.9,
    })
    const blockRun = await prisma.blockRun.create({
      data: { startedAt: new Date(), lastHeartbeatAt: new Date(), status: 'running' },
    })
    const accountRun = await prisma.blockAccountRun.create({
      data: {
        blockRunId: blockRun.id,
        username: 'alice',
        startedAt: new Date(),
        status: 'running',
      },
    })
    await prisma.blockOutboxEntry.create({
      data: {
        blockAccountRunId: accountRun.id,
        blockerId,
        blockedId,
        labelDefinitionId: labelDefinition.id,
        confidence: 0.9,
        status: 'remote_skipped',
        remoteSkipCount: 1,
        lastRemoteSkippedAt: new Date(),
      },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      10,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).not.toContain(blockedId)
  })

  it('remoteSkipCount が上限未満で cooldown 経過後なら候補になる', async () => {
    const blockerId = createSyntheticId()
    const blockedId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    await prisma.account.create({
      data: {
        id: blockedId,
        screenName: 'bob',
        displayName: 'Bob',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })
    await seedTrueLabel(prisma, {
      accountId: blockedId,
      labelDefinitionId: labelDefinition.id,
      confidence: 0.9,
    })
    const blockRun = await prisma.blockRun.create({
      data: { startedAt: new Date(), lastHeartbeatAt: new Date(), status: 'running' },
    })
    const accountRun = await prisma.blockAccountRun.create({
      data: {
        blockRunId: blockRun.id,
        username: 'alice',
        startedAt: new Date(),
        status: 'running',
      },
    })
    await prisma.blockOutboxEntry.create({
      data: {
        blockAccountRunId: accountRun.id,
        blockerId,
        blockedId,
        labelDefinitionId: labelDefinition.id,
        confidence: 0.9,
        status: 'remote_skipped',
        remoteSkipCount: 1,
        lastRemoteSkippedAt: new Date(Date.now() - 22_000 * 1000),
      },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      10,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).toContain(blockedId)
  })

  it('remoteSkipCount が上限以上なら cooldown に関わらず候補から除外する', async () => {
    const blockerId = createSyntheticId()
    const blockedId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    await prisma.account.create({
      data: {
        id: blockedId,
        screenName: 'bob',
        displayName: 'Bob',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })
    await seedTrueLabel(prisma, {
      accountId: blockedId,
      labelDefinitionId: labelDefinition.id,
      confidence: 0.9,
    })
    const blockRun = await prisma.blockRun.create({
      data: { startedAt: new Date(), lastHeartbeatAt: new Date(), status: 'running' },
    })
    const accountRun = await prisma.blockAccountRun.create({
      data: {
        blockRunId: blockRun.id,
        username: 'alice',
        startedAt: new Date(),
        status: 'running',
      },
    })
    await prisma.blockOutboxEntry.create({
      data: {
        blockAccountRunId: accountRun.id,
        blockerId,
        blockedId,
        labelDefinitionId: labelDefinition.id,
        confidence: 0.9,
        status: 'remote_skipped',
        remoteSkipCount: 3,
        lastRemoteSkippedAt: new Date(Date.now() - 22_000 * 1000),
      },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      10,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).not.toContain(blockedId)
  })

  it('remote_failed の target は remoteSkipCount / cooldown 条件と無関係に候補になり得る', async () => {
    const blockerId = createSyntheticId()
    const blockedId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    await prisma.account.create({
      data: {
        id: blockedId,
        screenName: 'bob',
        displayName: 'Bob',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })
    await seedTrueLabel(prisma, {
      accountId: blockedId,
      labelDefinitionId: labelDefinition.id,
      confidence: 0.9,
    })
    const blockRun = await prisma.blockRun.create({
      data: { startedAt: new Date(), lastHeartbeatAt: new Date(), status: 'running' },
    })
    const accountRun = await prisma.blockAccountRun.create({
      data: {
        blockRunId: blockRun.id,
        username: 'alice',
        startedAt: new Date(),
        status: 'running',
      },
    })
    await prisma.blockOutboxEntry.create({
      data: {
        blockAccountRunId: accountRun.id,
        blockerId,
        blockedId,
        labelDefinitionId: labelDefinition.id,
        confidence: 0.9,
        status: 'remote_failed',
        // remote_skipped であれば terminal skip / cooldown 中になるはずの値をあえて設定し、
        // status の絞り込みが正しく remote_skipped 限定になっていることを検証する。
        remoteSkipCount: 3,
        lastRemoteSkippedAt: new Date(),
      },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      10,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).toContain(blockedId)
  })

  it('confidence 上位側が Block 済みで除外されても、maxCount まで下位の適格候補で補充する', async () => {
    const blockerId = createSyntheticId()
    await prisma.account.create({
      data: {
        id: blockerId,
        screenName: 'alice',
        displayName: 'Alice',
        followersCount: 0,
        followingCount: 0,
        tweetCount: 0,
        accountCreatedAt: new Date(),
      },
    })
    const labelDefinition = await prisma.labelDefinition.create({
      data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
    })

    // confidence 降順に 5 件の適格候補を用意し、上位 2 件 (最も confidence が高い) を
    // Block 済みにする。per-label 固定 LIMIT で先頭側だけを取得する実装だと、
    // Block 済みの 2 件が枠を占有したまま補充されず false negative になる。
    const confidences = [0.95, 0.93, 0.91, 0.89, 0.87]
    const targetIds = confidences.map(() => createSyntheticId())
    for (const [index, confidence] of confidences.entries()) {
      await prisma.account.create({
        data: {
          id: targetIds[index],
          screenName: `target${index}`,
          displayName: `Target ${index}`,
          followersCount: 0,
          followingCount: 0,
          tweetCount: 0,
          accountCreatedAt: new Date(),
        },
      })
      await seedTrueLabel(prisma, {
        accountId: targetIds[index],
        labelDefinitionId: labelDefinition.id,
        confidence,
      })
    }
    await prisma.block.create({
      data: { blockerId, blockedId: targetIds[0] },
    })
    await prisma.block.create({
      data: { blockerId, blockedId: targetIds[1] },
    })

    const candidates = await selectBlockCandidates(
      prisma,
      blockerId,
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      3,
      3,
      21_600,
    )

    expect(candidates.map((candidate) => candidate.accountId)).toEqual([
      targetIds[2],
      targetIds[3],
      targetIds[4],
    ])
  })
})

describe.skipIf(!process.env.DATABASE_URL)(
  'selectBlockCandidates の頻出度優先と飢餓対策 (DB integration)',
  () => {
    const prisma = getPrismaClient()
    const DAY_MS = 86_400_000
    const spamRule = { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] }
    const noStarvation = { frequencyWindowDays: 90, frequencyPoolSize: 500, starvationSlots: 0 }

    let blockerId: string
    let spamId: number

    async function createAccount(screenName: string): Promise<string> {
      const id = createSyntheticId()
      await prisma.account.create({
        data: {
          id,
          screenName,
          displayName: screenName,
          followersCount: 0,
          followingCount: 0,
          tweetCount: 0,
          accountCreatedAt: new Date(),
        },
      })
      return id
    }

    beforeEach(async () => {
      await prisma.tweet.deleteMany()
      await prisma.follow.deleteMany()
      await prisma.blockOutboxEntry.deleteMany()
      await prisma.blockAction.deleteMany()
      await prisma.block.deleteMany()
      await prisma.blockAccountRun.deleteMany()
      await prisma.blockRun.deleteMany()
      await prisma.accountActiveLabel.deleteMany()
      await prisma.accountLabelState.deleteMany()
      await prisma.labelRuleVersion.deleteMany()
      await prisma.accountCrawlState.deleteMany()
      await prisma.account.deleteMany()
      await prisma.labelDefinition.deleteMany()

      blockerId = await createAccount('alice')
      const spam = await prisma.labelDefinition.create({
        data: { key: 'spam', description: '架空のテスト用ラベル', currentRuleVersionNo: 1 },
      })
      spamId = spam.id
    })

    async function createTweets(accountId: string, count: number, collectedAt: Date) {
      if (count === 0) return
      await prisma.tweet.createMany({
        data: Array.from({ length: count }, () => ({
          id: createSyntheticId(),
          accountId,
          createdAt: collectedAt,
          collectedAt,
          retweetCount: 0,
          likeCount: 0,
          replyCount: 0,
          expandedUrls: [],
          cardDestinationUrls: [],
          fullText: '架空のテスト用本文',
        })),
      })
    }

    async function createCandidate(input: {
      screenName: string
      confidence: number
      recentTweets?: number
      oldTweets?: number
      labeledAt?: Date
      labelDefinitionId?: number
      ruleVersionNo?: number
    }): Promise<string> {
      const accountId = await createAccount(input.screenName)
      await seedTrueLabel(prisma, {
        accountId,
        labelDefinitionId: input.labelDefinitionId ?? spamId,
        confidence: input.confidence,
        labeledAt: input.labeledAt,
        ruleVersionNo: input.ruleVersionNo,
      })
      await createTweets(accountId, input.recentTweets ?? 0, new Date(Date.now() - DAY_MS))
      await createTweets(accountId, input.oldTweets ?? 0, new Date(Date.now() - 200 * DAY_MS))
      return accountId
    }

    async function select(
      maxCount: number,
      selection: BlockSelectionOptions,
      rule: Parameters<typeof selectBlockCandidatesWith>[2] = spamRule,
    ) {
      const candidates = await selectBlockCandidatesWith(
        prisma,
        blockerId,
        rule,
        maxCount,
        3,
        21_600,
        selection,
      )
      return candidates.map((candidate) => candidate.accountId)
    }

    it('頻出度の降順を主、confidence の降順を次点とし、頻出度 0 の候補も残す', async () => {
      const zero = await createCandidate({ screenName: 'bob', confidence: 0.99 })
      const few = await createCandidate({ screenName: 'carol', confidence: 0.95, recentTweets: 3 })
      const many = await createCandidate({ screenName: 'dave', confidence: 0.9, recentTweets: 7 })
      const manyLowConfidence = await createCandidate({
        screenName: 'erin',
        confidence: 0.85,
        recentTweets: 7,
      })

      expect(await select(4, noStarvation)).toEqual([many, manyLowConfidence, few, zero])
    })

    it('窓の外に収集されたツイートは頻出度に数えない', async () => {
      const mostlyOld = await createCandidate({
        screenName: 'bob',
        confidence: 0.9,
        recentTweets: 2,
        oldTweets: 10,
      })
      const recent = await createCandidate({
        screenName: 'carol',
        confidence: 0.85,
        recentTweets: 5,
      })

      expect(await select(2, noStarvation)).toEqual([recent, mostlyOld])
    })

    it('頻出度を数える件数の圏外にいる高頻出の候補は、頻出度順の上位に来ない', async () => {
      const top = await createCandidate({ screenName: 'bob', confidence: 0.99 })
      const second = await createCandidate({
        screenName: 'carol',
        confidence: 0.95,
        recentTweets: 1,
      })
      await createCandidate({ screenName: 'dave', confidence: 0.9, recentTweets: 50 })

      expect(
        await select(2, { frequencyWindowDays: 90, frequencyPoolSize: 2, starvationSlots: 0 }),
      ).toEqual([second, top])
    })

    it('飢餓対策枠は labeledAt が最も古い候補を、confidence が圏外でも末尾に加える', async () => {
      const frequent = await createCandidate({
        screenName: 'bob',
        confidence: 0.99,
        recentTweets: 5,
      })
      await createCandidate({ screenName: 'carol', confidence: 0.95, recentTweets: 1 })
      const waiting = await createCandidate({
        screenName: 'dave',
        confidence: 0.81,
        labeledAt: new Date('2020-01-01T00:00:00Z'),
      })

      expect(
        await select(2, { frequencyWindowDays: 90, frequencyPoolSize: 2, starvationSlots: 1 }),
      ).toEqual([frequent, waiting])
      expect(
        await select(2, { frequencyWindowDays: 90, frequencyPoolSize: 2, starvationSlots: 0 }),
      ).not.toContain(waiting)
    })

    it('飢餓対策枠と頻出度順で候補が重複せず、件数が maxCount を超えない', async () => {
      for (const [index, screenName] of ['bob', 'carol', 'dave', 'erin', 'frank'].entries()) {
        await createCandidate({
          screenName,
          confidence: 0.9 - index * 0.01,
          recentTweets: index,
          labeledAt: new Date(`2020-01-0${index + 1}T00:00:00Z`),
        })
      }

      const ids = await select(3, {
        frequencyWindowDays: 90,
        frequencyPoolSize: 500,
        starvationSlots: 2,
      })

      expect(ids).toHaveLength(3)
      expect(new Set(ids).size).toBe(3)
    })

    it('適格な候補が飢餓対策枠より少ない場合も、各候補を 1 回だけ返す', async () => {
      const only = await createCandidate({ screenName: 'bob', confidence: 0.9 })

      expect(
        await select(5, { frequencyWindowDays: 90, frequencyPoolSize: 500, starvationSlots: 3 }),
      ).toEqual([only])
    })

    it('頻出度も confidence も同じ候補は accountId の昇順で返す', async () => {
      const ids = [
        await createCandidate({ screenName: 'bob', confidence: 0.9, recentTweets: 2 }),
        await createCandidate({ screenName: 'carol', confidence: 0.9, recentTweets: 2 }),
        await createCandidate({ screenName: 'dave', confidence: 0.9, recentTweets: 2 }),
      ]
      const ascending = await prisma.account.findMany({
        where: { id: { in: ids } },
        orderBy: { id: 'asc' },
        select: { id: true },
      })

      expect(await select(3, noStarvation)).toEqual(ascending.map((account) => account.id))
    })

    it('飢餓対策枠にも既存の除外条件が効く', async () => {
      const oldest = new Date('2020-01-01T00:00:00Z')
      const replyFarming = await prisma.labelDefinition.create({
        data: {
          key: 'reply_farming',
          description: '架空のテスト用ラベル',
          currentRuleVersionNo: 1,
        },
      })
      const blocked = await createCandidate({
        screenName: 'bob',
        confidence: 0.9,
        labeledAt: oldest,
      })
      const followed = await createCandidate({
        screenName: 'carol',
        confidence: 0.9,
        labeledAt: oldest,
      })
      await createCandidate({
        screenName: 'dave',
        confidence: 0.9,
        labeledAt: oldest,
        ruleVersionNo: 2,
      })
      await createCandidate({
        screenName: 'erin',
        confidence: 0.95,
        labeledAt: oldest,
        labelDefinitionId: replyFarming.id,
      })
      const valid = await createCandidate({
        screenName: 'frank',
        confidence: 0.9,
        labeledAt: new Date('2021-01-01T00:00:00Z'),
      })
      await prisma.block.create({ data: { blockerId, blockedId: blocked } })
      await prisma.follow.create({ data: { followerId: blockerId, followeeId: followed } })

      expect(
        await select(
          5,
          { frequencyWindowDays: 90, frequencyPoolSize: 500, starvationSlots: 4 },
          {
            targetLabels: [
              { label: 'spam', confidenceThreshold: 0.8 },
              { label: 'reply_farming', confidenceThreshold: 0.8 },
            ],
          },
        ),
      ).toEqual([valid])
    })
  },
)
