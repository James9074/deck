# Updates and releases

A machine with the deck on it follows the `main` branch of the remote it was cloned from. When a commit arrives there, the machine fetches it, builds it, tests it and runs it, within a
minute or two and without asking. Shells and Claude sessions are not touched. Browsers are told when they need a refresh, and only then.

**So whoever can push to that branch can run anything on your machine, as you.** If you cloned `https://github.com/James9074/deck.git`, that is the people who can push there. To decide it yourself, follow
[a fork, or nothing](#following-something-else-or-nothing). A hub in a container is another matter: it never updates itself ([The hub](#the-hub)).

```
launchd / systemd
  └─ launcher                <data>/launcher.mjs, no dependencies
       ├─ ptyd               holds the shells; started once, left alone
       └─ server             one release; exit 75 = "start <data>/next"
            └─ updater       ls-remote → fetch → build → smoke → <data>/next → exit 75
```

## Setting up a node

Needs macOS or Linux, Node 22.12 or newer, git, tar, and claude. On Linux also `python3`, `make` and `g++`: node-pty has no prebuilt binary there and is compiled.

```
git clone https://github.com/James9074/deck.git && cd deck
node scripts/launcher.mjs install          # --remote URL, --data DIR, --service-dir DIR
```

`install` builds the checked out commit as the first release (what is committed, not the working tree), copies the launcher into
`<data>`, writes the checkout's `origin` into `<data>/remote`, writes the service file and prints the command that starts it. It does
not start anything. Running it again only refreshes the launcher and the service file, unless it is told to `--build` (below). The
checkout can be deleted afterwards; it is never used again.

| | macOS | Linux |
|---|---|---|
| service file | `~/Library/LaunchAgents/deck.plist` | `~/.config/systemd/user/deck.service` |
| start | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/deck.plist` | `systemctl --user daemon-reload && systemctl --user enable --now deck`, once `loginctl enable-linger` |
| restart | `launchctl kickstart -k gui/$(id -u)/deck` | `systemctl --user restart deck` |
| stop | `launchctl bootout gui/$(id -u)/deck` | `systemctl --user stop deck` |
| logs | `<data>/logs/` | `<data>/logs/`, launcher in `journalctl --user -u deck` |

It is a LaunchAgent and not a daemon because claude keeps its sign-in in the login keychain, which a daemon cannot open. Without `enable-linger` a Linux machine ends the service when you log out.

The page is at http://localhost:7433, and the token to sign in with is in `<config>/token`. To make the machine a tab on a hub: docs/hub.md.

`<data>` is `~/.local/share/deck` (or `DECK_DATA`), `<config>` is `~/.config/deck` (or `DECK_CONFIG`).

Variables for both platforms go into `<config>/env`, as `KEY=VALUE` lines. The launcher reads it at every start of the server; the
environment from the service file wins over it. The top of `server/config.ts` lists what the server knows: `DECK_BIND` to be reachable from other
machines, `DECK_PORT`, `DECK_START` for the folder new sessions start in, and the rest.

### On Windows

The deck runs in WSL, where Claude's sessions have the PC's GPU. It needs Ubuntu (`wsl --install -d Ubuntu`) with a user made in it, and a hub to join. In PowerShell:

```
$env:DECK_HUB='https://deck.example.com'; irm https://deck.example.com/setup/windows.ps1 | iex
```

"Add a server" on the hub shows this with its own address. `DECK_HUB` has to be set: the script knows no hub by itself. `DECK_DISTRO` picks another distribution than the first Ubuntu, `DECK_CODE` brings the
code along that it otherwise asks for.

`client/public/setup/windows.ps1` keeps WSL on (idle times in `.wslconfig`, and a process that holds it from the Run key `Deck`, so from when somebody
signs in) and then runs `wsl.sh` from beside it in Ubuntu: packages, Node 22 (checked against nodejs.org's sums), Claude Code, the deck, the service, Claude's sign-in, and the hub. Both can be run
again, also with a new code after the hub forgot the machine. To undo it, remove that Run key; `.wslconfig.before-deck` is the file as it was.

`wsl.sh` works alone too, in WSL or in another Ubuntu or Debian: `bash wsl.sh https://deck.example.com [code]`. `DECK_REPO=...` in front has it clone your fork, `DECK_NO_SERVICE=1` stops before the service, the
sign-in and the hub.

If the hub's certificate comes from a CA of your own and Windows does not trust it yet, the first command fails (*could not establish trust relationship*, *UntrustedRoot*), and the
browser warns as well. For this user, without an administrator, with the file of the root alone:

```
Import-Certificate -FilePath "$HOME\Downloads\my-root.crt" -CertStoreLocation Cert:\CurrentUser\Root
```

Ubuntu has to trust it as well: put the file into `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates`. The script has Node read the system's certificates (`NODE_EXTRA_CA_CERTS` in
`<config>/env`).

