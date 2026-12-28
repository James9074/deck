<img src="client/public/icons/any-192.png" width="96" alt="A red deck chair">

# Deck

One web page for all your Claude Code sessions, on all your computers.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/img/desk-dark.webp"><img src="docs/img/desk-light.webp" alt="Deck in a browser. Sessions are listed on the left, the ones that need an answer first. Two conversations are open side by side, and one is asking for permission to run a command."></picture>

Run more than a few Claude Code sessions and you end up with a pile of terminal tabs, one of which has been waiting for a "yes" since lunch. Deck lists them all in one place and puts the ones that need you at the top.

You can:

- answer questions and permission prompts, send messages, or stop a session
- start a new session on any of your computers, or pick up an old one
- see the pictures, files and diffs a session made, and what its agents are up to
- open the session's real terminal, or a plain shell
- keep several conversations open next to each other
- search everything that was said
- move a session to another computer and carry on there
- do all of this from your phone

Installed on one computer, Deck shows that computer. To get all of them on one page, and on your phone, you [add a hub](#add-a-hub).

<p>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/img/phone-list-dark.webp"><img src="docs/img/phone-list-light.webp" width="32%" alt="The list of sessions on a phone"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/img/phone-ask-dark.webp"><img src="docs/img/phone-ask-light.webp" width="32%" alt="A permission prompt on a phone, with buttons for each answer"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/img/phone-pictures-dark.webp"><img src="docs/img/phone-pictures-light.webp" width="32%" alt="The pictures a session made"></picture>
</p>

## Three things to know first

**Anyone who gets into your Deck has a shell on your computers.** That is the point of it, so treat the token like an SSH key. Out of the box Deck only listens on the computer it runs on. If you put a hub on the internet, use HTTPS, or better, keep it on a VPN.

**Deck updates itself.** Each computer checks the `main` branch of the repo you cloned once a minute, and builds and runs whatever lands there. If you'd rather decide that yourself, clone your own fork, or turn off *Update automatically* in Settings. More in [docs/updates.md](docs/updates.md). There is no telemetry.

**Starting something in a folder says you trust it.** Claude Code asks about that before it works in a new folder, and Deck says yes for you when you press the button. If the folder comes with its own hooks, permissions or MCP servers, Deck leaves the question to you. Either way, have a look through a repo you don't know before you start a session in it.

## Install

Deck goes on every computer where you use Claude Code. Start with one. The easy way is to paste this into Claude Code there:

```
Install the deck from github.com/James9074/deck
```

It asks what you want to use Deck for, explains the choices, and sets it up. (Claude: the questions are in [docs/setup.md](docs/setup.md). Please ask them before you install anything.)

To do it yourself, you need a Mac or Linux computer with Node 22.12 or newer, git, and Claude Code, signed in. Linux also needs `python3`, `make` and `g++`.

```
git clone https://github.com/James9074/deck.git && cd deck
node scripts/launcher.mjs install
```

When it's done it prints how to start Deck: one command on a Mac, two on Linux. Run that, open http://localhost:7433, and sign in with the token from `~/.config/deck/token`.

Windows works through WSL. The setup script for it expects you to have a hub, see [docs/updates.md](docs/updates.md#on-windows).

If you only use one computer, and don't need Deck on your phone, you're done.

## Add a hub

On its own, Deck only knows the computer it's installed on, and that's where you open it. A hub gives you one page with all your computers on it, at an address that also works on your phone. So when a session on your desktop gets stuck, you can answer it from the couch. You can also move a session from one computer to another.

1. **Install Deck on each computer**, as above. The hub has no sessions of its own, it only shows what those computers have.
2. **Run the hub.** It's a small Docker container. Put it on something that's always on, like a home server or a small rented one.
3. **Add your computers.** Open the hub, press `+`, and run the command it shows you on each of them.

If the hub goes down, your sessions carry on, and Deck still works on each computer. The full steps are in [docs/hub.md](docs/hub.md).

## How it works

Deck reads the files Claude Code keeps in `~/.claude` and doesn't change them. The one exception is a session you move: its files have to go into that folder on the other computer.

When you send something, it types it into the session the way you would in a terminal. So it works with your normal Claude Code login, and closing Deck doesn't stop anything.

The downside is that a new version of Claude Code can move things around and break a button until Deck catches up.

## Working on it

```
npm ci
npm test
```

There is a pretend server with made-up sessions, so you can work on the page without Claude Code:

```
npx tsx test/fake/server.ts --port 7640
DECK_API=http://127.0.0.1:7640 npx vite
```

Open http://127.0.0.1:7434 and sign in with the token `fake`. [docs/architecture.md](docs/architecture.md) explains how the parts fit together.

---

Deck is a personal project, not an Anthropic product. The fonts and icons it ships have their own licences, listed in [THIRD_PARTY.md](THIRD_PARTY.md).
