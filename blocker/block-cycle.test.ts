import { describe, expect, it, vi } from 'vitest'
import { BlockTargetNotFoundError } from 'twitter-client'
import { runBlockAccountCycle, attemptBlock } from './block-cycle'
import type { BlockerAccountConfig } from './config/load-config'

function createMockClient() {
  return {
    client: {
      getUserApi: vi.fn().mockReturnValue({
        getUserByScreenName: vi.fn().mockResolvedValue({ data: { user: { restId: 'blocker-1' } } }),
      }),
    },
    createBlock: vi.fn().mockResolvedValue(undefined),
  }
}

function baseAccount(): Extract<BlockerAccountConfig, { blockEnabled: true }> {
  return {
    email: 'a@example.com',
    username: 'alice',
    password: 'p',
    otpSecret: null,
    blockEnabled: true,
    blockRule: { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
  }
}

function fakeDeps(overrides: Partial<Record<string, unknown>> = {}) {
  const client = {
    client: {
      getUserApi: vi.fn().mockReturnValue({
        getUserByScreenName: vi.fn().mockResolvedValue({ data: { user: { restId: 'blocker-1' } } }),
      }),
    },
    createBlock: vi.fn().mockResolvedValue(undefined),
  }
  return {
    issueCookies: vi.fn().mockResolvedValue({ ct0: 'c0', authToken: 'a0' }),
    createOpenApiClient: vi.fn().mockResolvedValue(client),
    closeOpenApiClient: vi.fn().mockResolvedValue(undefined),
    selectBlockCandidates: vi.fn().mockResolvedValue([]),
    recordSuccessfulBlock: vi.fn().mockResolvedValue(undefined),
    startBlockAccountRun: vi.fn().mockResolvedValue({ id: 'account-run-1' }),
    finishBlockAccountRun: vi.fn().mockResolvedValue(undefined),
    recordBlockAction: vi.fn().mockResolvedValue(undefined),
    findOrCreateOutboxEntry: vi
      .fn()
      .mockResolvedValue({ id: 'outbox-1', status: 'pending_remote' }),
    markOutboxRemoteSucceeded: vi.fn().mockResolvedValue(undefined),
    markOutboxLocalPersisted: vi.fn().mockResolvedValue(undefined),
    markOutboxRemoteFailed: vi.fn().mockResolvedValue(undefined),
    markOutboxRemoteSkipped: vi.fn().mockResolvedValue(undefined),
    prisma: {},
    limits: {
      intervalSeconds: 21_600,
      actionDelayMs: 0,
      maxPerAccountPerRun: 50,
      targetNotFoundMaxAttempts: 3,
      frequencyWindowDays: 90,
      frequencyPoolSize: 500,
      starvationSlots: 10,
    },
    sleepImpl: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

describe('runBlockAccountCycle', () => {
  it('resolves the own account id via getUserByScreenName before selecting candidates', async () => {
    const deps = fakeDeps()

    await runBlockAccountCycle(deps as never, baseAccount(), 'run-1')

    expect(deps.selectBlockCandidates).toHaveBeenCalledWith(
      deps.prisma,
      'blocker-1',
      { targetLabels: [{ label: 'spam', confidenceThreshold: 0.8 }] },
      50,
      3,
      21_600,
      { frequencyWindowDays: 90, frequencyPoolSize: 500, starvationSlots: 10 },
    )
  })

  it('blocks each candidate sequentially and records success/failure independently', async () => {
    const candidates = [
      { accountId: 'spam-1', labelDefinitionId: 3, confidence: 0.95 },
      { accountId: 'spam-2', labelDefinitionId: 3, confidence: 0.9 },
    ]
    const client = {
      client: {
        getUserApi: vi.fn().mockReturnValue({
          getUserByScreenName: vi
            .fn()
            .mockResolvedValue({ data: { user: { restId: 'blocker-1' } } }),
        }),
      },
      createBlock: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('rate limited')),
    }
    const deps = fakeDeps({
      createOpenApiClient: vi.fn().mockResolvedValue(client),
      selectBlockCandidates: vi.fn().mockResolvedValue(candidates),
    })

    const summary = await runBlockAccountCycle(deps as never, baseAccount(), 'run-1')

    expect(client.createBlock).toHaveBeenNthCalledWith(1, 'spam-1')
    expect(client.createBlock).toHaveBeenNthCalledWith(2, 'spam-2')
    expect(deps.recordSuccessfulBlock).toHaveBeenCalledWith(
      deps.prisma,
      'blocker-1',
      'spam-1',
      'account-run-1',
    )
    expect(deps.recordSuccessfulBlock).toHaveBeenCalledTimes(1)
    expect(deps.recordBlockAction).toHaveBeenCalledWith(
      deps.prisma,
      expect.objectContaining({ blockedId: 'spam-1', result: 'success' }),
    )
    expect(deps.recordBlockAction).toHaveBeenCalledWith(
      deps.prisma,
      expect.objectContaining({ blockedId: 'spam-2', result: 'failure' }),
    )
    expect(summary).toEqual({ username: 'alice', blockedCount: 1, failedCount: 1, failed: false })
  })

  it('waits actionDelayMs between block attempts', async () => {
    const candidates = [
      { accountId: 'spam-1', labelDefinitionId: 3, confidence: 0.95 },
      { accountId: 'spam-2', labelDefinitionId: 3, confidence: 0.9 },
    ]
    const deps = fakeDeps({
      selectBlockCandidates: vi.fn().mockResolvedValue(candidates),
      limits: {
        intervalSeconds: 21_600,
        actionDelayMs: 2000,
        maxPerAccountPerRun: 50,
        targetNotFoundMaxAttempts: 3,
        frequencyWindowDays: 90,
        frequencyPoolSize: 500,
        starvationSlots: 10,
      },
    })

    await runBlockAccountCycle(deps as never, baseAccount(), 'run-1')

    expect(deps.sleepImpl).toHaveBeenCalledWith(2000)
  })

  it('1件目の remote_skipped 永続化が失敗しても2件目以降の候補処理と finishBlockAccountRun を継続する', async () => {
    const candidates = [
      { accountId: 'spam-1', labelDefinitionId: 3, confidence: 0.95 },
      { accountId: 'spam-2', labelDefinitionId: 3, confidence: 0.9 },
    ]
    const client = {
      client: {
        getUserApi: vi.fn().mockReturnValue({
          getUserByScreenName: vi
            .fn()
            .mockResolvedValue({ data: { user: { restId: 'blocker-1' } } }),
        }),
      },
      createBlock: vi
        .fn()
        .mockRejectedValueOnce(new BlockTargetNotFoundError('spam-1'))
        .mockResolvedValueOnce(undefined),
    }
    const deps = fakeDeps({
      createOpenApiClient: vi.fn().mockResolvedValue(client),
      selectBlockCandidates: vi.fn().mockResolvedValue(candidates),
      markOutboxRemoteSkipped: vi.fn().mockRejectedValue(new Error('db down')),
    })

    const summary = await runBlockAccountCycle(deps as never, baseAccount(), 'run-1')

    expect(client.createBlock).toHaveBeenNthCalledWith(1, 'spam-1')
    expect(client.createBlock).toHaveBeenNthCalledWith(2, 'spam-2')
    expect(deps.finishBlockAccountRun).toHaveBeenCalledWith(
      deps.prisma,
      'account-run-1',
      expect.objectContaining({ status: 'completed', candidatesCount: 2 }),
    )
    expect(summary).toEqual({ username: 'alice', blockedCount: 1, failedCount: 1, failed: false })
  })

  it('returns a failed summary and skips candidate selection when own account resolution fails', async () => {
    const client = {
      client: {
        getUserApi: vi.fn().mockReturnValue({
          getUserByScreenName: vi.fn().mockRejectedValue(new Error('not found')),
        }),
      },
      createBlock: vi.fn(),
    }
    const deps = fakeDeps({ createOpenApiClient: vi.fn().mockResolvedValue(client) })

    const summary = await runBlockAccountCycle(deps as never, baseAccount(), 'run-1')

    expect(deps.selectBlockCandidates).not.toHaveBeenCalled()
    expect(summary).toEqual({ username: 'alice', blockedCount: 0, failedCount: 0, failed: true })
  })
})

describe('attemptBlock', () => {
  it('createBlock 実行前に outbox entry を pending_remote で作成する', async () => {
    const deps = fakeDeps()
    const callOrder: string[] = []
    // vi.mocked() を使わず直接モックする (no-misused-promises 回避)
    deps.findOrCreateOutboxEntry.mockImplementation(() => {
      callOrder.push('outbox_created')
      return Promise.resolve({ id: 'outbox-1', status: 'pending_remote' })
    })
    const client = createMockClient()
    client.createBlock.mockImplementation(() => {
      callOrder.push('remote_block_called')
      return Promise.resolve()
    })

    await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(callOrder).toEqual(['outbox_created', 'remote_block_called'])
  })

  it('createBlock 失敗時は outbox entry を remote_failed にする', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    const client = createMockClient()
    vi.mocked(client.createBlock).mockRejectedValue(new Error('boom'))

    await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(deps.markOutboxRemoteFailed).toHaveBeenCalledWith(deps.prisma, 'outbox-1')
  })

  it('outbox entry の作成に失敗しても例外を投げず false を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockRejectedValue(new Error('db down'))
    const client = createMockClient()

    const succeeded = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(succeeded).toBe(false)
    expect(client.createBlock).not.toHaveBeenCalled()
  })

  it('createBlock 成功時は outbox entry を remote_succeeded → local_persisted の順に進める', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    const client = createMockClient()

    const succeeded = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(succeeded).toBe(true)
    expect(deps.markOutboxRemoteSucceeded).toHaveBeenCalledWith(deps.prisma, 'outbox-1')
    expect(deps.recordBlockAction).toHaveBeenCalledWith(
      deps.prisma,
      expect.objectContaining({ outboxEntryId: 'outbox-1', result: 'success' }),
    )
    expect(deps.markOutboxLocalPersisted).toHaveBeenCalledWith(deps.prisma, 'outbox-1')
  })

  it('createBlock 成功後の記録が失敗しても例外を投げず true を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    vi.mocked(deps.markOutboxRemoteSucceeded).mockRejectedValue(new Error('db down'))
    const client = createMockClient()

    const succeeded = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(succeeded).toBe(true)
  })

  it('BlockTargetNotFoundError かつ永続化 (markOutboxRemoteSkipped) が失敗しても例外を投げず false を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    vi.mocked(deps.markOutboxRemoteSkipped).mockRejectedValue(new Error('db down'))
    const client = createMockClient()
    vi.mocked(client.createBlock).mockRejectedValue(new BlockTargetNotFoundError('blocked-1'))

    const result = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(result).toBe(false)
  })

  it('BlockTargetNotFoundError かつ永続化が成功すれば remote_skipped として記録し skipped を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    const client = createMockClient()
    vi.mocked(client.createBlock).mockRejectedValue(new BlockTargetNotFoundError('blocked-1'))

    const result = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(result).toBe('skipped')
    expect(deps.markOutboxRemoteSkipped).toHaveBeenCalledWith(deps.prisma, 'outbox-1')
    expect(deps.recordBlockAction).toHaveBeenCalledWith(
      deps.prisma,
      expect.objectContaining({ blockedId: 'blocked-1', result: 'skipped' }),
    )
  })

  it('BlockTargetNotFoundError で remote_skipped 記録後の recordBlockAction 失敗時も skipped を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    vi.mocked(deps.recordBlockAction).mockRejectedValue(new Error('db down'))
    const client = createMockClient()
    vi.mocked(client.createBlock).mockRejectedValue(new BlockTargetNotFoundError('blocked-1'))

    const result = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(result).toBe('skipped')
    expect(deps.markOutboxRemoteSkipped).toHaveBeenCalledWith(deps.prisma, 'outbox-1')
  })

  it('createBlock 失敗時の永続化 (markOutboxRemoteFailed) が失敗しても例外を投げず false を返す', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.findOrCreateOutboxEntry).mockResolvedValue({
      id: 'outbox-1',
      status: 'pending_remote',
    })
    vi.mocked(deps.markOutboxRemoteFailed).mockRejectedValue(new Error('db down'))
    const client = createMockClient()
    vi.mocked(client.createBlock).mockRejectedValue(new Error('boom'))

    const result = await attemptBlock(
      client as never,
      deps as never,
      'bar-1',
      'blocker-1',
      {
        accountId: 'blocked-1',
        labelDefinitionId: 1,
        confidence: 0.9,
      },
      'alice',
    )

    expect(result).toBe(false)
  })
})
