import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { PrismaClient, Tweet } from './generated/prisma'
import { LabelRuleRegistry } from './labels/registry'
import type { AccountFeatureBundle, LabelRule } from './labels/types'
import * as workItemRepository from './db/analysis-work-item-repository'
import * as labelRepository from './db/label-repository'
import * as tweetRepository from './db/tweet-repository'
import * as followChurnObservationModule from './db/follow-churn-observation'
import * as replyCorpusModule from './db/reply-corpus'
import * as bioCorpusModule from './db/bio-corpus'
import * as selfReplyPromoCorpusModule from './db/self-reply-promo-corpus'
import * as evidenceRepository from './db/reply-hijack-evidence-repository'
import * as circuitBreakerModule from './relabel-storage-circuit-breaker'
import { replyHijackSwarmRule } from './labels/rules/reply-hijack-swarm'
import { ALL_LABEL_RULES } from './labels/all-rules'
import { computeRulesetSignature, type SweepState } from './relabel-sweep-state'
import {
  createRelabelWorkerContext,
  evaluateAccountRelabelItems,
  formatCycleLog,
  runRelabelWorkerCycleOnce,
  scanForStaleAccounts,
} from './relabel-worker'

function emptyLabelState(rev: number): labelRepository.AccountLabelSnapshot {
  return { rev, versions: [], active: new Map() }
}

function makeTransactionalPrisma(client: Record<string, unknown>): PrismaClient {
  const prisma = client as unknown as PrismaClient
  Object.assign(client, {
    $transaction: vi.fn((fn: (tx: PrismaClient) => Promise<unknown>) => fn(prisma)),
  })
  return prisma
}

function evaluateOptions(registry: LabelRuleRegistry) {
  return {
    registry,
    labelDefinitionIds: new Map([['test_rule', 1]]),
    duplicateReplyIndex: { countOtherAccounts: () => 0 },
    bioDuplicateIndex: { countOtherAccounts: () => 0 },
    replyHijackIndex: {
      swarmSizeFor: () => 0,
      isEligibleForScreening: () => true,
      evidenceFor: () => undefined,
    },
    selfReplyPromoIndex: { evidenceFor: () => undefined },
    concurrency: 1,
    leaseOwner: 'test-worker',
  }
}

