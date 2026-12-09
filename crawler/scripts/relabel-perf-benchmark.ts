import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Prisma, PrismaClient } from '../generated/prisma'
import { disconnectPrisma, getPrismaClient } from '../db/client'
import { upsertAccountsBulk, type AccountProfileInput } from '../db/account-repository'
import { requestAccountRelabel } from '../db/analysis-work-item-repository'
import { ensureLabelDefinitionsForRules, ensureRuleVersionNo } from '../db/label-repository'
import { loadBioCorpus } from '../db/bio-corpus'
import { ALL_LABEL_RULES } from '../labels/all-rules'
import { runRelabelWorkerCycleOnce } from '../relabel-worker'
import { assertNotProductionDatabase } from './benchmark-guard'

// 変更前 (master) のビルドと変更後のビルドの両方に、このファイルを置いて同じ手順で実行し、結果を比べる。
// 変更後にだけある API (runRelabelWorkerLoop など) は、BENCHMARK_BUILD=after のときだけ動的 import で読む。
// 本番 DB には向けない。ローカルの使い捨て Postgres でだけ実行する (詳細は末尾の手順)。

type Build = 'before' | 'after'
const BUILD: Build = process.env.BENCHMARK_BUILD === 'after' ? 'after' : 'before'
const LARGE_ACCOUNT_COUNT = Number(process.env.BENCHMARK_LARGE_ACCOUNT_COUNT ?? 1_000_000)
const EQUIVALENCE_ACCOUNT_COUNT = Number(process.env.BENCHMARK_ACCOUNT_COUNT ?? 2000)
const SAMPLES = Number(process.env.BENCHMARK_SAMPLES ?? 20)
const IDLE_SECONDS = Number(process.env.BENCHMARK_IDLE_SECONDS ?? 60)
const INTERVAL_MS = 1000
const UPSERT_BATCH_SIZE = 5000
const UPSERT_BATCHES = Number(process.env.BENCHMARK_UPSERT_BATCHES ?? 200)

// Account.id は bigint のため、ベンチマーク専用の架空 ID は数字のみで作る。
const BENCH_ID_BASE = 7_000_000_000_000_000_000n
const BENCH_TWEET_ID_OFFSET = 500_000_000n
const BIO_INDEX_NAME = 'AccountCrawlState_lastCrawledAt_accountId_idx'

const benchId = (index: number): string => String(BENCH_ID_BASE + BigInt(index))

function median(values: number[]): number {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

function log(message: string): void {
  console.log(`[${BUILD}] ${message}`)
}

/** 統計の読み取り用。ワーカーの接続とは別にして、ワーカーが止まって接続を閉じたあとの値を読む。 */
function createMeasurementClient(): PrismaClient {
  return new PrismaClient()
}

async function refreshStorageCapacityState(prisma: PrismaClient): Promise<void> {
  const measuredAt = new Date()
  await prisma.storageCapacityState.upsert({
    where: { id: 'singleton' },
    create: {
      id: 'singleton',
      availableGib: 500,
      usedPercent: 10,
      measuredAt,
      relabelBlocked: false,
    },
    update: { availableGib: 500, usedPercent: 10, measuredAt, relabelBlocked: false },
  })
}

/**
 * 全ラベルを現行版で評価済みとして書き込める `versions` 配列。
 * Postgres の配列は 1 始まりで、添字がラベル定義 ID に当たるため、JS 側の添字は ID - 1 になる。
 */
async function currentVersionsArray(prisma: PrismaClient): Promise<number[]> {
  const idByKey = await ensureLabelDefinitionsForRules(prisma, ALL_LABEL_RULES)
  const versionNoByLabelId = new Map<number, number>()
  for (const rule of ALL_LABEL_RULES) {
    const labelId = idByKey.get(rule.key)
    if (labelId === undefined) continue
    versionNoByLabelId.set(labelId, await ensureRuleVersionNo(prisma, labelId, rule.version))
  }
  const maxLabelId = Math.max(...versionNoByLabelId.keys())
  return Array.from({ length: maxLabelId }, (_, index) => versionNoByLabelId.get(index + 1) ?? 0)
}

async function resetTables(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE "Account", "AccountCrawlState", "AccountLabelState", "AccountActiveLabel", "AnalysisWorkItem", "AnalysisWorkItemDone", "Tweet", "RelabelScanCursor", "LabelDefinition" RESTART IDENTITY CASCADE',
  )
}

