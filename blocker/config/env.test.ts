import { afterEach, describe, expect, it } from 'vitest'
import {
  getCookieIssuerBaseUrl,
  getBlockIntervalSeconds,
  getBlockActionDelayMs,
  getBlockMaxPerAccountPerRun,
  getBlockTargetNotFoundMaxAttempts,
  getBlockFrequencyWindowDays,
  getBlockFrequencyPoolSize,
  getBlockStarvationSlots,
} from './env'

const ENV_KEYS = [
  'COOKIE_ISSUER_URL',
  'BLOCK_INTERVAL_SECONDS',
  'BLOCK_ACTION_DELAY_MS',
  'BLOCK_MAX_PER_ACCOUNT_PER_RUN',
  'BLOCK_TARGET_NOT_FOUND_MAX_ATTEMPTS',
  'BLOCK_FREQUENCY_WINDOW_DAYS',
  'BLOCK_FREQUENCY_POOL_SIZE',
  'BLOCK_STARVATION_SLOTS',
] as const

afterEach(() => {
  for (const key of ENV_KEYS) Reflect.deleteProperty(process.env, key)
})

describe('getCookieIssuerBaseUrl', () => {
  it('throws when COOKIE_ISSUER_URL is unset', () => {
    expect(() => getCookieIssuerBaseUrl()).toThrow(/COOKIE_ISSUER_URL/)
  })

  it('returns the configured value', () => {
    process.env.COOKIE_ISSUER_URL = 'https://cookie-issuer.example.com'
    expect(getCookieIssuerBaseUrl()).toBe('https://cookie-issuer.example.com')
  })
})

describe('getBlockIntervalSeconds', () => {
  it('defaults to 21600 when unset', () => {
    expect(getBlockIntervalSeconds()).toBe(21_600)
  })

  it('returns the configured positive integer', () => {
    process.env.BLOCK_INTERVAL_SECONDS = '3600'
    expect(getBlockIntervalSeconds()).toBe(3600)
  })
})

describe('getBlockActionDelayMs', () => {
  it('defaults to 2000 when unset', () => {
    expect(getBlockActionDelayMs()).toBe(2000)
  })
})

describe('getBlockMaxPerAccountPerRun', () => {
  it('defaults to 50 when unset', () => {
    expect(getBlockMaxPerAccountPerRun()).toBe(50)
  })

  it('rejects a non-positive-integer value', () => {
    process.env.BLOCK_MAX_PER_ACCOUNT_PER_RUN = '-1'
    expect(() => getBlockMaxPerAccountPerRun()).toThrow(/positive integer/)
  })
})

describe('getBlockTargetNotFoundMaxAttempts', () => {
  it('defaults to 3 when unset', () => {
    expect(getBlockTargetNotFoundMaxAttempts()).toBe(3)
  })

  it('returns the configured positive integer', () => {
    process.env.BLOCK_TARGET_NOT_FOUND_MAX_ATTEMPTS = '5'
    expect(getBlockTargetNotFoundMaxAttempts()).toBe(5)
  })

  it('rejects a non-positive-integer value', () => {
    process.env.BLOCK_TARGET_NOT_FOUND_MAX_ATTEMPTS = '-1'
    expect(() => getBlockTargetNotFoundMaxAttempts()).toThrow(/positive integer/)
  })
})

describe.each([
  ['BLOCK_FREQUENCY_WINDOW_DAYS', getBlockFrequencyWindowDays, 90, 36_500],
  ['BLOCK_FREQUENCY_POOL_SIZE', getBlockFrequencyPoolSize, 500, 2_147_483_647],
] as const)('%s', (name, getter, defaultValue, max) => {
  it(`defaults to ${defaultValue} when unset or empty`, () => {
    expect(getter()).toBe(defaultValue)
    process.env[name] = ''
    expect(getter()).toBe(defaultValue)
  })

  it('returns the configured positive integer', () => {
    process.env[name] = '7'
    expect(getter()).toBe(7)
  })

  it.each(['0', '-1', '1.5', '0x10', '1e3', '+1', 'abc'])('rejects %s', (value) => {
    process.env[name] = value
    expect(() => getter()).toThrow(`${name} environment variable must be a positive integer`)
  })

  it('accepts the upper limit and rejects a larger value', () => {
    process.env[name] = String(max)
    expect(getter()).toBe(max)
    process.env[name] = String(max + 1)
    expect(() => getter()).toThrow(`${name} environment variable must be at most ${max}`)
  })
})

describe('getBlockStarvationSlots', () => {
  it('defaults to 10 when unset or empty', () => {
    expect(getBlockStarvationSlots()).toBe(10)
    process.env.BLOCK_STARVATION_SLOTS = ''
    expect(getBlockStarvationSlots()).toBe(10)
  })

  it('allows 0 to disable starvation slots', () => {
    process.env.BLOCK_STARVATION_SLOTS = '0'
    expect(getBlockStarvationSlots()).toBe(0)
  })

  it('returns the configured non-negative integer', () => {
    process.env.BLOCK_STARVATION_SLOTS = '25'
    expect(getBlockStarvationSlots()).toBe(25)
  })

  it.each(['-1', '1.5', '0x10', '1e3', '+1', '00', 'abc'])('rejects %s', (value) => {
    process.env.BLOCK_STARVATION_SLOTS = value
    expect(() => getBlockStarvationSlots()).toThrow(
      'BLOCK_STARVATION_SLOTS environment variable must be a non-negative integer',
    )
  })

  it('rejects a value above the int4 maximum', () => {
    process.env.BLOCK_STARVATION_SLOTS = '2147483648'
    expect(() => getBlockStarvationSlots()).toThrow(
      'BLOCK_STARVATION_SLOTS environment variable must be at most 2147483647',
    )
  })
})
