# Sessions on a model of this machine

Claude Code can talk to a model server on the same machine instead of Anthropic. What stands between them is a relay: a small server of your own on loopback that takes Claude Code's requests, passes them to
llama.cpp, LM Studio or whatever runs the model, and answers the two addresses at the end of this page. The deck does not come with one. With a relay and a `local.json` that describes it, New session offers "Runs on" with
that model.

The deck knows such a session by what it was started with (`--settings <file>` and `--bare`, as Claude's daemon keeps them), remembers it and the models that answered in it
(`<data>/local-sessions.json`), and makes sure that it never goes on with the person's Claude account (`server/claude/local.ts`).

Before the deck starts one, wakes it (a message, the terminal) or restarts it, and before it attaches to one, the settings file has to

- be there, parse, and be used together with `--bare`,
- have `env.ANTHROPIC_BASE_URL` on this machine (http, 127.0.0.1 or localhost, with a port); the profile's relay, when it is the profile's file,
- have an `env.ANTHROPIC_API_KEY` that is no real key: without one the key that Claude's daemon was started with would be sent,
- turn off Claude's other connections (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`);

and to start or wake it, the relay has to answer `GET /local/status`. Else nothing happens, and the person is told why. A local session is never continued with
`claude --bg --resume`, also not when its job is gone: that would be without its settings. A model that only answers here is not in the list of models, and a normal session that
asks for one is not written to.

What the deck cannot guard: `claude attach` in a shell, and Claude's daemon restarting a process by itself. There only `--bare` and the file protect.

A new session on it: the browser says only which backend (`local`), the folder, a name and the first message; the rest is the profile's `args` and `settings`. The command that
starts it gets no `CLAUDE*` or `ANTHROPIC*` from the server's environment. In a local session the deck shows no effort, ultracode or model of Claude, and refuses them, auto mode (in
which a model of Claude decides), the answers that would turn it on, and `/model`, `/effort`, `/fast`, `/login`, `/logout`, `/config`. Its messages have no API price, and none is missing from a sum.

**Bypass** (the mode menu; Claude calls it bypass permissions): nothing is asked any more; deny rules of the settings file still hold (measured). A new local session is started with
`--allow-dangerously-skip-permissions`, so that the mode is in its cycle, and begins with the profile's mode, which asks. Choosing it while something is asked says Yes to that, if
it is a permission with a plain Yes. A session that was started without the flag goes on as a copy with its conversation (`--resume` with options makes one), and the old one is
stopped. One that was at something is told to go on; the conversation is in the copy's transcript from its first message on (measured). Where Claude's warning about the mode was never accepted, a background start with the flag fails ("requires accepting the disclaimer first"); then it is started without
it, and the menu says how the person accepts it once: `claude --dangerously-skip-permissions` in a terminal. The deck never accepts it.

## `<config>/local.json`

You write it, by hand; nothing in it comes from a browser. It is read again when it changes. One that makes no sense is not used, and the log says why. Without it
local sessions are guarded all the same, and there is no entry in New session.

```json
{
  "label": "Local",
  "settings": "/home/ada/local-llm/settings.json",
  "relay": "http://127.0.0.1:12340",
  "context": 32768,
  "names": ["local"],
  "models": [{ "id": "qwen", "name": "qwen3.8-27b", "label": "Qwen3.8 27B" }, { "id": "glm", "name": "glm-4.7-flash", "label": "GLM 4.7 Flash", "note": "Less reliable" }],
  "cwd": "/home/ada/local-llm/work",
  "args": ["--bare", "--tools", "Bash,Read", "--permission-mode", "manual", "--strict-mcp-config", "--mcp-config", "/home/ada/local-llm/mcp.json", "--disable-slash-commands", "--model", "local", "--system-prompt-file", "/home/ada/local-llm/system-prompt.txt"],
  "start": ["/home/ada/local-llm/bin/relay", "start"]
}
```

- `start`: the one command that starts the relay, as it is, with an absolute path first. Run without a shell, in a group of its own (it outlives the deck), without `CLAUDE*` and
  `ANTHROPIC*`; whether the relay answers afterwards counts, not its exit code. Left out: no Start button.
- `models`: `name` as the relay calls it in `/local/status`, `id` as it takes it in `/local/swap`. `names`: what else it answers as. None may look like a model of Claude.
- `args`: only `--bare` and `--permission-mode manual` (both needed; `default` and `plan` ask too), `--tools`, `--disallowed-tools`, `--strict-mcp-config`, `--mcp-config`,
  `--disable-slash-commands`, `--model`, `--system-prompt-file` and `--append-system-prompt-file`, each once. Nothing that gives a permission or leads elsewhere. Without `args`
  there is no entry in New session.

## The relay

Beside Claude's own requests it answers `GET /local/status` with `chosen` (the model's name), `loaded` (an object with a key for each model in memory), `in_flight` (requests now), `swapping`, `gpu_job` (what else has the GPU, if something
does) and `error`; and `POST /local/swap` with `X-Local-Model: 1` and `{"model": id}`, which changes the model for the
whole machine. Only the node asks it, never a browser, so it should refuse anything with an `Origin`. A change waits for the replies in progress (up to 300 s); the deck answers after 2.5 s that it is
under way, asks for no second one meanwhile, and shows what came of it. The picker is in the model menu of a local session and in the server's window.
