# Fixtures

`claude/` and `disk/` are invented: no real transcript text, names, paths or ids. The screens in `tui/` were recorded from Claude Code in throwaway sessions, and the names
and paths in them were replaced.

- `claude/` is shaped like `~/.claude`. Point `DECK_CLAUDE_DIR` at it. Read only: copy it before a test that writes.
- `disk/home/ada/` holds the files the transcripts mention, for tests that check whether an image exists.
- `tui/` is for the screen parser (`server/claude/tui.ts`).

Tool ids look like `toolu_fx_<name>` so tests can name them. What the records mean is best read in `server/claude/parse.ts`.

**Making disk paths real.** Transcripts say `/home/ada`. Copy `claude/` and `disk/` to a temp folder, replace the text `/home/ada/.claude` with `<tmp>/claude`, then
`/home/ada` with `<tmp>/disk/home/ada`, in every `.json`, `.jsonl` and `.js` file. Set `mtime` yourself when testing "made by this tool".

**Not covered, make these in the test:** a partial last line, a shrinking file, a line of several megabytes, a file that grows while it is read.

## Sessions

| Sid starts | Where | State |
|---|---|---|
| `5e11ab1e` | `-home-ada-tidepool` | the big one. Background, busy, agents and a workflow running, one message queued |
| `c0ffee00` | `-home-ada-harbor` | background, waiting on a permission prompt. Last tool has no result |
| `d1ce0000` | `-home-ada-harbor` | background, waiting on a question. `state: working` but `tempo: blocked` |
| `e66e66e6` | `-home-ada-harbor` | interactive, idle, dated model id, last answer ends with a question (not a prompt) |
| `b0a7b0a7` | `-home-ada` | ended. Two `forkedFrom` records at the top, `continued-in` at the end. |

## `5e11ab1e` main thread, by line

| Lines | Exercises |
|---|---|
| 1 to 6, 12 to 15, after every turn | records to ignore. 14 is an `api-request-blob` with a second copy of an image: it must not become media |
| 7 to 11 | typed prompt, context attachments, model identity |
| 16 to 21 | one message as four lines (empty thinking, text, two parallel tools), results interleaved, both `tool_use` lines have two children |
| 22 to 24 | `file-history-delta`, `Edit` with `structuredPatch` |
| 25, 26 | failed command: `Exit code 1`, string `toolUseResult` |
| 27 to 29 | `bashEditDiff` with a created file and one more in `changedFiles` |
| 30, 31 | `bashEditDiff` `shared: true`, `gitOperation.push`, empty output |
| 32, 33 | image paths in a command and in stdout. Real: `out/tide-chart.png`, `out/wave.png`, `out/spinner.gif`. Reject: URL, glob, `$OUT/station.png`, `out/missing.png`, `out/not-an-image.png` (text with an image name) |
| 34 to 36 | `Read` image: block, duplicate base64 in `toolUseResult`, resize note |
| 37, 38 | `SendUserFile` |
| 41 | end of turn |
| 48 to 50 | pasted `[Image #1]` with `imagePasteIds`, then its source note |
| 59, 60 | `!` command with stdout and stderr, then the model answers |
| 71, 78, 79 | queued text taken mid-turn. The attachment's timestamp is earlier than the lines before it |
| 72, 80, 81 | queued image taken mid-turn: `enqueue` has no content, `remove` has the text, `prompt` is a list with the image |
| 73, 74 | queued, then taken back (`popAll`) |
| 75, 76 | a notice for an agent's own shell. Must not show in this thread |
| 83, 91, 92 | queued text that starts the next turn |
| 101 to 104 | queued image that starts a turn: no content in `enqueue`, image before text, no `[Image #2]` in the text |
| 113 | `<pasted_content id>` with the id repeated in the closing tag |
| 123 to 126 | `AskUserQuestion` answered: a string, then a list (multi-select) |
| 127 to 129 | question rejected by the person, then the interrupt mark |
| 136, 137 | prompt withdrawn and sent again: same `parentUuid`. Show only 137 |
| 138 to 141 | interrupted turn. No `turn_duration` |
| 149, 150 | denied by a rule (`toolDenialKind: permission-rule`) |
| 159 to 161 | `/model`: caveat, command, output with ANSI codes |
| 163 to 168 | model changes to `claude-madeup-1`, which is not in the published catalog |
| 176 to 178 | a turn answered by another model than requested, with `model_fallback` |
| 187 to 189 | API error from `<synthetic>`, notice, automatic continuation |
| 198 | `away_summary` |
| 200 to 205 | `TaskCreate` twice, `TaskUpdate` |
| 206, 207 | foreground `Agent`, finished |
| 208 to 213 | three background agents started in one message: one will finish, one keeps running, one fails |
| 214, 215, 234 to 236 | background `Bash`, its notice starts a turn |
| 216 to 219 | persisted output: the first file exists, the second does not |
| 220 to 223 | MCP result, `WebSearch` without `toolUseResult` |
| 224, 225 | nonzero exit that is not an error |
| 245 | agent report as a peer message (`origin.body`, `handback`) |
| 247 to 253 | two agent notices taken mid-turn: one completed, one failed |
| 263, 264, 275 | workflow that was killed, `stopped` notice |
| 265, 266, 286 | workflow that finished, with `result`, `failures` and `usage` |
| 295 | `worktree-state`. From here `cwd` is the worktree |
| 305 to 311 | compaction. `logicalParentUuid` points at 308, which makes a cycle. The summary's timestamp is earlier |
| 312, 313 | another `[Image #1]`, a different picture. `@file` in the text |
| 314, 315 | workflow that is still running. Its script is under another slug |
| 324 to 326 | unknown record, system subtype and attachment |
| 327 | `custom-title` |
| 328 to 331 | live end: text, a running `Bash`, one message still queued |