/**
 * 1 本の SQL で、合成 Account・AccountCrawlState・(任意で) 現行版で評価済みの AccountLabelState を入れる。
 * bio は偶数番の account だけが持つ。lastCrawledAt は count 秒の範囲に散らす。
 */
async function seedLarge(
  prisma: PrismaClient,
  count: number,
  withLabelState: boolean,
): Promise<void> {
  const base = BENCH_ID_BASE.toString()
  await prisma.$executeRawUnsafe(`
    INSERT INTO "Account" ("id", "screenName", "displayName", "bio", "followersCount", "followingCount",
      "tweetCount", "accountCreatedAt", "firstSeenAt", "updatedAt")
    SELECT ${base}::bigint + g, 'bench_user_' || g, 'Bench User ' || g,
      CASE WHEN g % 2 = 0 THEN 'synthetic benchmark bio ' || (g % 5000) ELSE NULL END,
      0, 0, 0, '2020-01-01T00:00:00Z'::timestamptz, now(), now()
    FROM generate_series(0, ${String(count - 1)}) AS g
  `)
  await prisma.$executeRawUnsafe(`
    INSERT INTO "AccountCrawlState" ("accountId", "lastCrawledAt")
    SELECT ${base}::bigint + g, now() - (g || ' seconds')::interval
    FROM generate_series(0, ${String(count - 1)}) AS g
  `)
  if (withLabelState) {
    const versions = await currentVersionsArray(prisma)
    await prisma.$executeRaw`
      INSERT INTO "AccountLabelState" ("accountId", "evaluatedAt", "rev", "versions")
      SELECT ${BENCH_ID_BASE}::bigint + g, now(), 1, ${versions}::smallint[]
      FROM generate_series(0, ${count - 1}) AS g
    `
  }
  await prisma.$executeRawUnsafe('ANALYZE "Account"')
  await prisma.$executeRawUnsafe('ANALYZE "AccountCrawlState"')
  await prisma.$executeRawUnsafe('ANALYZE "AccountLabelState"')
  log(`seeded ${count} synthetic accounts (label state: ${String(withLabelState)})`)
}

/**
 * 結果の一致を調べるための小さな合成データ。共有 bio と同文の返信を混ぜて、重複検出のインデックスを通す。
 */
async function seedEquivalence(prisma: PrismaClient, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await prisma.account.create({
      data: {
        id: benchId(index),
        screenName: `bench_user_${String(index)}`,
        displayName: `Bench User ${String(index)}`,
        bio:
          index % 7 === 0
            ? 'synthetic shared benchmark bio, not a real Twitter/X profile'
            : `synthetic benchmark bio ${String(index)}`,
        followersCount: index,
        followingCount: index % 13,
        tweetCount: 1,
        accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
        isBlueVerified: index % 11 === 0,
      },
    })
    await prisma.accountCrawlState.create({ data: { accountId: benchId(index) } })
    await prisma.tweet.create({
      data: {
        id: String(BENCH_ID_BASE + BENCH_TWEET_ID_OFFSET + BigInt(index)),
        accountId: benchId(index),
        fullText:
          index % 5 === 0
            ? 'synthetic duplicated benchmark reply, not real content'
            : `synthetic benchmark tweet ${String(index)}`,
        createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000),
        retweetCount: 0,
        likeCount: 0,
        replyCount: 0,
        isReply: index % 5 === 0,
        isRetweet: false,
        isPromoted: index % 17 === 0,
        isPaidPromotion: false,
        isAuthorReply: false,
        inReplyToTweetId: index % 5 === 0 ? '1' : null,
      },
    })
  }
}