describe('evaluateAccountRelabelItems', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // 個別のテストで上書きしない限り、全アカウントが未評価 (rev 0) の前提にする。
    vi.spyOn(labelRepository, 'loadAccountLabelStates').mockImplementation((_prisma, accountIds) =>
      Promise.resolve(new Map(accountIds.map((accountId) => [accountId, emptyLabelState(0)]))),
    )
    // 個別のテストで上書きしない限り、渡された work item は全て lease を保持し続けている前提にする。
    vi.spyOn(workItemRepository, 'claimStillLeasedWorkItemIdsForUpdate').mockImplementation(
      (_tx, input) => Promise.resolve(input.workItemIds),
    )
    // 個別のテストで上書きしない限り、期間内のプロモ投稿の DB 集計は 0 件の前提にする。
    vi.spyOn(tweetRepository, 'loadPromotedTweetCountsForAccounts').mockResolvedValue(new Map())
    // 個別のテストで上書きしない限り、follow churn の観測は無い前提にする。
    vi.spyOn(
      followChurnObservationModule,
      'loadFollowChurnObservationsForAccounts',
    ).mockResolvedValue(new Map())
  })

  it('期間内のプロモーション付きツイートの DB 集計値を bundle に渡す', async () => {
    let observed: number | undefined
    const probeRule: LabelRule = {
      key: 'promoted_count_probe',
      version: '1.0.0',
      description: 'test probe',
      evaluate(bundle: AccountFeatureBundle) {
        observed = bundle.promotedTweetCountInWindow
        return { value: false, confidence: 1, reason: 'probe' }
      },
    }
    const registry = new LabelRuleRegistry()
    registry.register(probeRule)
    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'account-1', crawlState: { recentTweetsFetchStatus: 'success' } },
          ]),
      },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    vi.spyOn(tweetRepository, 'loadPromotedTweetCountsForAccounts').mockResolvedValue(
      new Map([['account-1', 3]]),
    )
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    vi.spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts').mockResolvedValue([])
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockResolvedValue([
      { id: 1, status: 'succeeded' },
    ])

    await evaluateAccountRelabelItems(prisma, [{ id: 1, triggerId: 'account-1' } as never], {
      registry,
      labelDefinitionIds: new Map([['promoted_count_probe', 1]]),
      duplicateReplyIndex: { countOtherAccounts: () => 0 },
      bioDuplicateIndex: { countOtherAccounts: () => 0 },
      replyHijackIndex: {
        swarmSizeFor: () => 0,
        isEligibleForScreening: () => false,
        evidenceFor: () => undefined,
      },
      selfReplyPromoIndex: { evidenceFor: () => undefined },
      concurrency: 1,
      leaseOwner: 'test-worker',
    })

    expect(observed).toBe(3)
  })

  it('永続化を lease の生存確認から work item 完了まで 1 本の transaction にまとめて行う', async () => {
    const registry = new LabelRuleRegistry()
    registry.register(replyHijackSwarmRule)
    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'account-1', crawlState: { recentTweetsFetchStatus: 'success' } },
          ]),
      },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(
      new Map([
        [
          'account-1',
          [
            { id: 'reply-1', isReply: true, inReplyToTweetId: 'target-1' },
            { id: 'reply-2', isReply: true, inReplyToTweetId: 'target-1' },
            { id: 'reply-3', isReply: true, inReplyToTweetId: 'target-2' },
          ] as Tweet[],
        ],
      ]),
    )
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    const evidenceSpy = vi
      .spyOn(evidenceRepository, 'upsertReplyHijackEvidence')
      .mockResolvedValue()
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 1, status: 'succeeded' }])

    const result = await evaluateAccountRelabelItems(
      prisma,
      [{ id: 1, triggerId: 'account-1' } as never],
      {
        registry,
        labelDefinitionIds: new Map([['reply_hijack_swarm', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 5,
          isEligibleForScreening: () => true,
          evidenceFor: () => ({
            targetTweetId: 'target-1',
            swarmSize: 5,
            averageSimilarity: 0.8,
            spanHours: 3,
            replyTweetIds: ['reply-1', 'reply-2'],
          }),
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(1)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, expect.anything())
    expect(evidenceSpy).toHaveBeenCalledWith(prisma, {
      accountId: 'account-1',
      targetTweetId: 'target-1',
      ruleVersion: replyHijackSwarmRule.version,
      swarmSize: 5,
      averageSimilarity: 0.8,
      spanHours: 3,
      replyTweetIds: ['reply-1', 'reply-2'],
    })
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: 'test-worker',
    })
    // lease (5分) より十分短い timeout でサブバッチ transaction が完結する設計になっている。
    const transactionOptions = (prisma.$transaction as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as { maxWait: number; timeout: number }
    expect(transactionOptions.timeout).toBeLessThan(60_000)
    expect(transactionOptions.maxWait).toBeLessThan(transactionOptions.timeout)
  })

  it('does not persist reply-hijack evidence when the reply-ratio guard rejects the account', async () => {
    const registry = new LabelRuleRegistry()
    registry.register(replyHijackSwarmRule)
    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'account-1', crawlState: { recentTweetsFetchStatus: 'success' } },
          ]),
      },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(
      new Map([
        [
          'account-1',
          [
            { id: 'reply-1', isReply: true, inReplyToTweetId: 'target-1' },
            { id: 'post-1', isReply: false, inReplyToTweetId: null },
            { id: 'post-2', isReply: false, inReplyToTweetId: null },
          ] as Tweet[],
        ],
      ]),
    )
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    vi.spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts').mockResolvedValue([])
    const evidenceSpy = vi
      .spyOn(evidenceRepository, 'upsertReplyHijackEvidence')
      .mockResolvedValue()
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockResolvedValue([
      { id: 1, status: 'succeeded' },
    ])

    await evaluateAccountRelabelItems(prisma, [{ id: 1, triggerId: 'account-1' } as never], {
      registry,
      labelDefinitionIds: new Map([['reply_hijack_swarm', 1]]),
      duplicateReplyIndex: { countOtherAccounts: () => 0 },
      bioDuplicateIndex: { countOtherAccounts: () => 0 },
      replyHijackIndex: {
        swarmSizeFor: () => 5,
        isEligibleForScreening: () => true,
        evidenceFor: () => ({
          targetTweetId: 'target-1',
          swarmSize: 5,
          averageSimilarity: 0.8,
          spanHours: 3,
          replyTweetIds: ['reply-1'],
        }),
      },
      selfReplyPromoIndex: { evidenceFor: () => undefined },
      concurrency: 1,
      leaseOwner: 'test-worker',
    })

    expect(evidenceSpy).not.toHaveBeenCalled()
  })

  it('evidence 永続化が失敗した場合、同じ transaction 内のラベル書き込みも roll back され work item は complete しない', async () => {
    const registry = new LabelRuleRegistry()
    registry.register(replyHijackSwarmRule)
    const updateMany = vi.fn().mockResolvedValue({ count: 1 })
    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'account-1', crawlState: { recentTweetsFetchStatus: 'success' } },
          ]),
      },
      analysisWorkItem: { updateMany },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(
      new Map([
        [
          'account-1',
          [
            { id: 'reply-1', isReply: true, inReplyToTweetId: 'target-1' },
            { id: 'reply-2', isReply: true, inReplyToTweetId: 'target-1' },
            { id: 'reply-3', isReply: true, inReplyToTweetId: 'target-2' },
          ] as Tweet[],
        ],
      ]),
    )
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    vi.spyOn(evidenceRepository, 'upsertReplyHijackEvidence').mockRejectedValue(
      new Error('evidence write failed'),
    )
    const completeSpy = vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')

    const result = await evaluateAccountRelabelItems(
      prisma,
      [{ id: 1, triggerId: 'account-1' } as never],
      {
        registry,
        labelDefinitionIds: new Map([['reply_hijack_swarm', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 5,
          isEligibleForScreening: () => true,
          evidenceFor: () => ({
            targetTweetId: 'target-1',
            swarmSize: 5,
            averageSimilarity: 0.8,
            spanHours: 3,
            replyTweetIds: ['reply-1', 'reply-2'],
          }),
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    // ラベル書き込みは transaction 内で試みられるが、直後の evidence 書き込み失敗により
    // transaction 全体が roll back されるため、recordAccountLabelsBulkForAccounts が
    // 冪等な UPSERT である以上、次回の再試行でも安全にやり直せる。
    expect(result.succeeded).toBe(0)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, expect.anything())
    expect(completeSpy).not.toHaveBeenCalled()
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1] } },
      data: { lastErrorSummary: expect.stringContaining('evidence write failed') as string },
    })
  })

  it('transaction 内の生存確認で lease を失っている account はラベル・evidence を書き込まず、work item も complete しない', async () => {
    // claimStillLeasedWorkItemIdsForUpdate が FOR UPDATE SKIP LOCKED で返す id だけを
    // 書き込み対象にすることで、生存確認時点で既に lease を失っていた account の
    // 古い評価結果が誤って書き込まれないことを確認する。
    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'alice' }, { id: 'bob' }]),
      },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 12, status: 'succeeded' }])
    // alice の work item だけ lease を失っている状態を模擬する (bob は保持したまま)。
    vi.spyOn(workItemRepository, 'claimStillLeasedWorkItemIdsForUpdate').mockResolvedValue([12])

    const result = await evaluateAccountRelabelItems(
      prisma,
      [{ id: 11, triggerId: 'alice' } as never, { id: 12, triggerId: 'bob' } as never],
      {
        registry,
        labelDefinitionIds: new Map([['test_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(1)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, {
      sourceKind: 'relabel',
      expectedRevByAccountId: new Map([
        ['alice', 0],
        ['bob', 0],
      ]),
      baselineByAccountId: new Map([
        ['alice', emptyLabelState(0)],
        ['bob', emptyLabelState(0)],
      ]),
      labels: [
        {
          accountId: 'bob',
          labelDefinitionId: 1,
          method: 'test_rule',
          ruleVersion: '1.0.0',
          result: { value: true, confidence: 1, reason: 'test' },
        },
      ],
    })
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [12],
      leaseOwner: 'test-worker',
    })
  })

  it('claim 済みの work item を評価・complete まで処理する', async () => {
    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 1, status: 'succeeded' }])
    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())

    const prisma = makeTransactionalPrisma({
      account: { findMany: vi.fn().mockResolvedValue([{ id: 'alice' }]) },
    })

    const result = await evaluateAccountRelabelItems(
      prisma,
      [{ id: 1, triggerId: 'alice', availableAt: new Date() } as never],
      {
        registry,
        labelDefinitionIds: new Map([['test_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(1)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, {
      sourceKind: 'relabel',
      expectedRevByAccountId: new Map([['alice', 0]]),
      baselineByAccountId: new Map([['alice', emptyLabelState(0)]]),
      labels: [
        {
          accountId: 'alice',
          labelDefinitionId: 1,
          method: 'test_rule',
          ruleVersion: '1.0.0',
          result: { value: true, confidence: 1, reason: 'test' },
        },
      ],
    })
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: 'test-worker',
    })
  })

  it('resolves parentTweetFullText for reply tweets before evaluating rules', async () => {
    let capturedBundle: AccountFeatureBundle | undefined
    const rule: LabelRule = {
      key: 'capture_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: (bundle) => {
        capturedBundle = bundle
        return { value: false, confidence: 0.5, reason: 'test' }
      },
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockResolvedValue([
      { id: 1, status: 'succeeded' },
    ])
    vi.spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts').mockResolvedValue([])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(
      new Map([
        [
          'alice',
          [
            {
              id: 't1',
              fullText: 'reply text',
              isReply: true,
              inReplyToTweetId: 'parent1',
            } as unknown as Tweet,
          ],
        ],
      ]),
    )
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(
      new Map([['parent1', { fullText: '親ツイートの本文です', accountId: 'parent-author' }]]),
    )

    const prisma = makeTransactionalPrisma({
      account: { findMany: vi.fn().mockResolvedValue([{ id: 'alice' }]) },
    })

    await evaluateAccountRelabelItems(
      prisma,
      [{ id: 1, triggerId: 'alice', availableAt: new Date() } as never],
      {
        registry,
        labelDefinitionIds: new Map([['capture_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(capturedBundle?.recentTweets[0].parentTweetFullText).toBe('親ツイートの本文です')
  })

  it('account が既に削除されている場合は評価をスキップして succeeded 扱いにする', async () => {
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 1, status: 'succeeded' }])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())

    const prisma = makeTransactionalPrisma({
      account: { findMany: vi.fn().mockResolvedValue([]) },
    })

    const result = await evaluateAccountRelabelItems(
      prisma,
      [{ id: 1, triggerId: 'deleted-account' } as never],
      {
        registry: new LabelRuleRegistry(),
        labelDefinitionIds: new Map(),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(1)
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: 'test-worker',
    })
  })

  describe('CAS に負けたアカウント', () => {
    const casRule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    it('入力と rev を読み直して再評価し、書き込めたら work item を complete する', async () => {
      const registry = new LabelRuleRegistry()
      registry.register(casRule)
      const findMany = vi.fn().mockResolvedValue([{ id: 'alice' }])
      const prisma = makeTransactionalPrisma({ account: { findMany } })
      vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
      vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
      vi.spyOn(labelRepository, 'loadAccountLabelStates')
        .mockResolvedValueOnce(new Map([['alice', emptyLabelState(3)]]))
        .mockResolvedValueOnce(new Map([['alice', emptyLabelState(4)]]))
      const recordSpy = vi
        .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
        .mockResolvedValueOnce(['alice'])
        .mockResolvedValueOnce([])
      const completeSpy = vi
        .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
        .mockResolvedValue([{ id: 1, status: 'succeeded' }])

      const result = await evaluateAccountRelabelItems(
        prisma,
        [{ id: 1, triggerId: 'alice', availableAt: new Date() } as never],
        evaluateOptions(registry),
      )

      expect(result.succeeded).toBe(1)
      expect(findMany).toHaveBeenCalledTimes(2)
      expect(recordSpy.mock.calls.map((call) => call[1].expectedRevByAccountId)).toEqual([
        new Map([['alice', 3]]),
        new Map([['alice', 4]]),
      ])
      expect(completeSpy).toHaveBeenCalledTimes(1)
      expect(completeSpy).toHaveBeenCalledWith(prisma, {
        workItemIds: [1],
        leaseOwner: 'test-worker',
      })
    })

    it('再試行の上限を超えたら work item を complete せずに諦める', async () => {
      const registry = new LabelRuleRegistry()
      registry.register(casRule)
      const prisma = makeTransactionalPrisma({
        account: { findMany: vi.fn().mockResolvedValue([{ id: 'alice' }]) },
      })
      vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
      vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
      const recordSpy = vi
        .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
        .mockResolvedValue(['alice'])
      const completeSpy = vi
        .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
        .mockResolvedValue([])

      const result = await evaluateAccountRelabelItems(
        prisma,
        [{ id: 1, triggerId: 'alice', availableAt: new Date() } as never],
        evaluateOptions(registry),
      )

      expect(result.succeeded).toBe(0)
      expect(recordSpy).toHaveBeenCalledTimes(labelRepository.LABEL_WRITE_MAX_ATTEMPTS)
      expect(completeSpy).not.toHaveBeenCalled()
    })
  })

  it('concurrency を 2 以上に設定すると複数グループへ分割して並走する', async () => {
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockImplementation(
      (_prisma, { workItemIds }) =>
        Promise.resolve(workItemIds.map((id) => ({ id, status: 'succeeded' as const }))),
    )
    vi.spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts').mockResolvedValue([])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    const pendingResolvers: (() => void)[] = []
    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi.fn().mockImplementation(({ where }: { where: { id: { in: string[] } } }) => {
          return new Promise((resolve) => {
            pendingResolvers.push(() => {
              resolve(where.id.in.map((id) => ({ id })))
            })
          })
        }),
      },
    })

    const items = [
      { id: 1, triggerId: 'alice' },
      { id: 2, triggerId: 'bob' },
      { id: 3, triggerId: 'carol' },
      { id: 4, triggerId: 'dave' },
    ] as never[]

    const resultPromise = evaluateAccountRelabelItems(prisma, items, {
      registry: new LabelRuleRegistry(),
      labelDefinitionIds: new Map(),
      duplicateReplyIndex: { countOtherAccounts: () => 0 },
      bioDuplicateIndex: { countOtherAccounts: () => 0 },
      replyHijackIndex: {
        swarmSizeFor: () => 0,
        isEligibleForScreening: () => true,
        evidenceFor: () => undefined,
      },
      selfReplyPromoIndex: { evidenceFor: () => undefined },
      concurrency: 2,
      leaseOwner: 'test-worker',
    })

    // concurrency: 2 なら group (alice→carol) と group (bob→dave) が同時に走り出すため、
    // 両グループ先頭の account.findMany が解決前に 2 件同時に保留する。
    // concurrency: 1 の直列実行ではこの時点で保留は 1 件にしかならないため、この件数がグループ並走の検証点になる。
    // rev の取得を await してから account.findMany に進むため、マイクロタスクを流してから数える。
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(pendingResolvers).toHaveLength(2)

    while (pendingResolvers.length > 0) {
      const toResolve = pendingResolvers.splice(0)
      for (const resolve of toResolve) resolve()
      for (let i = 0; i < 10; i++) {
        await Promise.resolve()
      }
    }

    const result = await resultPromise
    expect(result.succeeded).toBe(4)
  })

  it('複数 account を 1 グループにまとめても、ラベルと直近ツイートが account ごとに正しく紐付く', async () => {
    const rule: LabelRule = {
      key: 'tweet_count_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: (bundle) => ({
        value: bundle.recentTweets.length > 0,
        confidence: 1,
        reason: bundle.recentTweets.map((tweet) => tweet.id).join(','),
      }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockImplementation(
      (_prisma, { workItemIds }) =>
        Promise.resolve(workItemIds.map((id) => ({ id, status: 'succeeded' as const }))),
    )
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(
      new Map([
        ['alice', [{ id: 'tweet-alice-1', inReplyToTweetId: null }] as never],
        ['bob', [] as never],
      ]),
    )

    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'alice' }, { id: 'bob' }]),
      },
    })

    const result = await evaluateAccountRelabelItems(
      prisma,
      [
        { id: 1, triggerId: 'alice', availableAt: new Date() } as never,
        { id: 2, triggerId: 'bob' } as never,
      ],
      {
        registry,
        labelDefinitionIds: new Map([['tweet_count_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(2)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, {
      sourceKind: 'relabel',
      expectedRevByAccountId: new Map([
        ['alice', 0],
        ['bob', 0],
      ]),
      baselineByAccountId: new Map([
        ['alice', emptyLabelState(0)],
        ['bob', emptyLabelState(0)],
      ]),
      labels: [
        {
          accountId: 'alice',
          labelDefinitionId: 1,
          method: 'tweet_count_rule',
          ruleVersion: '1.0.0',
          result: { value: true, confidence: 1, reason: 'tweet-alice-1' },
        },
        {
          accountId: 'bob',
          labelDefinitionId: 1,
          method: 'tweet_count_rule',
          ruleVersion: '1.0.0',
          result: { value: false, confidence: 1, reason: '' },
        },
      ],
    })
  })

  it('1 account のルール評価が例外を投げても、他 account は succeeded のまま完了する', async () => {
    const rule: LabelRule = {
      key: 'throwing_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: (bundle) => {
        if (bundle.account.id === 'bob') throw new Error('broken account data')
        return { value: true, confidence: 1, reason: 'test' }
      },
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockImplementation((_prisma, { workItemIds }) =>
        Promise.resolve(workItemIds.map((id) => ({ id, status: 'succeeded' as const }))),
      )
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    const updateSpy = vi.fn().mockResolvedValue({})

    const prisma = makeTransactionalPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'alice' }, { id: 'bob' }]),
      },
      analysisWorkItem: { update: updateSpy },
    })

    const result = await evaluateAccountRelabelItems(
      prisma,
      [
        { id: 1, triggerId: 'alice', availableAt: new Date() } as never,
        { id: 2, triggerId: 'bob' } as never,
      ],
      {
        registry,
        labelDefinitionIds: new Map([['throwing_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    // bob の評価失敗は alice の評価・completion を巻き込まない。
    expect(result.succeeded).toBe(1)
    expect(recordLabelsSpy).toHaveBeenCalledWith(prisma, {
      sourceKind: 'relabel',
      expectedRevByAccountId: new Map([
        ['alice', 0],
        ['bob', 0],
      ]),
      baselineByAccountId: new Map([
        ['alice', emptyLabelState(0)],
        ['bob', emptyLabelState(0)],
      ]),
      labels: [
        {
          accountId: 'alice',
          labelDefinitionId: 1,
          method: 'throwing_rule',
          ruleVersion: '1.0.0',
          result: { value: true, confidence: 1, reason: 'test' },
        },
      ],
    })
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: 'test-worker',
    })
    expect(updateSpy).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { lastErrorSummary: expect.stringContaining('broken account data') as string },
    })
  })

  it('1 グループが 10 件を超えると永続化・完了をサブバッチに分割し、1 サブバッチの失敗が他サブバッチの完了済み分を巻き込まない', async () => {
    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const items = Array.from(
      { length: 15 },
      (_, index) => ({ id: `wi-${index}`, triggerId: `account-${index}` }) as never,
    )
    const accounts = Array.from({ length: 15 }, (_, index) => ({ id: `account-${index}` }))

    const recordLabelsSpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    let completeCallCount = 0
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockImplementation((_prisma, { workItemIds }) => {
        completeCallCount++
        if (completeCallCount === 2) return Promise.reject(new Error('DB write failed'))
        return Promise.resolve(workItemIds.map((id) => ({ id, status: 'succeeded' as const })))
      })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    const updateManySpy = vi.fn().mockResolvedValue({ count: 0 })

    const prisma = makeTransactionalPrisma({
      account: { findMany: vi.fn().mockResolvedValue(accounts) },
      analysisWorkItem: { updateMany: updateManySpy },
    })

    const result = await evaluateAccountRelabelItems(prisma, items, {
      registry,
      labelDefinitionIds: new Map([['test_rule', 1]]),
      duplicateReplyIndex: { countOtherAccounts: () => 0 },
      bioDuplicateIndex: { countOtherAccounts: () => 0 },
      replyHijackIndex: {
        swarmSizeFor: () => 0,
        isEligibleForScreening: () => true,
        evidenceFor: () => undefined,
      },
      selfReplyPromoIndex: { evidenceFor: () => undefined },
      concurrency: 1,
      leaseOwner: 'test-worker',
    })

    // 15 件は 10 件・5 件の 2 サブバッチに分かれ、2 サブバッチ目の失敗は 1 サブバッチ目の 10 件を巻き込まない。
    expect(recordLabelsSpy).toHaveBeenCalledTimes(2)
    expect(completeSpy).toHaveBeenCalledTimes(2)
    expect(result.succeeded).toBe(10)
    expect(updateManySpy).toHaveBeenCalledWith({
      where: {
        id: { in: Array.from({ length: 5 }, (_, index) => `wi-${index + 10}`) },
      },
      data: { lastErrorSummary: expect.stringContaining('DB write failed') as string },
    })
  })

  it('グループの account/tweet 一括取得が失敗しても例外を外に伝播させず、グループ全体を lastErrorSummary 付きで失敗扱いにする', async () => {
    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const recordLabelsSpy = vi.spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
    const completeSpy = vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockRejectedValue(
      new Error('connection reset'),
    )
    const updateManySpy = vi.fn().mockResolvedValue({ count: 0 })

    const prisma = {
      account: { findMany: vi.fn().mockResolvedValue([{ id: 'alice' }, { id: 'bob' }]) },
      analysisWorkItem: { updateMany: updateManySpy },
    } as unknown as PrismaClient

    const result = await evaluateAccountRelabelItems(
      prisma,
      [
        { id: 1, triggerId: 'alice', availableAt: new Date() } as never,
        { id: 2, triggerId: 'bob' } as never,
      ],
      {
        registry,
        labelDefinitionIds: new Map([['test_rule', 1]]),
        duplicateReplyIndex: { countOtherAccounts: () => 0 },
        bioDuplicateIndex: { countOtherAccounts: () => 0 },
        replyHijackIndex: {
          swarmSizeFor: () => 0,
          isEligibleForScreening: () => true,
          evidenceFor: () => undefined,
        },
        selfReplyPromoIndex: { evidenceFor: () => undefined },
        concurrency: 1,
        leaseOwner: 'test-worker',
      },
    )

    expect(result.succeeded).toBe(0)
    expect(recordLabelsSpy).not.toHaveBeenCalled()
    expect(completeSpy).not.toHaveBeenCalled()
    expect(updateManySpy).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      data: { lastErrorSummary: expect.stringContaining('connection reset') as string },
    })
  })

  it('always calls recordAccountLabelsBulkForAccounts (Phase B, history-write flag removed)', async () => {
    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)
    const prisma = makeTransactionalPrisma({
      account: { findMany: vi.fn().mockResolvedValue([{ id: 'account-1' }]) },
    })
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    vi.spyOn(tweetRepository, 'findTweetContextsByIds').mockResolvedValue(new Map())
    const latestOnlySpy = vi
      .spyOn(labelRepository, 'recordAccountLabelsBulkForAccounts')
      .mockResolvedValue([])
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockResolvedValue([
      { id: 1, status: 'succeeded' },
    ])

    await evaluateAccountRelabelItems(prisma, [{ id: 1, triggerId: 'account-1' } as never], {
      registry,
      labelDefinitionIds: new Map([['test_rule', 1]]),
      duplicateReplyIndex: { countOtherAccounts: () => 0 },
      bioDuplicateIndex: { countOtherAccounts: () => 0 },
      replyHijackIndex: {
        swarmSizeFor: () => 0,
        isEligibleForScreening: () => true,
        evidenceFor: () => undefined,
      },
      selfReplyPromoIndex: { evidenceFor: () => undefined },
      concurrency: 1,
      leaseOwner: 'test-worker',
    })

    expect(latestOnlySpy).toHaveBeenCalledWith(prisma, expect.anything())
  })
})

