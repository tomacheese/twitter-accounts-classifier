import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@book000/node-utils'
import type { AnalysisWorkItem, PrismaClient, Tweet } from './generated/prisma'
import type { AccountWithCrawlState } from './db/account-repository'
import { LabelRuleRegistry } from './labels/registry'
import { buildAccountFeatureBundle } from './labels/build-account-feature-bundle'
import type { buildDuplicateReplyIndex } from './labels/duplicate-reply-index'
import type { buildReplyHijackIndex } from './labels/reply-hijack-index'
import {
  claimStillLeasedWorkItemIdsForUpdate,
  claimWorkItemBatchByIds,
  completeAccountRelabelWorkItemsBulk,
  peekWorkItemCandidates,
  recoverExhaustedExpiredWorkItems,
  requestAccountRelabelBulk,
  type WorkItemCandidate,
} from './db/analysis-work-item-repository'
import {
  LABEL_WRITE_MAX_ATTEMPTS,
  ensureLabelDefinitionsForRules,
  findAccountIdsWithStaleLabels,
  loadAccountLabelStates,
  recordAccountLabelsBulkForAccounts,
  type AccountLabelBulkInput,
  type AccountLabelSnapshot,
} from './db/label-repository'
import { CRAWL_LIMITS } from './config/crawl-limits'
import type { buildSelfReplyPromoIndex } from './labels/self-reply-promo-index'
import {
  upsertReplyHijackEvidence,
  type ReplyHijackEvidenceInput,
} from './db/reply-hijack-evidence-repository'
import {
  loadRecentTweetsForAccounts,
  loadPromotedTweetCountsForAccounts,
  findTweetContextsByIds,
} from './db/tweet-repository'
import { PROMOTED_RECENT_WINDOW_DAYS } from './labels/rules/ad-promoted'
import type { buildBioDuplicateIndex } from './labels/bio-duplicate-index'
import {
  loadFollowChurnObservationsForAccounts,
  FOLLOW_CHURN_OBSERVATION_WINDOW_DAYS,
  type FollowChurnObservation,
} from './db/follow-churn-observation'
import { ALL_LABEL_RULES } from './labels/all-rules'
import { getPrismaClient, disconnectPrisma } from './db/client'
import { initMonitoring, captureException } from './monitoring/sentry'
import { checkRelabelStorageCircuitBreaker } from './relabel-storage-circuit-breaker'
import { RelabelIndexCache, type RelabelIndexResult } from './relabel-index-cache'
import {
  completeSweep,
  computeRulesetSignature,
  decideSweep,
  loadSweepState,
  startSweep,
  type SweepState,
} from './relabel-sweep-state'
import {
  getRelabelerFullSweepIntervalHours,
  getRelabelerIndexMaxAgeSeconds,
  getRelabelerIntervalSeconds,
  getRelabelerLabelLookupChunkSize,
  getRelabelerOrphanRecoveryBatchSize,
  getRelabelerProducerBatchSize,
  getRelabelerWorkerBatchSize,
  getRelabelerWorkerChunkSize,
  getRelabelerWorkerConcurrency,
} from './config/env'

const logger = Logger.configure('relabel-worker')

const ACCOUNT_RELABEL_KIND = 'account_relabel'
const LEASE_DURATION_MS = 5 * 60 * 1000

export interface PeekAccountRelabelCandidatesOptions {
  limit: number
}

/**
 * account_relabel kind の claim 候補を、lease を更新せず read-only で確定する。
 * 候補が 0 件のときに共有 index の構築を省くために、実際の claim より先に呼ぶ。
 * @param prisma - Prisma クライアント
 * @param options - 上限件数
 * @returns 候補 WorkItem の id・triggerId 一覧
 */
export async function peekAccountRelabelCandidates(
  prisma: PrismaClient,
  options: PeekAccountRelabelCandidatesOptions,
): Promise<WorkItemCandidate[]> {
  return peekWorkItemCandidates(prisma, { kinds: [ACCOUNT_RELABEL_KIND], limit: options.limit })
}

export interface ClaimAccountRelabelBatchByIdsOptions {
  ids: number[]
  leaseOwner: string
}

/**
 * peekAccountRelabelCandidates で固定した WorkItem id 集合のうち、渡された chunk 分だけを claim する。
 * @param prisma - Prisma クライアント
 * @param options - claim 対象の id 一覧と lease owner 名
 * @returns 実際に claim できた work item 一覧
 */
export async function claimAccountRelabelBatchByIds(
  prisma: PrismaClient,
  options: ClaimAccountRelabelBatchByIdsOptions,
): Promise<AnalysisWorkItem[]> {
  return claimWorkItemBatchByIds(prisma, {
    ids: options.ids,
    leaseOwner: options.leaseOwner,
    leaseDurationMs: LEASE_DURATION_MS,
  })
}

