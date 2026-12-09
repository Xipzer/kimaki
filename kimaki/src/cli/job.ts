// Fork (idea 26, jobs.ts): `kimaki job set|done|list`, called by a script beside a long job. No model turn.

import { type Goke } from 'goke'

import { action, DATA_DIR_HELP, fail, SESSION_HELP, targetOrEnv } from './shared.ts'

const numberOf = (flag: string, value: unknown): number | undefined => {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) fail(new Error(`${flag} must be a number`))
  return parsed
}

export function registerJobCommands(cli: Goke) {
  cli.command('job set', 'Show or update a live job card in the thread (same --id: the same card, edited in place)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name: 1 to 32 of a-z, 0-9 and -')
    .option('--label <text>', 'What the job is (needed on the first call)')
    .option('--value <n>', 'Progress so far')
    .option('--max <n>', 'Total')
    .option('--unit <text>', 'Unit of value and max, e.g. GB')
    .option('--detail <text>', 'A short extra, e.g. "8 files" or the last log line')
    .option('--stale-after <seconds>', 'Shown as stalled when no update came for this long (default 120)')
    .example("kimaki job set --id dl --label 'Model download' --value 33.2 --max 304.5 --unit GB")
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.set', dataDir: options.dataDir, input: {
        ...targetOrEnv(options.session), id: String(options.id), label: options.label, unit: options.unit, detail: options.detail,
        value: numberOf('--value', options.value), max: numberOf('--max', options.max), staleAfterS: numberOf('--stale-after', options.staleAfter),
      } })
    })

  cli.command('job done', 'Close a live job card')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name')
    .option('--failed <why>', 'The job failed: shown on the card')
    .option('--wake', 'Prompt the session once now that the job has ended')
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.done', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), id: String(options.id), ...(options.failed !== undefined && { failed: String(options.failed) }), ...(options.wake && { wake: true }) } })
    })

  cli.command('job remove', 'Remove a job card started by mistake')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name')
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.remove', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), id: String(options.id) } })
    })

  cli.command('job list', 'Live job cards of this session (or of every session with --all)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--all', 'Every session of this bot')
    .action(async (options) => {
      await action({ route: 'job.list', dataDir: options.dataDir, input: options.all ? {} : targetOrEnv(options.session) })
    })
}
