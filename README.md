# twitter-accounts-classifier

Twitter をクロールしてツイート・アカウント情報を収集し、青バッジ/スパム/トピックなどのラベルを自動付与するプロジェクト。

## 概要

- `crawler/`: Twitter のタイムライン・ツイート・プロフィールを収集し、`crawler/labels/rules/` のルール群でラベリングして Postgres に保存する Node.js アプリ。`compose.yaml` では 3 時間ごと (`CRAWL_INTERVAL_SECONDS=10800`) に実行する。`relabeler` サービスはラベル定義の変更後に既存アカウントを再ラベリングする。
- `blocker/`: ラベルと確信度のしきい値に基づいてブロックを実行する Node.js アプリ。
- `analyzer/`: 収集結果の read model 更新と、検出器による Finding 生成を行う Node.js アプリ。
- `viewer/`: 収集結果をダッシュボード表示する Next.js アプリ。
- `twitter-client/`: crawler・blocker が共有する Twitter/X クライアントのライブラリ。
- `pipeline-health/`: viewer が使うパイプライン健全性判定のライブラリ。
- `id-boundary/`: Twitter/X の ID (bigint) とアプリケーション内の 10 進文字列を Prisma の境界で相互変換するライブラリ。各パッケージの Prisma クライアントが利用する。
- `prisma/`: crawler・viewer が共有する Postgres スキーマ。リポジトリルート直下に置き、両アプリから `--schema=../prisma/schema.prisma` で相対参照する。
- 詳細な設計判断・背景は [SPEC.md](./SPEC.md) を参照。

開発機と本番機 (実運用: クロール・DB・Viewer) を分離した構成を前提とする。開発機では `compose.yaml` でローカルビルドし、本番機では GHCR から pull した image (`compose.prod.yaml`、このリポジトリには含まない) を使う。

## 前提条件

- Docker / Docker Compose
- `data/config.json` (Twitter アカウントの認証情報)
- 別マシンで稼働する cookie-issuer サービス (`tomacheese/twitter-cookie-issuer`) への到達性

## セットアップ

1. `.env.example` を `.env` にコピーし、値を埋める。
2. `data/config.json` を用意する (`email`/`username`/`password`/`otp_secret` を含むアカウント配列)。
3. `.env` に `DB_OWNER_PASSWORD` (テーブル所有者 `tac_owner` のパスワード)、`CRAWLER_DB_PASSWORD`、`VIEWER_DB_PASSWORD`、`ANALYZER_DB_PASSWORD` を設定する。`compose.yaml` の `migrate` サービスが、所有者で `prisma/baseline` を適用し (適用済みなら何もしない)、`crawler`・`viewer`・`analyzer` ロールの作成と権限同期・検証を毎回自動実行する。`crawler` ロールは所有者でも superuser でもない。ラベル状態 (`AccountLabelState`、`AccountActiveLabel`) への書き込みは、関数 `set_label_result` だけに限られる。
4. `docker compose up -d --build` で起動する。
5. 初回起動時にラベル定義のシードが自動実行される。スキーマは `prisma/baseline` から作るため、`prisma migrate deploy` は実行しない。

## アクセス

| サービス        | URL                   |
| --------------- | --------------------- |
| Viewer (Web UI) | http://localhost:3000 |

Viewer には認証機構がなく、フォロー・フォロワー・ブロック一覧を含む収集データを誰でも閲覧できる。信頼できるネットワーク内 (開発機・本番機分離構成の内側) からのみアクセスできる前提であり、インターネットに直接公開しないこと。

## 環境変数

