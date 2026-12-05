---
name: vocorum-panel
description: Only for Kimaki Discord sessions and their Vocorum peers. Put a page or a document beside this thread in the Vocorum Workspace (a dashboard, table, chart, form, report or data file instead of a wall of chat), or maintain an explicitly requested public Board.
---
# Put a page or a document beside this thread

The Vocorum Workspace opens next to the chat. Use it when a result reads badly as chat text:

- **A page** (one `.html` file you write): a wide or long table, a dashboard, a chart, a comparison, a form, a mockup, a small tool.
- **A document**: a report or brief (`.md`, `.pdf`), data (`.csv`, `.json`), an image, audio or video.

A short answer stays in the chat. Say in one line what you published; do not repeat its content.

```
kimaki_workspace({op:"put", id:"deploy-dash", file:"out/dash.html", title:"Deploy dashboard"})
```

- `id` is yours and stable (1-32 of `a-z 0-9 -`): publishing under the same id again makes its next version. A file that did not change is not sent again, so publish after every edit without counting.
- The file must be inside the session folder or the temp folder.
- `show:true` with a `put`, or `kimaki_workspace({op:"show", id:"deploy-dash"})` for an item already there, asks the person to look. It marks the Workspace button and never opens anything, so keep it for when they must look now: a decision, or the finished result they asked for.
- `bind:true` with a `put` keeps the item in step with its file: every later save is published by itself after ten quiet seconds, also after a restart. Use it for a page you keep rewriting while you work (a status page, a running report), and do not call `put` again for it. A save that holds a secret is not published; the last version stays. `put` with `bind:false` stops it.
- **A web app or dev server you started on this machine:** `kimaki_workspace({op:"site", id:"shop-app", port:5173, title:"Shop app"})` shows it live in the Workspace. Never give a tunnel or `localhost` link instead. The link stays the same for good: after a restart on a new port, publish the same id with the new port. It reaches only the port you name, on this machine.
- **After compaction, or before launching something:** `kimaki_workspace({op:"list"})` lists every page, document and site this machine published, in every thread, with its link and whether a site is running.
- `kimaki_workspace({op:"close", id:"deploy-dash"})` removes the item.
- A session that is also on Discord gets the item there as one message with the file attached, edited in place for each version and deleted on close. Do not upload the file to the chat as well.
- A file or title that holds what looks like a key, token or password is refused whole. Remove the secret (show a masked form) and publish again.
- From a shell: `kimaki workspace put|show|close <id> [file] [--title <t>] [--show] [--bind|--unbind]`, `kimaki workspace site <id> --port <n> [--path /] [--title <t>] [--show]`, `kimaki workspace list`. Pass `--session` only outside the owning agent shell.

## Writing a page

A page runs walled off: **no network at all** (no CDN, no `fetch`, no outside images or fonts), no cookies, no storage. So:

- One self-contained file: inline `<style>` and `<script>`, data inlined as JSON in the page, images as `data:` URLs.
- The hub's starter kit is the one thing a page can load. It gives the app's look, tables, buttons, form fields, cards and charts:

```html
<link rel="stylesheet" href="/kit/v1/kit.css">
<script type="module" src="/kit/v1/kit.js"></script>
<body class="vk"><main class="vk-page vk-stack">…</main>
```

Write the kit's address exactly like that: starting with `/kit/v1/`, never with a host or `https://` in front (the desktop and phone apps load a page through their own address, where only such a path resolves), and never `/kit/latest/`. Chart: `import { vk } from '/kit/v1/kit.js'; vk.chart('#sales', { type: 'bar', labels: ['Mon', 'Tue'], series: [{ name: 'Orders', values: [12, 19] }] })`.

- **A button that asks you something:** `<button class="vk-btn vk-btn-primary" data-vk-action="approve" data-vk-data='{"plan":"b"}'>Approve</button>`. A press reaches this session as that person's turn, `Workspace <id>: approve {"plan":"b"}`. A form with `data-vk-action` sends its fields. Only the newest version of a page can ask, so act on what it sends and publish the page again with the result.
- `data-vk-message="..."` puts text in the person's message box for them to send; use it for questions, not for decisions.

# The Board (older; until the Workspace replaces it)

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
