// Fork (terminal.ts): this machine's own switch for the Vocorum Dashboard's terminal. The hub has the other one; both
// must be on. It turns nothing on by itself and opens nothing: only the hub, after the owner's confirm, can.

import { type Goke } from 'goke'

import { setTerminalEnabled, switchFile, terminalEnabled } from '../terminal.ts'

export function registerTerminalCommands(cli: Goke) {
  cli.command('terminal <state>', 'This machine\'s switch for the Vocorum Dashboard terminal: on, off or status (the hub has its own switch too)')
    .example('kimaki terminal status')
    .action((state: string) => {
      if (state === 'on' || state === 'off') setTerminalEnabled(state === 'on')
      else if (state !== 'status') {
        console.error('Use on, off or status.')
        process.exit(1)
      }
      console.log(`Terminal on this machine: ${terminalEnabled() ? 'on' : 'off'} (${switchFile()})`)
    })
}