### Finding node and claude

Services start with a PATH of `/usr/bin:/bin:/usr/sbin:/sbin` or little more. The launcher builds a better one for the server and the
shells: `DECK_PATH`, then the PATH it was given (the service file carries the PATH of the shell that ran `install`), then
`~/.local/bin`, `~/bin`, Homebrew, `/usr/local/bin`, Volta, Bun, npm-global, Cargo, Linuxbrew, snap and the system directories.

- **node**: `DECK_NODE`; else the absolute path the launcher itself was started with; else the first `node` on that PATH that is
  the same file; else the running binary. Looked up at every start, so a Homebrew upgrade that deletes the old Cellar directory under a
  running launcher does not matter.
- **claude**: `DECK_CLAUDE_BIN`; else the first `claude` on that PATH; else `~/.claude/local/claude`. Passed to the server as
  `DECK_CLAUDE_BIN`.

`node <data>/launcher.mjs env` prints what would be used. If a tool lives somewhere else, put `DECK_PATH=/its/dir` into
`<config>/env`.

If the launcher was started from inside a Claude session, that session's `CLAUDE*` and `ANTHROPIC*` variables are dropped
(`DECK_*` stays).

## Following something else, or nothing

What is followed is one address and one branch. The address is `DECK_REMOTE`, else what `<data>/remote` says. The branch is `DECK_BRANCH`, else `main`.

**A fork.** Clone the fork and install from there, and it is followed from the start. On a machine that has the deck already:

```
echo https://github.com/you/deck.git > ~/.local/share/deck/remote
```

It counts from the next start of the server. Main is followed exactly, so if the fork is behind, the machine goes back to where the fork is. `DECK_REMOTE` and `DECK_BRANCH` in `<config>/env` do the same and win over the
file. A branch that only you move, `DECK_BRANCH=mine`, lets you read what is new before you take it.

**Asking first.** Turn *Update automatically* off in the server's settings, or send `auto-off` ([By hand](#by-hand)). The deck goes on looking and says what is waiting; nothing is built or run until somebody
presses *Update now*.

**Nothing at all.** `DECK_UPDATE=off` in `<config>/env`, then restart the service. Nobody looks at the remote any more. By hand it is `git pull` in a checkout and
`node scripts/launcher.mjs install --build`.

## What happens when main moves

1. Every 60 s (with some jitter) `git ls-remote <remote> refs/heads/main`. Nothing else happens while main has not moved.
2. `git fetch` into `<data>/repo`, a bare clone of the deck's own. What main is *after* the fetch counts, so a force-push in between is
   harmless. Main is followed exactly, backwards too.
3. `git archive` of that commit into `<data>/releases/.build-<sha>-<pid>`.
4. That commit's own `scripts/build.mjs --release`: `npm ci --ignore-scripts`, then the install scripts of node-pty and sharp only, then
   the repo's own `scripts/postinstall.mjs`, then client and server, then `npm prune --omit=dev`. The recipe travels with the commit, so
   an old node can build a release that is built differently. It runs at low priority and sees none of the server's variables.
5. That commit's own `scripts/smoke.mjs`: native modules load and can start a process, the server boots on a spare port with throwaway
   data, config and home, `/healthz` names the right commit, ptyd answers, the page and every script it names load, the API and the
   sockets refuse a visitor who is not signed in or has made up a token, and the commit's launcher can start a release, switch to another
   and stop. That server runs as you, on your files, so its sign-in token is a random one that lives as long as the test does.
6. Rename to `<data>/releases/<sha>`.
7. Another look at main. If it has moved on meanwhile, back to 2, at most twice in a row.
8. Write `<data>/next`. Wait until no message is being sent and no file is uploading, 30 s at most. Sockets close with 1012, exit 75.
9. The launcher starts the new release **on trial**. It has to answer `/healthz` within 20 s and keep answering it, asked every second,
   for a minute in one piece. A crash starts the minute over, and the second one ends the trial; so does not answering for 20 s. Then it
   becomes `current`. If it fails, the launcher records why and goes back to the last release that proved itself. When a burst of merges
   replaced a release that was still on trial and had behaved, that one is tried again first, under the same rules.

A release that has proved itself is asked every 10 s from then on. One that has not answered for a minute is ended, the hard way if need
be, and started again.