interface WorkerHandle {
  stop(): Promise<void>
}

interface WorkerOptions {
  onCycle?: () => void
  /** false のとき、ハーネスのストレージ状態の更新を毎サイクルは行わない (DB 文数の計測に混ざらないようにする)。 */
  refreshStorageEachCycle: boolean
}

/** サイクルを回し続けるワーカー。変更前は 1 サイクルずつ、変更後は常駐ループとして動かす。 */
async function startWorker(prisma: PrismaClient, options: WorkerOptions): Promise<WorkerHandle> {
  const { onCycle, refreshStorageEachCycle } = options
  const controller = new AbortController()
  if (BUILD === 'after') {
    const worker = await import('../relabel-worker')
    const loop = worker.runRelabelWorkerLoop(
      prisma,
      { intervalMs: INTERVAL_MS, signal: controller.signal },
      {
        createContext: worker.createRelabelWorkerContext,
        runCycle: async (client, context) => {
          onCycle?.()
          if (refreshStorageEachCycle) await refreshStorageCapacityState(client)
          return worker.runRelabelWorkerCycleOnce(client, context)
        },
        sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
      },
    )
    return {
      stop: async () => {
        controller.abort()
        await loop
      },
    }
  }
  const loop = (async () => {
    while (!controller.signal.aborted) {
      onCycle?.()
      if (refreshStorageEachCycle) await refreshStorageCapacityState(prisma)
      await runRelabelWorkerCycleOnce(prisma)
      await delay(INTERVAL_MS, undefined, { signal: controller.signal }).catch(() => undefined)
    }
  })()
  return {
    stop: async () => {
      controller.abort()
      await loop
    },
  }
}

interface TableStat {
  relname: string
  seq_scan: bigint
  seq_tup_read: bigint
  idx_scan: bigint
  idx_tup_fetch: bigint
}

async function readTableStats(prisma: PrismaClient): Promise<Map<string, TableStat>> {
  const rows = await prisma.$queryRaw<TableStat[]>`
    SELECT relname, seq_scan, seq_tup_read, COALESCE(idx_scan, 0) AS idx_scan, COALESCE(idx_tup_fetch, 0) AS idx_tup_fetch
    FROM pg_stat_user_tables
    WHERE relname IN ('Account', 'AccountLabelState', 'AccountCrawlState', 'AnalysisWorkItem')
  `
  return new Map(rows.map((row) => [row.relname, row]))
}

/** クエリごとの呼び出し回数。差分で、計測の窓の中でどの文が何回発行されたかを見る。 */
async function readStatementBreakdown(prisma: PrismaClient): Promise<Map<string, bigint>> {
  const rows = await prisma.$queryRaw<{ query: string; calls: bigint }[]>`
    SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS query, sum(calls)::bigint AS calls
    FROM pg_stat_statements
    WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND query NOT LIKE '%pg_stat_statements%'
    GROUP BY 1
  `
  return new Map(rows.map((row) => [row.query, row.calls]))
}

/** 初回スイープを完了させる。変更前は、全件を 1 周するまでサイクルを回す。 */
async function settleBeforeMeasuring(prisma: PrismaClient): Promise<void> {
  if (BUILD === 'after') {
    const worker = await import('../relabel-worker')
    const context = await worker.createRelabelWorkerContext(prisma)
    for (let cycle = 0; cycle < 100_000; cycle++) {
      await refreshStorageCapacityState(prisma)
      await worker.runRelabelWorkerCycleOnce(prisma, context)
      if (
        context.sweepState.completedSignature !== null &&
        context.sweepState.sweepSignature === null
      ) {
        return
      }
    }
    throw new Error('the first sweep did not complete')
  }
}

