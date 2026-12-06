// Fork (secrets.ts): `kimaki secret run NAME [NAME...] -- <command>` and `kimaki secret list`, from an agent shell.
// The values go only into the command's environment; every value is masked in what it prints.

import { spawn } from 'node:child_process'
import { type Goke } from 'goke'

import { callBot } from '../lock-server.ts'
import { createStreamMasker, secretMap } from '../secret-mask.ts'
import { DATA_DIR_HELP, dataDirOrDefault, fail, parseTarget } from './shared.ts'

function where(thread: string | undefined): { threadId: string } | { sessionId: string } {
  if (thread) {
    const target = parseTarget(thread)
    if (target instanceof Error || !target.threadId) fail(new Error('Pass --thread <thread ID or URL>'))
    return { threadId: target.threadId! }
  }
  const sessionId = process.env['OPENCODE_SESSION_ID']
  if (!sessionId) fail(new Error('Run it from an agent shell, or pass --thread'))
  return { sessionId: sessionId! }
}

export function registerSecretCommands(cli: Goke) {
  cli.command('secret run [...names]', 'Run a command with vault secrets as its environment variables; their values are masked in its output')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--thread <id>', 'Thread whose secrets to use (default: this agent shell\'s)')
    .example('kimaki secret run GITHUB_TOKEN -- gh repo list')
    .action(async (names: string[], options) => {
      const command = options['--'] ?? []
      if (names.length === 0 || command.length === 0) fail(new Error('Usage: kimaki secret run NAME [NAME...] -- <command> [args...]'))
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'secret.use', input: { names, ...where(options.thread) } })
      if (result instanceof Error) fail(result)
      const values = result.data.values
      const masks = secretMap(values)
      const child = spawn(command[0]!, command.slice(1), { env: { ...process.env, ...values }, stdio: ['inherit', 'pipe', 'pipe'] })
      for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
        const masker = createStreamMasker(masks)
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string) => out.write(masker.push(chunk)))
        stream.on('end', () => out.write(masker.end()))
      }
      const code = await new Promise<number>((resolve) => {
        child.on('error', (error) => {
          process.stderr.write(`Cannot run ${command[0]}: ${error.message}\n`)
          resolve(127)
        })
        child.on('close', (exit, signal) => resolve(exit ?? (signal ? 128 : 1)))
      })
      process.exitCode = code
    })

  cli.command('secret list', 'Names of the vault secrets this thread may use')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--thread <id>', 'Thread (default: this agent shell\'s)')
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'secret.names', input: where(options.thread) })
      if (result instanceof Error) fail(result)
      process.stdout.write(result.data.names.length ? `${result.data.names.join('\n')}\n` : 'No secrets for this thread. Add them in Vocorum, Settings, Secrets.\n')
    })
}
