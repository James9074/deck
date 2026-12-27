# Dictation

A microphone in the message box and in New session. What is said is written into the box, never sent. Held, the button listens for as long as it is held; `v` starts it, Enter ends it,
Escape throws it away. It is there once a speech service is set up. That service is `ears/` in this repository: a small Python program for a machine of your own, on the CPU. No audio goes to
anybody else, and it understands English only.

## Setting it up

`ears` wants a Debian or Ubuntu machine or container to itself, with systemd, 3 GB of memory and a few cores; both engines together take 2.4 GB. As root, in the folder `ears/` of a clone:

```
TOKEN=$(head -c 32 /dev/urandom | base64); echo "$TOKEN"
mkdir -p /etc/ears && printf %s "$TOKEN" | sha256sum | cut -d' ' -f1 > /etc/ears/token.sha256
sh setup.sh
```

It fetches the models, installs the service `ears` and starts it on `127.0.0.1:8787`; `/health` says whether it is well. It can be run again, and brings what is there up to what
is in the folder. The service only ever knows the hash of the token, keeps no audio and no text, logs only how long something took, and has no way out of the machine.

Then two variables where the deck runs that you open in the browser. That is the hub if there is one (its `hub.env`), else the node (`<config>/env`):

```
DECK_EARS_URL=wss://ears.example.com
DECK_EARS_TOKEN=the token, not its hash
```

- On the same machine the address is `ws://127.0.0.1:8787`. Plain `ws` is taken for loopback only, and the loopback of a hub in a container is the container's own.
- From another machine it has to be `wss`, so a proxy with a certificate stands in front of the service; `ears/Caddyfile.example` is one. If the certificate is from a CA of your own, the deck has to be told
  (`NODE_EXTRA_CA_CERTS`, docs/hub.md).
- Browsers give a page the microphone only over https, or on the machine itself (localhost).

`EARS_BIND`, `EARS_PORT`, `EARS_IDLE_S`, `EARS_TOKEN_HASH` and `EARS_DIR` change where it listens, how long it keeps an engine nobody uses, and where its files are.

## Why it is like this

- **Who may**: a browser speaks to its deck (`/ws/voice`, signed in like everything else), the deck to the service with the token. No browser ever sees that.
- **Two engines**: Parakeet v3 shows the words while one speaks, Whisper small.en writes the final text. On an older six-core desktop CPU Parakeet takes half a second for a sentence and Whisper
  1.7 s, but Whisper can be told names: with them it writes "Gitea" and "vitest" where both engines guess without. A larger Whisper is too slow without a GPU. Which of them writes is a setting (Voice); after a dictation the
  other one can write down the same recording. Engines are loaded when somebody speaks (Whisper 1.2 s, Parakeet 5 s the first time) and let go of after half an hour.
- **Long ones** are cut at pauses and written while one goes on, so most of it is ready when one stops. Ten minutes at most, three dictations at a time.
- **The names** (`shared/voice.ts`): the person's own list, the session's name, folder and branch, the machines, and what stands out in what was said last: of that conversation, and on that machine
  (`voice/names`, from the memory of the search). About 560 characters of them are told.
- **Whisper makes things up** where there is nothing to hear: what is far longer or shorter than what Parakeet heard is not taken, and silence asks neither.
- **Um and uh** go by a rule, in the browser (`tidy`). **Clean up** asks Haiku on the machine of the session, with the person's own Claude (`claude -p`, no tools, no session kept; 2 to 3 s): false starts,
  misheard names, spoken paths. What comes back is refused when it is not the same text any more. "As spoken" takes it back.
- **By sound** (`byName`): where something in the text sounds just like a name of the person's own list, that name is put in, in the live words too (Parakeet is told no names): "Git T" is Gitea.
  Two words only where no noun of theirs follows. A few rare words are hit (giddy, jetty, geode). "As spoken" takes it back.
- **Nothing is heard**: the panel says why (`client/src/voice/deaf.ts`): muted by the system, stopped, nothing at all (every sample is zero), or only too quiet, and names the microphone. It
  says so again when the dictation ends with no words. One that has stopped is opened once more. Some webcams send nothing but zeros from their microphone while the camera is off.
- **Another engine**: a class with `load` and `text` in `ears/server.py` and a line in `MAKE`; the deck lists what the service says it has. When you try one, stop the service first: 3 GB do not hold the
  models twice.