export interface EvaluateAccountRelabelItemsOptions {
  registry: LabelRuleRegistry
  labelDefinitionIds: Map<string, number>
  duplicateReplyIndex: ReturnType<typeof buildDuplicateReplyIndex>
  bioDuplicateIndex: ReturnType<typeof buildBioDuplicateIndex>
  replyHijackIndex: ReturnType<typeof buildReplyHijackIndex>
  selfReplyPromoIndex: ReturnType<typeof buildSelfReplyPromoIndex>
  concurrency: number
  leaseOwner: string
}

export interface EvaluateAccountRelabelItemsResult {
  succeeded: number
}

/**
 * `evaluateAccountRelabelItemGroup` がラベル永続化・work item 完了を分割する account 数。
 * グループ全体を 1 回で永続化・完了すると、その 1 回の失敗で maxAttempts を使い切った account が二度と claim も再 enqueue もされず取り残される。
 * 失敗時に失われる範囲をこのサブバッチ単位に留める。
 * ルール数との積が `recordAccountLabelsBulkForAccounts` のサブチャンク上限に収まる値にしている。
 * これにより 1 サブバッチは常に 1 回の `set_label_result` 呼び出しで書ける。
 * AccountActiveLabel は行ごとの監査トリガーを持ち、所要時間が書き込み行数に比例して伸びる。
 * timeout を延ばす案は行ロックの保持を長引かせるだけなので採らず、行数を抑えて timeout に余裕を持たせる。
 */
const ACCOUNT_RELABEL_COMPLETION_SUB_BATCH_SIZE = 10

/**
 * サブバッチ単位のラベル永続化・work item 完了を包む interactive transaction の上限 (ms)。
 * lease (5分) より十分短く保つことで、transaction 自体が原因で lease を失うことなく、
 * 失敗時は速やかに諦めて次の claim サイクルに委ねられるようにする。
 */
const SUB_BATCH_TRANSACTION_TIMEOUT_MS = 20_000
const SUB_BATCH_TRANSACTION_MAX_WAIT_MS = 10_000

/**
 * claim 済みの account_relabel work item のうち、1 グループ分 (account 複数件) を評価する。
 * account 取得・tweet 取得は、それぞれ 1 ラウンドトリップにまとめる。
 * 個々の account のルール評価は DB I/O を伴わない CPU 処理であり、try/catch で分離しているため、1 account の不正なデータでグループ全体の評価が失敗することはない。
 * サブバッチの失敗は他のサブバッチの完了済み結果を巻き込まない。
 * ラベルの書き込みは、評価入力を読む前に取得した rev との CAS で行う。
 * 別の書き込みが先に入ったアカウントは入力を読み直して再評価し、`LABEL_WRITE_MAX_ATTEMPTS` 回で打ち切る。
 * 打ち切ったアカウントの work item は完了させず、lease の失効後の再 claim に任せる。
 * @param prisma - Prisma クライアント
 * @param group - claimAccountRelabelBatchByIds で claim 済みの work item のうち 1 グループ分
 * @param options - 評価に使うルールレジストリと共有インデックス・lease owner 名
 * @param attempt - 何回目の評価か (1 始まり)
 * @returns succeeded (requeue 含む) にできた件数
 */
