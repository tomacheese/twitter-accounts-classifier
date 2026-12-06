import { Logger } from '@book000/node-utils'
import {
  BlockActorUnavailableError,
  BlockTargetNotFoundError,
  withTwitterRetry,
  formatBlockActorUnavailableMessage,
  BLOCK_ACTOR_UNAVAILABLE_HTTP_STATUS,
  BLOCK_ACTOR_UNAVAILABLE_X_ERROR_CODE,
  type IssuedCookies,
  type OpenApiClientContext,
} from 'twitter-client'
import type { PrismaClient } from './generated/prisma'
import type { BlockerAccountConfig } from './config/load-config'
import type { BlockLimits } from './config/block-limits'
import { selectBlockCandidates, type BlockCandidate } from './db/candidate-repository'
import { recordSuccessfulBlock } from './db/block-repository'
import {
  startBlockAccountRun,
  finishBlockAccountRun,
  recordBlockAction,
} from './db/block-run-repository'
import {
  findOrCreateOutboxEntry,
  markOutboxRemoteSucceeded,
  markOutboxLocalPersisted,
  markOutboxRemoteFailed,
  markOutboxRemoteSkipped,
  type OutboxEntryRef,
} from './db/outbox-repository'
import { captureException } from './monitoring/sentry'
import type { AccountRunSummary } from './discord-notifier'

const logger = Logger.configure('block-cycle')