| 変数                                  | 必須 | 説明                                                                                                                                                                                                                      |
| ------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                        | ○    | Postgres 接続文字列                                                                                                                                                                                                       |
| `COOKIE_ISSUER_URL`                   | ○    | cookie-issuer サービスの URL。フォールバック値はないため未設定だと起動時にエラーになる                                                                                                                                    |
| `CRAWL_INTERVAL_SECONDS`              | -    | クロール間隔 (秒)。コード上のデフォルトは 21600 (6時間) で、`compose.yaml` の crawler サービスは 10800 (3時間) を設定する                                                                                                 |
| `CRAWL_STALE_THRESHOLD_MULTIPLIER`    | -    | `running` のまま放置された CrawlRun を検出するしきい値の倍率 (クロール間隔の何倍か)。デフォルト 3                                                                                                                         |
| `GLITCHTIP_DSN`                       | -    | GlitchTip (エラートラッキング) の DSN。未設定なら送信しない                                                                                                                                                               |
| `CRAWL_WARNING_THRESHOLD`             | -    | 1 アカウントの crawl 1 回あたり、GlitchTip へ集約通知する warning 件数の閾値。デフォルト 5                                                                                                                                |
| `TWITTER_REQUEST_TIMEOUT_MS`          | -    | crawler が cycletls 経由の Twitter/X へ送る 1 リクエストに設ける Node 側の上限時間 (ミリ秒)。デフォルト 60000 (60 秒)。blocker やスクリプト実行 (`crawl-tweet.ts`) には適用されず、そちらは常にこのデフォルト値が使われる |
| `CRAWL_ACCOUNT_TIMEOUT_MS`            | -    | crawler の 1 account の crawl 処理 (外部通信フェーズ全体) に設ける上限時間 (ミリ秒)。デフォルト 3600000 (60 分)。ハング検出専用の保険であり、通常のアカウント処理時間を下回らないよう運用環境の実測値に応じて調整すること |
| `BLOCK_INTERVAL_SECONDS`              | -    | ブロック実行の間隔 (秒)。デフォルト 21600                                                                                                                                                                                 |
| `BLOCK_STALE_THRESHOLD_MULTIPLIER`    | -    | `running` のまま放置された BlockRun を検出するしきい値の倍率 (ブロック実行間隔の何倍か)。デフォルト 3                                                                                                                     |
| `BLOCK_ACTION_DELAY_MS`               | -    | 1 件ブロックするごとの待機時間 (ミリ秒)。デフォルト 2000                                                                                                                                                                  |
| `BLOCK_MAX_PER_ACCOUNT_PER_RUN`       | -    | 1 アカウント・1 サイクルあたりのブロック上限件数。デフォルト 50                                                                                                                                                           |
| `BLOCK_TARGET_NOT_FOUND_MAX_ATTEMPTS` | -    | code 50 (`BlockTargetNotFoundError`) を許容する最大試行回数 (初回を含む)。デフォルト 3                                                                                                                                    |
| `BLOCK_FREQUENCY_WINDOW_DAYS`         | -    | ブロック候補の優先度に使う頻出度 (直近に収集されたツイート数) を数える日数。デフォルト 90、上限 36500 |
| `BLOCK_FREQUENCY_POOL_SIZE`           | -    | 候補選定で confidence 上位からこの件数だけを取り、頻出度の降順で並べ替える。デフォルト 500。`BLOCK_MAX_PER_ACCOUNT_PER_RUN` を下回る値は後者に引き上げられる |
| `BLOCK_STARVATION_SLOTS`              | -    | 1 回の選定のうち、頻出度に関係なく `labeledAt` が古い順に割り当てる件数。デフォルト 10。0 で無効。`BLOCK_MAX_PER_ACCOUNT_PER_RUN` を超える値は後者に切り詰められる |
| `RELABELER_INTERVAL_SECONDS`          | -    | relabeler が処理するものがなかったとき・サイクルが失敗したときに、次のサイクルまで待つ秒数。処理が進んでいる間は待たずに次のサイクルへ進む。デフォルト 30 |
| `RELABELER_FULL_SWEEP_INTERVAL_HOURS` | -    | ルール版が変わっていなくても、前回の全件スイープの完了からこの時間が経つとスイープをやり直す (取りこぼしの修復用)。デフォルト 168 (7 日) |
| `RELABELER_INDEX_MAX_AGE_SECONDS`     | -    | 構築済みの返信・bio・自己返信プロモーションのインデックスを再利用してよい最大の秒数。コーパスの先頭行が動けば、これより前でも作り直す。デフォルト 300 |
| `RELABELER_PRODUCER_BATCH_SIZE`       | -    | relabeler の全件スイープが 1 cycle あたりに scan する Account 件数。デフォルト 5000                                                                                                                               |
| `RELABELER_WORKER_BATCH_SIZE`         | -    | relabeler worker が 1 cycle あたりに claim する work item の上限件数 (concurrency 分の合計ではなく 1 レーンあたりの値)。デフォルト 2000                                                                                   |
| `RELABELER_WORKER_CONCURRENCY`        | -    | relabeler worker の evaluate フェーズの並行度。デフォルト 1                                                                                                                                                               |
| `RELABELER_WORKER_CHUNK_SIZE`         | -    | relabeler worker が claim/evaluate する際の 1 chunk あたりの account 件数。デフォルト 1000                                                                                                    |
| `RELABELER_LABEL_LOOKUP_CHUNK_SIZE`   | -    | relabeler producer の stale scan が AccountLabelState を lookup する際の 1 chunk あたりの account 件数。デフォルト 1000                                                                                                  |
| `RELABELER_ORPHAN_RECOVERY_BATCH_SIZE` | -    | relabeler が孤立した work item を回復する際の 1 回あたりの件数。デフォルト 1000 |

