import type { PrismaClient } from './generated/prisma'
import { loadBioCorpus, loadBioCorpusHead } from './db/bio-corpus'
import { loadReplyCorpus, loadReplyCorpusHead } from './db/reply-corpus'
import {
  loadSelfReplyPromoCorpus,
  loadSelfReplyPromoCorpusHead,
} from './db/self-reply-promo-corpus'
import { buildBioDuplicateIndex } from './labels/bio-duplicate-index'
import { buildDuplicateReplyIndex } from './labels/duplicate-reply-index'
import { buildReplyHijackIndex } from './labels/reply-hijack-index'
import { buildSelfReplyPromoIndex } from './labels/self-reply-promo-index'

export interface RelabelIndexes {
  duplicateReplyIndex: ReturnType<typeof buildDuplicateReplyIndex>
  bioDuplicateIndex: ReturnType<typeof buildBioDuplicateIndex>
  replyHijackIndex: ReturnType<typeof buildReplyHijackIndex>
  selfReplyPromoIndex: ReturnType<typeof buildSelfReplyPromoIndex>
}

export interface RelabelIndexResult {
  indexes: RelabelIndexes
  hit: boolean
  /** 再構築した場合の所要時間 (ミリ秒)。再利用した場合は 0。 */
  buildMs: number
}

async function loadFreshnessToken(prisma: PrismaClient, watermark: Date): Promise<string> {
  const [reply, bio, selfReply] = await Promise.all([
    loadReplyCorpusHead(prisma, watermark),
    loadBioCorpusHead(prisma, watermark),
    loadSelfReplyPromoCorpusHead(prisma, watermark),
  ])
  return JSON.stringify([reply, bio, selfReply])
}

async function buildRelabelIndexes(prisma: PrismaClient, watermark: Date): Promise<RelabelIndexes> {
  const replyCorpus = await loadReplyCorpus(prisma, watermark)
  const bioCorpus = await loadBioCorpus(prisma, watermark)
  const selfReplyPromoCorpus = await loadSelfReplyPromoCorpus(prisma, watermark)
  return {
    duplicateReplyIndex: buildDuplicateReplyIndex(replyCorpus),
    replyHijackIndex: buildReplyHijackIndex(replyCorpus),
    bioDuplicateIndex: buildBioDuplicateIndex(bioCorpus),
    selfReplyPromoIndex: buildSelfReplyPromoIndex(
      selfReplyPromoCorpus.selfReplyCorpus,
      selfReplyPromoCorpus.rootCorpus,
    ),
  }
}

/**
 * 3 つのコーパスの先頭行が前回の構築時から動いていない間だけ、構築済みのインデックスを再利用する。
 * 先頭行を動かさない既存行の内容変更は検知できないため、構築から最大保持時間が過ぎたら必ず作り直す。
 * 状態はプロセスのメモリにだけ持つ。
 */
export class RelabelIndexCache {
  private cached: { indexes: RelabelIndexes; token: string; builtAtMs: number } | undefined

  constructor(private readonly maxAgeMs: number) {}

  /**
   * @param prisma - Prisma クライアント
   * @param now - 現在時刻。コーパスの watermark と保持時間の判定に使う
   * @throws 構築に失敗した場合。キャッシュは更新しない
   */
  async get(prisma: PrismaClient, now: Date = new Date()): Promise<RelabelIndexResult> {
    // トークンは構築より先に読む。構築中に入った行は次回のトークンの変化で検知でき、作り直しに倒れる。
    const token = await loadFreshnessToken(prisma, now)
    const cached = this.cached
    if (cached?.token === token && now.getTime() - cached.builtAtMs < this.maxAgeMs) {
      return { indexes: cached.indexes, hit: true, buildMs: 0 }
    }

    const startedAt = performance.now()
    const indexes = await buildRelabelIndexes(prisma, now)
    const buildMs = Math.round(performance.now() - startedAt)
    this.cached = { indexes, token, builtAtMs: now.getTime() }
    return { indexes, hit: false, buildMs }
  }
}
