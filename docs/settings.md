# Settings of a server

What a person changes about one server from the browser. On a hub each server has its own, and the hub has none. `server/settings.ts` owns it; `shared/types.ts` (`NodeSettings`, `NodeInfo`) is the
contract. Settings of the interface itself (scale, fonts) belong to the browser and are not here.

## The settings

| Field | Values | Default | Fixed by | Takes effect |
|---|---|---|---|---|
| `name` | 1 to 80 characters | machine name | `DECK_HOST_NAME` | at once: `hello`, `/api/me`, `/api/hosts`, `host` |
| `autoUpdate` | on, off | on | `DECK_UPDATE=off` | at once |
| `spawn` | `model`, `effort`, `permissionMode`: one word each, or nothing; `worktree` | nothing, off | | the next New session form |
| `shell` | full path of a program that can be run, or nothing for the login shell | nothing | `DECK_SHELL` | the next shell |
| `attachIdleSec` | 15 to 3600 | 90 | | the next time an attachment falls idle |
| `versionsMb` | 0 to 10000; 0 keeps none | 1024 | | the next copy |
| `uploadsDays` | 1 to 365 | 30 | | at once when it is lowered, else at the daily cleanup |
| `allowedHosts` | up to 50 plain host names, IPv4 addresses included | none | `DECK_ALLOWED_HOSTS` | at once |

- `allowedHosts` comes on top of what the server answers to anyway: localhost, the machine's names, what it binds, the environment and
  `hosts.json`. Nothing configured there can be taken away from the browser. The name a request came under cannot be taken out by that
  request, so nobody locks themselves (or the deck in front) out.
- `spawn` words are only checked for being words that cannot pass for an option. Claude decides which ones exist.
- `autoUpdate` is the same switch as `POST update { action: 'auto-on' | 'auto-off' }`. Whichever side is used, the other follows. What is
  stored here counts when the server starts; with nothing stored, `<data>/update.json` does.

## The file

`<config>/settings.json`, mode 0600, replaced in one piece. It holds only what was changed, so a default that changes later is followed.

- Keys this version does not know are kept and never passed on, also inside `spawn`. A rollback to an older release loses nothing.
- A value that cannot be used counts as its default, stays in the file until that field is set again, and is named in the log (the field, not
  the value).
- A file that cannot be parsed is renamed to `settings.json.corrupt-<time>`. At a start the defaults are used; while the server runs the next
  change is written on top of what was last known.
- It is read again before every change, so an edit by hand counts from the next change on, or from the next start.
- A link to another place stays one. When the file cannot be read for any other reason, nothing is written over it.
- A field fixed by the environment ignores the file. What is stored waits there for the variable to go.

## The routes

All below `/api/h/:host/`, so they work for other hosts through the one that is open.

| Route | Answers |
|---|---|
| `GET settings` | `NodeInfo` |
| `POST settings` | `NodeInfo`; `null` puts a field back to its default; all or nothing |
| `POST settings/clear` `{ what }` | `NodeInfo`, measured afresh |
| `POST restart` | `{ ok }`, then the sockets close with 1012 |
| `POST token/rotate` | `{ ok, token }` once, and a new cookie |

One part of spawn (`spawn.model`, `spawn.effort`, `spawn.permissionMode`, `spawn.worktree`; null removes it) and names of the list (`allowedHosts.add`,
`allowedHosts.remove`) can be sent alone, so that two browsers at once do not undo each other. They are put into what the file says at that moment.
A server from before that answers "There is no setting", and the page then sends the whole value.

`POST settings` may send back everything `GET settings` gave: fields that did not change are skipped, also locked ones. `spawn` is taken as a
whole (a missing `model` means none), except that a missing `worktree` stays as it was.

| Status | `error` | When |
|---|---|---|
| 400 | `invalid` | with `field` and a `message` for the person; `spawn.model` and so on for the parts of `spawn` |
| 400 | `bad-request`, `bad-json` | not an object, nothing to clear by that name |
| 403 | `not-direct` | the token of a server that was not opened itself |
| 409 | `locked` | the token comes from `DECK_TOKEN`, from a link, or is not the one in the file |
| 409 | `no-launcher`, `busy`, `updating`, `just-started`, `restarting` | why there is no restart now |
| 409 | `linked` | the part to clear is a link, or something else that is not a folder |
| 429 | `too-many-attempts` | three new tokens an hour; `Retry-After` says when |
| 500, 507 | `not-saved`, `not-cleared` | nothing was changed; or how many files are left |

`NodeInfo.locked` lists the fields fixed by the environment, and `token` when the token is. `about.launcher` is false when a restart is not
possible. `about.remote` never carries a name with a password, a key or a query.

## Storage

Sizes are measured in small steps between other work, at most 500,000 entries, and kept for a minute. A finished release is measured once. An
answer waits three seconds for a measurement and then gives what there is; saving a setting does not wait at all once there are numbers. Links
are neither followed nor counted.

`clear` deletes regular files and leaves folders and links. It refuses a part that is itself a link. Uploads younger than an hour stay, and so
do temporary files that may be being written. Clearing image versions makes older versions in open sessions unreadable; that is
what clearing them means.

## Restart

Only under the launcher, which must be the parent process: the variable alone may have been inherited. The server leaves with 75 through the
orderly way out, the launcher starts the same release again, and cookies, shells and Claude sessions go on. It is back after half a second.

Refused while a message is being sent, a file is being uploaded or a request that changes something is under way, also to another host. Refused
when an update is about to switch releases (`<data>/next`), in the first 10 seconds, and for 60 seconds while a new release is on trial. The
launcher allows three quick restarts; the next counts as a crash, and two crashes end a trial.

## Replacing the token

A new random token and a new cookie key, both written 0600 before anything changes, then put in place together with the switch in memory. Every
cookie and every bearer is over, and their sockets are cut; the browser that asked goes on with a new cookie for the same session. If the token
cannot be put in place, the old one goes on being right.

It has to be asked for by a browser that is signed in to that very server. A request with a bearer token, or one that came through another
deck, is refused with the reason: that deck signs in here with the token and would lock itself out. The same holds for a hub the node dialed out to,
whose requests carry no cookie of this node.

Afterwards the new token belongs into `hosts.json` of every deck that has this server as a peer. Until then that deck says that its token was not
accepted.

Nothing secret is logged: not the token, the key, a cookie, the remote's password, nor the value of any setting.
