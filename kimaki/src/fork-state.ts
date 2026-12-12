// Existing filenames are a local interface (peer bots and CLI). A missing
// file is initial state; an unreadable file is never permission to replace it.
import fs from 'node:fs'
import path from 'node:path'

const failed = new Set<string>()
export function readState(file: string) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value === null || typeof value !== 'object') throw Error('invalid state')
    return value
  } catch (error) {
    if (error.code !== 'ENOENT') failed.add(path.resolve(file))
    throw error
  }
}

export function saveState(file: string, value: unknown) {
  if (failed.has(path.resolve(file))) throw Error(`Refusing to replace unreadable ${path.basename(file)}`)
  // Some settings are written before being read.
  try {
    const prior = readState(file)
    if (Array.isArray(prior) !== Array.isArray(value)) throw Error('incompatible state')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, {mode:0o600, flag:'wx', flush:true})
    fs.renameSync(temp,file)
    const dir = fs.openSync(path.dirname(file),'r')
    try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
  } finally { fs.rmSync(temp,{force:true}) }
}
