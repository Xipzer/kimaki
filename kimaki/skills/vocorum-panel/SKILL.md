---
name: vocorum-panel
description: Only for Kimaki Discord sessions and their Vocorum peers. Publish or maintain an explicitly requested public Workspace Board in this thread.
---
# Maintain this thread’s Board

Use one Board for a long-running brief when the author wants it published. Write the current state, what changed, decisions, references and what needs correction. Keep it accurate when the user corrects the brief. The Board is visible to readers of both copies of the thread, including the pinned Discord attachment. Never bind a private case file, credential, transcript or arbitrary working notes. Prepare a separate public summary instead.

- `kimaki_panel({slot:"board", title:"Field notes", markdown:"## Now\nChecking the sample."})` sets the body once. Supply Markdown only; Kimaki writes the frontmatter and version.
- `kimaki_panel({slot:"board", title:"Field notes", file:"docs/public-brief.md"})` binds one public project-relative Markdown file. Edits are coalesced for ten seconds. Add `todos:true` only if future root todo lists are also suitable for publication.
- `kimaki_panel({slot:"board", clear:true})` removes the carrier and file binding.

The shell equivalent is `kimaki panel set|bind|clear board`; `set` takes `--markdown` or a project-relative file. Pass `--session` only when running the CLI outside the owning agent shell. Retry the same command if a peer was unavailable. Do not send a prompt to update the Board.
