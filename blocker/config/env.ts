/**
 * @returns Cookie Issuer サービスのベース URL
 * @throws `COOKIE_ISSUER_URL` が未設定の場合。
 */
export function getCookieIssuerBaseUrl(): string {
  const value = process.env.COOKIE_ISSUER_URL
  if (!value) {
    throw new Error('COOKIE_ISSUER_URL environment variable is required')
  }
  return value
}

/**
 * `Number()` は16進数・指数表記・符号付き文字列なども受理してしまうため、
 * 10進数の数字列のみを許可する正規表現で事前に絞り込む。
 * @param name - 環境変数名
 * @param defaultValue - 未設定・空文字時のデフォルト値
 * @returns 読み取った正の整数
 */
function parsePositiveIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return defaultValue
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} environment variable must be a positive integer`)
  }
  return Number(raw)
}

const INT4_MAX = 2_147_483_647
const MAX_FREQUENCY_WINDOW_DAYS = 36_500

/**
 * SQL へ `::int` で束縛する値用に、PostgreSQL の int4 上限を超える値も拒否する。
 * @param name - 環境変数名
 * @param defaultValue - 未設定・空文字時のデフォルト値
 * @param allowZero - 0 を許可するか
 * @param max - 許可する上限値。日数のように SQL 側の演算で int4 より先に範囲外になる値で下げる
 * @returns 読み取った整数
 */
function parseInt4Env(
  name: string,
  defaultValue: number,
  allowZero: boolean,
  max = INT4_MAX,
): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return defaultValue
  const pattern = allowZero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/
  if (!pattern.test(raw)) {
    const kind = allowZero ? 'a non-negative integer' : 'a positive integer'
    throw new Error(`${name} environment variable must be ${kind}`)
  }
  const value = Number(raw)
  if (value > max) {
    throw new Error(`${name} environment variable must be at most ${max}`)
  }
  return value
}

/**
 * crawler の CRAWL_INTERVAL_SECONDS とは独立した値であり、揃える必要はないため別の環境変数として読む。
 * @returns ブロック実行間隔 (秒)
 */
export function getBlockIntervalSeconds(): number {
  return parsePositiveIntEnv('BLOCK_INTERVAL_SECONDS', 21_600)
}

/**
 * crawler の author 処理間隔より長いデフォルトを設定し、自動操作としての検知リスクを抑える。
 * @returns ブロック実行の待機時間 (ミリ秒)
 */
export function getBlockActionDelayMs(): number {
  return parsePositiveIntEnv('BLOCK_ACTION_DELAY_MS', 2000)
}

/**
 * ルール設定の誤りで大量ブロックが暴走するのを防ぐ安全弁として、超過分は次回以降のサイクルに回す前提の値。
 * @returns アカウントごとのブロック上限件数
 */
export function getBlockMaxPerAccountPerRun(): number {
  return parsePositiveIntEnv('BLOCK_MAX_PER_ACCOUNT_PER_RUN', 50)
}

/**
 * code 50 (`BlockTargetNotFoundError`) を許容する最大試行回数 (初回を含む)。
 * 実在しない target が候補選定の枠を消費し続けるのを防ぐための上限。
 * @returns 最大試行回数
 */
export function getBlockTargetNotFoundMaxAttempts(): number {
  return parsePositiveIntEnv('BLOCK_TARGET_NOT_FOUND_MAX_ATTEMPTS', 3)
}

/**
 * `crawler` の `CRAWL_STALE_THRESHOLD_MULTIPLIER` と同じ考え方で、放置判定のしきい値を
 * 「ブロック実行間隔の何倍か」で表す倍率。
 * @returns 放置判定のしきい値倍率
 */
export function getBlockStaleThresholdMultiplier(): number {
  return parsePositiveIntEnv('BLOCK_STALE_THRESHOLD_MULTIPLIER', 3)
}

/**
 * 頻出度は自前の収集に現れた回数であり、窓を広げるほど収集範囲の偏りも積み上がる。
 * @returns 頻出度を数える直近の日数
 */
export function getBlockFrequencyWindowDays(): number {
  return parseInt4Env('BLOCK_FREQUENCY_WINDOW_DAYS', 90, false, MAX_FREQUENCY_WINDOW_DAYS)
}

/**
 * 頻出度の集計コストを抑えるため、confidence 上位のこの件数だけを頻出度で並べ替える。
 * @returns confidence 上位から頻出度の集計へ渡す件数
 */
export function getBlockFrequencyPoolSize(): number {
  return parseInt4Env('BLOCK_FREQUENCY_POOL_SIZE', 500, false)
}

/**
 * 低頻度の候補が選ばれ続けない状態を避けるため、`labeledAt` が古い順に割り当てる件数。
 * @returns 1 回の選定のうち飢餓対策に割り当てる件数 (0 で無効)
 */
export function getBlockStarvationSlots(): number {
  return parseInt4Env('BLOCK_STARVATION_SLOTS', 10, true)
}