async function runIdle(prisma: PrismaClient): Promise<void> {
  await settleBeforeMeasuring(prisma)
  await disconnectPrisma()
  const measurement = createMeasurementClient()
  try {
    // ストレージ状態の鮮度の上限 (既定 180 秒) より短い計測なので、計測の開始前に 1 回だけ更新する。
    await refreshStorageCapacityState(measurement)
    // 表ごとの統計は、ワーカーの起動前と停止後の差で見る。起動時の処理は、数える表に触れない。
    const statsBefore = await readTableStats(measurement)

    const worker = getPrismaClient()
    const counter = { cycles: 0 }
    const handle = await startWorker(worker, {
      onCycle: () => {
        counter.cycles += 1
      },
      refreshStorageEachCycle: false,
    })
    // 起動時の一度きりの処理 (ラベル定義の確定など) を、DB 文の計測に含めないため、最初のサイクルが回るまで待つ。
    while (counter.cycles < 2) await delay(50)
    const cyclesAtStart = counter.cycles
    const breakdownBefore = await readStatementBreakdown(measurement)
    await delay(IDLE_SECONDS * 1000)
    await handle.stop()
    await disconnectPrisma()
    // バックエンドの統計は、接続を閉じたときに確実に反映される。
    await delay(2000)

    const breakdownAfter = await readStatementBreakdown(measurement)
    const windowCycles = counter.cycles - cyclesAtStart
    // Prisma のドライバが接続の確認に出す `SELECT 1` は、アプリの文ではないため別に数える。
    const DRIVER_PING = 'SELECT $1'
    const deltas = [...breakdownAfter].map(([query, calls]) => ({
      query,
      delta: calls - (breakdownBefore.get(query) ?? 0n),
    }))
    const statements = deltas
      .filter((entry) => entry.query !== DRIVER_PING)
      .reduce((sum, entry) => sum + entry.delta, 0n)
    const driverPings = deltas.find((entry) => entry.query === DRIVER_PING)?.delta ?? 0n
    const statsAfter = await readTableStats(measurement)
    const delta = (table: string, key: keyof TableStat): bigint =>
      BigInt(statsAfter.get(table)?.[key] ?? 0) - BigInt(statsBefore.get(table)?.[key] ?? 0)
    log(
      `idle ${String(IDLE_SECONDS)}s: cycles=${String(windowCycles)} statements=${String(statements)} (limit ${String(windowCycles * 2 + 2)}) driverPings=${String(driverPings)}`,
    )
    const topStatements = deltas
      .filter((entry) => entry.delta > 0n)
      .toSorted((left, right) => Number(right.delta - left.delta))
      .slice(0, 8)
    for (const entry of topStatements) log(`idle statement x${String(entry.delta)}: ${entry.query}`)
    for (const table of ['Account', 'AccountLabelState', 'AccountCrawlState', 'AnalysisWorkItem']) {
      log(
        `idle ${table}: seq_scan+=${String(delta(table, 'seq_scan'))} seq_tup_read+=${String(delta(table, 'seq_tup_read'))} idx_scan+=${String(delta(table, 'idx_scan'))} idx_tup_fetch+=${String(delta(table, 'idx_tup_fetch'))}`,
      )
    }
  } finally {
    await measurement.$disconnect()
  }
}

