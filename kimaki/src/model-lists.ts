// Fork (item 117): the model list answers for an idle thread as for a busy one. OpenCode lists a
// project's models only once that project's instance is warm: for a cold one (an idle thread's
// project) model.list fails with "Location plugins did not finish activating", and the /model
// autocomplete answered an empty list. The models a machine offers rarely differ between its
// projects, so a list answers at once from the last good one for that project, else the machine's
// newest from any project, while the call itself warms the project for the next time. Only a
// machine that never listed its models waits for the first answer.

import { setTimeout as sleep } from 'node:timers/promises'

export type ModelLists<T> = (directory: string) => Promise<Error | T[]>

export function createModelLists<T>(
  load: (directory: string) => Promise<Error | T[]>,
  { patienceMs = 1_500, firstMs = 2_500, retryMs = 250 }: { patienceMs?: number; firstMs?: number; retryMs?: number } = {},
): ModelLists<T> {
  const known = new Map<string, T[]>()
  let newest: T[] | null = null
  const keep = (directory: string, list: Error | T[]) => {
    if (!(list instanceof Error) && list.length > 0) {
      known.set(directory, list)
      newest = list
    }
    return list
  }
  return async (directory) => {
    const fresh = load(directory).then((list) => keep(directory, list))
    const kept = known.get(directory) ?? newest
    if (kept) {
      const quick = await Promise.race([fresh, sleep(patienceMs, null)])
      return quick && !(quick instanceof Error) && quick.length > 0 ? quick : kept
    }
    // Nothing seen yet on this machine: wait for the project to warm, within the autocomplete's time.
    const deadline = Date.now() + firstMs
    let list = await fresh
    while ((list instanceof Error || list.length === 0) && Date.now() + retryMs < deadline) {
      await sleep(retryMs)
      list = keep(directory, await load(directory))
    }
    return list
  }
}