export interface BlockAccountCycleDependencies {
  issueCookies: (account: {
    username: string
    password: string
    otp_secret: string | null
  }) => Promise<IssuedCookies>
  createOpenApiClient: (cookies: IssuedCookies) => Promise<OpenApiClientContext>
  closeOpenApiClient: (context: OpenApiClientContext) => Promise<void>
  selectBlockCandidates: typeof selectBlockCandidates
  recordSuccessfulBlock: typeof recordSuccessfulBlock
  startBlockAccountRun: typeof startBlockAccountRun
  finishBlockAccountRun: typeof finishBlockAccountRun
  recordBlockAction: typeof recordBlockAction
  findOrCreateOutboxEntry: typeof findOrCreateOutboxEntry
  markOutboxRemoteSucceeded: typeof markOutboxRemoteSucceeded
  markOutboxLocalPersisted: typeof markOutboxLocalPersisted
  markOutboxRemoteFailed: typeof markOutboxRemoteFailed
  markOutboxRemoteSkipped: typeof markOutboxRemoteSkipped
  prisma: PrismaClient
  limits: BlockLimits
  sleepImpl?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `crawl.ts` の `syncFollowingPhase` と同じ方法 (`getUserByScreenName`) を使う。
 * @param client - ログイン済みの OpenAPI クライアント
 * @param username - 解決対象のログインアカウントのユーザー名
 * @returns 解決した `Account.id`
 */
export async function resolveOwnAccountId(
  client: OpenApiClientContext,
  username: string,
): Promise<string> {
  const response = await withTwitterRetry(() =>
    client.client.getUserApi().getUserByScreenName({ screenName: username }),
  )
  const restId = response.data.user?.restId
  if (!restId) throw new Error(`getUserByScreenName returned no user for ${username}`)
  return restId
}

/**
 * outbox entry を `createBlock` (remote) の前に確定させる。
 * これにより、Twitter 側の block 成立直後に DB 障害が起きても「成立したかどうか不明」な状態を残さず、reconciliation が Twitter 側の実態から補修できる。
 * 1 件の失敗が残りの候補の処理を止めないよう、この関数自身は例外を投げない。
 * `createBlock` とその後の `BlockAction` 記録は別々の try で囲む。両者を同じ catch にまとめると、実際にはブロックが成立した候補まで `result: 'failure'` として記録され、履行済みの操作が誤って再試行対象になる。
 * @param client - ログイン済みの OpenAPI クライアント
 * @param deps - ブロック実行に必要な依存関数一式
 * @param blockAccountRunId - 記録先の `BlockAccountRun` ID
 * @param blockerId - ブロックを実行するアカウント
 * @param candidate - ブロック対象と根拠ラベル・確信度
 * @param username - ログ・GlitchTip 報告に使うブロック実行アカウントのユーザー名
 * @returns 成功時は true、通常失敗時は false、対象不存在で処理不要なら skipped、
 * ブロック実行アカウント自体が操作不能なら actor_unavailable
 */
export async function attemptBlock(
  client: OpenApiClientContext,
  deps: BlockAccountCycleDependencies,
  blockAccountRunId: string,
  blockerId: string,
  candidate: BlockCandidate,
  username: string,
): Promise<boolean | 'skipped' | 'actor_unavailable'> {
  let outboxEntry: OutboxEntryRef
  try {
    outboxEntry = await deps.findOrCreateOutboxEntry(deps.prisma, {
      blockAccountRunId,
      blockerId,
      blockedId: candidate.accountId,
      labelDefinitionId: candidate.labelDefinitionId,
      confidence: candidate.confidence,
    })
  } catch (error) {
    logger.error(
      `Failed to create outbox entry for ${candidate.accountId} on behalf of ${blockerId}`,
      error as Error,
    )
    captureException(error, { blockerId, blockedId: candidate.accountId })
    return false
  }

  try {
    await withTwitterRetry(() => client.createBlock(candidate.accountId))
  } catch (error) {
    if (error instanceof BlockTargetNotFoundError) {
      try {
        await deps.markOutboxRemoteSkipped(deps.prisma, outboxEntry.id)
      } catch (persistError) {
        // ここで捕捉しないと、呼び出し元の候補ループに例外が伝播し、
        // 残り候補の処理と finishBlockAccountRun への到達を止めてしまう。
        logger.error(
          `Failed to persist remote_skipped for ${candidate.accountId} on behalf of ${blockerId}`,
          persistError as Error,
        )
        captureException(persistError, {
          blockerId,
          blockedId: candidate.accountId,
          targetNotFoundMessage: error.message,
        })
        return false
      }

      try {
        await deps.recordBlockAction(deps.prisma, {
          blockAccountRunId,
          blockerId,
          blockedId: candidate.accountId,
          labelDefinitionId: candidate.labelDefinitionId,
          confidence: candidate.confidence,
          result: 'skipped',
          errorMessage: error.message,
          outboxEntryId: outboxEntry.id,
        })
      } catch (persistError) {
        // remote_skipped 自体は記録済みのため、この失敗で候補ループを止めない。
        logger.error(
          `Failed to record skip action for ${candidate.accountId} on behalf of ${blockerId}`,
          persistError as Error,
        )
        captureException(persistError, { blockerId, blockedId: candidate.accountId })
      }
      return 'skipped'
    }

    if (error instanceof BlockActorUnavailableError) {
      logger.error(
        `Failed to block account ${candidate.accountId} on behalf of ${blockerId}`,
        error,
      )
      captureException(error, {
        username,
        blockerId,
        httpStatus: error.httpStatus,
        xErrorCode: error.xErrorCode,
      })
      try {
        // 永続化に失敗して false を返すと、呼び出し元が通常失敗と誤認して残り候補への createBlock を続けてしまう。
        await deps.markOutboxRemoteFailed(deps.prisma, outboxEntry.id)
        await deps.recordBlockAction(deps.prisma, {
          blockAccountRunId,
          blockerId,
          blockedId: candidate.accountId,
          labelDefinitionId: candidate.labelDefinitionId,
          confidence: candidate.confidence,
          result: 'failure',
          errorMessage: error.message,
          outboxEntryId: outboxEntry.id,
        })
      } catch (persistError) {
        logger.error(
          `Failed to persist actor_unavailable failure for ${candidate.accountId} on behalf of ${blockerId}`,
          persistError as Error,
        )
        captureException(persistError, { blockerId, blockedId: candidate.accountId })
      }
      return 'actor_unavailable'
    }

    logger.error(
      `Failed to block account ${candidate.accountId} on behalf of ${blockerId}`,
      error as Error,
    )
    captureException(error, { blockerId, blockedId: candidate.accountId })
    try {
      await deps.markOutboxRemoteFailed(deps.prisma, outboxEntry.id)
      await deps.recordBlockAction(deps.prisma, {
        blockAccountRunId,
        blockerId,
        blockedId: candidate.accountId,
        labelDefinitionId: candidate.labelDefinitionId,
        confidence: candidate.confidence,
        result: 'failure',
        errorMessage: error instanceof Error ? error.message : String(error),
        outboxEntryId: outboxEntry.id,
      })
    } catch (persistError) {
      // 通常失敗の記録に失敗しても、skip 経路と同じ方針で候補ループを止めない。
      logger.error(
        `Failed to persist remote_failed for ${candidate.accountId} on behalf of ${blockerId}`,
        persistError as Error,
      )
      captureException(persistError, { blockerId, blockedId: candidate.accountId })
    }
    return false
  }

  try {
    await deps.markOutboxRemoteSucceeded(deps.prisma, outboxEntry.id)
    await deps.recordSuccessfulBlock(deps.prisma, blockerId, candidate.accountId, blockAccountRunId)
    await deps.recordBlockAction(deps.prisma, {
      blockAccountRunId,
      blockerId,
      blockedId: candidate.accountId,
      labelDefinitionId: candidate.labelDefinitionId,
      confidence: candidate.confidence,
      result: 'success',
      errorMessage: null,
      outboxEntryId: outboxEntry.id,
    })
    await deps.markOutboxLocalPersisted(deps.prisma, outboxEntry.id)
  } catch (error) {
    logger.error(
      `Blocked account ${candidate.accountId} but failed to record it for ${blockerId}`,
      error as Error,
    )
    captureException(error, { blockerId, blockedId: candidate.accountId })
  }
  return true
}

/**
 * own account 解決に失敗した場合は候補選定以降を行わない
 * (`crawl.ts` の `syncFollowingPhase` が own account 解決失敗時に以降の phase をすべてスキップするのと同じ考え方)。
 * 認証 (`issueCookies`/`createOpenApiClient`) の失敗も同様に `failed: true` の summary を返す:
 * ここで投げたまま呼び出し元に伝播させると、その `BlockAccountRun` 行自体が作成されず
 * Discord 通知からもエラートラッキングからも見えなくなる。
 * @param deps - ブロック実行に必要な依存関数一式
 * @param account - 処理対象のアカウント設定 (`blockEnabled: true` のもののみ)
 * @param blockRunId - 今回の `BlockRun` ID
 * @returns Discord 通知に使うアカウント単位の集計
 */
export async function runBlockAccountCycle(
  deps: BlockAccountCycleDependencies,
  account: Extract<BlockerAccountConfig, { blockEnabled: true }>,
  blockRunId: string,
): Promise<AccountRunSummary> {
  const startedAt = new Date()
  const failedSummary: AccountRunSummary = {
    username: account.username,
    blockedCount: 0,
    failedCount: 0,
    failed: true,
  }

  async function recordFailedAccountRun(error: unknown): Promise<void> {
    const accountRun = await deps.startBlockAccountRun(deps.prisma, {
      blockRunId,
      username: account.username,
      startedAt,
    })
    await deps.finishBlockAccountRun(deps.prisma, accountRun.id, {
      finishedAt: new Date(),
      status: 'failed',
      candidatesCount: 0,
      blockedCount: 0,
      failedCount: 0,
      errorMessage: error instanceof Error ? error.message : String(error),
    })
  }

  let context: OpenApiClientContext
  try {
    const cookies = await deps.issueCookies({
      username: account.username,
      password: account.password,
      otp_secret: account.otpSecret,
    })
    context = await deps.createOpenApiClient(cookies)
  } catch (error) {
    logger.error(`Failed to authenticate ${account.username}, skipping block cycle`, error as Error)
    captureException(error, { username: account.username })
    await recordFailedAccountRun(error)
    return failedSummary
  }

  try {
    let blockerId: string
    try {
      blockerId = await resolveOwnAccountId(context, account.username)
    } catch (error) {
      logger.error(
        `Failed to resolve own account for ${account.username}, skipping block cycle`,
        error as Error,
      )
      captureException(error, { username: account.username })
      await recordFailedAccountRun(error)
      return failedSummary
    }

    const accountRun = await deps.startBlockAccountRun(deps.prisma, {
      blockRunId,
      username: account.username,
      startedAt,
    })

    const candidates = await deps.selectBlockCandidates(
      deps.prisma,
      blockerId,
      account.blockRule,
      deps.limits.maxPerAccountPerRun,
      deps.limits.targetNotFoundMaxAttempts,
      deps.limits.intervalSeconds,
      {
        frequencyWindowDays: deps.limits.frequencyWindowDays,
        frequencyPoolSize: deps.limits.frequencyPoolSize,
        starvationSlots: deps.limits.starvationSlots,
      },
    )

    let blockedCount = 0
    let failedCount = 0
    let actorUnavailable = false
    const sleepImpl = deps.sleepImpl ?? defaultSleep

    for (const [index, candidate] of candidates.entries()) {
      if (index > 0) await sleepImpl(deps.limits.actionDelayMs)
      const result = await attemptBlock(
        context,
        deps,
        accountRun.id,
        blockerId,
        candidate,
        account.username,
      )
      switch (result) {
        case true: {
          blockedCount++
          break
        }
        case false: {
          failedCount++
          break
        }
        case 'actor_unavailable': {
          failedCount++
          actorUnavailable = true
          break
        }
      }
      if (actorUnavailable) break
    }

    await deps.finishBlockAccountRun(deps.prisma, accountRun.id, {
      finishedAt: new Date(),
      status: actorUnavailable ? 'failed' : 'completed',
      candidatesCount: candidates.length,
      blockedCount,
      failedCount,
      errorMessage: actorUnavailable
        ? formatBlockActorUnavailableMessage(
            BLOCK_ACTOR_UNAVAILABLE_HTTP_STATUS,
            BLOCK_ACTOR_UNAVAILABLE_X_ERROR_CODE,
          )
        : null,
    })

    return { username: account.username, blockedCount, failedCount, failed: actorUnavailable }
  } finally {
    await deps.closeOpenApiClient(context)
  }
}
