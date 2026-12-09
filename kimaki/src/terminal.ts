// Fork: a terminal per machine on the Vocorum Dashboard, the bot side (the hub's terminal security model, approved
// by the owner on 9 Dec 2026). Off unless both switches are on: the hub's, per machine, and this machine's own
// (~/.config/kimaki/terminal.json, `kimaki terminal on|off`).
//
//   hub ─ gateway dispatch TERMINAL_RELAY {session, token, cols, rows} ─▶ this machine's hub bot, nothing else
//     ─▶ machine switch on? ─▶ WebSocket out to <hub>/hub/terminal/relay?session=… (machine credential + the
//        one-time token the hub signed after the owner's confirm)
//     ─▶ a PTY running the owner's login shell, as this user, with an environment built from scratch
//        binary frames: the PTY's bytes both ways
//        text frames: hub ─ {type:'resize', cols, rows} | {type:'end'}
//                     bot ─ {type:'command', line, at} (each line the shell ran, from its own hook) | {type:'ended', reason}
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

// --- A session

type Relay = { session: string; token: string; cols: number; rows: number }
type Live = { session: string; end: (reason: string) => void }

export function createTerminal({ spawnPty, idleMs = IDLE_MS, totalMs = TOTAL_MS, scope = hasSystemdScope }: { spawnPty?: SpawnPty; idleMs?: number; totalMs?: number; scope?: () => boolean } = {}) {
  let live: Live | null = null
  let stopped = false

  function open(bot: Bot, relay: Relay) {
    if (stopped || !bot.hubGateway) return
    const url = `${bot.hubGateway.replace(/^http/, 'ws')}/hub/terminal/relay?session=${encodeURIComponent(relay.session)}`
    const ws = new WebSocket(url, { headers: { authorization: `Bot ${bot.token}`, 'x-terminal-token': relay.token } })
    const say = (message: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
    }
    // The machine's switch is off: the hub hears why, and nothing runs here.
    if (!terminalEnabled()) {
      ws.on('open', () => {
        say({ type: 'ended', reason: 'switch' })
        ws.close(1000, 'switch off')
      })
      ws.on('error', () => undefined)
      logger.log(`terminal ${relay.session} refused: this machine's switch is off`)
      return
    }
    const spawn = spawnPty ?? loadNodePty()
    live?.end('replaced')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocorum-terminal-'))
    const log = path.join(dir, 'lines')
    fs.writeFileSync(log, '', { mode: 0o600 })
    let pty: Pty | null = null
    let ended = false
    let read = 0
    let idle: ReturnType<typeof setTimeout> | undefined
    const unit = `vocorum-terminal-${relay.session.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'session'}`
    const scoped = scope()

    const lines = () => {
      // The hook's lines since the last read, NUL after each.
      try {
        const all = fs.readFileSync(log)
        if (all.length <= read) return
        const fresh = all.subarray(read)
        const last = fresh.lastIndexOf(0)
        if (last < 0) return
        read += last + 1
        for (const line of fresh.subarray(0, last).toString('utf8').split('\0')) if (line.trim()) say({ type: 'command', line: line.slice(0, 4000), at: Date.now() })
      } catch {
        // The folder is gone: the session is ending.
      }
    }
    const watcher = setInterval(lines, 500)

    const end = (reason: string) => {
      if (ended) return
      ended = true
      clearInterval(watcher)
      clearTimeout(idle)
      clearTimeout(total)
      lines()
      if (live?.session === relay.session) live = null
      say({ type: 'ended', reason })
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, reason)
      if (pty) {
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
      }
      setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 2_000).unref()
      logger.log(`terminal ${relay.session} ended: ${reason}`)
    }
    const total = setTimeout(() => end('total'), totalMs)
    const touch = () => {
      clearTimeout(idle)
      idle = setTimeout(() => end('idle'), idleMs)
    }
    live = { session: relay.session, end }

    ws.on('open', () => {
      if (ended) return
      if (spawn instanceof Error) {
        logger.warn(spawn.message)
        return end('unavailable')
      }
      // The switch may have gone off between the dispatch and now.
      if (!terminalEnabled()) return end('switch')
      const shell = ownShell()
      const setup = shellSetup(shell, dir, log)
      const env = cleanEnvironment(setup.env)
      const [file, args] = scoped
        ? ['systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '--', setup.file, ...setup.args]]
        : [setup.file, setup.args]
      try {
        // systemd-run needs the user bus; the rest of the environment is the clean one.
        const bus: Record<string, string> = scoped ? { XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'] ?? `/run/user/${os.userInfo().uid}` } : {}
        pty = spawn(file, args, { cols: clamp(relay.cols, 20, 500, 80), rows: clamp(relay.rows, 5, 200, 24), cwd: os.homedir(), env: { ...env, ...bus }, name: 'xterm-256color' })
      } catch (error) {
        logger.warn(`terminal ${relay.session} did not start: ${error instanceof Error ? error.message : 'unknown'}`)
        return end('unavailable')
      }
      pty.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(data, 'utf8'), { binary: true })
      })
      pty.onExit(() => end('exit'))
      touch()
      logger.log(`terminal ${relay.session} opened (${path.basename(shell)}${scoped ? ', own scope' : ''})`)
    })
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (ended || !pty) return
      if (binary) {
        // A keystroke from the person: the idle timer starts again (output alone does not).
        touch()
        return void pty.write(data)
      }
      let message: { type?: unknown; cols?: unknown; rows?: unknown }
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      if (message.type === 'resize') pty.resize(clamp(message.cols, 20, 500, 80), clamp(message.rows, 5, 200, 24))
      if (message.type === 'end') end('closed')
    })
    ws.on('close', () => end('closed'))
    ws.on('error', (error) => {
      logger.warn(`terminal ${relay.session} socket: ${error.message}`)
      end('closed')
    })
  }

  return {
    start(bot: Bot): () => void {
      if (!bot.hubGateway) return () => undefined
      const onRaw = (packet: { t?: string; d?: unknown }) => {
        if (packet.t !== 'TERMINAL_RELAY' || !packet.d || typeof packet.d !== 'object') return
        const d = packet.d as Record<string, unknown>
        if (typeof d['session'] !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(d['session']) || typeof d['token'] !== 'string' || !d['token']) return
        open(bot, { session: d['session'], token: d['token'], cols: Number(d['cols']), rows: Number(d['rows']) })
      }
      bot.discord.on(Events.Raw, onRaw)
      // The switch turned off ends a live session.
      const check = setInterval(() => {
        if (live && !terminalEnabled()) live.end('switch')
      }, 5_000)
      check.unref()
      return () => {
        stopped = true
        bot.discord.off(Events.Raw, onRaw)
        clearInterval(check)
        live?.end('restart')
      }
    },
    // Tests: the session open now.
    liveSession: () => live?.session ?? null,
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
}

export type Terminal = ReturnType<typeof createTerminal>
