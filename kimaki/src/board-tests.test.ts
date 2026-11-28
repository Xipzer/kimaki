import { expect, test } from 'vitest'

import { isTestCommand, testsBlock } from './board-tests.ts'

const body = (block: string | null) => (block ? JSON.parse(block.split('\n')[1]!) : null)

test('test commands are recognised, other commands are not', () => {
  for (const c of ['pnpm test', 'npm run test', 'cd kimaki && pnpm exec vitest run src/a.test.ts', 'pytest -q', 'cargo test', 'go test -v ./...', 'bun test', 'node --test', 'yarn test:unit']) expect([c, isTestCommand(c)]).toEqual([c, true])
  for (const c of ['git status', 'cat test.txt', 'ls tests/', 'pnpm build', 'echo latest']) expect([c, isTestCommand(c)]).toEqual([c, false])
})

test('Vitest: counts, duration and failing tests with their first error line', () => {
  const out = [
    '\x1b[31m FAIL \x1b[39m src/queue.e2e.test.ts > message delete takes items out of the queue',
    'Error: Timed out waiting for bot message containing "edited ok"',
    ' FAIL  src/login.e2e.test.ts > /login API key stores a credential',
    'AssertionError: expected 2 to be 3',
    '',
    ' Test Files  2 failed | 83 passed (85)',
    '      Tests  2 failed | 317 passed | 2 skipped (321)',
    '   Duration  26.33s (transform 1.02s)',
  ].join('\n')
  expect(body(testsBlock('pnpm test', out))).toEqual({
    id: 'tests', passed: 317, failed: 2, skipped: 2, ms: 26330, command: 'pnpm test',
    failures: [
      { name: 'src/queue.e2e.test.ts > message delete takes items out of the queue', message: 'Error: Timed out waiting for bot message containing "edited ok"' },
      { name: 'src/login.e2e.test.ts > /login API key stores a credential', message: 'AssertionError: expected 2 to be 3' },
    ],
  })
})

test('Jest, pytest, cargo, Bun, TAP and go', () => {
  expect(body(testsBlock('jest', 'Tests:       1 failed, 2 skipped, 10 passed, 13 total\nTime:        3.2 s'))).toMatchObject({ passed: 10, failed: 1, skipped: 2, ms: 3200 })
  expect(body(testsBlock('pytest', 'FAILED tests/test_a.py::test_b - AssertionError: assert 1 == 2\n==== 1 failed, 10 passed, 2 skipped in 0.52s ====')))
    .toMatchObject({ passed: 10, failed: 1, skipped: 2, ms: 520, failures: [{ name: 'tests/test_a.py::test_b', message: 'AssertionError: assert 1 == 2' }] })
  expect(body(testsBlock('cargo test', 'test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.20s\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.30s')))
    .toMatchObject({ passed: 6, failed: 1, skipped: 1, ms: 500 })
  expect(body(testsBlock('bun test', '(fail) adds [0.12ms]\n 5 pass\n 1 fail\nRan 6 tests across 2 files. [12.00ms]'))).toMatchObject({ passed: 5, failed: 1, ms: 12, failures: [{ name: 'adds' }] })
  expect(body(testsBlock('node --test', 'not ok 2 - parses\n# pass 3\n# fail 1\n# skipped 0\n# duration_ms 41.5'))).toMatchObject({ passed: 3, failed: 1, ms: 42, failures: [{ name: 'parses' }] })
  expect(body(testsBlock('go test -v', '--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.01s)\n    b_test.go:9: expected 1'))).toMatchObject({ passed: 1, failed: 1, failures: [{ name: 'TestB' }] })
})

test('output without a recognised summary gives no block', () => {
  expect(testsBlock('pnpm test', 'sh: vitest: command not found')).toBeNull()
})
