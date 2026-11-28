---
name: vocorum-panel
description: Only for Kimaki Discord sessions and their Vocorum peers. Publish or maintain an explicitly requested public Workspace Board in this thread.
---
# Maintain this thread’s Board

Use one Board for a long-running brief when the author wants it published. Write the current state, what changed, decisions, references and what needs correction. Keep it accurate when the user corrects the brief. The Board is visible to readers of both copies of the thread, including the pinned Discord attachment. Never bind a private case file, credential, transcript or arbitrary working notes. Prepare a separate public summary instead.

- `kimaki_panel({slot:"board", title:"Field notes", markdown:"## Now\nChecking the sample."})` sets the body once. Supply Markdown only; Kimaki writes the frontmatter and version.
- `kimaki_panel({slot:"board", title:"Field notes", file:"docs/public-brief.md"})` binds one public project-relative Markdown file. Edits are coalesced for ten seconds. Add `todos:true` only if future root todo lists are also suitable for publication.
- `kimaki_panel({slot:"board", clear:true})` removes the carrier and file binding.

## Typed blocks

Vocorum draws fenced `board:<kind>` blocks as components; Discord shows the same file as text. The body is one strict JSON object. The `kimaki_panel` tool description lists every kind and field. For example:

````markdown
## Checks
```board:status
{"id":"checks","items":[{"label":"Typecheck","value":"passed","tone":"ok"},{"label":"Tests","value":"1 failing","tone":"bad"}]}
```
```board:files
{"items":[{"path":"src/auth/redirect.ts","change":"M","add":14,"del":3}]}
```
````

Keep ids stable across versions. Put large content in a thread attachment and reference it by file name (`diff.file`, `log.file`, `image.file`), with only a summary or the last lines in the block. The reply names any block that did not validate; fix it and publish again. With `todos:true` the root todo list appears as a `board:steps` block under `## Steps`. With `changes:true` Kimaki keeps a `board:files` block and up to three small `board:diff` blocks of the uncommitted changes under `## Changes`, refreshed after edits and at the end of each turn. Use it only when those changes may be public. With `tests:true` the summary and failing test names of the last test command appear as a `board:tests` block under `## Tests`.

To ask the person something, add an actions block with an `id` and short option ids, for example `{"id":"ask","prompt":"Ship it?","options":[{"id":"ship","label":"Ship","send":"Ship it.","style":"primary"},{"id":"wait","label":"Not yet","send":"Wait, do not ship."}]}`. Their click arrives as their next message with the option's `send` text, once per version, from Vocorum or from the same buttons on Discord. Pass `open:true` with that publish so their desktop Vocorum shows the Board. A `board:step` block with `"id":"now"` is kept live on Vocorum with your current tool.

The shell equivalent is `kimaki panel set|bind|clear board`; `set` takes `--markdown` or a project-relative file. Pass `--session` only when running the CLI outside the owning agent shell. Retry the same command if a peer was unavailable. Do not send a prompt to update the Board.
