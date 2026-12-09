// Fork: a terminal per machine on the Vocorum Dashboard, the bot side (the hub's terminal security model, approved
// by the owner on 9 Dec 2026). Off unless both switches are on: the hub's, per machine, and this machine's own
// (~/.config/kimaki/terminal.json, `kimaki terminal on|off`).
//
//   hub ─ gateway dispatch TERMINAL_RELAY {} ─▶ this machine's hub bot, nothing else ─▶ WebSocket out to
//   <hub>/hub/terminal/relay with the machine credential (the hub's terminal contract):
//     hub ─ TERMINAL_OPEN {session, cols, rows} ─▶ machine switch on? ─▶ a PTY running the owner's login shell, as
//           this user, with an environment built from scratch ─▶ TERMINAL_READY {session} (or TERMINAL_END {error})
//     binary frames both ways: 4 bytes session number (uint32 BE), then the bytes
//     hub ─ TERMINAL_RESIZE {session, cols, rows} | TERMINAL_END {session}
//     bot ─ TERMINAL_COMMAND {session, line} (each line the shell ran, from its own hook) | TERMINAL_END {session, code?, error?}
//
// No CLI command, lock route or agent tool opens one. One session per machine (a new one ends the old); it ends after
// 15 minutes without a keystroke, 2 hours in all, when the socket closes, when the switch goes off, or when the bot
// stops. Ending kills the shell's process group; on Linux the shell runs in its own systemd user scope, and stopping
// the scope also ends what detached from it. A Mac has no such scope: a process that detaches itself outlives it.

import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Events } from 'discord.js'
import WebSocket from 'ws'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('TERMINAL')

export const IDLE_MS = 15 * 60_000
export const TOTAL_MS = 2 * 3_600_000

// --- The machine's own switch

