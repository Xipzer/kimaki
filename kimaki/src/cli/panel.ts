import type { Goke } from 'goke'
import { callBot } from '../lock-server.ts'
import { DATA_DIR_HELP, SESSION_HELP, dataDirOrDefault, fail, targetOrEnv } from './shared.ts'

export function registerPanelCommand(cli: Goke) {
  cli.command('panel <operation> <slot> [file]', 'Set, bind or clear the public Board in a registered session thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--title <title>', 'One-line public Board title')
    .option('--markdown <body>', 'Set an authored Markdown body instead of a project-relative .md file')
    .option('--todos', 'Publish subsequent successful root todowrite lists in Steps')
    .option('--changes', 'Publish the project\'s uncommitted changes as files and diff blocks under Changes')
    .option('--open', 'Ask desktop Vocorum to open the Board for this version')
    .option('--tests', 'Publish the result of the last test command as a tests block under Tests')
    .action(async (operation, slot, file, options) => {
      if (slot !== 'board') fail(new Error('Only slot board is supported.'))
      if (operation !== 'set' && operation !== 'bind' && operation !== 'clear') fail(new Error('Use panel set|bind|clear board.'))
      const target = targetOrEnv(options.session)
      if (!target.threadId && !target.sessionId) fail(new Error('Pass --session <root session or thread> outside an agent shell.'))
      const scope = { ...target, slot: 'board' as const, callerSessionId: process.env['OPENCODE_SESSION_ID'] || undefined }
      if (operation === 'clear' && (file || options.title || options.markdown !== undefined || options.todos || options.changes || options.tests || options.open)) fail(new Error('Clear does not take content options.'))
      if (operation === 'bind' && (!file || options.markdown !== undefined)) fail(new Error('Bind needs one project-relative .md file.'))
      const author = { title: options.title, todos: options.todos, changes: options.changes, tests: options.tests, open: options.open }
      const input = operation === 'clear' ? { ...scope, op: operation } as const
        : operation === 'bind' ? { ...scope, ...author, op: operation, file: file! } as const
        : { ...scope, ...author, op: operation, file, markdown: options.markdown } as const
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'panel', input })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${JSON.stringify(result.data)}\n`)
      if (result.data.peersPending) process.exitCode = 2 // scripts can retry without allocating another version
    })
}
