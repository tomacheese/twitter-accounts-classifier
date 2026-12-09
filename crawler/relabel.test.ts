import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from './generated/prisma'
import { LabelRuleRegistry } from './labels/registry'
import * as workItemRepository from './db/analysis-work-item-repository'
import * as labelRepository from './db/label-repository'
import * as relabelWorker from './relabel-worker'
import { runRelabelBackfill } from './relabel'

describe('runRelabelBackfill', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('終端に達するまで、前回の最後の id から scanForStaleAccounts を呼び続ける', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    const scanSpy = vi
      .spyOn(relabelWorker, 'scanForStaleAccounts')
      .mockResolvedValueOnce({
        scanned: 100,
        requested: 10,
        reachedEnd: false,
        lastScannedId: '100',
      })
      .mockResolvedValueOnce({
        scanned: 100,
        requested: 5,
        reachedEnd: false,
        lastScannedId: '200',
      })
      .mockResolvedValueOnce({ scanned: 0, requested: 0, reachedEnd: true, lastScannedId: '200' })

    const prisma = {} as PrismaClient
    const result = await runRelabelBackfill(prisma, new LabelRuleRegistry())

    expect(scanSpy.mock.calls.map(([, options]) => options.startAfterId)).toEqual([
      null,
      '100',
      '200',
    ])
    expect(result.accountsScanned).toBe(200)
    expect(result.accountsRequested).toBe(15)
  })

  it('RelabelScanCursor を読み書きしない', async () => {
    vi.spyOn(labelRepository, 'ensureLabelDefinitionsForRules').mockResolvedValue(new Map())
    vi.spyOn(workItemRepository, 'requestAccountRelabelBulk').mockResolvedValue()
    vi.spyOn(labelRepository, 'findAccountIdsWithStaleLabels').mockResolvedValue([])
    const findUnique = vi.fn()
    const upsert = vi.fn()
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ id: '1' }, { id: '2' }])
      .mockResolvedValueOnce([])
    const prisma = {
      relabelScanCursor: { findUnique, upsert },
      account: { findMany },
    } as unknown as PrismaClient

    const result = await runRelabelBackfill(prisma, new LabelRuleRegistry())

    expect(result.accountsScanned).toBe(2)
    expect(findUnique).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(findMany).toHaveBeenCalledTimes(2)
    expect(findMany.mock.calls[1][0]).toMatchObject({ skip: 1, cursor: { id: '2' } })
  })
})
