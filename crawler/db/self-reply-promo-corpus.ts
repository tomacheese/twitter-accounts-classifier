import type { PrismaClient } from '../generated/prisma'

// 既存の reply-corpus.ts と同じく、新しい時間窓の概念を導入せず件数で上限を区切る。
const SELF_REPLY_PROMO_CORPUS_LIMIT = 20_000

export interface SelfReplyPromoCorpusEntry {
  id: string
  accountId: string
  inReplyToTweetId: string | null
  fullText: string
  expandedUrls: string[]
  createdAt: Date
  /** 誘導先が自分自身の X status でないかを判定するために必要な、この self-reply 投稿者の screenName。 */
  authorScreenName: string
}

export interface RootCandidateEntry {
  id: string
  accountId: string
  isReply: boolean
  isRetweet: boolean
}

/**
 * @param prisma - Prisma クライアント
 * @param watermark - この時刻以前に収集された self-reply のみを対象にする
 * @returns 自己返信コーパスと、そのチェーンを遡って解決した root 候補コーパス
 */
export async function loadSelfReplyPromoCorpus(
  prisma: PrismaClient,
  watermark: Date,
): Promise<{ selfReplyCorpus: SelfReplyPromoCorpusEntry[]; rootCorpus: RootCandidateEntry[] }> {
  const rows = await prisma.tweet.findMany({
    where: { isReply: true, isAuthorReply: true, collectedAt: { lte: watermark } },
    orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }],
    take: SELF_REPLY_PROMO_CORPUS_LIMIT,
    select: {
      id: true,
      accountId: true,
      inReplyToTweetId: true,
      fullText: true,
      expandedUrls: true,
      createdAt: true,
    },
  })
  // Tweet は Account への FK を持たない。Account 行が無い投稿者の投稿は、誘導先の自己判定ができないため除く。
  const authors =
    rows.length === 0
      ? []
      : await prisma.account.findMany({
          where: { id: { in: [...new Set(rows.map((row) => row.accountId))] } },
          select: { id: true, screenName: true },
        })
  const screenNameById = new Map(authors.map((author) => [author.id, author.screenName]))
  const selfReplyCorpus: SelfReplyPromoCorpusEntry[] = rows.flatMap((tweet) => {
    const authorScreenName = screenNameById.get(tweet.accountId)
    return authorScreenName === undefined ? [] : [{ ...tweet, authorScreenName }]
  })

  const byId = new Map(selfReplyCorpus.map((entry) => [entry.id, entry]))
  const rootCandidateIds = new Set<string>()
  // 複数の entry が同じ祖先チェーンを共有するため、解決済みの終端をキャッシュして再走査を避ける。
  const terminalIdCache = new Map<string, string | null>()
  for (const entry of selfReplyCorpus) {
    let parentId = entry.inReplyToTweetId
    const visitedPath: string[] = []
    while (parentId !== null && byId.has(parentId)) {
      const cached = terminalIdCache.get(parentId)
      if (cached !== undefined) {
        parentId = cached
        break
      }
      visitedPath.push(parentId)
      parentId = byId.get(parentId)?.inReplyToTweetId ?? null
    }
    for (const id of visitedPath) terminalIdCache.set(id, parentId)
    if (parentId !== null) rootCandidateIds.add(parentId)
  }

  const rootCorpus =
    rootCandidateIds.size === 0
      ? []
      : await prisma.tweet.findMany({
          where: { id: { in: [...rootCandidateIds] } },
          select: { id: true, accountId: true, isReply: true, isRetweet: true },
        })

  return { selfReplyCorpus, rootCorpus }
}

/**
 * 自己返信コーパスの先頭行を、コーパスと同じ条件・並びで 1 件だけ読む。
 * @param prisma - Prisma クライアント
 * @param watermark - `loadSelfReplyPromoCorpus` に渡すものと同じ時刻
 * @returns 先頭行を表す文字列。コーパスが空なら null
 */
export async function loadSelfReplyPromoCorpusHead(
  prisma: PrismaClient,
  watermark: Date,
): Promise<string | null> {
  const head = await prisma.tweet.findFirst({
    where: { isReply: true, isAuthorReply: true, collectedAt: { lte: watermark } },
    orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, collectedAt: true },
  })
  return head === null ? null : `${head.id}@${head.collectedAt.toISOString()}`
}