// One per machine, whichever bot asks; off when the file is missing or unreadable.
export const switchFile = () => process.env['KIMAKI_TERMINAL_SWITCH'] || path.join(os.homedir(), '.config', 'kimaki', 'terminal.json')
export function terminalEnabled(): boolean {
  try {
    return (JSON.parse(fs.readFileSync(switchFile(), 'utf8')) as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}
export function setTerminalEnabled(enabled: boolean): void {
  fs.mkdirSync(path.dirname(switchFile()), { recursive: true, mode: 0o700 })
  fs.writeFileSync(switchFile(), `${JSON.stringify({ enabled })}\n`, { mode: 0o600 })
}

// --- The PTY (node-pty, a native module shipped beside the package; loaded only when a terminal opens)

export type Pty = {
  pid: number
  write(data: string | Buffer): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
}
export type SpawnPty = (file: string, args: string[], options: { cols: number; rows: number; cwd: string; env: Record<string, string>; name: string }) => Pty

function loadNodePty(): SpawnPty | Error {
  try {
    const required = createRequire(import.meta.url)('node-pty') as { spawn: SpawnPty }
    return required.spawn
  } catch (error) {
    return new Error(`node-pty is not installed on this machine: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`)
  }
}

// --- The shell: the owner's login shell, a clean environment, and a hook that reports each line it runs

const ownShell = () => {
  const shell = os.userInfo().shell
  return shell && fs.existsSync(shell) ? shell : fs.existsSync('/bin/zsh') && process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

/** A login environment built from scratch: nothing of the bot's (its token, gateway, provider keys, lock token). */
export function cleanEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const { username } = os.userInfo()
  const base = process.platform === 'darwin' ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' : '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  return { HOME: os.homedir(), USER: username, LOGNAME: username, SHELL: ownShell(), PATH: base, LANG: process.env['LANG'] || 'en_GB.UTF-8', TERM: 'xterm-256color', ...extra }
}

// Each line the shell runs is appended to `log` (NUL after each), by the shell's own hook: zsh preexec, or bash's
// PROMPT_COMMAND reading the last history entry. A password typed at a prompt (sudo, read -s) is not a line the
// shell runs, so it never gets there.
export function shellSetup(shell: string, dir: string, log: string): { file: string; args: string[]; env: Record<string, string> } {
  const quoted = `'${log.replace(/'/g, `'\\''`)}'`
  if (path.basename(shell) === 'zsh') {
    const source = (name: string) => `[ -f "$HOME/${name}" ] && ZDOTDIR="$HOME" . "$HOME/${name}"`
    fs.writeFileSync(path.join(dir, '.zshenv'), `${source('.zshenv')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zprofile'), `${source('.zprofile')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zlogin'), `${source('.zlogin')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zshrc'), `${source('.zshrc')}\nautoload -Uz add-zsh-hook\n__vocorum_terminal_line() { printf '%s\\0' "$1" >> ${quoted}; }\nadd-zsh-hook preexec __vocorum_terminal_line\n`, { mode: 0o600 })
    return { file: shell, args: ['-l'], env: { ZDOTDIR: dir } }
  }
  const rc = [
    '[ -f /etc/profile ] && . /etc/profile',
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"; elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi',
    '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
    // Every line goes to the history list, so the hook sees each one (a line starting with a space too). The hook
    // reports the newest entry when its number changed; the first prompt only notes where history stands.
    'HISTCONTROL=; HISTIGNORE=',
    `__vocorum_terminal_line() { local entry num; entry=$(HISTTIMEFORMAT= history 1); num=$(printf '%s' "$entry" | sed -E 's/^ *([0-9]+).*/\\1/'); if [ -n "$__vocorum_terminal_seen" ] && [ "$num" != "$__vocorum_terminal_num" ]; then printf '%s\\0' "$(printf '%s' "$entry" | sed -E 's/^ *[0-9]+\\*? *//')" >> ${quoted}; fi; __vocorum_terminal_num=$num; __vocorum_terminal_seen=1; }`,
    'PROMPT_COMMAND="__vocorum_terminal_line${PROMPT_COMMAND:+; $PROMPT_COMMAND}"',
  ].join('\n')
  const file = path.join(dir, 'bashrc')
  fs.writeFileSync(file, `${rc}\n`, { mode: 0o600 })
  return { file: shell, args: ['--rcfile', file, '-i'], env: {} }
}

const hasSystemdScope = (() => {
  let known: boolean | null = null
  return () => {
    if (known !== null) return known
    known = process.platform === 'linux' && spawnSync('systemd-run', ['--user', '--version'], { timeout: 5_000 }).status === 0
    return known
  }
})()

// --- The relay and its sessions

type Session = { number: number; end: (why: { code?: number; error?: string }, fromHub?: boolean) => void; write: (data: Buffer) => void; resize: (cols: number, rows: number) => void }

export function createTerminal({ spawnPty, idleMs = IDLE_MS, totalMs = TOTAL_MS, scope = hasSystemdScope }: { spawnPty?: SpawnPty; idleMs?: number; totalMs?: number; scope?: () => boolean } = {}) {
  const sessions = new Map<number, Session>()
  let socket: WebSocket | null = null
  let stopped = false

  const say = (ws: WebSocket | null, t: string, d: Record<string, unknown>) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t, d }))
  }
  const endAll = (error: string) => {
    for (const session of [...sessions.values()]) session.end({ error })
  }

  function open(ws: WebSocket, number: number, cols: number, rows: number) {
    if (!terminalEnabled()) return say(ws, 'TERMINAL_END', { session: number, error: 'machine_off' })
    const spawn = spawnPty ?? loadNodePty()
    if (spawn instanceof Error) {
      logger.warn(spawn.message)
      return say(ws, 'TERMINAL_END', { session: number, error: 'unavailable' })
    }
    // One session per machine: a new one ends the one before.
    for (const other of [...sessions.values()]) other.end({ error: 'replaced' })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocorum-terminal-'))
    const log = path.join(dir, 'lines')
    fs.writeFileSync(log, '', { mode: 0o600 })
    const unit = `vocorum-terminal-${process.pid}-${number}`
    const scoped = scope()
    const shell = ownShell()
    const setup = shellSetup(shell, dir, log)
    const [file, args] = scoped
      ? ['systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '--', setup.file, ...setup.args]]
      : [setup.file, setup.args]
    let pty: Pty
    try {
      // systemd-run needs the user bus; the rest of the environment is the clean one.
      const bus: Record<string, string> = scoped ? { XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'] ?? `/run/user/${os.userInfo().uid}` } : {}
      pty = spawn(file, args, { cols: clamp(cols, 20, 500, 80), rows: clamp(rows, 5, 200, 24), cwd: os.homedir(), env: { ...cleanEnvironment(setup.env), ...bus }, name: 'xterm-256color' })
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true })
      logger.warn(`terminal ${number} did not start: ${error instanceof Error ? error.message : 'unknown'}`)
      return say(ws, 'TERMINAL_END', { session: number, error: 'unavailable' })
    }
    let ended = false
    let read = 0
    let idle: ReturnType<typeof setTimeout> | undefined
    const header = Buffer.alloc(4)
    header.writeUInt32BE(number >>> 0, 0)

    // The hook's lines since the last read, NUL after each.
    const lines = () => {
      try {
        const all = fs.readFileSync(log)
        if (all.length <= read) return
        const fresh = all.subarray(read)
        const last = fresh.lastIndexOf(0)
        if (last < 0) return
        read += last + 1
        for (const line of fresh.subarray(0, last).toString('utf8').split('\0')) if (line.trim()) say(ws, 'TERMINAL_COMMAND', { session: number, line: line.slice(0, 4000) })
      } catch {
        // The folder is gone: the session is ending.
      }
    }
    const watcher = setInterval(lines, 500)
    const end = (why: { code?: number; error?: string }, fromHub = false) => {
      if (ended) return
      ended = true
      clearInterval(watcher)
      clearTimeout(idle)
      clearTimeout(total)
      lines()
      sessions.delete(number)
      if (!fromHub) say(ws, 'TERMINAL_END', { session: number, ...why })
      // The whole process group, then (Linux) the scope, so what detached from it goes too.
      try {
        process.kill(-pty.pid, 'SIGHUP')
      } catch {
        // Already gone.
      }
      try {
        pty.kill('SIGKILL')
      } catch {
        // Already gone.
      }
      if (scoped) execFile('systemctl', ['--user', 'stop', `${unit}.scope`], { timeout: 15_000 }, () => undefined)
      setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 2_000).unref()
      logger.log(`terminal ${number} ended: ${why.error ?? `exit ${why.code ?? '?'}`}`)
    }
    const total = setTimeout(() => end({ error: 'total' }), totalMs)
    const touch = () => {
      clearTimeout(idle)
      idle = setTimeout(() => end({ error: 'idle' }), idleMs)
    }
    pty.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.concat([header, Buffer.from(data, 'utf8')]), { binary: true })
    })
    pty.onExit(({ exitCode }) => end({ code: exitCode }))
    sessions.set(number, {
      number,
      end,
      // A keystroke from the person: the idle timer starts again (output alone does not).
      write: (data) => {
        touch()
        pty.write(data)
      },
      resize: (c, r) => pty.resize(clamp(c, 20, 500, 80), clamp(r, 5, 200, 24)),
    })
    touch()
    say(ws, 'TERMINAL_READY', { session: number })
    logger.log(`terminal ${number} opened (${path.basename(shell)}${scoped ? ', own scope' : ''})`)
  }

  function connect(bot: Bot) {
    if (stopped || !bot.hubGateway) return
    const ws = new WebSocket(`${bot.hubGateway.replace(/^http/, 'ws')}/hub/terminal/relay`, { headers: { authorization: `Bot ${bot.token}` } })
    ws.on('open', () => {
      // A newer socket replaces an older one; the older one's sessions end with it.
      const before = socket
      socket = ws
      if (before && before !== ws) before.close(1000, 'replaced')
      logger.log('terminal relay connected')
    })
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (binary) {
        if (data.length < 4) return
        return void sessions.get(data.readUInt32BE(0))?.write(data.subarray(4))
      }
      let message: { t?: unknown; d?: Record<string, unknown> }
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      const d = message.d ?? {}
      const number = Number(d['session'])
      if (!Number.isInteger(number) || number < 0 || number > 0xffffffff) return
      if (message.t === 'TERMINAL_OPEN') return open(ws, number, Number(d['cols']), Number(d['rows']))
      if (message.t === 'TERMINAL_RESIZE') return sessions.get(number)?.resize(Number(d['cols']), Number(d['rows']))
      if (message.t === 'TERMINAL_END') return sessions.get(number)?.end({}, true)
    })
    ws.on('close', () => {
      if (socket === ws) {
        socket = null
        endAll('closed')
      }
    })
    ws.on('error', (error) => logger.warn(`terminal relay socket: ${error.message}`))
  }

  return {
    start(bot: Bot, { onSwitch }: { onSwitch?: () => void } = {}): () => void {
      if (!bot.hubGateway) return () => undefined
      const onRaw = (packet: { t?: string }) => {
        if (packet.t === 'TERMINAL_RELAY') connect(bot)
      }
      bot.discord.on(Events.Raw, onRaw)
      // The switch turning off ends a live session; any change is said to the hub (hello with or without "terminal").
      let was = terminalEnabled()
      const check = setInterval(() => {
        const now = terminalEnabled()
        if (!now) endAll('machine_off')
        if (now !== was) {
          was = now
          onSwitch?.()
        }
      }, 5_000)
      check.unref()
      return () => {
        stopped = true
        bot.discord.off(Events.Raw, onRaw)
        clearInterval(check)
        endAll('restart')
        socket?.close(1001, 'stopping')
      }
    },
    // Tests: the sessions open now.
    liveSessions: () => [...sessions.keys()],
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
}

export type Terminal = ReturnType<typeof createTerminal>
