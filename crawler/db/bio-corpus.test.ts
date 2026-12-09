import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '../generated/prisma'
import { loadBioCorpus, loadBioCorpusHead } from './bio-corpus'

describe('loadBioCorpusHead', () => {
  it('reads one row with the same filter and ordering as loadBioCorpus', async () => {
    const findMany = vi.fn().mockResolvedValue([])
    const findFirst = vi
      .fn()
      .mockResolvedValue({ accountId: '900', lastCrawledAt: new Date('2026-01-01T00:00:00.500Z') })
    const prisma = { accountCrawlState: { findMany, findFirst } } as unknown as PrismaClient
    const watermark = new Date('2026-01-02T00:00:00Z')

    await loadBioCorpus(prisma, watermark)
    const head = await loadBioCorpusHead(prisma, watermark)

    const corpusQuery = findMany.mock.calls[0][0] as { where: unknown; orderBy: unknown }
    expect(findFirst).toHaveBeenCalledWith({
      where: corpusQuery.where,
      orderBy: corpusQuery.orderBy,
      select: { accountId: true, lastCrawledAt: true },
    })
    expect(head).toBe('900@2026-01-01T00:00:00.500Z')
  })

  it('returns null when the corpus is empty', async () => {
    const prisma = {
      accountCrawlState: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient

    expect(await loadBioCorpusHead(prisma, new Date())).toBeNull()
  })
})