/** 1 件を enqueue してから 1 サイクルが終わるまでの時間。変更後は共有コンテキストで回す。 */
async function runCycleTime(prisma: PrismaClient): Promise<void> {
  const keepCacheHot = process.env.BENCHMARK_CACHE === 'hit'
  const target = benchId(2)
  const worker = BUILD === 'after' ? await import('../relabel-worker') : undefined
  const context = worker ? await worker.createRelabelWorkerContext(prisma) : undefined
  if (worker && context) {
    for (let cycle = 0; cycle < 100_000; cycle++) {
      await refreshStorageCapacityState(prisma)
      await worker.runRelabelWorkerCycleOnce(prisma, context)
      if (
        context.sweepState.completedSignature !== null &&
        context.sweepState.sweepSignature === null
      )
        break
    }
  }
  const durations: number[] = []
  for (let sample = 0; sample < SAMPLES; sample++) {
    if (!keepCacheHot) {
      await prisma.accountCrawlState.update({
        where: { accountId: target },
        data: { lastCrawledAt: new Date() },
      })
    }
    await requestAccountRelabel(prisma, target)
    await refreshStorageCapacityState(prisma)
    const startedAt = performance.now()
    await runRelabelWorkerCycleOnce(prisma, context)
    durations.push(performance.now() - startedAt)
  }
  log(
    `cycle-time (${keepCacheHot ? 'cache hit' : 'cache miss'}): median=${median(durations).toFixed(0)}ms samples=${durations.map((value) => value.toFixed(0)).join(',')}`,
  )
}

/** アイドルの常駐ワーカーに 1 件を enqueue してから、その work item が完了 (ラベルの書き込みを含む) するまでの時間。 */
async function runLatency(prisma: PrismaClient): Promise<void> {
  await settleBeforeMeasuring(prisma)
  const target = benchId(2)
  const handle = await startWorker(prisma, { refreshStorageEachCycle: true })
  const durations: number[] = []
  try {
    // 最初の 1 回は、起動直後のワーカーの初期化を含むためウォームアップとして計測から外す。
    for (let sample = -1; sample < SAMPLES; sample++) {
      // ワーカーのサイクルとの位相をばらけさせる。
      await delay(Math.floor(Math.random() * INTERVAL_MS))
      const startedAt = performance.now()
      await requestAccountRelabel(prisma, target)
      // ラベルが変わらない再評価では状態の rev が進まないため、ラベルの書き込みと同じトランザクションで消える work item の完了を待つ。
      for (;;) {
        const remaining = await prisma.analysisWorkItem.count({
          where: { kind: 'account_relabel', triggerType: 'account', triggerId: target },
        })
        if (remaining === 0) break
        if (performance.now() - startedAt > 120_000)
          throw new Error('the relabel was not reflected in 120s')
        await delay(10)
      }
      if (sample >= 0) durations.push(performance.now() - startedAt)
    }
  } finally {
    await handle.stop()
  }
  log(
    `latency: median=${median(durations).toFixed(0)}ms samples=${durations.map((value) => value.toFixed(0)).join(',')}`,
  )
}

/** 全件を relabel し、結果を決定的な順序で CSV に書き出す。 */
async function runEquivalence(prisma: PrismaClient): Promise<void> {
  const output = process.env.BENCHMARK_OUTPUT
  if (!output) throw new Error('BENCHMARK_OUTPUT is required for the equivalence mode')
  await seedEquivalence(prisma, EQUIVALENCE_ACCOUNT_COUNT)
  const worker = BUILD === 'after' ? await import('../relabel-worker') : undefined
  const context = worker ? await worker.createRelabelWorkerContext(prisma) : undefined
  for (let cycle = 0; cycle < 10_000; cycle++) {
    await refreshStorageCapacityState(prisma)
    await runRelabelWorkerCycleOnce(prisma, context)
    const evaluated = await prisma.accountLabelState.count()
    const pending = await prisma.analysisWorkItem.count({
      where: { kind: 'account_relabel', status: { in: ['queued', 'failed', 'leased'] } },
    })
    if (evaluated >= EQUIVALENCE_ACCOUNT_COUNT && pending === 0) break
  }
  const labels = await prisma.$queryRaw<
    {
      accountId: string
      labelDefinitionId: number
      ruleVersionNo: number
      confidence: number
      reason: string
    }[]
  >`
    SELECT "accountId"::text AS "accountId", "labelDefinitionId", "ruleVersionNo", "confidence", "reason"
    FROM "AccountActiveLabel"
    ORDER BY "accountId", "labelDefinitionId"
  `
  const states = await prisma.$queryRaw<{ accountId: string; versions: number[] }[]>`
    SELECT "accountId"::text AS "accountId", "versions" FROM "AccountLabelState" ORDER BY "accountId"
  `
  const lines = [
    'kind,accountId,labelDefinitionId,ruleVersionNo,confidence,reason',
    ...labels.map(
      (row) =>
        `label,${row.accountId},${String(row.labelDefinitionId)},${String(row.ruleVersionNo)},${String(row.confidence)},${JSON.stringify(row.reason)}`,
    ),
    ...states.map((row) => `state,${row.accountId},${row.versions.join('|')},,,`),
  ]
  writeFileSync(output, `${lines.join('\n')}\n`)
  log(
    `equivalence: wrote ${String(labels.length)} labels and ${String(states.length)} states to ${output}`,
  )
}