A release is built once. That takes 10 to 30 s on a recent machine once npm's cache is warm, and 120 to 160 MB of disk. Three are kept, plus whatever is in use: current, previous, and the one ptyd was
started from.

### What the browser sees

`dist/build.json` is `{ sha, builtAt, client, protocol }`. `client` is a hash of the built client files (without source maps), so a
release that changes only the server asks nobody to refresh. `index.html` carries the same object in
`<meta name="deck-build">`; the page compares it with the server's `hello`. Hashed client files of earlier releases are also copied to
`<data>/releases/_assets/`, where they stay for 14 days, so an old tab can still load its chunks.

## When something is wrong

`GET /api/h/<host>/update` and the `update` channel carry all of it.

| Situation | What happens |
|---|---|
| remote unreachable | `error` says so, `lastCheck` stays at the last success, next try in a minute |
| build or smoke test fails | `failed` with the line that says why; the same commit is not tried again by itself; the next one is |
| npm cannot reach its registry, or the disk fills up during a build | `failed`; tried again after 2, 10 and 30 minutes and 2 hours, then not by itself |
| less than 1 GB free | `failed`, nothing is built; looked at again every two minutes or so |
| new release crashes, never answers, or stops answering | rolled back by the launcher; `rolledBack` with the reason; that commit is pinned |
| a settled release hangs | started again after a minute without an answer |
| a settled release crashes | started again, with growing pauses up to 30 s |
| pinned commit is still the head of main | `blockedBy`; waits for a newer commit, or for *Update now*, which builds it afresh |
| the machine goes down during a trial | the trial continues at the next start; after three starts without a full minute it is rolled back |
| main is force-pushed | followed; `commits` is 0 when the two are not related |
| a commit arrives while one builds | the newer one is built and only that one is switched to |
| `rollback` while an update is ready or waiting | the rollback counts; the update is found again by the release it went back to |
| two processes share a data directory | one builds (`update.lock`), the other uses the result; a second launcher refuses to start |
| the launcher does not switch | given up after two attempts for that commit, `failed` |
| the private clone is damaged | deleted and fetched again |

`<data>/logs/update.log` has the output of every build, `server.log` the server's, `ptyd/ptyd.log` ptyd's.

Git never asks for anything: no terminal, `GIT_TERMINAL_PROMPT=0`, no askpass, `BatchMode=yes` for ssh, its own timeout. A public repository over https needs nothing. A private one has to
be readable with a key that needs no passphrase (or one the agent already holds), or with a stored credential, and over ssh the host key must already
be known. `core.sshCommand` from a git config is not used; to pick a key, set it in `~/.ssh/config` or
`DECK_GIT_SSH="ssh -i /path/to/key"`.

### By hand

```
node <data>/launcher.mjs status            # what runs, what was rolled back
node <data>/launcher.mjs rollback          # to the previous release; pins the one it leaves
node <data>/launcher.mjs rollback <sha>    # to any release still in <data>/releases
node scripts/launcher.mjs install --build  # from a checkout: builds its HEAD and switches to it
```

`rollback` asks the launcher, not the server, so it also works on a server that hangs: the launcher ends it with SIGKILL when SIGTERM does
nothing. The command returns once the other release has started. While the service is stopped it takes effect at the next start, whatever
was on trial. Only the release it leaves is pinned: when main has moved on since, the newer commit is taken as usual. Turn auto off first
to stay where you are.

`install --build` is the way out when the running release cannot update itself any more and going back does not help. Like every other
release, the one it builds is smoke tested, goes on trial, and is left again when it fails.

`POST /api/h/<host>/update` takes `check`, `apply`, `auto-on` and `auto-off`. With auto off the deck still says what is waiting.

## Shells survive

ptyd runs in a session of its own. A server restart, a crash, an update or a rollback does not involve it. The launcher starts it again if
it dies.

Stopping the service sends SIGTERM to both. The server ends. ptyd ends only if it has no shells; otherwise it stays, and the next launcher
finds it through `launcher.json` and keeps it. So `kickstart -k` and `systemctl restart` cost no shells either. The service files are
written for this: `AbandonProcessGroup` on macOS, `KillMode=process` on Linux. The latter matters even more for Claude itself: its
background sessions run in the service's control group, and the default `KillMode` would end them on every restart.

To end the shells too, close them in the deck first, or kill the ptyd pid that `status` prints.

## Taking it off again

Close the shells in the deck first, and take the machine off its hub if it is on one (`node ~/.local/share/deck/launcher.mjs leave`). Then:

