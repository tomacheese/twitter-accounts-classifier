import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from './generated/prisma'
import {
  runRelabelWorkerLoop,
  type RelabelCycleResult,
  type RelabelWorkerContext,
  type RelabelWorkerLoopDeps,
} from './relabel-worker'

const prisma = {} as PrismaClient
const context = { marker: 'context' } as unknown as RelabelWorkerContext
const INTERVAL_MS = 1000

const idle: RelabelCycleResult = { claimed: 0, succeeded: 0, sweepRan: false }
const worked: RelabelCycleResult = { claimed: 2, succeeded: 2, sweepRan: false }

function makeDeps(runCycle: RelabelWorkerLoopDeps['runCycle'], controller: AbortController) {
  const createContext = vi.fn().mockResolvedValue(context)
  const sleep = vi.fn().mockResolvedValue(undefined)
  return { createContext, sleep, deps: { createContext, runCycle, sleep }, controller }
}

describe('runRelabelWorkerLoop', () => {
  it('サイクルが例外で失敗しても、待ってから次のサイクルへ進む', async () => {
    const controller = new AbortController()
    const runCycle = vi
      .fn()
      .mockRejectedValueOnce(new Error('cycle crashed'))
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve(idle)
      })
    const { deps, sleep } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(runCycle).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(INTERVAL_MS, controller.signal)
  })

  it('成功が 1 件以上あったサイクルの次は待たず、成功 0 のサイクルの次は待つ', async () => {
    const controller = new AbortController()
    const claimedButFailed: RelabelCycleResult = { claimed: 3, succeeded: 0, sweepRan: false }
    const runCycle = vi
      .fn()
      .mockResolvedValueOnce(worked)
      .mockResolvedValueOnce(claimedButFailed)
      .mockResolvedValueOnce(idle)
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve(worked)
      })
    const { deps, sleep } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(runCycle).toHaveBeenCalledTimes(4)
    // 待つのは 2 回目 (成功 0) と 3 回目 (アイドル) の後だけ。
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('スイープの走査を行ったサイクルの次は、work item の成功がなくても待たない', async () => {
    const controller = new AbortController()
    const sweeping: RelabelCycleResult = { claimed: 0, succeeded: 0, sweepRan: true }
    const runCycle = vi
      .fn()
      .mockResolvedValueOnce(sweeping)
      .mockResolvedValueOnce(sweeping)
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve(idle)
      })
    const { deps, sleep } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(runCycle).toHaveBeenCalledTimes(3)
    // 待つのは、アイドルだった最後のサイクルの後だけ。
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('停止が要求されたら、実行中のサイクルを完了してから新しいサイクルを始めずに終了する', async () => {
    const controller = new AbortController()
    let finished = false
    const runCycle = vi.fn().mockImplementation(async () => {
      controller.abort()
      await Promise.resolve()
      finished = true
      return worked
    })
    const { deps } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(finished).toBe(true)
    expect(runCycle).toHaveBeenCalledTimes(1)
  })

  it('開始前に停止が要求されていれば、何も実行しない', async () => {
    const controller = new AbortController()
    controller.abort()
    const runCycle = vi.fn()
    const { deps, createContext } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(createContext).not.toHaveBeenCalled()
    expect(runCycle).not.toHaveBeenCalled()
  })

  it('コンテキストは 1 回だけ作り、全サイクルで同じものを渡す', async () => {
    const controller = new AbortController()
    const runCycle = vi
      .fn()
      .mockResolvedValueOnce(worked)
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve(worked)
      })
    const { deps, createContext } = makeDeps(runCycle, controller)

    await runRelabelWorkerLoop(prisma, { intervalMs: INTERVAL_MS, signal: controller.signal }, deps)

    expect(createContext).toHaveBeenCalledTimes(1)
    expect(runCycle.mock.calls.map((call: unknown[]) => call[1])).toEqual([context, context])
  })

  it('コンテキストの作成に失敗したら、待ってから作り直す', async () => {
    const controller = new AbortController()
    const runCycle = vi.fn().mockImplementationOnce(() => {
      controller.abort()
      return Promise.resolve(worked)
    })
    const createContext = vi
      .fn()
      .mockRejectedValueOnce(new Error('db unavailable'))
      .mockResolvedValueOnce(context)
    const sleep = vi.fn().mockResolvedValue(undefined)

    await runRelabelWorkerLoop(
      prisma,
      { intervalMs: INTERVAL_MS, signal: controller.signal },
      { createContext, runCycle, sleep },
    )

    expect(createContext).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(runCycle).toHaveBeenCalledTimes(1)
  })
})
