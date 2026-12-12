import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { serviceCommand } from './opencode-server.ts'

const exec = promisify(execFile)

test('ordinary processes and custom service files retain SDK startup', () => {
  try {
    vi.stubEnv('INVOCATION_ID', undefined)
    expect(serviceCommand('opencode')[0]).toBe('opencode')
    vi.stubEnv('INVOCATION_ID', 'fixture')
    expect(serviceCommand('opencode', 'fixture.json')[0]).toBe('opencode')
  } finally { vi.unstubAllEnvs() }
})

// Requires a user manager. Only the disposable owner and its own child are
// touched. The SDK also spawns detached, which alone does not leave a cgroup.
test.runIf(process.env.KIMAKI_TEST_SYSTEMD === '1')('shared server survives the spawning unit restarting', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'shared-server-'))
  const file = path.join(dir,'pid')
  const unit = `kimaki-owner-test-${crypto.randomUUID()}`
  const control = (op:string) => exec('systemctl',['--user',op,unit],{ timeout:5000 })
  let pid: number | undefined
  try {
    vi.stubEnv('INVOCATION_ID','fixture')
    const command = serviceCommand(process.execPath)
    command.splice(command.indexOf(process.execPath)+1,4,'-e',`require('fs').writeFileSync(${JSON.stringify(file)},String(process.pid));setTimeout(()=>{},60000)`)
    const parent = `if(!require('fs').existsSync(${JSON.stringify(file)})) require('child_process').spawn(${JSON.stringify(command[0])},${JSON.stringify(command.slice(1))},{detached:true,stdio:'ignore'});setTimeout(()=>{},60000)`
    await exec('systemd-run',['--user','--quiet','--collect',`--unit=${unit}`,process.execPath,'-e',parent],{timeout:5000})
    await vi.waitFor(async()=>{pid=Number(await readFile(file,'utf8')); expect(pid).toBeGreaterThan(1)},{timeout:4000})
    await control('restart')
    expect(await readFile(`/proc/${pid}/cgroup`,'utf8')).toContain('.scope')
  } finally {
    vi.unstubAllEnvs()
    await control('stop').catch(()=>undefined)
    if(pid && pid>1) { try {process.kill(pid,'SIGTERM')} catch {} }
    await rm(dir,{recursive:true,force:true})
  }
},20000)
