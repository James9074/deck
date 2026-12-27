# Moving a session to another machine

A session can leave the machine it was started on and continue on another, with the conversation under the same id and the files it works on: because the laptop is about to be closed,
because a machine is full, or because the work needs the other one's GPU. In the page: the machine's name in a pane's header, or the session's menu. Only on a [hub](hub.md), with a second machine.

## What Claude Code does with a session that moved (measured with 2.1.332)

- A session file that is copied to another machine, under the folder name of where it goes on, resumes there under the same id with `claude --bg --resume <sid>`. Thinking blocks with their signatures are taken.
- **The prompt cache stays warm as long as the tools are the same.** System prompt and every earlier message are sent byte for byte the same, so the first request there reads them from the cache.
  Claude Code appends what is different: folder, system, tools, MCP servers, skills and CLAUDE.md of the new machine, some thousand tokens. Where the two machines do not offer the same tools (another version, another
  setting), the whole conversation is written to the cache once more, and paid for like that. Any restart can do this, not only a move.
- `worktree-state` in the file names a path of the old machine. Claude Code sees that it is gone, writes `worktreeSession: null`, and works in the folder it was started in. Nothing in the file has to be changed.
- Where a job of that id is already (it was there before), flags on `--resume` start a **copy**; without flags the same command continues it with its own saved options. So: flags only the first time.
- `claude --bg` takes what is on standard input as more of the prompt. Always close it.
- Not measured: two machines whose Claude Code versions are far apart, and a conversation that went on under another id.

## The order (`server/move/hub.ts`)

1. **Look**: the first machine's plan, what the other one has of it (checkouts, the conversation from before), space.
2. **Stop** it, until nothing is written any more.
3. **Pack and take in**: one stream (`server/move/pack.ts`), a checksum per file and one over all heads, into a folder of the move on the other machine. Nothing is placed before all of it is right.
4. **Place**: the conversation can be there at all? Then checkouts, files, scratch, the conversation.
5. **Left**: the first machine notes that it left, with what everything was like then, and hides it.
6. **Start**, with a note and one short turn in which Claude looks whether everything is there. It waits after that.

The session can never run on both: step 5 is before step 6. What fails before that is taken back, and it goes on where it was. If the hub goes away after step 2, the first machine starts it again by itself after 12 minutes. After step 5 the hub has it on disk (`<data>/moving.json`):
a restarted one looks whether it runs there, and takes it back if not. An unanswered question about the folder is taken back after 30 minutes.
The hub runs all of it; the page only asks how far it is (`/api/move/:id`), also after a reload.

## Files

- **Checkouts** (`server/move/repo.ts`): a bundle of one commit that is in no branch (`refs/deck/move/<id>`, removed again). Its tree is everything that is not ignored, its parents are HEAD, what is staged, and the main checkout's HEAD for a worktree.
  Nothing is pushed. The other machine says which commits it has, and gets only the rest. New files over 50 MB stay unless chosen; so do ignored ones that look like settings (`.env`).
- Where it arrives: none there, then a clone (with the remote's address, without a password in it). The same one there and clean, then in place. Changes of its own, then a worktree beside it, and a branch `<name>-from-<machine>` where the name is taken.
  The same as when the session left from there, then in place, and what was there is kept under `refs/deck/kept/<id>`.
- **Other files**: the first folder below one that only holds projects (`~/dev`, `~/Documents` …). The same place under the home folder. What is there already stays: the same file is nothing to do, one that nobody touched since it left is brought up to date
  (the old one is kept in `<data>/moves/kept/<id>`), another one gets what came beside it as `name (from Desktop).ext`.
- **Scratch**: `~/.claude/jobs/<id>/tmp` and `/tmp/claude-<uid>/<folder>/<sid>/scratchpad`, at their own places there. Over 50 MB only when chosen.
- `<data>/moves.json` knows what left and what came. What came along counts as the session's own at the next move, since the conversation names it by its old path.

## Claude's list (`shared/move.ts`)

The sheet asks Claude what its work needs (unless switched off there): a message in the session, with an answer in one fenced block `deck-move`: bring, leave, again, ask. Claude packs nothing. What it names is looked at on disk like everything else.
In the chat both are one line; the note after the move is the line "Moved from … to …". They are known by `<deck-move step=…>` at the beginning of a message.

## The sheet (`client/src/move/`)

One picture all the way: the two machines and the line between them, for choosing, on the way (the line fills by bytes) and at the end (green there, red when it did not work, amber while Claude asks about the folder).
No checkboxes: what comes is a short list, what stays, has to be set up again and stops are a line each and open by a click; − and + move something between the two. Claude's questions about a path are the one colored thing.
At the end: what Claude found there, what it said has to be set up again with a button that has it do that, and the way back.

## Not moved

Sessions on a local model or OpenRouter (their settings are of that machine), sessions in a terminal, and what runs: servers, background commands. While it works, waits for an answer, or has agents running, it does not move.
