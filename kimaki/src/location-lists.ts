// Fork (item 117): the bot's lists (models and their reasoning levels, agents, commands) answer for an
// idle thread as for a busy one. OpenCode answers a project's lists only once that project's instance
// is warm: for a cold one (an idle thread's project) the call fails with "Location plugins did not
// finish activating", and the autocompletes answered an empty list. A list answers at once from the
// last good one for that project (for models, whose set rarely differs between projects, else the
// machine's newest from any project), while the call itself warms the project for the next time.
// Only when nothing was seen yet does it wait for the first answer, within the autocomplete's time.

import { setTimeout as sleep } from 'node:timers/promises'

export type LocationLists<T> = (directory: string) => Promise<Error | T[]>

export function createLocationLists<T>(
  load: (directory: string) => Promise<Error | T[]>,
  { machineWide = false, patienceMs = 1_500, firstMs = 2_500, retryMs = 250 }: { machineWide?: boolean; patienceMs?: number; firstMs?: number; retryMs?: number } = {},
): LocationLists<T> {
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
    const kept = known.get(directory) ?? (machineWide ? newest : null)
    if (kept) {
      const quick = await Promise.race([fresh, sleep(patienceMs, null)])
      return quick && !(quick instanceof Error) && quick.length > 0 ? quick : kept
    }
    // Nothing seen yet for it: wait for the project to warm, within the autocomplete's time.
    const deadline = Date.now() + firstMs
    let list = await fresh
    while ((list instanceof Error || list.length === 0) && Date.now() + retryMs < deadline) {
      await sleep(retryMs)
      list = keep(directory, await load(directory))
    }
    return list
  }
}
