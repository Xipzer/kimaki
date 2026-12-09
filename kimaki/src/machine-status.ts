// Fork: this machine on the Vocorum Dashboard, the bot side: its CPU, memory and disk while the hub asks, and the tail
// of Kimaki's log on request, read only. Only the machine's hub bot answers.
//
//   hub ─ MACHINE_METRICS {on} ─▶ while on: PUT /hub/machine/metrics every 10 s {at, cpu, memory, disk}
//                                 (stops on off, or 60 s after the last on: a hub that forgets never leaves it sampling)
//   hub ─ KIMAKI_LOG {request, lines, bot?} ─▶ PUT /hub/machine/log/<request> {lines}, masked like everything sent

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Events } from 'discord.js'

import { mask } from './board-mask.ts'
import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { maskSecrets } from './secret-mask.ts'

const logger = createLogger('MACHINE')

export const SAMPLE_MS = 10_000
export const HOLD_MS = 60_000
const TAIL_BYTES = 512 * 1024

type Times = { idle: number; total: number }
const cpuTimes = (): Times => os.cpus().reduce((sum, cpu) => {
  const t = cpu.times
  return { idle: sum.idle + t.idle, total: sum.total + t.user + t.nice + t.sys + t.idle + t.irq }
}, { idle: 0, total: 0 })

/** One sample: CPU busy percent since `before`, memory and the disk that holds the home folder, in bytes. */
export async function sample(before: Times | null): Promise<{ times: Times; body: Record<string, unknown> }> {
  const times = cpuTimes()
  const spent = before ? times.total - before.total : 0
  const cpu = before && spent > 0 ? Math.round((1 - (times.idle - before.idle) / spent) * 1000) / 10 : null
  const disk = await fs.promises.statfs(os.homedir()).catch(() => null)
  return {
    times,
    body: {
      at: Date.now(),
      cpu,
      memory: { used: os.totalmem() - os.freemem(), total: os.totalmem() },
      ...(disk && { disk: { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize } }),
    },
  }
}

/** The last `count` lines of a log file, read from its end, masked. */
export async function tailLog(file: string, count: number): Promise<string[]> {
  const handle = await fs.promises.open(file, 'r').catch(() => null)
  if (!handle) return []
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n')
    if (length < size) lines.shift()
    if (lines.at(-1) === '') lines.pop()
    return lines.slice(-count).map((line) => maskSecrets(mask(line)).slice(0, 2000))
  } finally {
    await handle.close()
  }
}

export function createMachineStatus({ sampleMs = SAMPLE_MS, holdMs = HOLD_MS }: { sampleMs?: number; holdMs?: number } = {}) {
  return {
    start(bot: Bot): () => void {
      if (!bot.hubGateway) return () => undefined
      const hub = bot.hubGateway
      const put = (route: string, body: unknown) =>
        fetch(`${hub}${route}`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
          .then((response) => (response.ok ? null : response.status), () => 'no answer')

      let timer: ReturnType<typeof setInterval> | undefined
      let until = 0
      let last: Times | null = null
      const stopSampling = () => {
        clearInterval(timer)
        timer = undefined
        last = null
      }
      const tick = async () => {
        if (Date.now() > until) return stopSampling()
        const { times, body } = await sample(last)
        last = times
        const failed = await put('/hub/machine/metrics', body)
        if (failed !== null) logger.warn(`metrics not taken: ${failed}`)
      }
      const onRaw = (packet: { t?: string; d?: unknown }) => {
        const d = packet.d && typeof packet.d === 'object' ? (packet.d as Record<string, unknown>) : null
        if (!d) return
        if (packet.t === 'MACHINE_METRICS') {
          if (d['on'] !== true) return stopSampling()
          until = Date.now() + holdMs
          if (!timer) {
            void tick()
            timer = setInterval(() => void tick(), sampleMs)
            timer.unref()
          }
        }
        if (packet.t === 'KIMAKI_LOG' && typeof d['request'] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d['request'])) {
          const request = d['request']
          const count = Math.min(500, Math.max(1, Number(d['lines']) || 200))
          // The hub bot's own log, or (bot: 'discord') the Discord bot's beside it on this machine.
          const dir = d['bot'] === 'discord' ? bot.peerDataDirs[0] : bot.dataDir
          void (async () => {
            const lines = dir ? await tailLog(path.join(dir, 'kimaki.log'), count) : []
            const failed = await put(`/hub/machine/log/${request}`, { lines })
            if (failed !== null) logger.warn(`log tail not taken: ${failed}`)
          })()
        }
      }
      bot.discord.on(Events.Raw, onRaw)
      return () => {
        bot.discord.off(Events.Raw, onRaw)
        stopSampling()
      }
    },
  }
}

export type MachineStatus = ReturnType<typeof createMachineStatus>
