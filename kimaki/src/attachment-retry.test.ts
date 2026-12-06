// Fork: attachment downloads try again on a flaky link; a 4xx is final.
import { expect, test } from 'vitest'

import { downloadWithRetry } from './ingress.ts'

test('a download that fails twice then works is retried; a 404 is not', async () => {
  let calls = 0
  const flaky = async () => (++calls < 3 ? Object.assign(new Error('Could not download attachment cdn (Connect Timeout)')) : Buffer.from('ok'))
  const got = await downloadWithRetry('https://cdn/x', { delays: [1, 1, 1], get: flaky as never })
  expect(got).toEqual(Buffer.from('ok'))
  expect(calls).toBe(3)
  let gone = 0
  const missing = async () => (gone++, new Error('Could not download attachment cdn (HTTP 404)'))
  const result = await downloadWithRetry('https://cdn/y', { delays: [1, 1, 1], get: missing as never })
  expect(result).toBeInstanceOf(Error)
  expect(gone).toBe(1)
})