describe('scanForStaleAccounts', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('カーソル位置から bounded 件数だけ scan し、stale な account を requestAccountRelabelBulk する', async () => {
    const requestSpy = vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    const prisma = {
      relabelScanCursor: {
        findUnique: vi.fn().mockResolvedValue({ id: 'singleton', lastScannedAccountId: null }),
        upsert: vi.fn().mockResolvedValue({}),
      },
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'acct-1' }, { id: 'acct-2' }]),
      },
    } as unknown as PrismaClient
    const staleSpy = vi
      .spyOn(labelRepository, 'findAccountIdsWithStaleLabels')
      .mockResolvedValue(['acct-1', 'acct-2'])

    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '2.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    const result = await scanForStaleAccounts(prisma, {
      registry,
      labelDefinitionIds: new Map([['test_rule', 1]]),
      batchSize: 500,
      startAfterId: null,
      persistCursor: false,
    })

    expect(result.scanned).toBe(2)
    expect(staleSpy).toHaveBeenCalledWith(
      prisma,
      ['acct-1', 'acct-2'],
      [{ labelDefinitionId: 1, ruleVersion: '2.0.0' }],
    )
    expect(requestSpy).toHaveBeenCalledWith(prisma, ['acct-1', 'acct-2'])
    expect(result.requested).toBe(2)
    expect(result.reachedEnd).toBe(false)
    expect(result.lastScannedId).toBe('acct-2')
  })

  it('excludeFromStaleScan なルールの version 変更だけでは account を stale 扱いにしない', async () => {
    const requestSpy = vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    const staleSpy = vi
      .spyOn(labelRepository, 'findAccountIdsWithStaleLabels')
      .mockResolvedValue([])
    const prisma = {
      relabelScanCursor: {
        findUnique: vi.fn().mockResolvedValue({ id: 'singleton', lastScannedAccountId: null }),
        upsert: vi.fn().mockResolvedValue({}),
      },
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'acct-1' }]),
      },
    } as unknown as PrismaClient

    const shadowRule: LabelRule = {
      key: 'shadow_rule',
      description: 'test',
      version: '0.1.0',
      excludeFromStaleScan: true,
      evaluate: () => ({ value: false, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(shadowRule)

    const result = await scanForStaleAccounts(prisma, {
      registry,
      labelDefinitionIds: new Map([['shadow_rule', 2]]),
      batchSize: 500,
      startAfterId: null,
      persistCursor: false,
    })

    expect(result.requested).toBe(0)
    expect(requestSpy).toHaveBeenCalledWith(prisma, [])
    // stale 判定対象のルールが 0 件になるため、評価対象に渡すルールは空になる。
    expect(staleSpy).toHaveBeenCalledWith(prisma, ['acct-1'], [])
  })

  it('accountIds が chunk size を超える場合、stale 判定の lookup を chunk ごとに分割する', async () => {
    vi.stubEnv('RELABELER_LABEL_LOOKUP_CHUNK_SIZE', '2')
    vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    const staleSpy = vi
      .spyOn(labelRepository, 'findAccountIdsWithStaleLabels')
      .mockResolvedValue([])
    const prisma = {
      relabelScanCursor: {
        findUnique: vi.fn().mockResolvedValue({ id: 'singleton', lastScannedAccountId: null }),
        upsert: vi.fn().mockResolvedValue({}),
      },
      account: {
        findMany: vi.fn().mockResolvedValue([{ id: 'acct-1' }, { id: 'acct-2' }, { id: 'acct-3' }]),
      },
    } as unknown as PrismaClient

    const rule: LabelRule = {
      key: 'test_rule',
      description: 'test',
      version: '1.0.0',
      evaluate: () => ({ value: true, confidence: 1, reason: 'test' }),
    }
    const registry = new LabelRuleRegistry()
    registry.register(rule)

    await scanForStaleAccounts(prisma, {
      registry,
      labelDefinitionIds: new Map([['test_rule', 1]]),
      batchSize: 500,
      startAfterId: null,
      persistCursor: false,
    })

    // chunk size 2 に対し 3 件の account なので chunk は [acct-1, acct-2] と [acct-3] の2つに分かれる。
    expect(staleSpy.mock.calls.map((call) => call[1])).toEqual([['acct-1', 'acct-2'], ['acct-3']])
  })
  it('startAfterId の次から走査し、persistCursor が true のときだけ位置を書く', async () => {
    vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    vi.spyOn(labelRepository, 'findAccountIdsWithStaleLabels').mockResolvedValue([])
    const findMany = vi.fn().mockResolvedValue([{ id: 'acct-4' }, { id: 'acct-5' }])
    const upsert = vi.fn().mockResolvedValue({})
    const findUnique = vi.fn()
    const prisma = {
      relabelScanCursor: { findUnique, upsert },
      account: { findMany },
    } as unknown as PrismaClient
    const registry = new LabelRuleRegistry()
    const options = {
      registry,
      labelDefinitionIds: new Map<string, number>(),
      batchSize: 2,
      startAfterId: 'acct-3',
    }

    await scanForStaleAccounts(prisma, { ...options, persistCursor: false })
    expect(upsert).not.toHaveBeenCalled()
    expect(findMany).toHaveBeenCalledWith({
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 2,
      skip: 1,
      cursor: { id: 'acct-3' },
    })

    await scanForStaleAccounts(prisma, { ...options, persistCursor: true })
    expect(upsert).toHaveBeenCalledWith({
      where: { id: 'singleton' },
      create: { id: 'singleton', lastScannedAccountId: 'acct-5' },
      update: { lastScannedAccountId: 'acct-5' },
    })
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('空のページを読んだら reachedEnd を返し、巻き戻して再走査しない', async () => {
    const requestSpy = vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    const findMany = vi.fn().mockResolvedValue([])
    const upsert = vi.fn()
    const prisma = {
      relabelScanCursor: { upsert },
      account: { findMany },
    } as unknown as PrismaClient

    const result = await scanForStaleAccounts(prisma, {
      registry: new LabelRuleRegistry(),
      labelDefinitionIds: new Map(),
      batchSize: 500,
      startAfterId: 'acct-9',
      persistCursor: true,
    })

    expect(result).toEqual({ scanned: 0, requested: 0, reachedEnd: true, lastScannedId: 'acct-9' })
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(requestSpy).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })
})

function makeCursorPrisma(overrides: Record<string, unknown> = {}): PrismaClient {
  return makeTransactionalPrisma({
    relabelScanCursor: {
      findUnique: vi.fn().mockResolvedValue({ id: 'singleton', lastScannedAccountId: null }),
      upsert: vi.fn().mockResolvedValue({}),
    },
    account: { findMany: vi.fn().mockResolvedValue([]) },
    analysisWorkItem: { update: vi.fn().mockResolvedValue({}) },
    ...overrides,
  })
}

function completedSweepState(overrides: Partial<SweepState> = {}): SweepState {
  return {
    sweepSignature: null,
    completedSignature: computeRulesetSignature(ALL_LABEL_RULES),
    lastSweepCompletedAt: new Date(),
    lastScannedAccountId: null,
    ...overrides,
  }
}

function setupSweepCycle(state: SweepState) {
  vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
  const peekSpy = vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([])
  const accountFindMany = vi.fn().mockResolvedValue([])
  const cursorUpsert = vi.fn().mockResolvedValue({})
  const findUnique = vi.fn().mockResolvedValue(state)
  const prisma = makeCursorPrisma({
    account: { findMany: accountFindMany },
    relabelScanCursor: { findUnique, upsert: cursorUpsert },
  })
  return { prisma, peekSpy, accountFindMany, cursorUpsert, findUnique }
}

describe('runRelabelWorkerCycleOnce', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // インデックスの再利用可否を判定する先頭行の読み取りは、個別のテストで上書きしない限り空のコーパスの前提にする。
    vi.spyOn(replyCorpusModule, 'loadReplyCorpusHead').mockResolvedValue(null)
    vi.spyOn(bioCorpusModule, 'loadBioCorpusHead').mockResolvedValue(null)
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpusHead').mockResolvedValue(null)
    vi.spyOn(labelRepository, 'loadAccountLabelStates').mockImplementation((_prisma, accountIds) =>
      Promise.resolve(new Map(accountIds.map((accountId) => [accountId, emptyLabelState(0)]))),
    )
    // 個別のテストで上書きしない限り、全アカウントが現行版で評価済み (stale なし) の前提にする。
    vi.spyOn(labelRepository, 'findAccountIdsWithStaleLabels').mockResolvedValue([])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    // 個別のテストで上書きしない限り、期間内のプロモ投稿の DB 集計は 0 件の前提にする。
    vi.spyOn(tweetRepository, 'loadPromotedTweetCountsForAccounts').mockResolvedValue(new Map())
    // 個別のテストで上書きしない限り、follow churn の観測は無い前提にする。
    vi.spyOn(
      followChurnObservationModule,
      'loadFollowChurnObservationsForAccounts',
    ).mockResolvedValue(new Map())
    // 個別のテストで上書きしない限り、渡された work item は全て lease を保持し続けている前提にする。
    vi.spyOn(workItemRepository, 'claimStillLeasedWorkItemIdsForUpdate').mockImplementation(
      (_tx, input) => Promise.resolve(input.workItemIds),
    )
    // 個別のテストで上書きしない限り、回収対象の orphan は無い前提にする。
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockResolvedValue({
      reArmed: 0,
      parkedAsFailed: 0,
    })
    // 個別のテストで上書きしない限り、storage circuit breaker は ok の前提にする。
    vi.spyOn(circuitBreakerModule, 'checkRelabelStorageCircuitBreaker').mockResolvedValue({
      status: 'ok',
      availableGib: 500,
      usedPercent: 10,
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('recoverExhaustedExpiredWorkItems を peekWorkItemCandidates より先に呼ぶ', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const callOrder: string[] = []
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockImplementation(() => {
      callOrder.push('recover')
      return Promise.resolve({ reArmed: 0, parkedAsFailed: 0 })
    })
    vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockImplementation(() => {
      callOrder.push('peek')
      return Promise.resolve([])
    })
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    // stale scan 経由で peek が複数回呼ばれる場合もあるため、recover が最初であることだけを見る。
    expect(callOrder[0]).toBe('recover')
    expect(callOrder.slice(1).every((call) => call === 'peek')).toBe(true)
  })

  it('recover で re-arm した item は同じ cycle の peek 結果に含めて処理できる', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockResolvedValue({
      reArmed: 1,
      parkedAsFailed: 0,
    })
    // recover が re-arm した item を peek がそのまま返せることを想定する
    // (実体は analysis-work-item-repository.test.ts の DB テストで検証する)。
    const peekSpy = vi
      .spyOn(workItemRepository, 'peekWorkItemCandidates')
      .mockResolvedValue([{ id: 13, triggerId: 'alice' }])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    const claimSpy = vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([])
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalled()
    expect(claimSpy).toHaveBeenCalledWith(prisma, expect.objectContaining({ ids: [13] }))
  })

  it('recoverExhaustedExpiredWorkItems が失敗しても通常の claimable drain は継続する (fail-open)', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockRejectedValue(
      new Error('recovery query timeout'),
    )
    const peekSpy = vi
      .spyOn(workItemRepository, 'peekWorkItemCandidates')
      .mockResolvedValue([{ id: 1, triggerId: 'alice' }])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    const claimSpy = vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([])
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalled()
    expect(claimSpy).toHaveBeenCalled()
  })

  it('drain backlog が worker 上限に達している間は stale scan と cursor 更新を行わない', async () => {
    vi.stubEnv('RELABELER_WORKER_BATCH_SIZE', '2')
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const peekSpy = vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([
      { id: 1, triggerId: 'alice' },
      { id: 2, triggerId: 'bob' },
    ])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([])
    const accountFindMany = vi.fn().mockResolvedValue([])
    const cursorUpsert = vi.fn().mockResolvedValue({})
    const prisma = makeCursorPrisma({
      account: { findMany: accountFindMany },
      relabelScanCursor: { findUnique: vi.fn().mockResolvedValue(null), upsert: cursorUpsert },
    })

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalledTimes(1)
    expect(accountFindMany).not.toHaveBeenCalled()
    expect(cursorUpsert).not.toHaveBeenCalled()
  })

  it('drain backlog が worker 上限未満の場合だけ stale scan 後に候補を取り直す', async () => {
    vi.stubEnv('RELABELER_WORKER_BATCH_SIZE', '2')
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const peekSpy = vi
      .spyOn(workItemRepository, 'peekWorkItemCandidates')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1, triggerId: 'alice' }])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([])
    const accountFindMany = vi.fn().mockResolvedValue([])
    const cursorUpsert = vi.fn().mockResolvedValue({})
    const prisma = makeCursorPrisma({
      account: { findMany: accountFindMany },
      relabelScanCursor: { findUnique: vi.fn().mockResolvedValue(null), upsert: cursorUpsert },
    })

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalledTimes(2)
    expect(accountFindMany).toHaveBeenCalled()
    // 状態がない初回はスイープを開始し、空のページで完了する。
    expect(cursorUpsert).toHaveBeenCalledTimes(2)
  })

  describe('全件スイープの条件', () => {
    it('シグネチャが同じで完了済み・安全網の時間内なら、Account を走査せず peek も 1 回で済む', async () => {
      const { prisma, peekSpy, accountFindMany, cursorUpsert } =
        setupSweepCycle(completedSweepState())

      await runRelabelWorkerCycleOnce(prisma)

      expect(accountFindMany).not.toHaveBeenCalled()
      expect(cursorUpsert).not.toHaveBeenCalled()
      expect(peekSpy).toHaveBeenCalledTimes(1)
    })

    it('コンテキストを渡すと、サイクルごとに RelabelScanCursor を読み直さない', async () => {
      const { prisma, findUnique } = setupSweepCycle(completedSweepState())
      const context = await createRelabelWorkerContext(prisma)

      await runRelabelWorkerCycleOnce(prisma, context)
      await runRelabelWorkerCycleOnce(prisma, context)

      expect(findUnique).toHaveBeenCalledTimes(1)
    })

    it('完了済みのシグネチャがルール集合と食い違えば、スイープを開始する', async () => {
      const { prisma, accountFindMany, cursorUpsert } = setupSweepCycle(
        completedSweepState({ completedSignature: 'stale-signature' }),
      )

      await runRelabelWorkerCycleOnce(prisma)

      expect(accountFindMany).toHaveBeenCalledTimes(1)
      expect(cursorUpsert.mock.calls[0][0]).toMatchObject({
        update: {
          sweepSignature: computeRulesetSignature(ALL_LABEL_RULES),
          lastScannedAccountId: null,
        },
      })
    })

    it('進行中のスイープは、保存された位置の次から続ける', async () => {
      const signature = computeRulesetSignature(ALL_LABEL_RULES)
      const { prisma, accountFindMany } = setupSweepCycle(
        completedSweepState({ sweepSignature: signature, lastScannedAccountId: 'acct-7' }),
      )

      await runRelabelWorkerCycleOnce(prisma)

      expect(accountFindMany.mock.calls[0][0]).toMatchObject({ skip: 1, cursor: { id: 'acct-7' } })
    })

    it('安全網の時間が経っていれば、同じシグネチャでもスイープをやり直す', async () => {
      vi.stubEnv('RELABELER_FULL_SWEEP_INTERVAL_HOURS', '1')
      const { prisma, accountFindMany } = setupSweepCycle(
        completedSweepState({ lastSweepCompletedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }),
      )

      await runRelabelWorkerCycleOnce(prisma)

      expect(accountFindMany).toHaveBeenCalledTimes(1)
    })
  })

  it('peek 候補が 0 件の場合、loadReplyCorpus・claim を一切行わない', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const peekSpy = vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([])
    const claimSpy = vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds')
    const replyCorpusSpy = vi.spyOn(replyCorpusModule, 'loadReplyCorpus')
    const bioCorpusSpy = vi.spyOn(bioCorpusModule, 'loadBioCorpus')
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalled()
    expect(claimSpy).not.toHaveBeenCalled()
    expect(replyCorpusSpy).not.toHaveBeenCalled()
    expect(bioCorpusSpy).not.toHaveBeenCalled()
  })

  it('index 構築が候補確定後・claim 前に失敗した場合、1 件も claim されず lastErrorSummary も書かれない', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([
      { id: 1, triggerId: 'alice' },
    ])
    const claimSpy = vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds')
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockRejectedValue(new Error('db timeout'))
    const updateSpy = vi.fn().mockResolvedValue({})
    const prisma = makeCursorPrisma({ analysisWorkItem: { update: updateSpy } })

    await expect(runRelabelWorkerCycleOnce(prisma)).rejects.toThrow('db timeout')

    expect(claimSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('peek した WorkItem id 集合だけを RELABELER_WORKER_CHUNK_SIZE ごとの chunk で claim し、候補外を補充しない', async () => {
    vi.stubEnv('RELABELER_WORKER_CHUNK_SIZE', '2')
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([
      { id: 1, triggerId: 'alice' },
      { id: 2, triggerId: 'bob' },
      { id: 3, triggerId: 'carol' },
    ])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockImplementation(
      (_prisma, { workItemIds }) =>
        Promise.resolve(workItemIds.map((id) => ({ id, status: 'succeeded' as const }))),
    )
    const claimSpy = vi
      .spyOn(workItemRepository, 'claimWorkItemBatchByIds')
      .mockImplementation((_prisma, { ids }) =>
        Promise.resolve(
          ids.map((id) => ({ id, triggerId: `t-${id}`, availableAt: new Date() }) as never),
        ),
      )
    const prisma = makeCursorPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    })

    await runRelabelWorkerCycleOnce(prisma)

    expect(claimSpy).toHaveBeenCalledTimes(2)
    expect(claimSpy).toHaveBeenNthCalledWith(1, prisma, expect.objectContaining({ ids: [1, 2] }))
    expect(claimSpy).toHaveBeenNthCalledWith(2, prisma, expect.objectContaining({ ids: [3] }))
  })

  it('競合で一部の候補が claim できなかった場合、その分を他の WorkItem で補充しない', async () => {
    vi.stubEnv('RELABELER_WORKER_CHUNK_SIZE', '2')
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([
      { id: 1, triggerId: 'alice' },
      { id: 2, triggerId: 'bob' },
    ])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 1, status: 'succeeded' }])
    // wi-2 は別ワーカーとの競合で SKIP LOCKED により claim できなかったことを模す。
    vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([
      { id: 1, triggerId: 'alice', availableAt: new Date() } as never,
    ])
    const prisma = makeCursorPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    })

    await runRelabelWorkerCycleOnce(prisma)

    expect(completeSpy).toHaveBeenCalledTimes(1)
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: expect.any(String),
    })
  })

  it('2 chunk 目の claim が失敗した場合、1 chunk 目は complete 済みのまま例外を再送出する (blast radius は chunk size 以下)', async () => {
    vi.stubEnv('RELABELER_WORKER_CHUNK_SIZE', '1')
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([
      { id: 1, triggerId: 'alice' },
      { id: 2, triggerId: 'bob' },
    ])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    const completeSpy = vi
      .spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk')
      .mockResolvedValue([{ id: 1, status: 'succeeded' }])
    vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds')
      .mockResolvedValueOnce([{ id: 1, triggerId: 'alice', availableAt: new Date() } as never])
      .mockRejectedValueOnce(new Error('claim crashed'))
    const prisma = makeCursorPrisma({
      account: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    })

    await expect(runRelabelWorkerCycleOnce(prisma)).rejects.toThrow('claim crashed')

    // wi-2 は claim 自体が失敗しており lease されていないため、書き残す lastErrorSummary は無い。
    // 1 chunk 目 (wi-1) は既に complete 済みで、2 chunk 目の失敗による影響を受けない。
    expect(completeSpy).toHaveBeenCalledTimes(1)
    expect(completeSpy).toHaveBeenCalledWith(prisma, {
      workItemIds: [1],
      leaseOwner: expect.any(String),
    })
  })

  it('storage circuit breakerがblockedの場合、recoverExhaustedExpiredWorkItems すら呼ばず即座に終了する', async () => {
    vi.spyOn(circuitBreakerModule, 'checkRelabelStorageCircuitBreaker').mockResolvedValue({
      status: 'blocked',
      availableGib: 50,
      usedPercent: 90,
    })
    const recoverSpy = vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems')
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    expect(recoverSpy).not.toHaveBeenCalled()
  })

  it('storage circuit breakerがwarningの場合、クレームは継続する', async () => {
    vi.spyOn(circuitBreakerModule, 'checkRelabelStorageCircuitBreaker').mockResolvedValue({
      status: 'warning',
      availableGib: 115,
      usedPercent: 76,
    })
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const peekSpy = vi.spyOn(workItemRepository, 'peekWorkItemCandidates').mockResolvedValue([])
    const prisma = makeCursorPrisma()

    await runRelabelWorkerCycleOnce(prisma)

    expect(peekSpy).toHaveBeenCalled()
  })
})

