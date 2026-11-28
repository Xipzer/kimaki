// Fork: an opt-in automatic `board:tests` block from the last test run an agent's shell made
// (Vocorum docs/workspace-board-blocks.md, Optional automatic blocks). Only the summary line
// and failing test names are read from the output; the rest of it never reaches the Board.
// Recognised: Vitest, Jest, Bun, pytest, cargo test, go test -v and TAP (node --test).
import { blockText, CAPS, parseBlock } from './board-blocks.ts'

const TEST_COMMAND = /(?:^|[\s;&|(])(?:vitest|jest|pytest|py\.test|bun\s+test|cargo\s+(?:nextest\s+run|test)|go\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test|t)(?::[\w:-]+)?|(?:npm|pnpm|yarn)\s+(?:exec\s+)?vitest|tox|nox)(?=$|[\s;&|)])/

export function isTestCommand(command: unknown): command is string {
  return typeof command === 'string' && command.length <= 2_000 && TEST_COMMAND.test(command)
}

type Run = { passed: number; failed: number; skipped: number; ms?: number; failures: Array<{ name: string; message?: string }> }

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
const one = (s: string, max: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t }
const n = (m: RegExpMatchArray | null | undefined, i = 1) => (m?.[i] ? Number(m[i]) : 0)
const seconds = (v: string | undefined, unit = 's') => (v === undefined ? undefined : Math.round(Number(v) * (unit === 'ms' ? 1 : 1000)))

function counts(out: string): Run | null {
  // Vitest: "Tests  1 failed | 312 passed | 2 skipped (320)"
  let m = /^\s*Tests\s+((?:\d+ (?:failed|passed|skipped|todo)(?: \| )?)+)\s*\(\d+\)/m.exec(out)
  if (m) {
    const s = m[1]!, d = /^\s*Duration\s+([\d.]+)(ms|s)\b/m.exec(out)
    return { passed: n(/(\d+) passed/.exec(s)), failed: n(/(\d+) failed/.exec(s)), skipped: n(/(\d+) skipped/.exec(s)) + n(/(\d+) todo/.exec(s)), ms: seconds(d?.[1], d?.[2]), failures: [] }
  }
  // Jest: "Tests:       1 failed, 2 skipped, 10 passed, 13 total"
  m = /^Tests:\s+(.*\d+ total)\s*$/m.exec(out)
  if (m) {
    const s = m[1]!, d = /^Time:\s+([\d.]+)\s*(ms|s)\b/m.exec(out)
    return { passed: n(/(\d+) passed/.exec(s)), failed: n(/(\d+) failed/.exec(s)), skipped: n(/(\d+) skipped/.exec(s)) + n(/(\d+) todo/.exec(s)), ms: seconds(d?.[1], d?.[2]), failures: [] }
  }
  // pytest: "==== 1 failed, 10 passed, 2 skipped in 0.52s ===="
  m = /^=+ (.*?(?:passed|failed|error|skipped).*?) in ([\d.]+)s(?: \([^)]*\))? =+\s*$/m.exec(out)
  if (m) {
    const s = m[1]!
    return { passed: n(/(\d+) passed/.exec(s)), failed: n(/(\d+) failed/.exec(s)) + n(/(\d+) errors?/.exec(s)), skipped: n(/(\d+) skipped/.exec(s)) + n(/(\d+) xfailed/.exec(s)), ms: seconds(m[2]), failures: [] }
  }
  // cargo: "test result: FAILED. 10 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s" (one per crate)
  const cargo = [...out.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;.*?finished in ([\d.]+)s/gm)]
  if (cargo.length) return { passed: cargo.reduce((a, c) => a + Number(c[1]), 0), failed: cargo.reduce((a, c) => a + Number(c[2]), 0), skipped: cargo.reduce((a, c) => a + Number(c[3]), 0), ms: seconds(String(cargo.reduce((a, c) => a + Number(c[4]), 0))), failures: [] }
  // Bun: " 5 pass", " 1 fail", "Ran 6 tests across 2 files. [12.00ms]"
  m = /^Ran \d+ tests? across \d+ files?\. \[([\d.]+)(ms|s)\]/m.exec(out)
  if (m) return { passed: n(/^\s*(\d+) pass\s*$/m.exec(out)), failed: n(/^\s*(\d+) fail\s*$/m.exec(out)), skipped: n(/^\s*(\d+) skip\s*$/m.exec(out)) + n(/^\s*(\d+) todo\s*$/m.exec(out)), ms: seconds(m[1], m[2]), failures: [] }
  // TAP (node --test): "# pass 5", "# fail 1"
  if (/^# pass \d+$/m.test(out) && /^# fail \d+$/m.test(out)) {
    const d = /^# duration_ms ([\d.]+)$/m.exec(out)
    return { passed: n(/^# pass (\d+)$/m.exec(out)), failed: n(/^# fail (\d+)$/m.exec(out)), skipped: n(/^# skipped (\d+)$/m.exec(out)) + n(/^# todo (\d+)$/m.exec(out)), ms: seconds(d?.[1], 'ms'), failures: [] }
  }
  // go test -v: "--- PASS: TestX (0.00s)"
  const go = [...out.matchAll(/^\s*--- (PASS|FAIL|SKIP): (\S+)/gm)]
  if (go.length) return { passed: go.filter((g) => g[1] === 'PASS').length, failed: go.filter((g) => g[1] === 'FAIL').length, skipped: go.filter((g) => g[1] === 'SKIP').length, failures: [] }
  return null
}

function failures(out: string): Run['failures'] {
  const found: Run['failures'] = []
  const lines = out.split('\n')
  const add = (name: string, message?: string) => {
    if (found.length >= CAPS.failures || !name.trim() || found.some((f) => f.name === one(name, 200))) return
    found.push({ name: one(name, 200), ...(message?.trim() && { message: one(message, CAPS.failure) }) })
  }
  const next = (i: number) => lines.slice(i + 1, i + 8).find((l) => /\b(?:Error|assert|expected|Expected|panicked)\b/.test(l))
  for (const [i, line] of lines.entries()) {
    let m: RegExpExecArray | null
    if ((m = /^\s*FAIL\s+(\S+.*? > .+)$/.exec(line))) add(m[1]!, next(i)) // Vitest
    else if ((m = /^\s*● (.+ › .+)$/.exec(line))) add(m[1]!, next(i)) // Jest
    else if ((m = /^FAILED (\S+)(?: - (.*))?$/.exec(line))) add(m[1]!, m[2]) // pytest -ra / short summary
    else if ((m = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line))) add(m[1]!, next(i)) // Bun
    else if ((m = /^not ok \d+ - (.+)$/.exec(line))) add(m[1]!, next(i)) // TAP
    else if ((m = /^\s*--- FAIL: (\S+)/.exec(line))) add(m[1]!, next(i)) // go
    else if ((m = /^---- (\S+) stdout ----$/.exec(line))) add(m[1]!, next(i)) // cargo
  }
  return found
}

// The block for one finished test command, or null when its output has no recognised summary.
export function testsBlock(command: string, output: string): string | null {
  const out = plain(output)
  const run = counts(out)
  if (!run) return null
  if (run.failed > 0) run.failures = failures(out)
  const parsed = parseBlock('tests', JSON.stringify({ id: 'tests', ...run, command: one(command, 160) }))
  return 'block' in parsed ? blockText(parsed.block) : null
}
