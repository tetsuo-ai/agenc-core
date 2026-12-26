# core-desktop

This branch is the Core that AgenC Desktop runs. It was created from `main`
at `647d4c4a4` (runtime 0.19.38) on 2026-11-19.

## Why it exists

- `main` is the Core that the CLI releases ship. Desktop needs some Core
  changes before `main` takes them, and some that `main` may never take.
- Desktop must not pick up a `main` change before Desktop has been checked
  with it.
- One named branch makes it clear which Core a Desktop build contains.

## Rules

- Desktop's Core work goes here: open its pull requests against
  `core-desktop`, not `main`.
- `core-desktop` is never merged into `main`. A change that `main` should
  also have goes to `main` through its own pull request.
- `main` comes into `core-desktop` only on purpose, when the maintainers
  agree. Merge a chosen `main` commit, then run Desktop's checks before
  Desktop pins it: the unit suite, the e2e drivers and the live app.
- Desktop pins one commit of this branch in
  `packaging/private-core-source.json` (agenc-desktop). The pin's
  `runtimeVersion` is the `version` in `runtime/package.json` at that commit.
- Never force-push this branch, and never rewrite its history.
- FND benchmark baselines (`runtime/benchmarks/fnd/`) are captured for this
  branch's own head and checked against `origin/core-desktop`, never `main`
  (`BENCHMARK_DEFAULT_BRANCH` in `provenance.mjs`; the FND contract test fails
  without it). A change to a file a benchmark loads leaves that test red until
  this branch recaptures: see "The core-desktop line" in
  `runtime/benchmarks/fnd/README.md`.
- `platform-tests` (the full suite in four shards, the FND fresh-clone lane
  and the platform lanes) runs on every push to this branch, as it does for
  `main`.

## History

