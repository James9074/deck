# Hub

One address for all of your machines. The hub is a small server that has no sessions of its own: it serves the page, does the sign-in, and passes everything else on to the
machines that joined it. Each of them is a tab.

```
phone / laptop ──https──> deck.example.com (this repo in hub mode)
                               ▲                 ▲
              wss, dialed by   │                 │
                      Mac mini node           Desktop node
```

A hub is not needed for a single machine, nor for a few that can reach each other: those can name each other in `hosts.json` (docs/architecture.md). It is for machines that cannot be
connected to: a laptop that sleeps and changes networks, a container on a bridge, WSL, a PC behind somebody else's router. All of them can reach the hub. So the node opens the
connection, and the hub opens streams back over it.

## One code base, two modes

| Mode | Sessions, shells, files | UI and sign-in | Other machines |
|---|---|---|---|
| node (default) | yes | yes, its own page keeps working | may join a hub |
| hub (`DECK_MODE=hub`) | none | yes | takes nodes in |

A node that has joined a hub goes on serving its own page. When the hub is down, sessions keep running and that page works.

## Running a hub

It needs Docker 25 or newer (for `--start-interval` in the health check), a name, and a proxy in front that ends TLS. The sign-in token travels on that line, and browsers give a
page the microphone and notifications only over https.

Build the image from a clone:

```
git clone https://github.com/James9074/deck.git && cd deck
docker build --build-arg COMMIT=$(git rev-parse HEAD) -t deck-hub .
```

The commit has to be given, because `.git` is not sent to Docker and the browser compares builds by it. Without one the build stops and says so. A platform that sets `SOURCE_COMMIT` for the
build does as well.

Put what the hub should know into a file that only you can read, `hub.env`:

```
DECK_ORIGIN=https://deck.example.com
# what this prints: openssl rand -base64 32
DECK_TOKEN=...
# where the proxy's requests come from, as the container sees it
DECK_TRUSTED_PROXIES=172.17.0.1
```

and start it:

```
docker run -d --name deck-hub --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v deck-hub:/data --env-file hub.env deck-hub
```

Then point the proxy at port 8080. It has to pass WebSockets on (`/ws` for browsers, `/uplink` for nodes) and must not end the quiet ones early: both sides ping every 15 s. With Caddy
that is all there is to it:

```
deck.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

Open the address, sign in with the token, press `+`.

To look at it first without any of this: `docker run --rm -p 127.0.0.1:8080:8080 -v deck-try:/data deck-hub`, then http://localhost:8080. The token it made for itself is in
`/data/config/token`: `docker exec <container> cat /data/config/token`.

### Variables

`server/config.ts` reads all of them. The image sets `DECK_MODE=hub`, `DECK_BIND=0.0.0.0`, `DECK_PORT=8080`, `DECK_DATA=/data` and `DECK_CONFIG=/data/config`; leave those alone.

| Variable | |
|---|---|
| `DECK_ORIGIN` | the address in the browser, `https://name` or `https://name:port` and nothing after it. Signing in works nowhere else, and other allowed names lead there. A name that is not allowed gets a 421; without this variable that is everything but `localhost`, the container's own name and `DECK_ALLOWED_HOSTS` |
| `DECK_TOKEN` | the sign-in token, at least 16 characters. Without it one is made at the first start and kept in `/data/config/token` |
| `DECK_TRUSTED_PROXIES` | addresses or subnets of the proxy, separated by commas. Their `X-Forwarded-For` is believed, nobody else's. Left out, all visitors look like the proxy and share one limit on wrong tokens |
| `DECK_HOST_NAME` | the hub's own name, `Hub` if left out |
| `DECK_ALLOWED_HOSTS` | more names it answers to, separated by commas |
| `DECK_GITEA_URL`, `DECK_GITEA_CLIENT_ID`, `DECK_GITEA_CLIENT_SECRET`, `DECK_USERS` | signing in with Gitea, below. All four or none |
| `DECK_EARS_URL`, `DECK_EARS_TOKEN` | dictation: docs/voice.md |
| `NODE_EXTRA_CA_CERTS` | a file with your own CA, below |

A variable that makes no sense stops the start, and the log says which one. The proxy's address is what the container sees: with a proxy on the same host and the command above that is the
gateway of Docker's bridge, mostly 172.17.0.1 (`docker network inspect bridge`); with a proxy in a container it is the network the two share.