| macOS | Linux |
|---|---|
| `launchctl bootout gui/$(id -u)/deck` | `systemctl --user disable --now deck` |
| `rm ~/Library/LaunchAgents/deck.plist` | `rm ~/.config/systemd/user/deck.service` |

What is left is `~/.local/share/deck` (releases, uploads, logs) and `~/.config/deck` (the token, settings). Delete both. Claude Code and its sessions are not touched.

## The launcher itself

It is meant to change rarely, and a launcher that does not work could not be repaired by a later release. So:

- The smoke test runs the commit's launcher, with two made up releases. A commit whose launcher cannot do its job is not installed.
- `<data>/launcher.mjs`, which the service starts, is a small loader that updates leave alone. It runs `launcher-current.mjs`.
- When a confirmed release brings a different `scripts/launcher.mjs`, the running launcher keeps its own file as `launcher-previous.mjs`
  and puts the new one in its place. It is used the next time the service starts, and is on trial then (`launcher-trial`) until a server
  has answered for a minute under it.
- One that does not load, or ends by itself on its first two starts, gives way to `launcher-previous.mjs`. That takes the service manager
  a few seconds. Its hash is kept in `launcher-refused`, so later releases that still bring it do not put it back. Asking the service to
  stop or restart does not count against it.

## The hub

docs/hub.md says what a hub is and how to run one. It is the same code in an image, and has no updater, launcher or ptyd: a newer hub is a newer image. The nodes fetch their commit by themselves, and the order
does not matter. For a while hub and node may differ, so within one protocol number the wire format only ever gains fields.

What the build does (`Dockerfile`), and stops at when it fails:

1. `npm ci --ignore-scripts`. The client and server bundles need no native module.
2. `scripts/build.mjs --sha <commit>`. The build id of a hub is the commit, so the build refuses to start without one: `--build-arg COMMIT=$(git rev-parse HEAD)`, or `SOURCE_COMMIT` from a platform that sets it
   (in Coolify: "Include Source Commit in Build").
3. The image's files are put together: `dist`, `ws` (its only package) and `scripts/healthcheck.mjs`.
   `scripts/smoke.mjs --hub` then starts exactly those and checks that the page loads, that a stranger gets nothing and nothing is
   mistaken for a node, and that it stops when asked to.

| Situation | What happens |
|---|---|
| the build fails | there is no new image, and the old container goes on |
| Gitea is down, or its client secret is wrong | "Sign in with Gitea" does not work, the token does. The log says what Gitea answered. Nobody who is signed in notices |
| a variable for Gitea is missing or wrong | the hub does not start, and says which one |
| the volume is lost | everyone signs in again, and every node has to join again |
| the hub is down | sessions go on, and every node's own page still works |

## Files

| In `<data>` | Written by | |
|---|---|---|
| `releases/<sha>/` | updater, install | a complete tree with `node_modules` and `dist` |
| `releases/_assets/` | updater | older client files |
| `repo/` | updater | private bare clone |
| `remote` | install | the url, mode 0600; `DECK_REMOTE` wins |
| `current`, `previous` | launcher | release names |
| `next` | updater | the release that is ready; the server exits with 75 to have it started |
| `wanted` | `rollback`, `install --build` | the release a person asked for; the launcher sees it within a second, ends the server, starts this one and drops `next` |
| `trial.json` | launcher | a release that has not proved itself yet |
| `rollback.json` | launcher | `{ sha, to, reason, at, resolvedAt?, earlier[] }`; every commit in it is pinned |
| `update.json` | updater | auto on or off, the last failure |
| `launcher.json`, `launcher.lock`, `update.lock` | | who is running |
| `launcher.mjs`, `launcher-{current,previous}.mjs`, `launcher-trial`, `launcher-refused` | install, launcher | see above |

| Variable | Default | |
|---|---|---|
| `DECK_REMOTE` | `<data>/remote` | where updates come from |
| `DECK_BRANCH` | `main` | what is followed there |
| `DECK_UPDATE` | | `off`: nothing looks for updates |
| `DECK_GIT_SSH` | `ssh` | ssh command for git |
| `DECK_PATH`, `DECK_NODE`, `DECK_CLAUDE_BIN` | | see above |
| `DECK_LAUNCHER_{POLL,IDLE,HEALTH,PROBE,ANSWER,SILENT,TRIAL,WATCH,WEDGED,BACKOFF,BACKOFF_MAX,STEADY,STOP,PTYD_STOP}_MS` | | the launcher's timings, for tests |

The launcher sets `DECK_LAUNCHER` (its pid) and `DECK_RELEASE` (the commit) for the server. Without the first one updates are
`unavailable`: exiting with 75 would only end the process.
