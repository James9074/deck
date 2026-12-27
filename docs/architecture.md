# Architecture

One Node process per machine (a "node"), and each serves the same UI and API. The one you open in the browser can show the others as well: it reaches them over your network
by proxying `/api/h/:host/*` and `/ws/h/:host/*` with a bearer token. You sign in once, there. `shared/types.ts` is the contract.

```
browser ── cookie ──> node ──┬─ itself: ~/.claude files, claude CLI, PTYs, shells, files
                             └─ others: bearer token, same API
```

There are two ways to have several machines on one page:

- **They can reach each other** (a LAN, a VPN): name them in `<config>/hosts.json` of the one you open, with the token each has in its `<config>/token`. The same file may be copied to every node; a node skips
  its own entry.

  ```json
  { "hosts": [{ "id": "desktop", "name": "Desktop", "url": "http://desktop:7433", "token": "..." }], "allowedHosts": ["deck.example.com"] }
  ```

  The others have to listen on more than loopback for that (`DECK_BIND`).
- **They cannot**: a [hub](hub.md), which they dial themselves.

## Trust model

Signed in means full access: shells, any file, any session, with the rights of the account the deck runs under. There are no roles and no read-only visitors. So everything that stands between
the network and that access has to be right:

- Binds 127.0.0.1 unless `DECK_BIND` says otherwise. Token from `DECK_TOKEN`, else generated once into
  `~/.config/deck/token` (mode 0600). Compared in constant time. Login attempts are rate limited.
- Cookie: HttpOnly, SameSite=Strict, Path=/, Secure when the request arrived over https.
- Every request: Host header must be on the allowlist (stops DNS rebinding). Every WebSocket upgrade and every non-GET: Origin must
  match Host. Bearer requests skip the Origin check only when no cookie is used.
- Transcript text, tool output, file names, terminal titles and diffs are untrusted input. Markdown renders with raw HTML off and is
  sanitized. CSP: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
  media-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; frame-src 'self'`.
  The app's own page adds `manifest-src 'self'; worker-src 'self'` (server/static.ts), for the manifest and `sw.js`. The worker handles nothing but the opening
  of a page: when the deck cannot be reached it answers with a page that says so. It keeps nothing, so it can never serve old code, and it unregisters itself
  once `/sw.js` is gone.
- Raw files and media are served with `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'`
  and `Cross-Origin-Resource-Policy: same-origin`, so an HTML or SVG file can never run script on this origin.
- Claude's own folder is Claude's. The deck reads transcripts and state in `~/.claude` and changes things through the `claude` command. The one exception is a session that moves to this machine: its
  transcript and scratch files are put where Claude looks for them (docs/move.md). The deck never opens key files or Claude's sign-in by itself. The file viewer
  shows whatever file the person asks for, and that includes these.
- Claude asks whether a folder is trusted before it works there. A press on a button that starts something in a folder counts as the answer, and the deck gives it to exactly that question about exactly
  that folder (`server/claude/trust.ts`). If the folder brings hooks, permissions or servers of its own, or anything else is on the screen, nothing is pressed and the person has to look.
  Looked at are `.mcp.json` here and above, the folder's `.claude/settings.json` and `settings.local.json`, and the heads of the agents, skills and commands in `.claude` here and above.
- Text typed into the TUI has control characters removed (ESC, C0 except LF, DEL); tabs become spaces, because Tab is a TUI key.
- A permission answer carries the prompt signature and the label the person saw; the server re-reads the screen and refuses if either changed.

## Processes, and why updates are painless

```
launcher (tiny, rarely changes) ──spawns──> server (restarts on every update)
                                └─spawns──> ptyd   (holds shells; survives server restarts)
```

- **ptyd** (`server/ptyd/main.ts`) owns every full shell. The server talks to it over a Unix socket (mode 0600, in the data dir) with a
  small versioned protocol. Restarting the server never kills a shell. ptyd replays a screen snapshot on reconnect. It is replaced only
  when its own protocol changes AND it holds no live shells. Attachments (`claude attach`) live in the server: they are cheap to
  reopen and the Claude session keeps running without them.
- **launcher** (`scripts/launcher.mjs`, no dependencies) runs the current release, restarts it on a crash with backoff, and on exit code 75
  switches to the release named in `<data>/next`. If the new release fails `/healthz` within 20 s or crashes twice in its first minute,
  it goes back to the previous release and records why in `<data>/rollback.json`.
- **updater** (`server/update.ts`) checks `git ls-remote <remote> main` every 60 s. On a new commit: fetch into `<data>/repo`, export into
  `<data>/releases/<sha>`, `npm ci`, build, run a smoke check on a temporary port, write `<data>/next`, wait until no send or upload is in
  flight (30 s at most), close sockets with 1012, exit 75. Keeps three releases. Never touches the person's working copies. How to point it elsewhere or turn it off: [updates](updates.md).
- **client** embeds its build id. `hello` carries the server's. Different client bundle: a quiet "New version ready", with a button to refresh.
  Different protocol: "The deck was updated. Refresh to continue." It never reloads under the person's hands: it reloads by itself only when the tab has been
  hidden for a minute with nothing uploading. Drafts, attachments, open panes, host tab, inspector and scroll positions are restored
  after a reload. Sockets that close with 1012 reconnect quietly; a notice appears only after 10 s without a connection.
  A page nobody looks at unsubscribes after 20 s: on a computer all but the session list, on a phone everything unless notifications are on.
  It asks for all of it again when it is looked at.