## relabel backfill の運用契約

`relabeler` サービスは crawl とは独立して常駐する単一のプロセスで、`account_relabel` キューを drain し続ける。処理が進んでいる間 (work item の成功、またはスイープの走査) は待たずに次のサイクルへ進み、処理するものがないときだけ `RELABELER_INTERVAL_SECONDS` (デフォルト 30 秒) 待つ。

relabel の要求は次の 3 つの経路で入る。

- 新規 Account の挿入と同じ文で要求する。
- crawl で変更を検知した既存ラベル済みの account に要求する。
- 全件スイープが、現行のルール版で評価済みでない account に要求する。

全件スイープは、ルール集合 (`excludeFromStaleScan` を除く) の版が前回完了したスイープから変わったときと、前回の完了から `RELABELER_FULL_SWEEP_INTERVAL_HOURS` (デフォルト 168 時間) が経ったときだけ走る。進行中の位置と完了状態は `RelabelScanCursor` に保存し、再起動後も続きから再開する。初回のデプロイでは、導入前から残る状態なしの account を拾うために 1 回走る。スイープの進捗は viewer の System 画面「Relabel backfill」セクションの coverage 表・backlog 表・scan cursor 更新時刻で確認できる。

サイクルごとに `Relabel cycle:` で始まる 1 行のログを出す。走査件数・要求件数・インデックスの再利用有無と構築時間・drain 時間・1 件あたりの処理時間・要求から claim と完了までの遅延が分かる。何も処理しなかったサイクルは、1 時間に 1 回の集計だけを出す。

**重要**: 本番機の `compose.prod.yaml` はこのリポジトリに含まれないため、このリポジトリの `compose.yaml` に追随して本番の compose 定義へ `relabeler` サービスを追加するまでは、本番へのデプロイと同時に relabel が一切実行されなくなる (crawler の `entrypoint.sh` からは `relabel-worker` を呼び出さなくなったため)。crawler イメージの更新と `relabeler` サービス追加は同一デプロイで反映すること。

**重要**: `prisma/baseline/incremental.sql` は、`relabeler` の起動前に、既存の DB へ適用すること。`compose.yaml` の `migrate` サービスは `prisma/baseline/apply.sh` で自動的に適用する。`RelabelScanCursor` の列が無い DB では、新しい `relabeler` はスイープ状態を読めずに起動できない。インデックスは `CREATE INDEX CONCURRENTLY` で作るため、書き込みを止めない。

## recent tweets backfill の運用契約

