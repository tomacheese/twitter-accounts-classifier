import { createHash } from 'node:crypto'
import type { PrismaClient } from './generated/prisma'
import type { LabelRule } from './labels/types'

const SCAN_CURSOR_ID = 'singleton'

export interface SweepState {
  /** 進行中のスイープを開始したときのルール集合のシグネチャ。進行中でなければ null。 */
  sweepSignature: string | null
  /** 最後に完了したスイープのシグネチャ。 */
  completedSignature: string | null
  lastSweepCompletedAt: Date | null
  /** 進行中のスイープが最後に走査した account の id。 */
  lastScannedAccountId: string | null
}

export type SweepDecision = 'start' | 'continue' | 'none'

const EMPTY_SWEEP_STATE: SweepState = {
  sweepSignature: null,
  completedSignature: null,
  lastSweepCompletedAt: null,
  lastScannedAccountId: null,
}

/**
 * stale 判定に使うルール集合のシグネチャ。
 * excludeFromStaleScan のルールは stale 判定に使われないため、集合に含めない。
 * @param rules - 現行のルール
 * @returns key の昇順に並べた `key@version` の SHA-256 (16 進)
 */
export function computeRulesetSignature(
  rules: readonly Pick<LabelRule, 'key' | 'version' | 'excludeFromStaleScan'>[],
): string {
  const lines = rules
    .filter((rule) => !rule.excludeFromStaleScan)
    .map((rule) => `${rule.key}@${rule.version}`)
    .toSorted()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/**
 * 全件スイープを開始するか、続けるか、何もしないかを決める。
 * @param state - 永続化されているスイープ状態
 * @param currentSignature - 現行のルール集合のシグネチャ
 * @param now - 現在時刻
 * @param fullSweepIntervalHours - 前回の完了からスイープをやり直すまでの時間
 * @returns 進行中のスイープがシグネチャと食い違う場合は、破棄して先頭からやり直すため `start`
 */
export function decideSweep(
  state: SweepState,
  currentSignature: string,
  now: Date,
  fullSweepIntervalHours: number,
): SweepDecision {
  if (state.sweepSignature !== null) {
    return state.sweepSignature === currentSignature ? 'continue' : 'start'
  }
  if (state.completedSignature !== currentSignature) return 'start'
  if (state.lastSweepCompletedAt === null) return 'start'
  const elapsedMs = now.getTime() - state.lastSweepCompletedAt.getTime()
  return elapsedMs >= fullSweepIntervalHours * 60 * 60 * 1000 ? 'start' : 'none'
}

export async function loadSweepState(prisma: PrismaClient): Promise<SweepState> {
  const row = await prisma.relabelScanCursor.findUnique({ where: { id: SCAN_CURSOR_ID } })
  if (!row) return { ...EMPTY_SWEEP_STATE }
  return {
    sweepSignature: row.sweepSignature,
    completedSignature: row.completedSignature,
    lastSweepCompletedAt: row.lastSweepCompletedAt,
    lastScannedAccountId: row.lastScannedAccountId,
  }
}

/**
 * 全件スイープを先頭から開始する。完了済みの状態 (completedSignature など) は残す。
 * @param prisma - Prisma クライアント
 * @param signature - 開始時点のルール集合のシグネチャ
 * @param previous - 開始前のスイープ状態
 * @returns 開始後のスイープ状態
 */
export async function startSweep(
  prisma: PrismaClient,
  signature: string,
  previous: SweepState,
): Promise<SweepState> {
  await prisma.relabelScanCursor.upsert({
    where: { id: SCAN_CURSOR_ID },
    create: { id: SCAN_CURSOR_ID, sweepSignature: signature, lastScannedAccountId: null },
    update: { sweepSignature: signature, lastScannedAccountId: null },
  })
  return { ...previous, sweepSignature: signature, lastScannedAccountId: null }
}

/**
 * 進行中のスイープを完了として記録する。
 * @param prisma - Prisma クライアント
 * @param signature - 完了したスイープのシグネチャ
 * @param now - 完了時刻
 * @param previous - 完了前のスイープ状態
 * @returns 完了後のスイープ状態
 */
export async function completeSweep(
  prisma: PrismaClient,
  signature: string,
  now: Date,
  previous: SweepState,
): Promise<SweepState> {
  await prisma.relabelScanCursor.upsert({
    where: { id: SCAN_CURSOR_ID },
    create: {
      id: SCAN_CURSOR_ID,
      completedSignature: signature,
      lastSweepCompletedAt: now,
      sweepSignature: null,
    },
    update: { completedSignature: signature, lastSweepCompletedAt: now, sweepSignature: null },
  })
  return {
    ...previous,
    sweepSignature: null,
    completedSignature: signature,
    lastSweepCompletedAt: now,
  }
}
