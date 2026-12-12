// Persist the masked wire bytes (including multipart boundaries), never the
// credential. The REST caller gets the actual answer even after a long outage.
import { randomBytes } from 'node:crypto'
import type { RESTOptions } from 'discord.js'
import { journal } from './delivery-store.ts'
import { hubRequest, hubSender, transient } from './hub-sender.ts'
import { maskBody } from './secret-mask.ts'

type RecordBody = { hub: string; route: string; method: string; type: string; bytes?: string }
export type Outbox = ReturnType<typeof createOutbox>

function enforce(text: string) {
  const data = JSON.parse(text)
  data.nonce ??= randomBytes(16).toString('base64url')
  data.enforce_nonce = true
  return JSON.stringify(data)
}

export function createOutbox(owner: {dataDir:string}, hub: string, token: string) {
  const db = journal(owner)
  const sender = hubSender(owner)
  function enqueue(seq: number | bigint, lane: string, record: RecordBody, answer?: (r:Response)=>void) {
    if (record.hub !== hub) return
    sender.submit(lane, {send: async () => {
      const response = await hubRequest(token, hub + record.route, {
        method:record.method, redirect:'error', headers:{'content-type':record.type},
        body:record.bytes ? Buffer.from(record.bytes,'base64') : undefined,
      }, 30_000)
      if (transient(response.status)) { await response.body?.cancel(); return false }
      // A disconnect while reading the result is just as ambiguous as one before headers.
      const bytes = await response.arrayBuffer()
      const result = new Response(bytes.byteLength ? bytes : null, {headers:response.headers,status:response.status})
      db.prepare('DELETE FROM outbox WHERE seq=?').run(seq)
      answer?.(result)
      return true
    }})
  }
  for (const row of db.prepare('SELECT * FROM outbox ORDER BY seq').iterate()) enqueue(Number(row.seq), String(row.lane), JSON.parse(String(row.payload)))

  // Serialise encoding, not acknowledgement. A later edit can be durable while
  // its create is offline, but cannot jump ahead of a slow attachment read.
  const writing = new Map<string, Promise<void>>()
  function put(route:string, method:string, input?: string | FormData | Uint8Array) {
    const lane = `out:${route.match(/\/channels\/(\d+)\/messages/)?.[1] ?? route.split('?')[0]}`
    const answer = Promise.withResolvers<Response>()
    const save = async () => {
      const record = await encode(route, method, input)
      const seq = db.prepare('INSERT INTO outbox(lane,payload) VALUES(?,?)').run(lane, JSON.stringify(record)).lastInsertRowid
      enqueue(seq, lane, record, answer.resolve)
    }
    const task = (writing.get(lane) ?? Promise.resolve()).then(save).catch(answer.reject)
    writing.set(lane, task)
    void task.then(() => { if (writing.get(lane) === task) writing.delete(lane) })
    return answer.promise
  }

  async function encode(route:string, method:string, input?: string | FormData | Uint8Array) {
    let body = maskBody(input)
    if (method === 'POST') {
      if (typeof body === 'string') body = enforce(body)
      else if (body instanceof FormData) body.set('payload_json', enforce(String(body.get('payload_json'))))
      else throw Error('unsupported create body')
    }
    let type = 'application/json'
    let bytes: string | undefined
    if (body instanceof FormData) {
      const encoded = new Response(body)
      type = encoded.headers.get('content-type')!
      bytes = Buffer.from(await encoded.arrayBuffer()).toString('base64')
    } else if (body !== undefined) {
      if (typeof body !== 'string') type = 'application/octet-stream'
      bytes = Buffer.from(body).toString('base64')
    }
    return { hub, route, method, type, bytes }
  }

  function wrap(fallback:RESTOptions['makeRequest']): RESTOptions['makeRequest'] {
    return (url, init) => {
      const route = url.slice(hub.length)
      const method = init.method?.toUpperCase() ?? ''
      if (!url.startsWith(hub + '/') || !/^\/api\/v\d+\/channels\/\d+\/messages(?:\/\d+)?(?:\?.*)?$/.test(route) || !['POST','PATCH','DELETE'].includes(method)) return fallback(url,init)
      return put(route, method, init.body as string | FormData | undefined)
    }
  }
  return {put, wrap}
}
