#!/bin/bash
# baseline を空の DB へ適用し、続けて incremental.sql を流す。適用済みの DB (Account テーブルがある) では incremental.sql だけを流す。
# 新 DB はこの baseline から作るため、prisma migrate deploy は実行しない。
# 使い方: DATABASE_URL=<所有者の接続先> prisma/baseline/apply.sh
# 本番で使うのは TWEET_VARIANT=hash (既定) だけで、range は採用しない。
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
VARIANT="${TWEET_VARIANT:-hash}"
# incremental.sql が作るインデックスのうち、CONCURRENTLY の失敗で INVALID のまま残り得るもの。
INCREMENTAL_INDEXES=("AccountCrawlState_lastCrawledAt_accountId_idx")

if [ ! -f "$DIR/tweet-$VARIANT.sql" ]; then
    echo "unknown TWEET_VARIANT: $VARIANT" >&2
    exit 1
fi

applied="$(psql -X -At -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "SELECT to_regclass('public.\"Account\"') IS NOT NULL")"
if [ "$applied" = "t" ]; then
    echo "baseline already applied; skipping"
else
    # functions.sql は、その時点で存在するアプリ用ロールの権限だけを整える。
    # 適用後に scripts/db/sync-crawler-grants.sql などの権限同期を必ず流す。
    psql -X -q -v ON_ERROR_STOP=1 -1 "$DATABASE_URL" \
        -f "$DIR/baseline.sql" -f "$DIR/tweet-$VARIANT.sql" -f "$DIR/functions.sql" >/dev/null
    echo "baseline applied (tweet variant: $VARIANT)"
fi

# CREATE INDEX CONCURRENTLY IF NOT EXISTS は、失敗して INVALID になったインデックスを有効と見なして飛ばす。
# DO ブロックの中では DROP INDEX CONCURRENTLY を実行できないため、ここで問い合わせて消す。
for index in "${INCREMENTAL_INDEXES[@]}"; do
    invalid="$(psql -X -At -v ON_ERROR_STOP=1 -v "index=$index" "$DATABASE_URL" <<'SQL'
SELECT count(*)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname = :'index' AND NOT i.indisvalid
SQL
)"
    if [ "$invalid" != "0" ]; then
        echo "dropping invalid index $index"
        psql -X -q -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "DROP INDEX CONCURRENTLY \"public\".\"$index\""
    fi
done

psql -X -q -v ON_ERROR_STOP=1 "$DATABASE_URL" -f "$DIR/incremental.sql" >/dev/null
echo "incremental DDL applied"