### Signing in with Gitea

In Gitea make an OAuth2 application (confidential client) with the redirect URI `https://deck.example.com/api/login/callback`, then add:

```
DECK_GITEA_URL=https://git.example.com
DECK_GITEA_CLIENT_ID=...
DECK_GITEA_CLIENT_SECRET=...
DECK_USERS=ada,grace
```

`DECK_USERS` are the logins that may come in; everybody else at that Gitea is turned away. It needs `DECK_ORIGIN`, and an https address for Gitea (http only on loopback). The token goes on working beside
it, which is the way in when Gitea is down.

### A CA of your own

The image trusts what Node trusts. If Gitea or the speech service has a certificate from a private CA, mount its root and name it:

```
docker run ... -v /etc/ssl/my-root.pem:/etc/deck/ca.pem:ro -e NODE_EXTRA_CA_CERTS=/etc/deck/ca.pem deck-hub
```

The file has to be readable for everybody, because the server does not run as root. If the hub's own address has such a certificate, browsers and nodes have to trust it as well. For a node it is
enough that its system does; else put `NODE_EXTRA_CA_CERTS` into its `<config>/env` (docs/updates.md).

### A newer one

A hub does not update itself. Build again and replace the container; everything that has to last is in the volume.

```
git pull && docker build --build-arg COMMIT=$(git rev-parse HEAD) -t deck-hub .
docker stop deck-hub && docker rm deck-hub
docker run ...        # as above
```

When it is stopped, what is being sent gets 1.5 s; then browsers and nodes are told to come back (1012), which they do by themselves. The order in which hub and nodes are updated does not
matter: within one protocol number the wire format only ever gains fields. To go back, build an older commit; `nodes.json` only gains fields too.

A platform that builds from the repository and swaps containers (Coolify, for one) works as well. Pass the commit to the build, keep the variables out of the build, or they end up in the
image, and leave the platform's own health check off: the image has one, and neither curl nor wget.

What happens in such a swap: the new hub starts beside the old one, and from its first good health check the proxy sends every second request to it. It has no servers yet, for they are
connected to the old one until that is told to stop, and answers 503 `host-offline`. That is why the image's start period is only 3 s. Then the old hub sends everybody away in one go; servers
are at the new one within a quarter of a second, browsers try after half a second. Chromium opens one WebSocket at a time and makes a page that had a dozen fail wait for seconds, so the
page tries seldom rather than fast, gives up on one that hangs after 3 s, and terminals wait for their server's own connection. A server counts as there for the first 10 s: nothing is
greyed, and Send works.

### What is in the volume

| In `/data` | |
|---|---|
| `nodes.json` | who joined, with only the hashes of their keys. Without it every node has to join again |
| `config/` | the token if none was given, the key that signs the cookies, who signed out |
| `releases/_assets/` | the page's files from older images, 14 days, for tabs that have not been refreshed |
| `moving.json` | a session that is on its way from one machine to another (docs/move.md) |

The container starts as root only to hand `/data` to the user `node`; the server runs as `node` and cannot get more.

## The tunnel (`server/tunnel.ts`)

- The node opens `wss://<hub>/uplink` (package `ws`) and both sides turn that socket into a Duplex. On it they speak HTTP/2: the hub is the client
  (`http2.connect` with `createConnection`), the node the server (`http2.performServerHandshake`). Streams, flow control and pings come with it.
- The hub opens one `CONNECT` stream per connection it wants. The node pipes it to a TCP connection to its own server on 127.0.0.1. Nothing else can
  be reached through it: the node ignores the authority the hub names.
- `server/peers.ts` therefore needs to know little about tunnels. For a joined node it uses a function that returns a socket-like Duplex (`TunnelSocket`: emits `connect`,
  has setKeepAlive, setNoDelay, setTimeout, destroy, remoteAddress) as `createConnection` for its HTTP requests and WebSockets.
- Headers of the upgrade request: `authorization: Bearer <node key>`, `x-deck-node: <id>`, `x-deck-protocol: 1`, `x-deck-access: <token>`, and
  optionally `x-deck-build: <sha>`, which the hub shows as the node's version, and `x-deck-boot: <random>`, which tells this process from others. The access token is
  made by the node for this one connection, is kept in memory on both sides, is accepted by the node's own server as a bearer token while the uplink is
  up, and is what the hub puts on the requests it sends through the tunnel. The node's permanent token never leaves the machine.
