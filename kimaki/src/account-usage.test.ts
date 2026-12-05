// Fork: the providers' own usage answers, as the rows the hub's Usage page shows. The shapes are
// what Anthropic and ChatGPT answered on 5 Dec 2026, with made-up numbers.
import { expect, test } from 'vitest'

import { accountId, blockState, chatgptUsage, claudePlan, claudeWindows, noteLimited, providerThreads, toWire, type AccountUsage } from './account-usage.ts'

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

test('the threads running on a provider now, and the last limit of an account, noted once per limit', () => {
  const threads = {
    30: { turn: { model: { providerID: 'anthropic' } } }, 10: { turn: { model: { providerID: 'anthropic' } }, recentModels: ['openai/gpt'] }, 20: { turn: { model: { providerID: 'openai' } } },
    40: { turn: null }, 50: { turn: { model: null }, recentModels: ['anthropic/opus'] }, 60: { turn: null, recentModels: ['anthropic/opus', 'openai/gpt'] },
  }
  // A run going on the provider now, or the thread's last run was on it.
  expect(providerThreads(threads, 'anthropic')).toEqual([{ id: '10', working: true }, { id: '30', working: true }, { id: '50', working: true }, { id: '60', working: false }])
  expect(providerThreads(threads, 'openai')).toEqual([{ id: '20', working: true }])
  expect(providerThreads(threads, 'local')).toEqual([])

  const limit = { state: 'limited' as const, until: '2026-12-09T01:00:00.000Z', limit: 'seven_day' }
  const first = noteLimited({ before: {}, id: 'a', state: limit, now: Date.parse('2026-12-05T10:00:00Z') })
  expect(first).toEqual({ a: { at: '2026-12-05T10:00:00.000Z', until: '2026-12-09T01:00:00.000Z', limit: 'seven_day' } })
  // The same limit on a later check is not a new one; fine again keeps what was noted.
  expect(noteLimited({ before: first, id: 'a', state: limit, now: Date.parse('2026-12-05T10:05:00Z') })).toBe(first)
  expect(noteLimited({ before: first, id: 'a', state: { state: 'ok' }, now: Date.parse('2026-12-09T02:00:00Z') })).toBe(first)
  const next = noteLimited({ before: first, id: 'a', state: { state: 'no_credit', until: '2026-12-12T00:00:00.000Z' }, now: Date.parse('2026-12-11T23:00:00Z') })
  expect(next['a']).toEqual({ at: '2026-12-11T23:00:00.000Z', until: '2026-12-12T00:00:00.000Z' })
})

test('the report to the hub: a stable id that is never the secret, percent used, times in ms', () => {
  const login: AccountUsage = {
    id: 'cred_local', kind: 'login', provider: 'anthropic', label: 'someone@example.com', account: 'Someone@Example.com', plan: 'Max 20x', active: true, fingerprint: 'cred_local',
    state: 'limited', until: '2026-12-09T01:00:00.000Z', model: 'claude-fable-5-2', limit: 'seven_day',
    windows: [{ name: 'five_hour', used: 0, resets_at: null }, { name: 'seven_day', used: 0.288, resets_at: '2026-12-09T01:00:00.257Z' }, { name: 'seven_day_oauth_apps', used: 1, resets_at: null }],
    extra: { enabled: false, used: null, limit: null }, threads: [{ id: '123', working: true }],
    last_limited: { at: '2026-12-05T10:00:00.000Z', until: '2026-12-09T01:00:00.000Z', limit: 'seven_day' }, checked_at: '2026-12-05T10:05:00.000Z',
  }
  expect(toWire(login)).toEqual({
    id: 'claude:someone@example.com', provider: 'Claude', kind: 'plan', name: 'Max 20x', hint: 'Someone@Example.com', account: 'Someone@Example.com', active: true,
    status: 'limited', until: Date.parse('2026-12-09T01:00:00Z'), since: Date.parse('2026-12-05T10:00:00Z'), limited_by: { limit: 'seven_day', model: 'claude-fable-5-2' },
    limits: [
      { id: 'five_hour', label: '5-hour limit', used: 0, window: 18_000_000, resets_at: null },
      { id: 'seven_day', label: 'Weekly limit', used: 28.8, window: 604_800_000, resets_at: Date.parse('2026-12-09T01:00:00.257Z') },
      { id: 'seven_day_oauth_apps', label: 'seven day oauth apps', used: 100, resets_at: null },
    ],
    extra: { enabled: false }, last_limited: { at: Date.parse('2026-12-05T10:00:00Z'), until: Date.parse('2026-12-09T01:00:00Z'), limit: 'seven_day' },
    threads: [{ id: '123', working: true }], read_at: Date.parse('2026-12-05T10:05:00Z'),
  })
  // The same login saved on two machines is one id; a key is a short digest of itself, the same wherever it is saved.
  expect(accountId({ ...login, fingerprint: 'cred_other_machine' })).toBe('claude:someone@example.com')
  const key: AccountUsage = { id: 'cred_k', kind: 'key', provider: 'anthropic', label: 'Work key …9f3a', active: false, fingerprint: 'a'.repeat(64), state: 'no_credit', checked_at: '2026-12-05T10:05:00.000Z' }
  const wire = toWire(key)
  expect(wire).toMatchObject({ id: expect.stringMatching(/^claude:key:[0-9a-f]{12}$/), provider: 'Anthropic', kind: 'key', name: 'Work key', hint: '…9f3a', status: 'credit', until: null, limits: [], threads: [] })
  expect(JSON.stringify(wire)).not.toContain('a'.repeat(20))
  // No email yet, or one the hub would take for a token: a digest instead.
  expect(accountId({ provider: 'openai', kind: 'login', fingerprint: 'cred_x' })).toMatch(/^chatgpt:login:[0-9a-f]{12}$/)
  expect(accountId({ provider: 'anthropic', kind: 'login', account: `${'x'.repeat(40)}@example.com`, fingerprint: 'cred_x' })).toMatch(/^claude:login:[0-9a-f]{12}$/)
})
