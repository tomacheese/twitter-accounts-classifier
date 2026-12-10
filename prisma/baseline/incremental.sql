-- baseline の適用後に、新規 DB と適用済みの DB の両方へ流す冪等な DDL。
-- baseline は空の DB にしか適用されないため、既存の DB へ届ける変更はここに足す。
-- CONCURRENTLY はトランザクション内では実行できないため、-1 を付けずに psql で流すこと。

-- loadBioCorpus が lastCrawledAt の降順で上位 20,000 件を読むため、全件ソートを避けるインデックス。
CREATE INDEX CONCURRENTLY IF NOT EXISTS "AccountCrawlState_lastCrawledAt_accountId_idx"
  ON "AccountCrawlState" ("lastCrawledAt" DESC, "accountId" DESC);

-- 全件スイープの進行・完了状態。
ALTER TABLE "RelabelScanCursor"
  ADD COLUMN IF NOT EXISTS "sweepSignature" TEXT,
  ADD COLUMN IF NOT EXISTS "completedSignature" TEXT,
  ADD COLUMN IF NOT EXISTS "lastSweepCompletedAt" TIMESTAMPTZ(3);
