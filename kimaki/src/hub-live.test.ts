// Fork: the live block on the hub never shows a tool as a bare name.
import { expect, test } from 'vitest'

import { liveTools } from './hub-live.ts'

test('a tool shows once it is called, with its title; one whose input is still streaming (or was cut off) does not', () => {
  expect(liveTools([
    { id: 'a', name: 'shell', title: 'New worktree', status: 'done', called: true },
    { id: 'b', name: 'shell', status: 'running' },
    { id: 'c', name: 'read', title: 'src/a.ts', status: 'running', called: true },
  ])).toEqual([
    { id: 'a', name: 'shell', title: 'New worktree', status: 'done' },
    { id: 'c', name: 'read', title: 'src/a.ts', status: 'running' },
  ])
})
