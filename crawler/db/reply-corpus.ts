import type { PrismaClient } from '../generated/prisma'
import type { ReplyHijackCorpusEntry } from '../labels/reply-hijack-index'

// 日付レンジではなく件数で上限を区切る: 新しい時間窓の概念を導入するより、
// 既存の `take` ベースの上限に合わせるほうがシンプルなため。
const REPLY_CORPUS_LIMIT = 20_000

/**
 * @param prisma - Prisma クライアント
 * @param watermark - この時刻以前に収集された reply のみを対象にする
 * @returns 収集日時が新しい順の返信コーパス。`collectedAt` の tie は `id` 降順で総順序化する
 */
export async function loadReplyCorpus(
  prisma: PrismaClient,
  watermark: Date,
): Promise<ReplyHijackCorpusEntry[]> {
  return prisma.tweet
    .findMany({
      where: { isReply: true, collectedAt: { lte: watermark } },
      orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }],
      take: REPLY_CORPUS_LIMIT,
      select: {
        id: true,
        accountId: true,
        fullText: true,
        inReplyToTweetId: true,
        createdAt: true,
      },
    })
    .then((tweets) =>
      tweets.map(({ id, ...tweet }) => ({
        tweetId: id,
        ...tweet,
      })),
    )
}

/**
 * 返信コーパスの先頭行を、コーパスと同じ条件・並びで 1 件だけ読む。
 * コーパスに新しい返信が入ると先頭行が動くため、構築済みインデックスを再利用してよいかの判定に使う。
 * @param prisma - Prisma クライアント
 * @param watermark - `loadReplyCorpus` に渡すものと同じ時刻
 * @returns 先頭行を表す文字列。コーパスが空なら null
 */
export async function loadReplyCorpusHead(
  prisma: PrismaClient,
  watermark: Date,
): Promise<string | null> {
  const head = await prisma.tweet.findFirst({
    where: { isReply: true, collectedAt: { lte: watermark } },
    orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, collectedAt: true },
  })
  return head === null ? null : `${head.id}@${head.collectedAt.toISOString()}`
}