| Date | Commit | Change |
| --- | --- | --- |
| 2026-11-19 | `647d4c4a4` | Created from `main` (0.19.38). |
| 2026-11-19 | `65775d96e` to `d29b622db` | Desktop's Core pull requests merged: #3611 (timeline capabilities, transcript schema 3), #3609 (a resumed chat keeps its state in its rollout's project), #3610 (a split run reads, marked partial), #3607 and #3612 (a resumed session's whole cost, kept through a crash), #3608 (`session.compact`), #3603 (Goal worktrees on macOS). Protocol 1.37.0. FND baselines bound to this branch. |
| 2026-11-20 | `c3de8b75a` to `dae15d07b` | The w21 Core fixes merged: #3616 (a compacted chat's actions read; RUN_ID_AMBIGUOUS says why), #3613 (compacted chats stay readable; `COMPACTION_RECORD_DAMAGED`), #3615 (patch file names in schema 3, the Goal folder, a replaced call's cost, `platform-tests` on this branch), #3617 (a continued reply kept whole; an automatic compaction reported where it commits), #3614 (DeepSeek keeps its connection between turns), #3618 (macOS full-access and escalated commands with no dialogs; no keychain for sandboxed commands), and `fix/w21-model-lists` (the provider model lists as served on 2026-11-20). Protocol 1.37.0. |
| 2026-11-20 | `d9abda7ef` to `d6e7a4f8b` | The last Core round before the freeze: #3621 (run inspection proves authority in the snapshot it answers from), #3622 (a turn's model request no longer waits for the workspace snapshot or a client's checkpoint; `holdToolsUntilReleased` and `session.releaseTools`), #3623 (a cut file list marked, an escalation retry discarded, a replaced call's tokens counted, no attempt id in a sentence), #3620 (`agenc -c` and `agenc -r <prefix>` in a workspace with many sessions), #3624 (GPT-6.2 Astra the OpenAI default; the gpt-5 family dated 2026-12-11; no request sent for a retired model), `fix/w21-continuation-join` (a continued reply joined where the model's repeat ends) and `fix/w21-prompt-cache-desktop` (#3605 and #3606: a resumed session keeps OpenAI's prompt cache). Protocol 1.38.0. |
| 2026-11-20 | `07f435d5f` | #3634: a new conversation's recorded date and branch (#3605) no longer count as input, so a session nobody used is archived when stopped and `agenc -p -c` skips it again (an empty chat named after the folder was left in Desktop). Protocol 1.38.0, FND unchanged (the file is not pinned). |
| 2026-11-22 | `7d609ae62` to `a2042e9aa` | #3636: `plugin list --no-refresh` reads installed plugins without fetching the catalog, so Desktop fetches it only on its Plugins page. #3637: Core loads skills only from AgenC's own folders (`$AGENC_HOME/skills`, project `.agenc/skills`, the managed home, plugins, bundled), never the shared `~/.agents/skills` or a project's `.agents/skills` (owner, after a third-party wallet skill reached a Desktop chat). |
| 2026-11-22 | `01e907b00` | #3638: sign-in links open without a shell on Windows (`rundll32 url,OpenURL`), and only http(s) links reach a browser opener. Signing out also ends the server session (`POST /v1/auth/logout`, best effort, 5 s; `AGENC_REMOTE_AUTH_LOGOUT_URL` overrides it). |
| 2026-11-22 | `256dc9953` | #3639: the AgenC account sign-in is retired. Gone: `agenc login`, `logout` and `whoami`; the TUI sign-in and its onboarding step; the account provider; the policy limits and subscription tier reads; and `agenc remote` pairing. The daemon drops `auth.login`, `auth.whoami`, `auth.logout` and the eleven `remote.*` methods. Protocol 1.39.0, portal 0.5.0. At startup Core removes a stored AgenC session (`auth.json`, and its secure-storage entries); saved provider keys stay. |
| 2026-11-22 | `47c9a92fb` | #3640: `runtime/src/utils/stableStringify.ts` is back byte for byte as before #3639 (only a comment had changed), so the FND module closure of `csv_scheduler_progress_scan` matches its baseline again. |
| 2026-12-15 | `7d1a8a254` to `b9f6507e3` | #3655: Native DeepSeek Flash now shows V4.1 Flash-1214. Desktop shares Core's peak prices. Core counts interrupted calls and retries transient failures without replaying partial replies. Server web tools cost tokens only. Protocol 1.39.0. |
| 2026-12-19 | `42ce948ef` to `eb9e316bc` | #3657: Core can talk over the pipes it was started with (`agenc daemon start --foreground --stdio`), for computers that allow neither a local socket nor a port. Without the option nothing changes. Protocol 1.39.0. |
| 2026-12-19 | `278829ef1` and `a5c4d4390` | #3659: Over Desktop's pipes and from the command line, chat can start when Landlock cannot protect a writable project. Read-only commands stay isolated, every other command asks first and runs outside the sandbox. Without either isolation method only pipes can start chat, and every command asks. Only the bundled Node gets its own library folder, a person's command never sees it. The Linux process broker and the Landlock helper are static PIE, so they run on older systems. Protocol 1.39.0. |
| 2026-12-19 | `63d1cc125` | #3660: Over pipes, Core starts again after a hard stop when another program has the old process number. The recorded start time decides, not the number alone. Only records of a Core over pipes. `agenc daemon stop`, `restart` and `reload` name the app that owns such a Core. Protocol 1.39.0. |
| 2026-12-22 | `f6b404cb2` to `43c8e14e8` | #3661: Core starts again after a restart of the computer when another program has its old process number, now over sockets too. A record counts as left over only when the start times differ and nothing answers on the control socket. A running Core keeps its record when the time zone changes. The daemon stays alive when a run is cancelled while a subagent's tool ended without a known result. Protocol 1.39.0. |
| 2026-12-22 | `4ad5835fc` to `c505f65fc` | The state in Desktop 0.1.39. ws, semver, hono, cross-spawn, tar, node-forge, zod and the test and build tools brought up to date, cheerio removed. A sandboxed command on a Mac gets process information of its own processes only. Policies for hooks and MCP servers match on the parsed address. Code that cannot be highlighted is shown as plain text. Protocol 1.39.0. |
| 2026-12-23 | `e1c357cf7` and `06b7fe444` | Release artifacts are pinned to Node.js 26.15.1. axios 1.21.1 and hono 4.13.26. Protocol 1.39.0. |
| 2026-12-24 | `c8d7a4d0e` to `d615641be` | The state in Desktop 0.1.43. Claude Opus 5.6, Sonnet 5.6 and Fable 5.2, GPT-6.3 Astra, Gemini Neon and Gemini Helium, with their limits, prices and efforts. Opus 5.5 and GPT-6.2 Astra stay the defaults. The prices of Grok, of GPT-5.6 Sol and of cached reads of Sonnet 5.5 are the ones their providers list. Claude's own thinking goes back to it unchanged between two steps of a turn. Below a cost limit the longest answer is fitted to what is left, and a call that leaves too little room for an answer is refused as before. A conversation that has an answer goes on while the limit pays for a short one, whatever its effort. A call that a provider was too busy for, or that never reached it, costs nothing and is tried again. A call that stays short is not priced as a long one. A quiet pause before the summary of a model's thinking is no standstill. An answer cut in the middle of a tool call is named. `service_tier = "default"` in a settings file says that a session has no service tier. Protocol 1.39.0. |
| 2026-12-25 | `7bb9a8677` to `17b2c908c` | The state in Desktop 0.1.44. The models that abliteration.ai, GitHub Copilot, Z.AI, MiniMax, Mistral, QwenCloud, Ollama Cloud, Cerebras, NVIDIA, Meta and OpenRouter sell today, with their limits, prices and efforts. A model its provider has ended is named with its replacement before anything is sent. abliteration.ai answers in JSON, searches the web itself and gets the model's earlier thinking back. Amazon Bedrock is no longer a provider: a saved choice of it still loads, sends nothing and says so. A chat starts with about half the fixed text, the tools of a composer mode are there from its first request, and an edit of lines a command has shown needs no second read. The connection to DeepSeek and abliteration.ai opens while a new chat waits. The sandbox rules of unattended runs are updated. |
| 2026-12-26 | `08fc8d737` to `efaf41c2f` | The state in Desktop 0.1.45. The files a turn changed are known in larger projects too: a large file no longer ends the comparison, it is remembered by its size and time and named without its lines (`added` and `removed` are 0). Only the number of entries and the time end a comparison. MiniMax M4 stands first in its list. A busy abliteration.ai is waited for as long as it says. DeepSeek in the Light profile is asked for short thoughts, to write a file and try it, and may look at the project's git changes. Protocol 1.39.0. |
