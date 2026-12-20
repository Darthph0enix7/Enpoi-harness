/**
 * Quota park/resume desktop notification copy: real route, reset clock,
 * window info, and omission of missing or legacy-unknown fields.
 */
import { describe, expect, it } from 'vitest'
import { en } from '../src/client/locales.ts'
import {
  quotaNotificationRoute, quotaNotificationTime, quotaParkNotificationBody,
  type NotificationTranslate,
} from '../src/client/notifications.ts'

const t: NotificationTranslate = (key, params) => {
  const template = (en as Record<string, string>)[key] ?? key
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => params?.[name] ?? match)
}

describe('quota park notifications', () => {
  it('names the real route, local reset clock, and window', () => {
    const resetAt = Date.parse('2026-12-01T19:14:00Z')
    const body = quotaParkNotificationBody({
      phase: 'parked', provider: 'cliproxyapi', model: 'gpt-6.3-astra', resetAt, windowMinutes: 300,
    }, t)
    expect(body).toBe(
      `Quota of cliproxyapi/gpt-6.3-astra exhausted — waiting until ${quotaNotificationTime(resetAt)}, then continues automatically · quota window 5 h`,
    )
    expect(body).not.toContain('unknown')
  })

  it('omits missing and legacy-unknown route fields', () => {
    const resetAt = Date.parse('2026-12-01T19:14:00Z')
    const body = quotaParkNotificationBody({
      phase: 'parked', provider: 'unknown', model: 'unknown', resetAt,
    }, t)
    expect(body).toBe(
      `Quota exhausted — waiting until ${quotaNotificationTime(resetAt)}, then continues automatically`,
    )
    expect(body).not.toContain('unknown')
    expect(quotaNotificationRoute('unknown', 'unknown')).toBeUndefined()
    expect(quotaNotificationRoute('cliproxyapi', undefined)).toBe('cliproxyapi')
  })

  it('shows the resume instant and cancellation-safe resumed copy', () => {
    const resetAt = Date.parse('2026-12-01T19:14:00Z')
    const resumedAt = resetAt + 500
    expect(quotaParkNotificationBody({
      phase: 'resumed', provider: 'cliproxyapi', model: 'gpt-6.3-astra', resetAt, resumedAt,
    }, t)).toBe(
      `cliproxyapi/gpt-6.3-astra resumed after the quota reset at ${quotaNotificationTime(resumedAt)}`,
    )
    expect(quotaParkNotificationBody({
      phase: 'resumed', provider: '', model: '', resetAt,
    }, t)).toBe(
      `Resumed after the quota reset at ${quotaNotificationTime(resetAt)}`,
    )
  })
})
