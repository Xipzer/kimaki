# Workspace Board producer

One root Kimaki session can publish one Board in its registered, writable project thread. A Board is visible to the readers of **both** copies of the thread. Publication is explicit. There is no file discovery or history import.

## Local acceptance test

From `kimaki/`, with the fork's dependencies installed:

```bash
bash scripts/check-workspace-board.sh /absolute/path/to/opencode-2.2.7 /absolute/path/to/vocorum-max
```

The second argument is a local Board-capable **source checkout**, never an endpoint. The script builds Kimaki and starts two temporary bot data directories, an isolated OpenCode service, a Discord twin and a new loopback hub through the consumer's own `startTestHub` fixture. Omit that argument for the fork-only, two-twin test. No production tokens or lock ports are needed. The only model-driven test uses a local deterministic provider to call `kimaki_panel` and `todowrite` within one test turn.

## Author interface

In the owning root agent shell, `kimaki` already has the right session, data directory and lock port. Outside it, set `KIMAKI_DATA_DIR` and `KIMAKI_LOCK_PORT` to the **same test bot** and pass `--session <root-session-id|thread-id>` to each command.

```bash
kimaki panel set board --title 'Greenhouse check' --markdown $'## Now\nFour seed trays are labelled.'
kimaki panel set board docs/public-brief.md --title 'Greenhouse check'
kimaki panel bind board docs/public-brief.md --title 'Greenhouse check' --todos
kimaki panel clear board
```

`set` reads the body once; `bind` coalesces changes to the named file for ten seconds. Paths are relative to the registered project, not to the invoking shell. Use a dedicated, visible, regular UTF-8 Markdown file. Hidden, traversal, linked or credential-like paths are rejected; the binding is revalidated on every read, including atomic saves. A rejected update leaves the last published version in place. Neither transport receives the source path. `clear` stops observation and removes the carriers, retaining a version high-water mark for re-publication.

The thread-scoped tool uses the same author interface: `kimaki_panel({slot:"board", title:"Greenhouse check", markdown:"## Now\nFour seed trays are labelled."})`. Use `file` instead of `markdown` to bind, or `{slot:"board", clear:true}` to clear. No caller-supplied target or version. With `todos:true` (CLI `--todos`), subsequent successful root `todowrite` lists populate `## Steps`. This neither writes the source file nor includes child tools, reasoning, or command output. Omitting the option on a new set/bind leaves Steps authored manually.

## Native wire

The byte-exact invented fixture is `kimaki/src/fixtures/workspace-board/board.panel.md` (89 UTF-8 bytes, LF, including its last newline):

```markdown
---
panel: board
title: "Greenhouse check"
v: 1
---
## Now
Four seed trays are labelled.
```

Each transport uses its own existing bot credential and local carrier ID. Initial publication is `POST /api/v10/channels/:thread/messages`; updates are `PATCH /api/v10/channels/:thread/messages/:message` on that same ID. Both are multipart, with exactly one attachment:

- `payload_json`: `{"content":"Board updated · Greenhouse check","flags":4,"allowed_mentions":{"parse":[]},"attachments":[{"id":"0","filename":"board.panel.md"}]}`. A create also supplies a persisted `nonce` and `enforce_nonce:true`.
- `files[0]`: `board.panel.md`, `text/markdown; charset=utf-8`, containing the complete document. `16,384` bytes is valid; `16,385` is refused before transport. Only the new attachment appears in the edit payload; the old attachment ID must be replaced.
- Discord pins the message. Clear unpins a pinned carrier and deletes it. The hub receives native bot writes (never a mirrored human message) and enforces machine participation and thread access. An attachment readback on the hub requires an authorised thread reader.

The CLI returns `{threadId,v,messageId,changed,peersPending}`. Identical content reuses `v`; a deleted carrier can be restored on that transport without disturbing the other. `peersPending > 0` means local publication succeeded and a peer still needs the document (CLI exit 2). Repeat the same command to repair delivery. Only the marker-owning bot allocates versions. A configured peer accepts a session locator, pulls the **confirmed public document only** from the owner over its authenticated loopback lock route, and refuses an older or conflicting version. None of these operations prompts or resumes a session.
