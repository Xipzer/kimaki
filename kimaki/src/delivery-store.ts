// Fork-owned journal. Bot instances have distinct data directories; the process
// lock excludes another writer for the lifetime of an in-flight operation.
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import { OpenCodeError } from './errors.ts'

const journals = new WeakMap<object, DatabaseSync>()
export function journal(owner: { dataDir: string }) {
  let db = journals.get(owner)
  if (!db) {
    const file = path.join(owner.dataDir, 'delivery.sqlite')
    fs.closeSync(fs.openSync(file, 'a', 0o600))
    db = new DatabaseSync(file)
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS plans(session TEXT PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, payload TEXT NOT NULL);`)
    journals.set(owner, db)
  }
  return db
}

export function action<T>(bot:{dataDir:string},id:string):T | undefined {
  const row=journal(bot).prepare('SELECT value FROM actions WHERE id=?').get(id)
  return row ? JSON.parse(String(row.value)) : undefined
}

export function saveAction(bot:{dataDir:string},id:string,value?:unknown) {
  if(value===undefined) journal(bot).prepare('DELETE FROM actions WHERE id=?').run(id)
  else journal(bot).prepare('INSERT OR REPLACE INTO actions VALUES(?,?)').run(id,JSON.stringify(value))
}

export function closeJournal(owner: object) {
  journals.get(owner)?.close()
  journals.delete(owner)
}

// Reserve before (not after) a non-repeatable effect. A crash while the
// outcome is unknown must surface for reconciliation, never interrupt twice.
const pending = new WeakMap<object, Map<string, Promise<unknown>>>()
export async function once<T>(owner: {dataDir:string}, id:string, run:()=>Promise<T>): Promise<T | OpenCodeError> {
  const entries = pending.get(owner) ?? new Map<string, Promise<unknown>>()
  pending.set(owner, entries)
  if (entries.has(id)) return entries.get(id) as Promise<T>
  try {
    const db = journal(owner)
    const prior = db.prepare('SELECT result FROM receipts WHERE id=?').get(id)
    if (prior) return prior.result === '' ? new OpenCodeError({operation:'prior delivery outcome unknown'}) : JSON.parse(String(prior.result)).value
    db.prepare("INSERT INTO receipts VALUES(?, '')").run(id)
    const task = Promise.resolve().then(run)
    entries.set(id, task)
    const value = await task
    if (!(value instanceof Error)) db.prepare('UPDATE receipts SET result=? WHERE id=?').run(JSON.stringify({value}), id)
    return value
  } catch (cause) { return new OpenCodeError({operation:'reserve delivery', cause}) }
  finally { entries.delete(id) }
}
