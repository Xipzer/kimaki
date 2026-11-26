# Tailored Kimaki fork (`tailored/v1`)

Branch `tailored/v1` = upstream `remorses/kimaki` main (kimaki 1.7.1, OpenCode V2) plus a few small, isolated commits. The fork exists only to produce pull requests for upstream: generic features any Kimaki user would want, nothing kept for a single private caller. A commit leaves the fork when upstream merges it or covers it. `tailored/main` is the frozen V1-era fork and stays as the reference.

Rules for fork commits:
- One feature per commit. New code goes in its own file; upstream files get only thin hooks.
- Every fork file starts with a `// Fork:` comment that says why it exists.
- Each commit carries tests and a `.changeset/*.md` entry.
- Rebase onto new upstream releases rather than merging them in.

## Fork commits

| Commit | Feature | Fork files | Upstream files touched |
|---|---|---|---|
| `fix(commands): keep other apps' slash commands…` | Upstream's registration diff (1.7.2+) deletes every guild command it did not build; the fork leaves commands another app registered on the same bot alone (for example `/assistant`, `/whisper-*`) and drops its own shortcuts first at the 100 limit | `foreign-commands.ts` (+test, +e2e) | `slash-commands.ts` (`registerGuild`), digital twin GET route |
| `feat(reasoning): live thinking status line…` | `-# thinking · 12s · <heading>` while a reasoning block runs over 4 s, edited every 5 s, deleted when the block ends. Fork-only by choice: upstream declined in-thread thinking output (#251) and took the on-demand version instead (#253, `/context-usage` status) | `thinking-status.ts` (+test, +e2e) | `thread-reducer.ts` (3 events, `thinking` view field), `effects.ts` (executor), test replay |
| `fix(plugin): per-message context on OpenCode 2.2…` | OpenCode 2.2.x hands request hooks messages without their prompt metadata, so the `<discord-user>` line and the time-gap line were never added. The plugin reads the metadata from the session history by message ID (cached, one read per new prompt). Temporary: OpenCode 2.3.0 passes it again (anomalyco/opencode#63590); drop this commit when Kimaki requires 2.3 | `plugin/message-metadata.ts` (+test) | `plugin/index.ts` (`shapeRequest`) |
| `fix(fallback): keep saved logins alive…` | The fallback plugin resolves every saved login hourly so idle OAuth logins keep a valid token, reports a dead one as `needs_auth`, moves the active login off a dead one, and scopes a Claude subscription rejection to the model unless the named limit covers the account. RPC `keepalive` and `clear`. Upstream took the "never wait on or activate a dead login" part of #262 (`9d28add3`); this is the rest | `opencode-fallback/src/account-health.e2e.test.ts` | `opencode-fallback/src/index.ts`, `fallback.ts` (+tests) |
| `feat(sessions): linked sessions that survive compaction…` | Sessions that `kimaki send` to each other, a `--parent-session` pair, or a prompt naming a session ID or thread are linked both ways in `session_links`. Each local session gets an instruction entry (`kimaki-links`, 8 most recent) that survives compaction, written only when the list changes and never mid-run. `kimaki session links [--add|--remove]` edits it. Across machines: `kimaki send --host <ssh alias>` runs the send over ssh with `--from-session/--from-thread/--from-machine`, the receiver links back and puts `-# from <machine> · thread · session` under the prompt; same-bot remote envelopes carry the same fields. Other local tools can read the table | `session-links.ts` (+test, +e2e) | `prompt.ts` (`dispatch`, `send`, `remoteSend`), `sessions.ts` (`startSession`), `lock-routes.ts`, `cli/session.ts`, `cli/schedule.ts` (`send --host`), `schema.ts`, `migrations.ts`, `system-prompt.ts` |

## Upstream pull requests

| Fork feature | Issue | PR | Status |
|---|---|---|---|
| Local Whisper | #244 | #248 | Merged upstream as `80aa7d98` (co-authored, simplified: no `KIMAKI_WHISPER_FALLBACK`). Fork commit dropped |
| Keep the session model | #245 | #249 | Merged upstream as `104d2a2b` (co-authored). Fork commit dropped |
| Long voice transcripts in full | #246 | #250 | Merged upstream as `7db24a8b` (co-authored; main already covered the first-input part). Fork commit dropped |
| Live thinking status line | #247 | #251 | Closed: maintainer won't show thinking in threads. Replaced upstream by #253 (`/context-usage` status, commit on `Xipzer:pr/context-usage-status`; new PRs are collaborators-only). Fork keeps a self-deleting line |
| `/context-usage` session status | #253 | — (commit linked on the issue) | Merged upstream as `884b37f1` (rewritten, no co-author line). Fork commit dropped |
| Answer before `kimaki sleep` / buttons | #256 | — (commit linked on the issue) | Merged upstream as `df671e71` (rewritten, links our commit, no co-author line). Fork commit dropped |

A fork commit is dropped when its PR is merged (rebase onto the release that contains it).

## Inventory of `tailored/main` and old branches against upstream 1.2

| Enhancement (old ref) | Decision | Reason |
|---|---|---|
| Global events scoped before enqueue (`88a943e8`, PR #181) | Dropped, obsolete | V2 has one `/api/event` stream, routed by session id to a single thread (`event-loop.ts`). The per-thread runtime queue it fixed no longer exists. |
| Voice honours `OPENAI_BASE_URL` (`d7fb5b46`) | Dropped | Replaced by Local Whisper (`KIMAKI_WHISPER_URL`, standard `/v1/audio/transcriptions`): no global env var, no fake key, no chat-completions shim. |
| Skip project-tree context outside git or without `tree` (`022b42ed`) | Dropped, covered | 1.x runs `git ls-files` through `execFile` with a silent catch and no `tree`. |
| Compact OpenCode WARN log lines (`21065fbd`) | Dropped, obsolete | Kimaki no longer spawns OpenCode or forwards its logs; OpenCode runs as `serve --service`. |
| Keep other apps' slash commands (`a55e53ce`) | **Ported** | 1.2 still bulk-PUTs the guild list, and its "changed outside this bot" check would re-PUT and wipe the other app's commands every time it re-registered. |
| Sticky/lockable session model (`0474c39d`) | Dropped, covered in practice | V2 keeps the model on the session. `switchAgent` only switches the model when the agent itself configures one, and the owner's `opencode.json` configures none. |
| `session status --json`, `read --json`, `recover` (`0474c39d`) | Not ported (deferred) | Built on the V1 SDK. 1.x has `session list` with native status, `session read`, `/undo`/`/redo`, and the reducer shows errors. External callers can use `session list` / `session read` instead. Rebuild on V2 only if a real caller needs it. |
| Stale-question fix for status (`134152c6`) | Dropped | Depends on the dropped `session status`; V2 questions are reduced from events. |
| OAuth account archive and atomic store (`b86cbc2f`) | Dropped, obsolete | OpenCode V2 owns credentials (`kimaki login credential`); Kimaki's old account-store files are no longer used. OpenCode 2.2.5 coordinates refreshes across locations and processes sharing its database. Copies on separate machines remain uncoordinated, and pool-wide background renewal is not implemented. |
| Echo split (live dist patch `kimaki-whisper/patches/kimaki-echo-split.patch`) | **Ported** as a feature | Covers both echo sites the patch changed, plus e2e coverage. |
| `session search` (in 1.0, removed in 1.1) | Dropped | Upstream replaced it with `session sync` + rg; callers moved to that. |
| `/whisper*` commands, `whisper start/stop/status/setup`, built-in local whisper, Pro GPU tier (`feat/whisper-*` branches) | Dropped | A separate local transcription service owns `/whisper-*` and the transcription endpoint; the in-bot whisper was superseded before V2. |
| External-consumer E2E gate and naming notes (AGENTS.md / docs) | Moved to this file | Kept out of `AGENTS.md` to avoid upstream conflicts. |
| Usage analysis (`docs/analysis/*`) | Kept privately, outside git | Contains private usage data. |

## Tests

Run the suite in an isolated environment. The bot's own shell exports `KIMAKI_DATA_DIR` and `KIMAKI_LOCK_PORT`, and the global git config sets `core.autocrlf=true`. CRLF checkouts break `skills/*/SKILL.md` parsing and the worktree tests, so this repo sets `core.autocrlf=false`.

```bash
cd kimaki && env -u KIMAKI_DATA_DIR -u KIMAKI_LOCK_PORT -u KIMAKI_WHISPER_URL \
  GIT_CONFIG_GLOBAL=/tmp/test-gitconfig KIMAKI_TEST_WORKERS=3 pnpm run test --run
```

Without `KIMAKI_TEST_OPENCODE_BIN` the tests use the OpenCode pinned in `node_modules` (2.0.x). The machines run 2.2.x, so gate a rollout on that binary too: set `KIMAKI_TEST_OPENCODE_BIN` to an OpenCode 2.2 binary and run the suite again. The 2.2 run found the hub icon crash that the pinned version could not show. With four or more workers, the coordinator warmup, catalog refresh and queue edit tests can time out; rerun those files with `KIMAKI_TEST_WORKERS=1` before treating them as failures.

The normal fork maintenance gate includes Vocorum Steps. From `kimaki/`, build with `pnpm run build` and run the isolated suite above. To check the recorder, client selection and Discord's transient thinking lines on their own, use `pnpm exec vitest run src/workspace-steps.test.ts src/workspace-steps.e2e.test.ts src/thinking-status.test.ts src/thinking-status.e2e.test.ts` in the same isolated environment.

The Steps tests use invented events and disposable peers. They check replay without duplicates, root/child scoping, and persistence after the debug journal is truncated. Only a gateway that confirms the Vocorum machine API at startup creates `workspace-steps.sqlite`; direct Discord and an ordinary custom gateway keep their existing behaviour. Thinking records contain timings; tool records contain names, public display labels and outcomes. The ordinary event journal is a separate debug file and is not a source for Steps history.

## Changes that external tools depend on

The [Workspace Board producer](workspace-board.md) includes the CLI, session tool, native multipart wire and byte-exact fixture. Gate it with the Board-capable Vocorum source checkout on a disposable pair before rolling out the fork.

Changes to anything external scripts call or parse (CLI output, commands, voice) also need an end-to-end run of those consumers in a test channel (results are kept privately, outside git). External consumers use Kimaki's public interfaces; they are not a design constraint.

## Mirrored sessions (`mirror.ts`)

`--peer-data-dir <dir>` pairs two Kimaki processes on one machine (Discord and a Vocorum hub) that share the OpenCode service. A root session one side starts is adopted by the other on its first event (`event-loop.ts` `resolveUnknownSession` → `adoptPeerSession`): same-ID thread when its channel is a project channel here, else a new thread. Prompts carry `metadata.discord.home`; `queue.ts` echoes the other side's as `» **user (Home):**`. `sessions.ts` never takes over a peer's marker (`isPeerMarker`). Hub pictures: `hub-icons.ts`.

The hub bot shows `Idle` or `Working in N threads`. On a fresh gateway READY it reads the count again and republishes it, so the status returns after a hub restart even when no thread changes.

### Routine opening regression gate

The normal fork suite includes `src/mirror-routine.e2e.test.ts`. Before a mirror rollout, run it alongside `src/mirror-images.e2e.test.ts` and `src/mirror-voice.e2e.test.ts` in the isolated test environment. They exercise the same thread-adoption and inbox paths.

For a routine starting in an existing mirrored thread, the opening must appear once whether the first inbox snapshot is already empty, still contains the held enqueue, or is the peer's only record of the item. Duplicate delivery and reconnect must leave the source turn count unchanged. The opening uses only the source's public echo, including any public pre-run output.