recent tweets が未取得で対象ラベルを評価できなかったアカウントは、次の dry-run コマンドで確認する。dry-run がデフォルトであり、認証クライアントの作成や DB 更新は行わない。

```bash
pnpm --filter crawler run backfill:recent-tweets -- --limit 100 --dry-run
```

実際に取得・保存する構文は次のとおり。`<configured-account>` には `data/config.json` に設定済みの username を指定する。本番での実行には、この構文の記載とは別に明示的な承認が必要である。password、OTP secret、cookie などの認証情報をコマンドへ含めてはならない。

```bash
pnpm --filter crawler run backfill:recent-tweets -- --limit 100 --execute --username <configured-account>
```

## データ

- `data/config.json`: Twitter アカウントの認証情報 (git 管理外)
  - `block_enabled` (アカウントごと、省略時 `false`): このアカウントでブロック処理を実行するかどうか
  - `block_rule` (アカウントごと、任意): このアカウントに適用するブロックルール。`target_labels` はラベルごとの確信度閾値 (`label`・`confidence_threshold`) のリストで、対象ラベルは複数指定できる。省略時はトップレベルの `block` を使う
  - `block` (トップレベル、任意): 全アカウント共通のデフォルトブロックルール
  - `discord_webhook_url` (トップレベル、任意): ブロック結果を通知する Discord Webhook URL
- `data/postgres/` (既定パス): Postgres の実データ (bind mount、git 管理外)。実体のホストパスは
  `POSTGRES_DATA_HOST_PATH` で変更できる (未設定時は `./data/postgres`、本番は
  `/mnt/ssd/twitter-accounts-classifier/postgres`)。
- `logs/`: クロールログ (実アカウント名を含むため git 管理外)

### PostgreSQL ストレージ容量の監視

`scripts/check-postgres-storage.sh` は `POSTGRES_DATA_PATH` のファイルシステムについて、使用率と空き容量を確認する読み取り専用の guard である。空き容量が 100 GiB 未満、または使用率が 80% 以上で非ゼロ終了する。`POSTGRES_STORAGE_MIN_AVAILABLE_GIB` と `POSTGRES_STORAGE_MAX_USED_PERCENT` でそれぞれの整数閾値を変更できる。

compose 環境では、この guard を `storage-guard` service が `STORAGE_GUARD_INTERVAL_SECONDS` (既定 60秒) 間隔で定期実行し、計測結果を `StorageCapacityState` テーブルへ書き込む。`postgres`/`storage-guard` 双方の bind mount は `POSTGRES_DATA_HOST_PATH` という単一の環境変数から解決されるため、ホストパスを変更する際はこの変数だけを更新すればよい。ホストの crontab を別途設定する必要はない。

`relabeler` はこの `StorageCapacityState` を読み、空き容量やホスト使用率が閾値を割り込むと relabel のクレームを止める circuit breaker を持つ。

- `blocked` (クレーム自体を止める): `available < RELABEL_STORAGE_BLOCKED_AVAILABLE_GIB` (既定 100) または `usedPercent >= RELABEL_STORAGE_BLOCKED_USED_PERCENT` (既定 80)。直前が `blocked` の場合は、`available > RELABEL_STORAGE_HYSTERESIS_RESUME_AVAILABLE_GIB` (既定 120) かつ `usedPercent < RELABEL_STORAGE_HYSTERESIS_RESUME_USED_PERCENT` (既定 75) の両方を満たすまで維持する (hysteresis)。
- `warning` (ログのみ、クレームは継続): `available < RELABEL_STORAGE_WARNING_AVAILABLE_GIB` (既定 120) または `usedPercent >= RELABEL_STORAGE_WARNING_USED_PERCENT` (既定 75)。
- `StorageCapacityState` が存在しない、または `measuredAt` が `RELABEL_STORAGE_MAX_STALE_SECONDS` (既定 180秒) より古い場合も `blocked` として扱う (fail-closed)。storage-guard が停止・失敗し続けている状態を「空き容量に問題なし」と誤認しないための挙動であり、crawler 側のクロール自体は止めない。
