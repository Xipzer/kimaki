// Fork: a dead login is reported once, and once more when it works again.
import { expect, test } from 'vitest'

import { loginAlerts, type Login } from './login-keepalive.ts'

const login = (label: string, state: Login['state']): Login => ({ integration: 'anthropic', label, state })

test('a dead login is told once with a mention; working again is told once without; a short outage is not told', () => {
  const first = loginAlerts({ logins: [login('work', 'dead'), login('home', 'ok'), login('spare', 'unreachable')], alerted: [], machine: 'box' })
  expect(first.posts).toEqual([{ text: 'The anthropic login "work" on box can no longer renew and needs a new sign-in (/login). It is skipped until then.', mention: true }])
  expect(first.alerted).toEqual(['anthropic/work'])
  // Every later round, also after a restart: nothing more.
  expect(loginAlerts({ logins: [login('work', 'dead'), login('home', 'ok')], alerted: first.alerted, machine: 'box' })).toEqual({ posts: [], alerted: ['anthropic/work'] })
  // Not answering is not "works again".
  expect(loginAlerts({ logins: [login('work', 'unreachable')], alerted: first.alerted, machine: 'box' })).toEqual({ posts: [], alerted: ['anthropic/work'] })
  const back = loginAlerts({ logins: [login('work', 'ok'), login('home', 'ok')], alerted: first.alerted, machine: 'box' })
  expect(back).toEqual({ posts: [{ text: 'The anthropic login "work" on box works again.', mention: false }], alerted: [] })
  // A login removed or renamed while dead is forgotten without a message.
  expect(loginAlerts({ logins: [login('home', 'ok')], alerted: ['anthropic/work'], machine: 'box' })).toEqual({ posts: [], alerted: [] })
})
