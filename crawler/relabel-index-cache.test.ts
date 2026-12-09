import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from './generated/prisma'
import * as bioCorpusModule from './db/bio-corpus'
import * as replyCorpusModule from './db/reply-corpus'
import * as selfReplyPromoCorpusModule from './db/self-reply-promo-corpus'
import { RelabelIndexCache } from './relabel-index-cache'

const prisma = {} as PrismaClient
const MAX_AGE_MS = 300_000
const T0 = new Date('2026-12-10T00:00:00Z')
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs)

interface Heads {
  reply: string | null
  bio: string | null
  selfReply: string | null
}

const heads: Heads = { reply: 'r1', bio: 'b1', selfReply: 's1' }

function stubHeads(values: Heads) {
  vi.spyOn(replyCorpusModule, 'loadReplyCorpusHead').mockResolvedValue(values.reply)
  vi.spyOn(bioCorpusModule, 'loadBioCorpusHead').mockResolvedValue(values.bio)
  vi.spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpusHead').mockResolvedValue(
    values.selfReply,
  )
}

function stubCorpora() {
  return {
    reply: vi.spyOn(replyCorpusModule, 'loadReplyCorpus').mockResolvedValue([]),
    bio: vi.spyOn(bioCorpusModule, 'loadBioCorpus').mockResolvedValue([]),
    selfReply: vi
      .spyOn(selfReplyPromoCorpusModule, 'loadSelfReplyPromoCorpus')
      .mockResolvedValue({ selfReplyCorpus: [], rootCorpus: [] }),
  }
}

describe('RelabelIndexCache', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('初回は構築する', async () => {
    stubHeads(heads)
    const corpora = stubCorpora()

    const result = await new RelabelIndexCache(MAX_AGE_MS).get(prisma, T0)

    expect(result.hit).toBe(false)
    expect(corpora.reply).toHaveBeenCalledTimes(1)
    expect(corpora.bio).toHaveBeenCalledTimes(1)
    expect(corpora.selfReply).toHaveBeenCalledTimes(1)
  })

  it('3 つの先頭行が同じで、最大保持時間より短ければ構築せず同じインデックスを返す', async () => {
    stubHeads(heads)
    const corpora = stubCorpora()
    const cache = new RelabelIndexCache(MAX_AGE_MS)
    const first = await cache.get(prisma, T0)

    const second = await cache.get(prisma, at(MAX_AGE_MS - 1))

    expect(second.hit).toBe(true)
    expect(second.buildMs).toBe(0)
    expect(second.indexes).toBe(first.indexes)
    expect(corpora.reply).toHaveBeenCalledTimes(1)
    expect(corpora.bio).toHaveBeenCalledTimes(1)
    expect(corpora.selfReply).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['返信コーパス', { ...heads, reply: 'r2' }],
    ['bio コーパス', { ...heads, bio: 'b2' }],
    ['自己返信コーパス', { ...heads, selfReply: 's2' }],
    ['コーパスが空になった', { ...heads, bio: null }],
  ])('%s の先頭行が変わると作り直す', async (_name, changed) => {
    stubHeads(heads)
    const corpora = stubCorpora()
    const cache = new RelabelIndexCache(MAX_AGE_MS)
    const first = await cache.get(prisma, T0)
    stubHeads(changed)

    const second = await cache.get(prisma, at(1000))

    expect(second.hit).toBe(false)
    expect(second.indexes).not.toBe(first.indexes)
    expect(corpora.reply).toHaveBeenCalledTimes(2)
  })

  it('最大保持時間に達したら、先頭行が同じでも作り直す', async () => {
    stubHeads(heads)
    const corpora = stubCorpora()
    const cache = new RelabelIndexCache(MAX_AGE_MS)
    await cache.get(prisma, T0)

    const result = await cache.get(prisma, at(MAX_AGE_MS))

    expect(result.hit).toBe(false)
    expect(corpora.reply).toHaveBeenCalledTimes(2)
  })

  it('構築に失敗したら例外を投げ、次の呼び出しで作り直しを試みる', async () => {
    stubHeads(heads)
    const corpora = stubCorpora()
    corpora.reply.mockRejectedValueOnce(new Error('db timeout'))
    const cache = new RelabelIndexCache(MAX_AGE_MS)

    await expect(cache.get(prisma, T0)).rejects.toThrow('db timeout')
    const retry = await cache.get(prisma, at(1000))

    expect(retry.hit).toBe(false)
    expect(corpora.reply).toHaveBeenCalledTimes(2)
  })

  it('コーパスの watermark と先頭行の読み取りに、渡した現在時刻を使う', async () => {
    stubHeads(heads)
    const corpora = stubCorpora()

    await new RelabelIndexCache(MAX_AGE_MS).get(prisma, T0)

    expect(corpora.reply).toHaveBeenCalledWith(prisma, T0)
    expect(corpora.bio).toHaveBeenCalledWith(prisma, T0)
    expect(corpora.selfReply).toHaveBeenCalledWith(prisma, T0)
    expect(replyCorpusModule.loadReplyCorpusHead).toHaveBeenCalledWith(prisma, T0)
  })
})