- Hashed assets from older releases stay reachable, so a tab that has not refreshed yet can still load its chunks. `index.html` is `no-cache`.

## Server modules

| File | Owns |
|---|---|
| `server/main.ts` | boot, HTTP server, upgrade routing, shutdown |
| `server/services.ts` | the interfaces between the modules |
| `server/config.ts` | env and `~/.config/deck/{token,hosts.json}` |
| `server/settings.ts` | what a person changes about one server from the browser: [settings](settings.md) |
| `server/auth.ts`, `server/oauth.ts` | token, cookie, host and origin checks, rate limit; signing in with Gitea on a hub |
| `server/router.ts`, `server/static.ts` | small router, JSON helpers, error shape, security headers; the built client |
| `server/peers.ts` | other machines: HTTP and WebSocket proxy, reachability |
| `server/hub.ts` | the JSON WebSocket: channels, fan-out, backpressure. Has nothing to do with hub mode |
| `server/hubnodes.ts`, `server/tunnel.ts`, `server/uplink.ts` | [hub mode](hub.md): who joined, the tunnel, a node's side of it |
| `server/hostinfo.ts` | CPU, memory, disk, GPU (`nvidia-smi`, on a Mac `ioreg`), process trees, history |
| `server/intel.ts` | an Intel card (i915) without root: the engines' time of this user's programs, how long the card slept, its power. Programs of other containers are not seen; there is no temperature in Linux 6.8 |
| `server/userenv.ts` | the environment of a login shell, which a service starts without |
| `server/alive.ts`, `server/heap.ts`, `server/log.ts` | whether a process runs; a word before memory runs out; the log, which never carries message text |
| `server/ptyd/`, `server/shells.ts`, `server/term.ts` | the shell host process and its protocol; its client, shell REST and terminal sockets |
| `server/update.ts`, `server/build.ts`, `scripts/launcher.mjs` | release builds, switching, rollback, build id |
| `server/files.ts` | list, read, raw, thumb, find, git status, changes |
| `server/uploads.ts`, `server/pieces.ts` | uploads store under the data dir; large ones in pieces that resume |
| `server/once.ts` | what a request with an id of its own came to, so that it is done once |
| `server/voice.ts` | [dictation](voice.md): the browser's socket passed on to the speech service |
| `server/move/` | [moving a session](move.md) to another machine |

What knows about Claude Code is in `server/claude/`:

| File | Owns |
|---|---|
| `paths.ts` | `~/.claude` layout, slugs, finding files for a session id across project folders |
| `registry.ts` | session list: CLI poll + state.json watch + transcript summary |
| `routes.ts` | the REST routes over it |
| `tail.ts`, `parse.ts`, `history.ts` | byte-offset JSONL tailing (partial lines, truncation, rotation); records to `Item`s, incremental and pure; pages and live changes |
| `transcript.ts` | the types between those three and what is derived from them |
| `agents.ts`, `tasks.ts`, `activity.ts` | subagents and workflows; Claude's own task list; when a session worked and when it waited |
| `made.ts`, `media.ts` | images and files touched; media ids, lazy base64 extraction by offset, thumbnails, caching |
| `pictures.ts` | whether the next request of a conversation has pictures in it |
| `models.ts`, `prices.ts`, `tokens.ts`, `limits.ts` | labels and context sizes; prices; what sessions used; how much of the plan is used, as `/usage` says it |
| `tui.ts` | pure screen parsing: input box, prompts, header, footer, placeholders |
| `attach.ts`, `live.ts` | one `claude attach` per session that is looked at; send, answer, interrupt, terminal bridge |
| `choose.ts` | mode, effort, model and Remote Control of a running session, through its own menus |
| `spawn.ts`, `trust.ts`, `env.ts` | start, stop, respawn, background, remove; the question about a folder; the environment of every `claude` process |
| `fork.ts`, `export.ts`, `rename.ts`, `names.ts`, `archive.ts` | a copy up to a turn; a conversation as a file; names; put away and pinned |
| `commands.ts` | slash commands for the composer's menu |
| `search.ts` | [search](search.md) |
| `clean.ts` | dictated text written as it was meant |
| `local.ts`, `openrouter.ts` | sessions on a [model of this machine](local.md) or at [OpenRouter](openrouter.md) |
| `quick.ts` | the front page (`client/src/front/`): which sessions were asked there (`<data>/quick.json`). Only the front page lists them, until `POST sessions/:sid/quick { kept: true }` |

`shared/` is used on both sides: `types.ts`, `composer.ts` (text to segments, numbering, sanitizing), `move.ts`, `search.ts`, `voice.ts`.

## Rules for a change

- A session's files can be spread over several project slugs when its cwd changes. Index by session id, never by cwd.
- Never send base64 image data to the browser inside JSON. Use media urls.
- Never block the event loop on a big transcript: stream, parse incrementally, cap line heads.
- Claude Code's files and screens are not an interface anybody promised. Read them so that an unknown record, a new line or another wording costs one feature at most, never the page.
- Server imports use relative paths with `.ts` extensions (`../shared/types.ts`). Client imports shared code as `@shared/...`.
- Type-only imports use `import type`. No default exports except React components' entry.
- A new dependency needs a reason, in the pull request.
