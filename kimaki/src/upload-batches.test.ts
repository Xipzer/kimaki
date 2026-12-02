// Fork: Discord takes 10 files a message; a Vocorum hub takes them all at once (up to its request bound).
import { expect, test } from 'vitest'

import { HUB_UPLOAD_LIMITS, uploadBatches } from './effects.ts'

const file = (name: string, size = 1_000) => ({ name, size, path: `/tmp/${name}` }) as never

test('twelve images go in two Discord messages but one hub message; audio still goes alone', () => {
  const files = Array.from({ length: 12 }, (_, i) => file(`shot-${i}.png`))
  expect(uploadBatches(files).map((b) => b.length)).toEqual([10, 2])
  expect(uploadBatches(files, HUB_UPLOAD_LIMITS).map((b) => b.length)).toEqual([12])
  expect(uploadBatches([...files.slice(0, 2), file('note.ogg'), file('end.png')], HUB_UPLOAD_LIMITS).map((b) => b.length)).toEqual([2, 1, 1])
  expect(uploadBatches([file('a.png', 40 * 1024 * 1024), file('b.png', 30 * 1024 * 1024)], HUB_UPLOAD_LIMITS).map((b) => b.length)).toEqual([1, 1])
})
