/**
 * 本番 DB への誤実行を防ぐガード。ベンチマークは `bench_` の架空アカウントを大量に INSERT するため、
 * `localhost`/`127.0.0.1` 以外への接続はデフォルトで拒否する。
 * 別ホストで実行する場合だけ、`BENCHMARK_ALLOW_NON_LOCALHOST=1` を明示指定する。
 * @param databaseUrl - 検証対象の `DATABASE_URL`
 * @param scriptName - エラーメッセージに出すスクリプト名
 */
export function assertNotProductionDatabase(
  databaseUrl: string | undefined,
  scriptName: string,
): void {
  if (process.env.BENCHMARK_ALLOW_NON_LOCALHOST === '1') return
  const host = databaseUrl ? new URL(databaseUrl).hostname : ''
  if (host === 'localhost' || host === '127.0.0.1') return
  throw new Error(
    `Refusing to run ${scriptName} against DATABASE_URL host "${host}": this script writes synthetic bench-* accounts and must only target a disposable local Postgres. Set BENCHMARK_ALLOW_NON_LOCALHOST=1 to override.`,
  )
}