/** loadBioCorpus が実際に発行する SQL の実行計画。Seq Scan と Sort が残っていないかを判定する。 */
async function runExplainBio(): Promise<void> {
  const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] })
  const captured: { query: string; params: string }[] = []
  client.$on('query', (event: Prisma.QueryEvent) => {
    captured.push({ query: event.query, params: event.params })
  })
  try {
    await loadBioCorpus(client, new Date())
    const corpusQuery = captured.find((entry) => entry.query.includes('"AccountCrawlState"'))
    if (!corpusQuery) throw new Error('the loadBioCorpus query was not captured')
    const params = JSON.parse(corpusQuery.params) as unknown[]
    // ログに残るパラメータは文字列になるため、日時だけは型を明示して、実際のクエリと同じ型で解釈させる。
    const isTimestamp = (value: unknown): boolean =>
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)
    const typedQuery = corpusQuery.query.replaceAll(/\$(\d+)/g, (placeholder, position: string) =>
      isTimestamp(params[Number(position) - 1]) ? `${placeholder}::timestamptz` : placeholder,
    )
    const plan = await client.$queryRawUnsafe<Record<string, string>[]>(
      `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ${typedQuery}`,
      ...params,
    )
    const lines = plan.map((row) => Object.values(row)[0])
    for (const line of lines) console.log(line)
    const seqScan = lines.some((line) => line.includes('Seq Scan on "AccountCrawlState"'))
    const sort = lines.some((line) => /\bSort\b/.test(line))
    const executionTime = lines.find((line) => line.startsWith('Execution Time'))
    log(
      `explain-bio: seqScanOnAccountCrawlState=${String(seqScan)} sortNode=${String(sort)} ${executionTime ?? ''}`,
    )
  } finally {
    await client.$disconnect()
  }
}

function makeProfile(index: number): AccountProfileInput {
  return {
    id: benchId(index),
    screenName: `bench_user_${String(index)}`,
    displayName: `Bench User ${String(index)}`,
    bio: index % 2 === 0 ? `synthetic benchmark bio ${String(index % 5000)}` : null,
    profileImageUrl: null,
    followersCount: 0,
    followingCount: 0,
    tweetCount: 0,
    accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
    location: null,
    url: null,
    isBlueVerified: false,
    verifiedType: null,
    professionalType: null,
    parodyCommentaryFanLabel: null,
  }
}