- Pings every 15 s from both sides, dead after 40 s without any byte. The node reconnects with backoff (1 s to 15 s, jitter; 2 s at most while the hub was
  there less than a minute ago, since it is most likely restarting), and at once after a wake (clock jump) or a network change. A second uplink of the same node replaces the first one at once.
- The window of each stream follows the line (16 KiB to 1 MiB): together the streams may have under way what the line carries in a round trip and a quarter of a
  second. Whatever is under way stands in front of pings and keys. The connection's own window (4 MiB) is only a bound: HTTP/2 gives all of it to the oldest stream.
  A stream that nobody reads must not stop another (test: a stalled download and an echo through the same tunnel).
- A late answer says nothing about the machine while bytes come from it: peers.ts puts a deadline off for as long as the link is heard (30 s at most), and never calls it asleep.
- The hub counts streams per node (256) and refuses more: `503 host-busy`, and the node is not taken for offline.
- A stream that is given up is ended, not reset: nghttp2 up to 1.68 takes what still comes for a reset stream for an attack. The hub ending its side of a stream ends
  the connection behind it; nothing uses a half-open one.
- Close codes of the WebSocket: 1012 restarting, 4401 removed or joined again, 4408 silent, 4409 replaced by another connection of the same id.
- Refusals: 401 unknown or revoked key (the node stops trying for 5 minutes and says so), 426 protocol too old (the node says "needs an update"; its
  updater runs anyway), 409 when the id belongs to another node or two machines use one id and key (a copied machine: the one that was there first stays, and the
  page says so), 429 for more than ten connections in a minute, 503 while closing, and for a node whose protocol is newer than the hub's: it tries again, as the hub
  is the one behind.

## Joining

- On the hub a signed-in person asks for an invite: a code of 10 characters (Crockford base32, shown as `XXXXX-XXXXX`), good once and for 10 minutes, kept in
  memory, at most 5 at a time: a sixth drops the oldest, because a page that was closed cannot cancel its own. Wrong codes are rate limited per address and overall, and a wrong code is never distinguishable from an expired one.
- On the machine: `node <data>/launcher.mjs join <hub> <code>` (and `leave`, `status`). It posts `{ code, id, name }` to `/api/hub/join`, gets `{ id, key }`, and writes
  `<config>/hub.json` (`{ url, id, key }`, 0600, atomically). The running server notices the file (watch, plus a look every 10 s) and dials; no restart.
  It keeps `<data>/uplink.json` (state, no key) for `status`. Both try the certificates Node knows first, then the system's: the root of a private CA need not be in
  `NODE_EXTRA_CA_CERTS` where the system has it.
- The id is the node's own host id. A code made with + only takes ids the hub does not know (409 `known` otherwise, and the code stays good). `Join again` in the menu of a
  tab makes a code for that id alone (`POST /api/hub/invites { id }`): it replaces the key and drops the old uplink, and the server keeps its place and its name.
  No id may be the name of something every object has (`constructor`). `HubNode.keyAt` (when it last joined) against `HubInvite.madeAt` tells the page which server came with its code.
- A key that cannot be written down is not given out (507, and the code stays good).
- The hub keeps `<data>/nodes.json` (0600): id, name, sha256 of the key, joinedAt, lastSeen. Names: the one the node reports as chosen (`named`) wins.
  One that another server has is shown with the id behind it, and the page shows the hub's names only.
  A rename goes to the node's own settings; while the node is away it is kept and told when it connects.
- Removing a node on the hub deletes its key and drops the uplink at once. The node then gets 401, stops trying for 5 minutes and says so. If that cannot be written
  down it holds all the same until the hub restarts (507 `not-saved`).

## Trust

- Getting into the hub means a shell on every joined machine. Two ways in: the token, and Gitea (OAuth2 authorization code with PKCE and state; token exchange and `/api/v1/user`
  on the server; logins listed in `DECK_USERS`). The cookie says who signed in with Gitea: it is over when that login is taken off the list, and after 30 days in any case.
- The session cookie is the same as on nodes: HttpOnly, Secure, SameSite=Strict; state and verifier travel in a short-lived SameSite=Lax cookie. Where to go after
  sign-in is a path on this origin only (and the fragment, which the login page keeps in sessionStorage).
