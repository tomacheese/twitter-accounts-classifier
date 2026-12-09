import { describe, expect, it } from 'vitest'
import { computeRulesetSignature, decideSweep, type SweepState } from './relabel-sweep-state'

const rule = (key: string, version: string, excludeFromStaleScan?: boolean) => ({
  key,
  version,
  excludeFromStaleScan,
})

describe('computeRulesetSignature', () => {
  const base = [rule('alpha', '1.0.0'), rule('beta', '2.0.0')]

  it('ルールの並び順に依存しない', () => {
    expect(computeRulesetSignature([base[1], base[0]])).toBe(computeRulesetSignature(base))
  })

  it('ルールの追加・削除・版の変更で変わる', () => {
    const signature = computeRulesetSignature(base)

    expect(computeRulesetSignature([...base, rule('gamma', '1.0.0')])).not.toBe(signature)
    expect(computeRulesetSignature([base[0]])).not.toBe(signature)
    expect(computeRulesetSignature([base[0], rule('beta', '2.0.1')])).not.toBe(signature)
  })

  it('excludeFromStaleScan のルールの追加と版の変更では変わらない', () => {
    const signature = computeRulesetSignature(base)

    expect(computeRulesetSignature([...base, rule('shadow', '0.1.0', true)])).toBe(signature)
    expect(computeRulesetSignature([...base, rule('shadow', '0.2.0', true)])).toBe(signature)
  })

  it('SHA-256 の 16 進 64 文字を返す', () => {
    expect(computeRulesetSignature(base)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('decideSweep', () => {
  const now = new Date('2026-12-10T00:00:00Z')
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000)
  const state = (overrides: Partial<SweepState> = {}): SweepState => ({
    sweepSignature: null,
    completedSignature: 'current',
    lastSweepCompletedAt: hoursAgo(1),
    lastScannedAccountId: null,
    ...overrides,
  })

  it('一度もスイープしていなければ開始する', () => {
    expect(
      decideSweep(
        {
          sweepSignature: null,
          completedSignature: null,
          lastSweepCompletedAt: null,
          lastScannedAccountId: null,
        },
        'current',
        now,
        168,
      ),
    ).toBe('start')
  })

  it('進行中で、開始時と同じシグネチャなら続ける', () => {
    expect(decideSweep(state({ sweepSignature: 'current' }), 'current', now, 168)).toBe('continue')
  })

  it('進行中でも、開始時と違うシグネチャなら破棄して開始し直す', () => {
    expect(decideSweep(state({ sweepSignature: 'old' }), 'current', now, 168)).toBe('start')
  })

  it('完了済みで、同じシグネチャかつ安全網の時間内なら何もしない', () => {
    expect(decideSweep(state(), 'current', now, 168)).toBe('none')
  })

  it('完了済みでも、シグネチャが違えば開始する', () => {
    expect(decideSweep(state({ completedSignature: 'old' }), 'current', now, 168)).toBe('start')
  })

  it('安全網の時間ちょうどで開始し、その直前では開始しない', () => {
    expect(decideSweep(state({ lastSweepCompletedAt: hoursAgo(168) }), 'current', now, 168)).toBe(
      'start',
    )
    expect(
      decideSweep(
        state({ lastSweepCompletedAt: new Date(hoursAgo(168).getTime() + 1) }),
        'current',
        now,
        168,
      ),
    ).toBe('none')
  })

  it('完了時刻が記録されていなければ開始する', () => {
    expect(decideSweep(state({ lastSweepCompletedAt: null }), 'current', now, 168)).toBe('start')
  })
})
