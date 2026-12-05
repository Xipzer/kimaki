// Fork: the providers' own usage answers, as the rows the hub's Usage page shows. The shapes are
// what Anthropic and ChatGPT answered on 5 Dec 2026, with made-up numbers.
import { expect, test } from 'vitest'

import { blockState, chatgptUsage, claudePlan, claudeWindows } from './account-usage.ts'

test('a Claude login: each window that applies, how full, and when it resets', () => {
  const usage = {
    five_hour: { utilization: 0, utilization_precise: 0, resets_at: null },
    seven_day: { utilization: 29, utilization_precise: 28.8, resets_at: '2026-12-09T01:00:00.257391+00:00' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 100, resets_at: '2026-12-10T12:00:00+00:00' },
    extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 12.5, utilization: 25 },
    pace: null,
  }
  expect(claudeWindows(usage)).toEqual({
    windows: [
      { name: 'five_hour', used: 0, resets_at: null },
      { name: 'seven_day', used: 0.288, resets_at: '2026-12-09T01:00:00.257Z' },
      { name: 'seven_day_sonnet', used: 1, resets_at: '2026-12-10T12:00:00.000Z' },
    ],
    extra: { enabled: true, used: 12.5, limit: 50 },
  })
  expect(claudeWindows(null)).toEqual({ windows: [] })
  expect(claudePlan({ account: { email: 'a@example.com', has_claude_max: true }, organization: { organization_type: 'claude_max', plan_display_name: 'Max 20x' } })).toEqual({ plan: 'Max 20x', account: 'a@example.com' })
  expect(claudePlan({ account: {}, organization: { organization_type: 'claude_pro' } })).toEqual({ plan: 'Claude Pro' })
})

test('a ChatGPT login: plan, the window named by its length, and credits only when it has any', () => {
  const usage = {
    email: 'b@example.com', plan_type: 'pro',
    rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 19, limit_window_seconds: 604800, reset_at: 1796891886 }, secondary_window: null },
    credits: { has_credits: false, balance: '0' },
  }
  expect(chatgptUsage(usage)).toEqual({ plan: 'ChatGPT Pro', account: 'b@example.com', windows: [{ name: 'seven_day', used: 0.19, resets_at: new Date(1796891886_000).toISOString() }], limited: false })
  expect(chatgptUsage({ ...usage, credits: { has_credits: true, balance: '42.5' } }).balance).toEqual({ amount: 42.5, currency: 'credits' })
  expect(chatgptUsage(null)).toEqual({ limited: false })
})

test('what the rotation knows: a whole-account limit before one model, a key out of credit, a login that needs a sign-in', () => {
  const now = 1_000_000
  const hour = 3_600_000
  const blocks = [
    { credentialID: 'login', modelID: 'claude-fable-5-2', until: now + 9 * hour, reason: 'quota', claim: 'seven_day_overage_included' },
    { credentialID: 'login', modelID: '*', until: now + 5 * hour, reason: 'quota', claim: 'seven_day' },
    { credentialID: 'fable-only', modelID: 'claude-fable-5-2', until: now + hour, reason: 'rate-limit' },
    { credentialID: 'key', modelID: '*', until: now + hour, reason: 'quota' },
    { credentialID: 'gone', modelID: '*', until: now + 24 * hour, reason: 'auth' },
    { credentialID: 'over', modelID: '*', until: now - 1, reason: 'quota' },
  ]
  expect(blockState({ blocks, credentialID: 'login', kind: 'login', now })).toEqual({ state: 'limited', until: new Date(now + 5 * hour).toISOString(), limit: 'seven_day' })
  expect(blockState({ blocks, credentialID: 'fable-only', kind: 'login', now })).toEqual({ state: 'limited', until: new Date(now + hour).toISOString(), model: 'claude-fable-5-2' })
  expect(blockState({ blocks, credentialID: 'key', kind: 'key', now })).toEqual({ state: 'no_credit', until: new Date(now + hour).toISOString() })
  expect(blockState({ blocks, credentialID: 'gone', kind: 'login', now })).toEqual({ state: 'needs_login', until: new Date(now + 24 * hour).toISOString() })
  expect(blockState({ blocks, credentialID: 'over', kind: 'login', now })).toBeNull()
  expect(blockState({ blocks, credentialID: 'other', kind: 'key', now })).toBeNull()
})
