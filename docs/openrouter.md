# Sessions on a model at OpenRouter

Claude Code can talk to [OpenRouter](https://openrouter.ai) instead of Anthropic. "Runs on: OpenRouter" in New session starts such a session, on a model from a list, in any folder
of the machine. To the deck it is a kind of [local session](local.md): not with the person's Claude account, never continued as a normal one, without effort, ultracode, auto mode
and Claude's models. `server/claude/openrouter.ts` has what is different.

## What it needs

A command that prints an OpenRouter key. It goes into `<config>/openrouter.json`, with an absolute path first and up to seven more words:

```json
{ "key": ["/usr/bin/pass", "show", "openrouter"] }
```

On a Mac that can be the keychain, `["/usr/bin/security", "find-generic-password", "-w", "-s", "openrouter"]`; the plainest is a file that only you can read, `["/bin/cat", "/home/ada/.config/deck/openrouter.key"]`.

Without that file, or where no key comes out, OpenRouter is not offered. The deck holds the key in memory for ten minutes at most and writes it nowhere; it is in no argument and reaches no browser.
Claude Code runs the same command itself (`apiKeyHelper`). Give the key a limit at OpenRouter: that is what ends a session that spends too much.

## What a session is started with

`--bare --setting-sources user --strict-mcp-config --permission-mode manual --model <slug> --effort <level> --append-system-prompt-file … --settings <data>/openrouter/s-<12 hex>.json`. The deck
writes that file, the short prompt and `run`, for nobody else to read, and makes them what they have to be again before each start, wake, restart and attachment. A session that
was started in another way, or without `--bare`, is not woken. What each part is for (measured with 2.1.332, a stand-in for the server and dummy keys):

- `apiKeyHelper` with an **empty** `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`: only the helper's key is sent. With the variables left out, a key or token that Claude's daemon
  was started with is sent beside it, to OpenRouter. When the helper fails, nothing is sent as a key. (The word that is no key, as a local session has one, does not do: OpenRouter refuses a request with it.)
- `--bare`: no login and no keychain, whatever happens to the settings. It also means: Bash, Read and Edit, and no MCP, hooks, memory, CLAUDE.md or agents. The prompt tells the model to read a CLAUDE.md or AGENTS.md of the folder itself.
- `--setting-sources user`: not the project's. The user's own are needed for one thing, that Claude's warning about Bypass was accepted there.
- `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` and `CLAUDE_CODE_EXTRA_BODY`: without them a request can also carry **the permission rules of all settings files**, paths of the machine, and an id of it
  (`metadata`). Both together keep that out. `provider.data_collection: deny` asks for providers that keep nothing.
- `provider.sort: price`: the cheapest of them first. Without it OpenRouter spreads the requests, and a long session can cost twice what the list says.
  For models that many serve, the cheapest can be one that runs them compressed to four bits.
- `CLAUDE_CODE_SHELL_PREFIX` is `run`: a command gets HOME, PATH and the like. Without it, it gets the environment of Claude's daemon, which can be full of keys, and one `env` would send them all.
- Every alias of a model is the session's own: OpenRouter would answer, and charge, for Claude's.
- 200,000 tokens of context at most, and 32,000 in an answer. OpenRouter asks for credit for the longest possible answer before it begins (402 "can only afford").

The deny rules (`security`, `pass`, `~/.ssh`, …) stop what is asked for plainly, also in Bypass. They are no wall: a command is run as the person, and can read what they can.

## Effort

Those of low, medium, high, xhigh and max that OpenRouter lists for the model (`reasoning.supported_efforts`); a model without any has no choice. `--effort` is sent as it is; `CLAUDE_CODE_EFFORT_LEVEL`
would win over it, so it is empty. In a running session the deck works Claude Code's own menu, as in a normal one: it is for that session, stays in its start flags, and `~/.claude/settings.json` is not touched. Its question about reading the conversation again is answered: it is about Claude's cache. Another model keeps the effort if it has it.

## The models

From OpenRouter's public list, once an hour, kept on disk for when it does not answer. Not all of it: those of Z.ai and Qwen that take tools (`MAKERS`), and a
few of others that do well for their price (`PICKS`, which also says what comes first). Both are at the top of `server/claude/openrouter.ts`. Prices are the list's, per million tokens;
which provider answers, and so what it really costs, OpenRouter decides. A session's price in the deck is that list times its tokens.

"100 steps" in the picker is what a hundred requests cost by the list, each with 80k tokens from the cache, 2k new and 500 out, which is what a long session is made of. Nearly all of it is the cache, so a low price
of new input says little: at $0.07 new, $0.07 cached and $1.40 out it comes to $0.64, at $0.10, $0.004 and $0.50 to $0.08.

Another model in a session: each has a settings file of its own (`s-<12 hex>.json`), and its `CLAUDE_CODE_EXTRA_BODY` says the model of every request, whatever `--model` it was started with. So the file is
written anew and the session started again where it is (`claude respawn`): the same id and conversation, about a second, also while it works (it is told to go on) and while it is stopped (its next start has
it). In the home folder Claude asks about trust at each start: the deck says Yes to exactly that question, as when the session was started (`server/claude/trust.ts`).

Why not simpler: a running process does not read the file again (2.1.332), and neither `ANTHROPIC_MODEL` nor `model` in the settings does it, as the daemon keeps the model it was started with
in its flags. `/model` in Claude Code would do it too, and make that model the default of every new session of the machine. A session from before (a file for its model) goes on as a copy, and the old one is archived.

`GET openrouter` says whether the key works, what it may spend (`budget`, the nearest limit of the key), what the account has left (`credit`) and what was spent today.

## Models that take only text

Some take no pictures (GLM 5.3 and Qwen3 Coder Next among them; the list says it of each). One picture in the conversation, and OpenRouter answers every request from then on with
"400 No endpoints found that support image input": a screenshot that the model reads is enough.

- A rule `Read(//**/*.png)` under `permissions.deny` holds in every mode, Bypass too, inside and outside of the folder. Case counts, so each ending is there twice. A picture without an ending
  is still read. The settings of a session on such a model have these rules; a swap writes them anew.
- `/compact` sends the pictures too, so it fails there. On another model it works, and after it there are none: then the first model can go on.
- The deck refuses to send such a session a picture, and to change a conversation that has some (since its last summary) to such a model. The picker says "text only".

## The bar beside the week

Next to the plan's week the deck shows what OpenRouter costs (`meterOf` in `client/src/openrouter/router.ts`): what was spent of what may be spent, by the limit of the key (over its own
period) or the credit of the account, whichever ends first.
Without a limit there is no bar, only what was spent this week. Amber from 80 %, red when nothing is left. On a phone it is a ring; in a narrow list on touch the amount is under the percent.
By default it is there when it is used (Settings, Appearance): OpenRouter says something was spent this week (`usage_weekly`, Monday 0:00 UTC to Sunday), or a session of it in the list was active in the last seven days. Asked again every 3 minutes while it shows and somebody looks, every 30 while it does not.
What was said last is kept in the browser, so that the bar is there when the page opens.