## Agents and workflows of `5e11ab1e`

| File (under `subagents/`) | Exercises |
|---|---|
| `agent-a000000000000fa01` | foreground, done. A failed `Read` (has `toolUseResult`), an image, a nested `Agent` |
| `agent-a000000000000fa02` | background, done through `SubagentHandback`. `Write` and `Edit` without `toolUseResult`, image path only in a command, image `Read` |
| `agent-a000000000000fa03` | nested, depth 2, `parentAgentId` |
| `agent-a000000000000fa04` | running: last `tool_use` has no result |
| `agent-a000000000000fa05` | failed: ends with an API error |
| `agent-a0000000000d0e004` | no meta file. Second half of a resumed workflow agent |
| `workflows/wf_d0e10000-001` | finished. `impl:pier` stalled once (`d0e001`, no record of its end) and was retried (`d0e002`, in a worktree, image, `Bash` diff kept). `impl:buoy` failed. `review:pier` ran on `claude-madeup-1` and read a PNG and a GIF. Summary lists the last try only |
| `workflows/wf_dead0000-003` | killed. Summary says `progress`, which means stopped. Old build: null `stop_reason` and partial usage on early lines, `[1m]` model id, one prompt record, no model in meta |
| `workflows/wf_11fe0000-002` | running, no summary file. North done. South: first try stalled and replaced, second running. `draw:chart` is between steps (last line is thinking). `draw:legend` has only its prompt. The script names a third phase, `Check`, with no agents yet |

## Other files

| File | Exercises |
|---|---|
| `jobs/5e11ab1e/state.json` | `fan[]` with workflow agents, agents (one failed) and todos, `inFlight`, `linkScanPath` |
| `jobs/c0ffee00/state.json` | permission prompt: `needs: "approve Bash: ..."` |
| `jobs/d1ce0000/state.json` | question: `block.questions` |
| `jobs/*/timeline.jsonl` | state changes for a timeline |
| `sessions/9999xx.json` | live sessions. The pids do not exist: a test that checks liveness must fake it |
| `tasks/5e11ab1e.../*.json` | task list, one blocked by the other |
| `cache/model-catalog/published-*.json` | released models |
| `cache/model-catalog/*-cc.json` | per account list that also has `claude-madeup-1` |

Shapes that are guessed from what is around them, not copied from a file Claude Code wrote: the foreground `Agent` result (207), `model_fallback` (177), the `failed` agent notice (253),
`parentAgentId` (`fa03`), `waitingFor` in `sessions/*.json`.