async function evaluateAccountRelabelItemGroup(
  prisma: PrismaClient,
  group: AnalysisWorkItem[],
  options: Omit<EvaluateAccountRelabelItemsOptions, 'concurrency'>,
  attempt = 1,
): Promise<number> {
  if (group.length === 0) return 0

  const accountIds = group.map((item) => item.triggerId)
  let labelStateByAccountId: Map<string, AccountLabelSnapshot>
  let accounts: AccountWithCrawlState[]
  let tweetsByAccountId: Map<string, Tweet[]>
  let followChurnObservationByAccountId: Map<string, FollowChurnObservation>
  let promotedCountByAccountId: Map<string, number>
  let parentTweetTextById: Map<string, string>
  let parentTweetAuthorIdById: Map<string, string>
  try {
    const followChurnSince = new Date(
      Date.now() - FOLLOW_CHURN_OBSERVATION_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    )
    const promotedSince = new Date(Date.now() - PROMOTED_RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    // 状態 (rev を含む) は評価入力を読む前に取る。入力を読んだ後に入った別の書き込みを、書き込み時の CAS で検知するため。
    labelStateByAccountId = await loadAccountLabelStates(prisma, accountIds)
    ;[accounts, tweetsByAccountId, followChurnObservationByAccountId, promotedCountByAccountId] =
      await Promise.all([
        prisma.account.findMany({
          where: { id: { in: accountIds } },
          include: { crawlState: true },
        }),
        loadRecentTweetsForAccounts(prisma, accountIds, CRAWL_LIMITS.recentTweetsPerAccount),
        loadFollowChurnObservationsForAccounts(prisma, accountIds, followChurnSince),
        loadPromotedTweetCountsForAccounts(prisma, accountIds, promotedSince),
      ])

    const allRecentTweets = [...tweetsByAccountId.values()].flat()
    const replyContextIds = [
      ...new Set(
        allRecentTweets
          .flatMap((tweet) => [tweet.inReplyToTweetId, tweet.conversationId])
          .filter((id): id is string => typeof id === 'string'),
      ),
    ]
    // labelLookupChunkSize は stale scan の chunk 済み IN 句と同じ値を流用し、
    // 大規模グループで1回の IN 句に数千件の id を渡さないようにする。
    const lookupChunkSize = getRelabelerLabelLookupChunkSize()
    parentTweetTextById = new Map()
    parentTweetAuthorIdById = new Map()
    for (let i = 0; i < replyContextIds.length; i += lookupChunkSize) {
      const chunk = replyContextIds.slice(i, i + lookupChunkSize)
      const chunkResult = await findTweetContextsByIds(prisma, chunk)
      for (const [id, context] of chunkResult) {
        parentTweetTextById.set(id, context.fullText)
        parentTweetAuthorIdById.set(id, context.accountId)
      }
    }
  } catch (error) {
    logger.error(
      `Failed to fetch account/tweet data for a group (accounts: ${group.length})`,
      error as Error,
    )
    captureException(error, { source: 'relabel-worker.evaluateAccountRelabelItems' })
    await prisma.analysisWorkItem.updateMany({
      where: { id: { in: group.map((item) => item.id) } },
      data: { lastErrorSummary: String(error).slice(0, 500) },
    })
    return 0
  }
  const accountById = new Map(accounts.map((account) => [account.id, account]))
  const expectedRevByAccountId = new Map(
    [...labelStateByAccountId].map(([accountId, state]) => [accountId, state.rev]),
  )

  const labelsByAccountId = new Map<string, AccountLabelBulkInput[]>()
  const replyHijackEvidenceByAccountId = new Map<string, ReplyHijackEvidenceInput>()
  const failedItemIds = new Set<number>()
  for (const item of group) {
    // account が既に削除されている場合、これ以上評価しようがないため succeeded 扱いで終端する。
    const account = accountById.get(item.triggerId)
    if (!account) continue
    try {
      const recentTweets = tweetsByAccountId.get(account.id) ?? []
      const bundle = buildAccountFeatureBundle(
        account,
        recentTweets,
        options.duplicateReplyIndex,
        options.bioDuplicateIndex,
        options.replyHijackIndex,
        options.selfReplyPromoIndex,
        parentTweetTextById,
        parentTweetAuthorIdById,
        followChurnObservationByAccountId.get(account.id),
        promotedCountByAccountId.get(account.id) ?? 0,
      )
      const labels: AccountLabelBulkInput[] = []
      const appliedRules = options.registry.applyAll(bundle)
      for (const { rule, result } of appliedRules) {
        const labelDefinitionId = options.labelDefinitionIds.get(rule.key)
        if (labelDefinitionId === undefined) continue
        labels.push({
          accountId: account.id,
          labelDefinitionId,
          method: rule.key,
          ruleVersion: rule.version,
          result,
        })
      }
      labelsByAccountId.set(account.id, labels)
      const positiveReplyHijackRule = appliedRules.find(
        ({ rule, result }) => rule.key === 'reply_hijack_swarm' && result.value,
      )
      if (positiveReplyHijackRule && bundle.replyHijackEvidence) {
        replyHijackEvidenceByAccountId.set(account.id, {
          accountId: account.id,
          ruleVersion: positiveReplyHijackRule.rule.version,
          ...bundle.replyHijackEvidence,
        })
      }
    } catch (error) {
      logger.error(`Failed to relabel account ${item.triggerId}`, error as Error)
      captureException(error, { source: 'relabel-worker.evaluateAccountRelabelItems' })
      failedItemIds.add(item.id)
      await prisma.analysisWorkItem
        .update({
          where: { id: item.id },
          data: { lastErrorSummary: String(error).slice(0, 500) },
        })
        .catch(() => undefined)
    }
  }

  const completableItems = group.filter((item) => !failedItemIds.has(item.id))
  let succeeded = 0
  const missedItems: AnalysisWorkItem[] = []
  for (
    let offset = 0;
    offset < completableItems.length;
    offset += ACCOUNT_RELABEL_COMPLETION_SUB_BATCH_SIZE
  ) {
    const subBatch = completableItems.slice(
      offset,
      offset + ACCOUNT_RELABEL_COMPLETION_SUB_BATCH_SIZE,
    )
    try {
      // 生存確認とラベル書き込みを別の呼び出しにすると、確認直後に lease が失効する窓が残る。
      // rev の CAS は、lease を失った worker の書き込みそのものは止めない。
      // そこで生存確認から work item 完了までを 1 本の interactive transaction にまとめる。
      // 確認は FOR UPDATE SKIP LOCKED で行い、対象行のロックを commit まで保持する。
      // 再 claim も SKIP LOCKED なのでロック中の行は取れず、書き込み完了までの間に割り込めない。
      // サブバッチを小さく保ち、この transaction を lease より十分短い timeout で終わらせる。
      const result = await prisma.$transaction(
        async (tx) => {
          const stillLeasedIds = new Set(
            await claimStillLeasedWorkItemIdsForUpdate(tx, {
              workItemIds: subBatch.map((item) => item.id),
              leaseOwner: options.leaseOwner,
            }),
          )
          const leasedSubBatch = subBatch.filter((item) => stillLeasedIds.has(item.id))
          const subBatchLabels = leasedSubBatch.flatMap(
            (item) => labelsByAccountId.get(item.triggerId) ?? [],
          )
          const missedAccountIds = new Set(
            subBatchLabels.length > 0
              ? await recordAccountLabelsBulkForAccounts(tx, {
                  sourceKind: 'relabel',
                  labels: subBatchLabels,
                  expectedRevByAccountId,
                  baselineByAccountId: labelStateByAccountId,
                })
              : [],
          )
          const writtenSubBatch = leasedSubBatch.filter(
            (item) => !missedAccountIds.has(item.triggerId),
          )
          for (const item of writtenSubBatch) {
            const evidence = replyHijackEvidenceByAccountId.get(item.triggerId)
            if (evidence) await upsertReplyHijackEvidence(tx, evidence)
          }
          const completions =
            writtenSubBatch.length > 0
              ? await completeAccountRelabelWorkItemsBulk(tx, {
                  workItemIds: writtenSubBatch.map((item) => item.id),
                  leaseOwner: options.leaseOwner,
                })
              : []
          return {
            completions,
            missed: leasedSubBatch.filter((item) => missedAccountIds.has(item.triggerId)),
          }
        },
        {
          maxWait: SUB_BATCH_TRANSACTION_MAX_WAIT_MS,
          timeout: SUB_BATCH_TRANSACTION_TIMEOUT_MS,
        },
      )
      succeeded += result.completions.length
      missedItems.push(...result.missed)
    } catch (error) {
      logger.error(
        `Failed to persist labels / complete work items for a sub-batch (accounts: ${subBatch.length})`,
        error as Error,
      )
      captureException(error, { source: 'relabel-worker.evaluateAccountRelabelItems' })
      // completeAccountRelabelWorkItemsBulk が commit 済みでレスポンスだけ失われた場合、
      // 完了した行は既に消えている。再要求で queued に戻った行にだけ書き込まれる。
      await prisma.analysisWorkItem
        .updateMany({
          where: { id: { in: subBatch.map((item) => item.id) } },
          data: { lastErrorSummary: String(error).slice(0, 500) },
        })
        .catch(() => undefined)
    }
  }

  if (missedItems.length > 0) {
    if (attempt < LABEL_WRITE_MAX_ATTEMPTS) {
      succeeded += await evaluateAccountRelabelItemGroup(prisma, missedItems, options, attempt + 1)
    } else {
      logger.warn(
        `Relabel write skipped after ${LABEL_WRITE_MAX_ATTEMPTS} CAS misses (accounts: ${missedItems.length}); left for lease expiry`,
      )
    }
  }
  return succeeded
}

/**
 * claim 済みの account_relabel work item を評価・永続化する。
 * account 取得・tweet 取得の DB I/O を concurrency 個のグループに分割し、グループ単位にまとめて実行することで 1 account ごとの往復を避ける。
 * ラベル永続化・work item 完了はグループ内でさらに小さいサブバッチに分けて行う (詳細は `evaluateAccountRelabelItemGroup` を参照)。
 * @param prisma - Prisma クライアント
 * @param items - claimAccountRelabelBatchByIds で claim 済みの work item 一覧
 * @param options - 評価に使うルールレジストリ・共有インデックス・並行度・lease owner 名
 * @returns succeeded (requeue 含む) にできた件数
 */
export async function evaluateAccountRelabelItems(
  prisma: PrismaClient,
  items: AnalysisWorkItem[],
  options: EvaluateAccountRelabelItemsOptions,
): Promise<EvaluateAccountRelabelItemsResult> {
  const concurrency = Math.max(1, options.concurrency)
  const groups: AnalysisWorkItem[][] = Array.from({ length: concurrency }, () => [])
  for (const [index, item] of items.entries()) {
    groups[index % concurrency].push(item)
  }

  const groupResults = await Promise.allSettled(
    groups.map((group) => evaluateAccountRelabelItemGroup(prisma, group, options)),
  )

  // 1 グループの DB 書き込み失敗を Promise.all で扱うと、他グループが成功していても呼び出し元まで例外が伝播し、その成功分を lastErrorSummary で失敗扱いに巻き込んでしまう。
  // 失敗したグループの work item は lease を保持したまま残るため、lease 失効後に再試行される。
  let succeeded = 0
  for (const result of groupResults) {
    if (result.status === 'fulfilled') {
      succeeded += result.value
      continue
    }
    logger.error('Relabel drain failed in a group', result.reason as Error)
    captureException(result.reason, { source: 'relabel-worker.evaluateAccountRelabelItems' })
  }

  return { succeeded }
}

interface StaleAccountRow {
  id: string
}

export interface ScanForStaleAccountsOptions {
  registry: LabelRuleRegistry
  labelDefinitionIds: Map<string, number>
  batchSize: number
  /** この id の次の account から走査する。null なら先頭から走査する。 */
  startAfterId: string | null
  /** true のとき、走査した位置を RelabelScanCursor に書く。手動 CLI は書かない。 */
  persistCursor: boolean
}

export interface ScanForStaleAccountsResult {
  scanned: number
  requested: number
  /** 走査対象がなくなった (空のページを読んだ) か。 */
  reachedEnd: boolean
  /** 次の走査の startAfterId に渡す、最後に走査した account の id。 */
  lastScannedId: string | null
}

const SCAN_CURSOR_ID = 'singleton'

/**
 * startAfterId の次から id 昇順で bounded 件数だけ Account を scan し、
 * ruleVersion が古い (account, rule) を持つ account に account_relabel を要求する。
 * 走査位置は呼び出し側が持ち、この関数は読まない。
 * @param prisma - Prisma クライアント
 * @param options - 評価対象ルール・1 回あたりの scan 件数・走査の開始位置
 * @returns scan した件数と account_relabel を要求した件数、終端に達したか、最後に走査した id
 */
export async function scanForStaleAccounts(
  prisma: PrismaClient,
  options: ScanForStaleAccountsOptions,
): Promise<ScanForStaleAccountsResult> {
  const accounts: StaleAccountRow[] = await prisma.account.findMany({
    select: { id: true },
    orderBy: { id: 'asc' },
    take: options.batchSize,
    ...(options.startAfterId === null ? {} : { skip: 1, cursor: { id: options.startAfterId } }),
  })

  if (accounts.length === 0) {
    return { scanned: 0, requested: 0, reachedEnd: true, lastScannedId: options.startAfterId }
  }

  // excludeFromStaleScan なルールは、version 変更だけで account を stale 扱いにしない。
  // crawl 時・account 変更時の通常評価はこの絞り込みと無関係にこのルールも含めて評価される。
  const rules = options.registry.getAll().filter((rule) => !rule.excludeFromStaleScan)
  const accountIds = accounts.map((account) => account.id)
  const staleRules = rules.flatMap((rule) => {
    const labelDefinitionId = options.labelDefinitionIds.get(rule.key)
    return labelDefinitionId === undefined ? [] : [{ labelDefinitionId, ruleVersion: rule.version }]
  })
  const lookupChunkSize = getRelabelerLabelLookupChunkSize()
  const staleAccountIds: string[] = []
  // 現行版で評価済みかは AccountLabelState.versions だけで決まる。
  // 評価済みのアカウントは再び stale にならず、未評価のアカウントは常に stale になる。
  for (let i = 0; i < accountIds.length; i += lookupChunkSize) {
    const chunk = accountIds.slice(i, i + lookupChunkSize)
    staleAccountIds.push(...(await findAccountIdsWithStaleLabels(prisma, chunk, staleRules)))
  }
  await requestAccountRelabelBulk(prisma, staleAccountIds)

  const lastScannedId = accountIds.at(-1) ?? options.startAfterId
  if (options.persistCursor) {
    await prisma.relabelScanCursor.upsert({
      where: { id: SCAN_CURSOR_ID },
      create: { id: SCAN_CURSOR_ID, lastScannedAccountId: lastScannedId },
      update: { lastScannedAccountId: lastScannedId },
    })
  }

  return {
    scanned: accounts.length,
    requested: staleAccountIds.length,
    reachedEnd: false,
    lastScannedId,
  }
}

export interface RelabelWorkerContext {
  /** 起動時に読み、スイープの開始・完了のたびに更新するメモリ内のスイープ状態。 */
  sweepState: SweepState
  /** 返信・bio・自己返信プロモーションのインデックスを、先頭行が動かない間は再利用するキャッシュ。 */
  indexCache: RelabelIndexCache
  registry: LabelRuleRegistry
  labelDefinitionIds: Map<string, number>
  /** 直近の orphan recovery の実行時刻 (ミリ秒)。未実行なら null。 */
  lastOrphanRecoveryAtMs: number | null
  /** 何も処理しなかったサイクルの数と、その集計を数え始めた時刻 (ミリ秒)。 */
  idleCycles: number
  idleSummaryStartedAtMs: number
}

/** orphan recovery を実行する最短の間隔。アイドル時の DB 文を増やさないためのもの。 */
const ORPHAN_RECOVERY_MIN_INTERVAL_MS = 60 * 1000
/** 何も処理しなかったサイクルの集計ログを出す間隔。 */
const IDLE_SUMMARY_INTERVAL_MS = 60 * 60 * 1000

/**
 * 常駐ワーカーがサイクル間で持ち回る状態を作る。
 * ルール集合はプロセス内で不変なので、ラベル定義の確定はここで 1 回だけ行う。
 * @param prisma - Prisma クライアント
 */
export async function createRelabelWorkerContext(
  prisma: PrismaClient,
): Promise<RelabelWorkerContext> {
  const registry = new LabelRuleRegistry()
  for (const rule of ALL_LABEL_RULES) registry.register(rule)
  const labelDefinitionIds = await ensureLabelDefinitionsForRules(prisma, registry.getAll())
  return {
    sweepState: await loadSweepState(prisma),
    indexCache: new RelabelIndexCache(getRelabelerIndexMaxAgeSeconds() * 1000),
    registry,
    labelDefinitionIds,
    lastOrphanRecoveryAtMs: null,
    idleCycles: 0,
    idleSummaryStartedAtMs: Date.now(),
  }
}

interface SweepStepResult {
  ran: boolean
  completed: boolean
  scanned: number
  requested: number
}

/**
 * ルール版の変更・安全網の時間経過・進行中のスイープのいずれかがあるときだけ、1 バッチ分走査する。
 * @param prisma - Prisma クライアント
 * @param context - スイープ状態を持つコンテキスト。状態はここで更新する
 * @param batchSize - 1 回あたりの scan 件数
 */
async function runSweepStep(
  prisma: PrismaClient,
  context: RelabelWorkerContext,
  batchSize: number,
): Promise<SweepStepResult> {
  const signature = computeRulesetSignature(context.registry.getAll())
  const now = new Date()
  const decision = decideSweep(
    context.sweepState,
    signature,
    now,
    getRelabelerFullSweepIntervalHours(),
  )
  if (decision === 'none') return { ran: false, completed: false, scanned: 0, requested: 0 }
  if (decision === 'start') {
    context.sweepState = await startSweep(prisma, signature, context.sweepState)
  }

  const result = await scanForStaleAccounts(prisma, {
    registry: context.registry,
    labelDefinitionIds: context.labelDefinitionIds,
    batchSize,
    startAfterId: context.sweepState.lastScannedAccountId,
    persistCursor: true,
  })
  context.sweepState = { ...context.sweepState, lastScannedAccountId: result.lastScannedId }
  if (result.reachedEnd) {
    context.sweepState = await completeSweep(prisma, signature, now, context.sweepState)
  }
  return {
    ran: true,
    completed: result.reachedEnd,
    scanned: result.scanned,
    requested: result.requested,
  }
}

/**
 * lease 失効後に complete も新しい request も来ず取り残された行を、claim 候補を確定する前に回収する。
 * 補助的な self-heal なので、この処理の失敗で通常の drain まで止めないよう、例外は握りつぶして続行する。
 * 前回の実行から ORPHAN_RECOVERY_MIN_INTERVAL_MS が経っていなければ何もしない。
 */
async function recoverOrphansIfDue(
  prisma: PrismaClient,
  context: RelabelWorkerContext,
): Promise<void> {
  const nowMs = Date.now()
  if (
    context.lastOrphanRecoveryAtMs !== null &&
    nowMs - context.lastOrphanRecoveryAtMs < ORPHAN_RECOVERY_MIN_INTERVAL_MS
  ) {
    return
  }
  context.lastOrphanRecoveryAtMs = nowMs
  try {
    const recovered = await recoverExhaustedExpiredWorkItems(prisma, {
      kind: ACCOUNT_RELABEL_KIND,
      batchSize: getRelabelerOrphanRecoveryBatchSize(),
    })
    if (recovered.reArmed > 0 || recovered.parkedAsFailed > 0) {
      logger.info(
        `Relabel orphan recovery: ${recovered.reArmed} re-armed, ${recovered.parkedAsFailed} parked as failed`,
      )
    }
  } catch (error) {
    logger.error('Relabel orphan recovery failed, continuing with normal drain', error as Error)
    captureException(error, { source: 'relabel-worker.recoverExhaustedExpiredWorkItems' })
  }
}

export interface RelabelCycleResult {
  claimed: number
  succeeded: number
  sweepRan: boolean
}

export interface RelabelCycleMetrics {
  scanned: number
  requested: number
  sweep: 'none' | 'running' | 'completed'
  candidates: number
  claimed: number
  succeeded: number
  indexCache: 'none' | 'hit' | 'miss'
  indexBuildMs: number
  drainMs: number
  queueDelayMs: number
  reflectDelayMs: number
}

export function formatCycleLog(metrics: RelabelCycleMetrics): string {
  const perItemMs = metrics.claimed > 0 ? Math.round(metrics.drainMs / metrics.claimed) : 0
  return [
    'Relabel cycle:',
    `scanned=${String(metrics.scanned)}`,
    `requested=${String(metrics.requested)}`,
    `sweep=${metrics.sweep}`,
    `candidates=${String(metrics.candidates)}`,
    `claimed=${String(metrics.claimed)}`,
    `succeeded=${String(metrics.succeeded)}`,
    `indexCache=${metrics.indexCache}`,
    `indexBuildMs=${String(metrics.indexBuildMs)}`,
    `drainMs=${String(metrics.drainMs)}`,
    `perItemMs=${String(perItemMs)}`,
    `queueDelayMs=${String(metrics.queueDelayMs)}`,
    `reflectDelayMs=${String(metrics.reflectDelayMs)}`,
  ].join(' ')
}

/**
 * 何も処理しなかったサイクルを数え、一定間隔ごとに集計だけをログに出す。
 * ログ量が、アイドル時のサイクル数に比例するのを避ける。
 */
function recordIdleCycle(context: RelabelWorkerContext): void {
  context.idleCycles += 1
  const nowMs = Date.now()
  if (nowMs - context.idleSummaryStartedAtMs < IDLE_SUMMARY_INTERVAL_MS) return
  logger.info(`Relabel idle: ${String(context.idleCycles)} cycles without work in the last hour`)
  context.idleCycles = 0
  context.idleSummaryStartedAtMs = nowMs
}

/**
 * 1 cycle 分の producer (必要なときだけの全件スイープ) + worker (peek → インデックスの構築または再利用 → chunk 単位の claim/evaluate) を実行する。
 * DB クライアントの確保・解放を呼び出し元に委ねているのは、
 * テストで prisma を差し替えられるようにするため。
 * @param prisma - Prisma クライアント
 * @param context - サイクル間で持ち回る状態。省略すると、この呼び出し限りの状態を新しく作る
 * @returns claim できた件数・成功した件数・スイープの走査を行ったか
 */
export async function runRelabelWorkerCycleOnce(
  prisma: PrismaClient,
  context?: RelabelWorkerContext,
): Promise<RelabelCycleResult> {
  const storageStatus = await checkRelabelStorageCircuitBreaker(prisma)
  if (storageStatus.status === 'blocked') {
    logger.warn(
      `Relabel cycle skipped: storage circuit breaker is blocked (availableGib=${String(storageStatus.availableGib)}, usedPercent=${String(storageStatus.usedPercent)})`,
    )
    return { claimed: 0, succeeded: 0, sweepRan: false }
  }
  if (storageStatus.status === 'warning') {
    logger.warn(
      `Relabel storage circuit breaker is in warning (availableGib=${String(storageStatus.availableGib)}, usedPercent=${String(storageStatus.usedPercent)}), continuing`,
    )
  }

  const workerContext = context ?? (await createRelabelWorkerContext(prisma))
  const leaseOwner = `${hostname()}-${process.pid}-${randomUUID()}`
  const concurrency = getRelabelerWorkerConcurrency()
  const totalLimit = getRelabelerWorkerBatchSize() * concurrency

  await recoverOrphansIfDue(prisma, workerContext)

  const metrics: RelabelCycleMetrics = {
    scanned: 0,
    requested: 0,
    sweep: 'none',
    candidates: 0,
    claimed: 0,
    succeeded: 0,
    indexCache: 'none',
    indexBuildMs: 0,
    drainMs: 0,
    queueDelayMs: 0,
    reflectDelayMs: 0,
  }

  let candidates = await peekAccountRelabelCandidates(prisma, { limit: totalLimit })
  if (candidates.length < totalLimit) {
    const sweep = await runSweepStep(prisma, workerContext, getRelabelerProducerBatchSize())
    if (sweep.ran) {
      metrics.scanned = sweep.scanned
      metrics.requested = sweep.requested
      metrics.sweep = sweep.completed ? 'completed' : 'running'
      candidates = await peekAccountRelabelCandidates(prisma, { limit: totalLimit })
    }
  }
  metrics.candidates = candidates.length

  if (candidates.length === 0) {
    if (metrics.sweep === 'none') {
      recordIdleCycle(workerContext)
    } else {
      logger.info(formatCycleLog(metrics))
    }
    return { claimed: 0, succeeded: 0, sweepRan: metrics.sweep !== 'none' }
  }

  const candidateWorkItemIds = candidates.map((candidate) => candidate.id)

  let indexResult: RelabelIndexResult
  try {
    indexResult = await workerContext.indexCache.get(prisma)
  } catch (error) {
    // この時点ではまだ何も claim していないため、lease されたまま残る WorkItem は 0 件のまま失敗する。
    logger.error('Relabel drain failed before any claim (index construction)', error as Error)
    captureException(error, { source: 'relabel-worker.runRelabelWorkerCycleOnce' })
    throw error
  }
  const { duplicateReplyIndex, bioDuplicateIndex, selfReplyPromoIndex, replyHijackIndex } =
    indexResult.indexes
  metrics.indexCache = indexResult.hit ? 'hit' : 'miss'
  metrics.indexBuildMs = indexResult.buildMs

  const chunkSize = getRelabelerWorkerChunkSize()
  const drainStartedAtMs = Date.now()
  try {
    for (let i = 0; i < candidateWorkItemIds.length; i += chunkSize) {
      const idsChunk = candidateWorkItemIds.slice(i, i + chunkSize)
      let claimedChunk: AnalysisWorkItem[] = []
      try {
        // 他ワーカーとの競合で一部が既に claim 済みの場合、SKIP LOCKED により自然に除外される。
        // 除外分を候補外の WorkItem で補充することはせず、次 cycle の scan/peek に委ねる。
        claimedChunk = await claimAccountRelabelBatchByIds(prisma, { ids: idsChunk, leaseOwner })
        if (claimedChunk.length === 0) continue
        metrics.claimed += claimedChunk.length
        const oldestAvailableAtMs = Math.min(
          ...claimedChunk.map((item) => item.availableAt.getTime()),
        )
        metrics.queueDelayMs = Math.max(metrics.queueDelayMs, Date.now() - oldestAvailableAtMs)

        const evaluateResult = await evaluateAccountRelabelItems(prisma, claimedChunk, {
          registry: workerContext.registry,
          labelDefinitionIds: workerContext.labelDefinitionIds,
          duplicateReplyIndex,
          bioDuplicateIndex,
          selfReplyPromoIndex,
          replyHijackIndex,
          concurrency,
          leaseOwner,
        })
        metrics.succeeded += evaluateResult.succeeded
        metrics.reflectDelayMs = Math.max(metrics.reflectDelayMs, Date.now() - oldestAvailableAtMs)
      } catch (error) {
        // 取り残されるのはこの chunk の claim 済み item だけであり、既に complete 済みの
        // 前段の chunk は影響を受けない。claim 自体が失敗した場合は何も lease されていない。
        logger.error(
          `Relabel drain failed in a chunk (claimed so far: ${metrics.claimed}, succeeded so far: ${metrics.succeeded})`,
          error as Error,
        )
        captureException(error, { source: 'relabel-worker.runRelabelWorkerCycleOnce' })
        if (claimedChunk.length > 0) {
          await Promise.all(
            claimedChunk.map((item) =>
              prisma.analysisWorkItem
                .update({
                  where: { id: item.id },
                  data: { lastErrorSummary: String(error).slice(0, 500) },
                })
                .catch(() => undefined),
            ),
          )
        }
        throw error
      }
    }
  } finally {
    metrics.drainMs = Date.now() - drainStartedAtMs
    logger.info(formatCycleLog(metrics))
  }
  return {
    claimed: metrics.claimed,
    succeeded: metrics.succeeded,
    sweepRan: metrics.sweep !== 'none',
  }
}

export interface RelabelWorkerLoopOptions {
  /** 処理するものがなかったとき・失敗したときに、次のサイクルまで待つ時間 (ミリ秒)。 */
  intervalMs: number
  /** 中断されたら、実行中のサイクルを終えてからループを抜ける。 */
  signal: AbortSignal
}

export interface RelabelWorkerLoopDeps {
  createContext: (prisma: PrismaClient) => Promise<RelabelWorkerContext>
  runCycle: (prisma: PrismaClient, context: RelabelWorkerContext) => Promise<RelabelCycleResult>
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Node のタイマーが受け付ける最大の待ち時間。超えると 1 ミリ秒に丸められ、待たずに空回りする。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 経過時間か中断のどちらか早いほうで解決する。停止の要求が待ち時間の分だけ遅れないようにする。 */
async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  // 中断は AbortError での拒否になるが、停止を待つ側にとっては正常な解決である。
  await delay(Math.min(ms, MAX_TIMER_DELAY_MS), undefined, { signal }).catch(() => undefined)
}

const DEFAULT_LOOP_DEPS: RelabelWorkerLoopDeps = {
  createContext: createRelabelWorkerContext,
  runCycle: runRelabelWorkerCycleOnce,
  sleep: sleepUnlessAborted,
}

/**
 * relabel のサイクルを、停止の要求があるまで回し続ける。
 * 成功が 1 件以上あるか、スイープの走査を行ったサイクルの次は待たずに進み、それ以外 (アイドル・成功 0・例外) は待ってから次へ進む。
 * 例外は記録して続行する。コンテキストの作成に失敗した場合も、待って作り直す。
 * @param prisma - Prisma クライアント
 * @param options - 待ち時間と中断のシグナル
 * @param deps - テストで差し替えるための依存
 */
export async function runRelabelWorkerLoop(
  prisma: PrismaClient,
  options: RelabelWorkerLoopOptions,
  deps?: RelabelWorkerLoopDeps,
): Promise<void> {
  const { createContext, runCycle, sleep } = deps ?? DEFAULT_LOOP_DEPS
  let context: RelabelWorkerContext | undefined
  while (!options.signal.aborted) {
    let didWork = false
    try {
      context ??= await createContext(prisma)
      const result = await runCycle(prisma, context)
      // スイープの走査も進捗として扱い、1 ページごとに待たずに続けて全件を走査する。
      didWork = result.succeeded > 0 || result.sweepRan
    } catch (error) {
      logger.error('Relabel worker cycle failed', error as Error)
      captureException(error, { source: 'relabel-worker.runRelabelWorkerLoop' })
    }
    if (!didWork) await sleep(options.intervalMs, options.signal)
  }
}

async function main(): Promise<void> {
  const controller = new AbortController()
  const stop = () => {
    logger.info('Relabel worker received a stop signal, finishing the current cycle')
    controller.abort()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  const prisma = getPrismaClient()
  try {
    await runRelabelWorkerLoop(prisma, {
      intervalMs: getRelabelerIntervalSeconds() * 1000,
      signal: controller.signal,
    })
  } finally {
    await disconnectPrisma()
  }
}

// このモジュールを import しただけでは実際のループが走らないようにするガード。
// 直接実行 (`node dist/relabel-worker.js`)した場合のみ動作する。require/module は、
// CommonJS を採用する本プロジェクトでこれを判定するのに適した手段である。
// eslint-disable-next-line unicorn/prefer-module
if (require.main === module) {
  initMonitoring()
  main().catch((error: unknown) => {
    logger.error('Relabel worker failed', error as Error)
    captureException(error)
    process.exitCode = 1
  })
}