describe('runRelabelWorkerCycleOnce (常駐ワーカー)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(circuitBreakerModule, 'checkRelabelStorageCircuitBreaker').mockResolvedValue({
      status: 'ok',
      availableGib: 500,
      usedPercent: 10,
    })
    vi.spyOn(labelRepository, 'loadAccountLabelStates').mockImplementation((_prisma, accountIds) =>
      Promise.resolve(new Map(accountIds.map((accountId) => [accountId, emptyLabelState(0)]))),
    )
    vi.spyOn(labelRepository, 'findAccountIdsWithStaleLabels').mockResolvedValue([])
    vi.spyOn(tweetRepository, 'loadRecentTweetsForAccounts').mockResolvedValue(new Map())
    vi.spyOn(tweetRepository, 'loadPromotedTweetCountsForAccounts').mockResolvedValue(new Map())
    vi.spyOn(
      followChurnObservationModule,
      'loadFollowChurnObservationsForAccounts',
    ).mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'claimStillLeasedWorkItemIdsForUpdate').mockImplementation(
      (_tx, input) => Promise.resolve(input.workItemIds),
    )
    vi.spyOn(replyCorpusModule, 'loadReplyCorpusHead').mockResolvedValue(null)
    vi.spyOn(bioCorpusModule, 'loadBioCorpusHead').mockResolvedValue(null)
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpusHead').mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('アイドルのサイクルは、peek 以外の DB 読み取りも書き込みも行わない', async () => {
    const recoverSpy = vi
      .spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems')
      .mockResolvedValue({ reArmed: 0, parkedAsFailed: 0 })
    const { prisma, peekSpy, accountFindMany, cursorUpsert, findUnique } =
      setupSweepCycle(completedSweepState())
    const context = await createRelabelWorkerContext(prisma)
    findUnique.mockClear()

    const result = await runRelabelWorkerCycleOnce(prisma, context)

    expect(result).toEqual({ claimed: 0, succeeded: 0, sweepRan: false })
    expect(peekSpy).toHaveBeenCalledTimes(1)
    expect(recoverSpy).toHaveBeenCalledTimes(1)
    expect(accountFindMany).not.toHaveBeenCalled()
    expect(cursorUpsert).not.toHaveBeenCalled()
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('orphan recovery は、前回から 60 秒が経つまで再実行しない', async () => {
    const recoverSpy = vi
      .spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems')
      .mockResolvedValue({ reArmed: 0, parkedAsFailed: 0 })
    const { prisma } = setupSweepCycle(completedSweepState())
    const context = await createRelabelWorkerContext(prisma)

    await runRelabelWorkerCycleOnce(prisma, context)
    await runRelabelWorkerCycleOnce(prisma, context)
    expect(recoverSpy).toHaveBeenCalledTimes(1)

    context.lastOrphanRecoveryAtMs = Date.now() - 59_000
    await runRelabelWorkerCycleOnce(prisma, context)
    expect(recoverSpy).toHaveBeenCalledTimes(1)

    context.lastOrphanRecoveryAtMs = Date.now() - 60_000
    await runRelabelWorkerCycleOnce(prisma, context)
    expect(recoverSpy).toHaveBeenCalledTimes(2)
  })

  it('ラベル定義の確定は、コンテキストを作るときの 1 回だけで、サイクルごとに行わない', async () => {
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockResolvedValue({
      reArmed: 0,
      parkedAsFailed: 0,
    })
    const { prisma } = setupSweepCycle(completedSweepState())
    const ensureSpy = vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules')
    const context = await createRelabelWorkerContext(prisma)

    await runRelabelWorkerCycleOnce(prisma, context)
    await runRelabelWorkerCycleOnce(prisma, context)
    await runRelabelWorkerCycleOnce(prisma, context)

    expect(ensureSpy).toHaveBeenCalledTimes(1)
  })

  it('claim した件数と成功した件数を返す', async () => {
    vi.spyOn(workItemRepository, 'recoverExhaustedExpiredWorkItems').mockResolvedValue({
      reArmed: 0,
      parkedAsFailed: 0,
    })
    const { prisma, peekSpy } = setupSweepCycle(completedSweepState())
    peekSpy.mockResolvedValue([{ id: 1, triggerId: 'alice' }])
    vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([])
    vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([])
    vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus').mockResolvedValue({
      selfReplyCorpus: [],
      rootCorpus: [],
    })
    vi.spyOn(workItemRepository, 'claimWorkItemBatchByIds').mockResolvedValue([
      { id: 1, triggerId: 'alice', availableAt: new Date() } as never,
    ])
    vi.spyOn(workItemRepository, 'completeAccountRelabelWorkItemsBulk').mockResolvedValue([
      { id: 1, status: 'succeeded' },
    ])

    const result = await runRelabelWorkerCycleOnce(prisma)

    expect(result).toEqual({ claimed: 1, succeeded: 1, sweepRan: false })
  })
})

describe('formatCycleLog', () => {
  it('仕様のキーを、固定の順序と形式で 1 行に出す', () => {
    const line = formatCycleLog({
      scanned: 6000,
      requested: 3,
      sweep: 'running',
      candidates: 4,
      claimed: 4,
      succeeded: 3,
      indexCache: 'miss',
      indexBuildMs: 812,
      drainMs: 1000,
      queueDelayMs: 250,
      reflectDelayMs: 1250,
    })

    expect(line).toBe(
      'Relabel cycle: scanned=6000 requested=3 sweep=running candidates=4 claimed=4 succeeded=3 indexCache=miss indexBuildMs=812 drainMs=1000 perItemMs=250 queueDelayMs=250 reflectDelayMs=1250',
    )
  })

  it('claim が 0 件のときは perItemMs を 0 にする', () => {
    const line = formatCycleLog({
      scanned: 0,
      requested: 0,
      sweep: 'none',
      candidates: 0,
      claimed: 0,
      succeeded: 0,
      indexCache: 'none',
      indexBuildMs: 0,
      drainMs: 12,
      queueDelayMs: 0,
      reflectDelayMs: 0,
    })

    expect(line).toContain('perItemMs=0')
  })
})