/** upsertAccountsBulk のスループット。既定は既存 account の更新経路 (lastCrawledAt の更新) で測る。 */
async function runUpsertThroughput(prisma: PrismaClient): Promise<void> {
  const insertNew = process.env.BENCHMARK_UPSERT_NEW === '1'
  const withoutIndex = process.env.BENCHMARK_WITHOUT_INDEX === '1'
  if (withoutIndex) await prisma.$executeRawUnsafe(`DROP INDEX IF EXISTS "${BIO_INDEX_NAME}"`)
  const indexRows = await prisma.$queryRaw<{ present: bigint }[]>`
    SELECT count(*)::bigint AS present FROM pg_indexes WHERE indexname = ${BIO_INDEX_NAME}
  `
  const indexState = indexRows[0].present > 0n ? 'present' : 'absent'
  try {
    const offset = insertNew ? LARGE_ACCOUNT_COUNT : 0
    const startedAt = performance.now()
    for (let batch = 0; batch < UPSERT_BATCHES; batch++) {
      const inputs = Array.from({ length: UPSERT_BATCH_SIZE }, (_, index) =>
        makeProfile(offset + batch * UPSERT_BATCH_SIZE + index),
      )
      await upsertAccountsBulk(prisma, inputs)
    }
    const seconds = (performance.now() - startedAt) / 1000
    const rows = UPSERT_BATCHES * UPSERT_BATCH_SIZE
    log(
      `upsert-throughput (${insertNew ? 'insert' : 'update'}, index ${indexState}): ${(rows / seconds).toFixed(0)} rows/s (${String(rows)} rows in ${seconds.toFixed(1)}s)`,
    )
  } finally {
    if (withoutIndex) {
      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS "${BIO_INDEX_NAME}" ON "AccountCrawlState" ("lastCrawledAt" DESC, "accountId" DESC)`,
      )
    }
  }
}

async function main(): Promise<void> {
  assertNotProductionDatabase(process.env.DATABASE_URL, 'relabel-perf-benchmark')
  const mode = process.env.BENCHMARK_MODE
  const prisma = getPrismaClient()
  try {
    switch (mode) {
      case 'reset': {
        await resetTables(prisma)
        log('reset')
        break
      }
      case 'seed-large': {
        await seedLarge(prisma, LARGE_ACCOUNT_COUNT, true)
        break
      }
      case 'explain-bio': {
        await runExplainBio()
        break
      }
      case 'idle': {
        await runIdle(prisma)
        break
      }
      case 'cycle-time': {
        await runCycleTime(prisma)
        break
      }
      case 'latency': {
        await runLatency(prisma)
        break
      }
      case 'equivalence': {
        await runEquivalence(prisma)
        break
      }
      case 'upsert-throughput': {
        await runUpsertThroughput(prisma)
        break
      }
      default: {
        throw new Error(
          `BENCHMARK_MODE must be one of reset, seed-large, explain-bio, idle, cycle-time, latency, equivalence, upsert-throughput (got "${String(mode)}")`,
        )
      }
    }
  } finally {
    await disconnectPrisma()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

// 実行手順 (ローカルの使い捨て Postgres でだけ実行する。比較の記録は PR の説明に書く):
//
// 1. pg_stat_statements を有効にした Postgres を起動する
//    (`-c shared_preload_libraries=pg_stat_statements`。DB に `CREATE EXTENSION pg_stat_statements`)。
// 2. DATABASE_URL=<所有者の接続先> prisma/baseline/apply.sh で、baseline と incremental.sql を適用する。
//    変更前 (master) のビルドで測るときは、incremental.sql の適用をやめる (インデックスなしの状態にする)。
// 3. 変更前の worktree と変更後の worktree のそれぞれに、このファイルと benchmark-guard.ts を置く。
// 4. 各ビルドで、同じ手順を実行する (BENCHMARK_BUILD=before|after)。
//      BENCHMARK_MODE=reset → seed-large → explain-bio / idle / cycle-time / latency / upsert-throughput
//    結果の一致は、reset のあとに BENCHMARK_MODE=equivalence BENCHMARK_OUTPUT=<csv> を実行し、2 つの CSV を diff する。
//    cycle-time は BENCHMARK_CACHE=hit で、キャッシュが効く場合の参考値も取れる。
//    upsert-throughput は BENCHMARK_WITHOUT_INDEX=1 でインデックスなし、BENCHMARK_UPSERT_NEW=1 で新規挿入の経路を測る。
