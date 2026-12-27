# Setting Deck up for somebody

For Claude Code, or any other agent, that was asked to install Deck. If you are a person, you can read along: it's the normal install with a few questions in front.

People who paste "Install the deck" often don't know yet what there is to choose. So ask before you install anything, explain each choice in a line, and then set up only what they picked.

## 1. Look around first

This changes nothing, so just do it:

- the system (macOS, Linux, or Linux inside WSL), and `node -v`: 22.12 or newer
- `git` and `claude`. On Linux also `python3`, `make` and `g++`
- whether Deck is here already: `node ~/.local/share/deck/launcher.mjs status`

Only mention what matters for a choice or is in the way: something missing (offer to install it), Deck already running, or no systemd or launchd, as in a container. There Deck runs too, but doesn't come back by
itself after a restart. Leave out what is fine.

## 2. Ask

Say what Deck is in a sentence or two: a web page that lists their Claude Code sessions, shows which ones are waiting for them, and lets them answer from there. Then ask these two together, with your question
tool if you have one. Keep it light: one short line for each choice, in your own words, and no more than fits on a screen.

**Where do you want to use Deck?**

| Choice | What to say about it |
|---|---|
| Just this computer | It shows the sessions on this computer, in the browser on this computer. Nothing else to set up, and a hub can be added later. |
| Several computers, or my phone | Deck goes on each computer, and a hub brings them together: one page with all of them, at an address that also works on a phone. The hub is a small Docker container on a machine that stays on. |
| I already have a hub | Deck goes on this computer and joins the hub. |

**How should Deck update?**

| Choice | What to say about it |
|---|---|
| By itself | It checks GitHub once a minute, then builds and runs what is new. Least work, but it means trusting whoever can push to that repository to run code on this computer. |
| Only when I say so | It stays on this version until they update it by hand. |

Only when they have picked several computers or a phone, ask **where the hub can run**:

| Choice | What to say about it |
|---|---|
| A machine that's always on | A home server or a small rented one, with Docker 25 or newer. |
| This computer | Fine if it has Docker and doesn't sleep. When it's off, so is the page for all the others. |
| I don't know yet | Install Deck here now and add the hub later. Nothing has to be done again. |

The hub also needs a name with https. That can be their own domain with a proxy such as Caddy in front, or a private network such as Tailscale. Suggest the private network if they have no preference, because
whoever gets into the hub has a shell on every computer that joined it.

## 3. Install Deck on this computer

```
git clone https://github.com/James9074/deck.git && cd deck
node scripts/launcher.mjs install
```

The clone is only needed for this. Put it in a temporary folder and delete it afterwards.

If they chose "Only when I say so", do this before it starts for the first time:

```
mkdir -p ~/.config/deck && echo 'DECK_UPDATE=off' >> ~/.config/deck/env
```

`install` prints how to start Deck. Run that, then see that http://localhost:7433/healthz answers. On Windows this happens inside WSL, and docs/updates.md ("On Windows") has more to read first. If it doesn't
start, the reason is in `~/.local/share/deck/logs/`.

## 4. The hub, if they want one

- **They have one:** they open it, press `+`, and give you the command it shows. The code in it works once and runs out after a few minutes.
- **They need one:** follow "Running a hub" in docs/hub.md, on the machine they picked. Tell them what you are going to run there before you run it. When the hub answers, they sign in, press `+`, and run the
  command it shows on each computer, this one included.

Don't set up a hub nobody asked for, and don't make Deck reachable from other machines (`DECK_BIND`) without asking.

## 5. Tell them how to get in

- The address: http://localhost:7433, or the hub's.
- The token is in `~/.config/deck/token`. It is a password, so don't print it into the conversation. Tell them how to copy it: `pbcopy < ~/.config/deck/token` on a Mac, `cat ~/.config/deck/token` in a
  terminal of their own elsewhere. A hub has a token of its own.
- Whoever has that token has a shell on this computer.
- Starting a session from Deck in a folder counts as saying that they trust that folder.
- How to remove it: docs/updates.md, "Taking it off again".