- The node treats the hub as signed in. It still applies its own Host, Origin and size rules; hub requests carry the hop header, so nodes never forward them.
- A node is trusted to run sessions, not to run script on the hub's origin: the response header rules in peers.ts hold for tunnels too.

## Wire types and routes (shared/types.ts)

`Me` has `mode?: 'hub'` and `signIn?: { gitea: boolean; token: boolean }`. On a hub no entry of `hosts` is `self`, and `build` is the hub's own.

| Route | Who | Does |
|---|---|---|
| `GET /api/login/gitea` | anyone | sets the state cookie, 302 to Gitea |
| `GET /api/login/callback` | anyone with the state | signs in, 302 to `/`; on failure back to `/` with `#signin=denied`, `expired` or `failed` |
| `GET /api/hub/nodes` | signed in | `HubNode[]`, in the order of the tabs |
| `POST /api/hub/nodes` `{ order }` | signed in | puts the servers in this order (ids; the rest after them, as they were), and answers like `GET` |
| `POST /api/hub/invites` `{ id? }` | signed in | `HubInvite`, for a new server or for that one to join again |
| `DELETE /api/hub/invites/:code` | signed in | cancels it |
| `POST /api/hub/nodes/:id` `{ name }` | signed in | renames (through the node's own settings when it is online) |
| `DELETE /api/hub/nodes/:id` | signed in | removes |
| `POST /api/hub/join` | anyone with a code | `{ id, key }` |
| `GET /uplink` (upgrade) | a node with its key | the tunnel |
| `/api/move*` | signed in | moving a session: docs/move.md |

Everything else (`/api/h/:id/*`, `/ws/h/:id/*`) is proxied to the node by peers.ts. In hub mode there is no local router, registry, ptyd or updater, and their modules
are not loaded (no node-pty, no sharp).

## The page on a hub

- Tabs: All, then one per node; offline ones stay, greyed. One that joins comes last; Move left and Move right in the menu of a tab change the order for every browser
  (it is the order of `nodes.json`). Every list of servers has it, and the first one that is online is where New session starts when all are in view. `+` opens "Add a server": the code, the commands to copy, a countdown, and the
  new tab as soon as it connects. Right click on a tab: Rename, Settings for this server, CPU memory and disk, Move left, Move right, Join again, Remove from the hub (asks).
- Nothing on the page may assume that a host is `self`: the update state, "New version ready" (compares `Me.build` with the page's own after every reconnect and when
  the window is looked at again, at most once a minute), the restart bar, defaults for New session, uploads, settings ("Hub" section: version, nodes, sign out).
- Codes renew by themselves twice while the dialog is open, then it asks. Closing the dialog leaves the code valid. A server's panes close when it is removed.
- The hub's list is asked for every second when something has just gone, every 2.5 s while something is away or a code is live, else every 30 s, so a server added in another browser shows up. No answer, 404 and
  5xx mean that the hub itself is away (a proxy answers 404 while the container is replaced): the bar says so after 10 s, and no server is called offline.
- Sign-in page: "Sign in with Gitea" first, if there is one; "Use an access token" opens the field. No node yet: an empty state that explains "+".

## Lost answers, large files

- A browser repeats a request by itself when the connection breaks before the answer. Messages, "send now", sessions and shells carry a `clientId`: the node does each once and
  gives every later request the same answer (`server/once.ts`, 10 minutes). The page asks `GET once/:kind/:id` before it sends anything again by itself: an older node has
  no such route, and one that was started since then cannot know. Then it says that the message may have arrived.
- What was certainly not done is asked again without a word, for some seconds, as long as that server is there or was a moment ago (`call` and `once` in `client/src/lib/api.ts`):
  503 `host-offline`, `host-busy`, and `restarting` without "all the same". Under `/api/h/:id/` those mean that the server never got it. Everything else that may have arrived is not.
- Files over 512 KB go in pieces (`server/pieces.ts`: `POST uploads/pieces/:id?at=&size=`, `GET uploads/pieces/:id`), each a few seconds long, because a proxy may give a request only a
  minute to arrive (Traefik does by default). Pieces are on disk, so an upload goes on after a cut or a restart.
- The page takes a server's messages apart before it believes them (`client/src/lib/clean.ts`), and no part that breaks or cannot be loaded takes the rest with it (`client/src/ui/Boundary.tsx`).
