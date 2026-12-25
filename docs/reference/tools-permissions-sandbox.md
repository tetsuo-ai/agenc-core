# Tools, permissions & sandbox

How model tool calls move from the provider response to execution — and what
can stop them.

## Tool catalogs (do not confuse them)

| Surface | Location | Who sees it |
| --- | --- | --- |
| **Model-facing authority** | `runtime/src/tool-registry.ts` + `runtime/src/bin/model-facing-tools.ts` + `runtime/src/tools/system/*` | The model / daemon turn loop (`toLLMTools()` → provider payload; `dispatch()` → execution) |
| **Local TUI and worker pool** | `runtime/src/tools.ts` (`getAllBaseTools()`) | Permission presets, AgentTool workers, and REPL primitives. This pool is not model-facing authority. |
| **MCP bridge tools** | `runtime/src/mcp-client/tools.ts` via `mcpToolsProvider` on the registry | Namespaced `mcp.<server>.<tool>` on the model-facing surface (usually deferred until `system.searchTools`) |

**Rule of thumb:** if you are changing what the model can call in a real turn,
edit the model-facing path (`buildToolRegistry` / `createModelFacingTools` /
`tools/system/*`). Editing `tools.ts` alone does not register a model-facing tool.

Assembly wiring:

1. `bin/bootstrap-tool-registry.ts` → `createModelFacingTools()` + `buildToolRegistry()`
2. `tool-registry.ts` registers system groups + injects model-facing tools
3. Provider payload = request-scoped visible set; deferred tools appear after
   discovery (`system.searchTools` / `discoverToolNames`)

Unified execution path: `runtime/src/tools/execution.ts` (`runToolUse`) —
permissions, transaction guard, then `Tool.execute()`.

Web search provider selection:
[`../../runtime/src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md`](../../runtime/src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md).

Provider tool-schema normalization (strict OpenAI-compatible roots):
[`../provider-tool-compat.md`](../provider-tool-compat.md).

---

## LIVE tool catalog (by family)

Names below are the **registered** LIVE tool names from
`buildToolRegistry()` and `createModelFacingTools()`. Visibility is
request-scoped: a smaller default-visible set is advertised every turn;
deferred / hidden tools stay in the catalog and load via
`system.searchTools` (or config / discovery). Config
(`[tools]` / `toolsConfig`) can disable individual tools.

Do **not** treat the TUI pool (`tools.ts`) as authoritative for this list.

### Files (first-class)

| Name | Notes |
| --- | --- |
| `FileRead` | Canonical read |
| `Edit` | Single-file edit (read-before-write + mtime drift) |
| `MultiEdit` | Multi-hunk edit on one file |
| `Write` | Create / overwrite |
| `Glob` | Path glob |
| `Grep` | Content search (prefer over shell `rg`/`grep`) |
| `Orient` | Workspace orientation helper |
| `apply_patch` | Multi-file transactional patch; **deferred** by default (not in `visibleByDefault`) |

#### Shared reads

Read-before-write proof belongs to a runtime conversation. The parent, spawned
agents, review delegates, and compatibility turns share reads only within that
conversation and workspace root. An unrelated conversation in the same
workspace must read the file itself. Canonical tool session aliases resolve to
the active runtime session, including for persisted local read history.

Real full and offset/limit reads qualify. Synthetic partial views do not.
Shared snapshots retain the same changed-file checks as direct reads. The
shared cache holds at most 4,096 paths across the conversation's workspaces
and uses the existing session content budget. Eviction may require a sibling
to read an older file again.

`clearSessionReadCache` preserves persisted history for compaction.
`clearSessionReadState` removes that session's direct cache and local history;
shared proof remains available to the rest of the conversation after a child
finishes. Root shutdown releases and closes the shared scope, so late child
work cannot recreate it. Dropping a path removes the requesting session's
direct and persisted snapshot and the shared fallback for that path.

#### Search execution and limits

`Grep`, `Glob`, and `Orient` execute only the absolute ripgrep binary supplied by AgenC's
lockfile-pinned `@vscode/ripgrep` package, always with `--no-config` and without
following symlinks. They do not resolve `rg` through `PATH` and have no
JavaScript regex or glob-search fallback. If the packaged executable is missing
or not executable, run `agenc doctor`, confirm the AgenC version, and reinstall
that same version.

Content/context results use ripgrep's incremental JSON protocol. File summaries
use NUL-terminated paths, and count summaries use NUL-delimited paths followed
by strict decimal counts. `Glob` and `Orient` file enumeration is likewise
NUL-delimited, so a newline in one pathname cannot invent multiple results.
Scoped searches snapshot verified parent-root ignore bytes and pass private
copies to ripgrep; they do not hand a previously admitted workspace ignore
pathname back to the subprocess to reopen after a race window.
Control-byte paths are escaped for display; invalid UTF-8 paths carry an
explicit `path-encoding=bytes` marker where byte-safe display is permitted and
are rejected when descriptor validation or line-oriented orientation output
cannot represent them safely.

Portable input maxima are 65,536 UTF-8 bytes for the pattern and raw glob,
16,384 bytes per glob and raw path, 256 globs, 256 bytes for `type`, 10,000
context lines, 100,000 returned results, a 100,000 `head_limit`, and a 1,000,000
offset. A `Glob` pattern is one glob entry and therefore uses the 16,384-byte
per-glob ceiling. The complete POSIX argv is capped at 262,144 UTF-8 bytes. Windows also
applies the stricter serialized non-verbatim command-line ceiling of 30,000
UTF-16 code units, including executable, separators, quoting expansion, and the
terminal NUL; an input can therefore pass the portable byte limit and still be
rejected on Windows. `head_limit: 0` removes user pagination only, not the hard
record, decoded-output, 32 MiB rendered-output, 100,000 rendered-line/result,
context, diagnostic, or 120-second process ceilings.

`Glob` patterns are relative to `path` (or the workspace root) and mean what
ripgrep's `--glob` means there. A pattern without `/` matches file names at any
depth. A pattern with `/` must match the whole relative path: `*` and `?` stay
inside one directory and a `**` segment spans directories. ripgrep lists the
files whose names fit the pattern's last segment, newest first, so ignore rules
stay in force. Glob reads that listing, checks each full path, and stops once
it has a page of matches, so an old match behind many newer files is still
found. The listing is read up to 64 MiB, and matching work is capped; a
result cut short by either cap says it is truncated. Brace groups may nest 32
levels deep.

Three differences from ripgrep's `--glob` are deliberate. A leading `./` names
the search root, so `./src/*.ts` means `src/*.ts` (ripgrep matches nothing for
it). On Windows a backslash in a pattern is a path separator, never an escape.
A leading `!` or `#` is an ordinary character, where ripgrep reads an
exclusion or a comment.

Search children do **not** inherit the session's workspace-write or network
profile. `Grep`, `Glob`, and `Orient` (`Orient` via `runRipgrepFiles`) call
`applyReadOnlyRuntimeSandboxToSpawn` (`tools/system/apply-runtime-sandbox.ts`).
That is a narrowing transform: it never constructs a runtime identity, never
expands the session's read scope, and never carries filesystem-write or
network grants into the child. Write entries become `read`; network is
`disabled`. An `unrestricted` session profile becomes a full-disk-read
restricted profile. An `external_sandbox` profile stays unchanged because
AgenC cannot narrow a host-owned policy. The spawn uses `cwd: "."` and
`cwdBinding: "inherited_readonly"` so the helper resolves the search root
through an already-open directory descriptor instead of a live absolute
pathname.

On Linux with bubblewrap, a search with a narrow read profile can use an
authenticated directory capability when an existing grant covers that whole
directory. The launcher checks the held directory's device and inode, then
mounts it read-only at a private path. It removes intersecting public-path
grants rather than reopening the workspace name, and does not add full-disk
read access. The capability expires when its directory helper closes.

This narrow path currently refuses read-deny or glob policy entries,
retained aliased read roots, and platform or launcher mounts overlapping the
bound directory. Exact-file capabilities do not authorize a whole-directory
mount. These unsupported shapes fail before the search payload runs; they
are not retried with a weaker policy. Narrow descriptor-bound searches also
require bubblewrap with `--ro-bind-fd`; the existing full-disk-read search
path retains its Landlock fallback support. Retained mounts are checked for
overlap using the same verified path snapshot used to plan mounts. Ordinary
executable and platform dependency roots must remain trusted and outside
workload write authority; those host mounts are not all descriptor-pinned.
This change does not protect them from arbitrary external same-user mutation.

For full-disk-read profiles on Landlock-fallback hosts, search still works while shell and
workspace-write stdio MCP fail. The broker skips workspace-write Landlock
pre-flight for `inherited_readonly` (that check would refuse the session
profile, not the narrowed child). The planner then admits inherited-readonly
cwd only when the **effective** profile has no writable roots. See
[OS sandbox](#os-sandbox).

### Filesystem compatibility (`tools/system/filesystem.ts`)

Legacy `system.*` utilities (not the primary edit surface):

| Name |
| --- |
| `system.listDir` |
| `system.stat` |
| `system.mkdir` |
| `system.delete` |
| `system.move` |

`system.move` refuses a destination that already exists unless `overwrite`
is `true`. That holds for a file and for an empty directory. A directory
that is not empty is never replaced, and neither is a directory by a file
or a file by a directory.

### Shell / process

| Name | Notes |
| --- | --- |
| `exec_command` | **Canonical** shell (unified-exec) |
| `write_stdin` | Write to a running unified-exec process |
| `kill_process` | Stop managed sessions by `session_id`, `session_ids`, or `all: true` (this conversation's own live sessions). Every result lists the caller's remaining live sessions. |
| `list_processes` | Read-only inventory of the sessions this conversation started (`status: live` by default, `all` to include exited-but-uncollected ones). Never another conversation's work; never a process-table scan. |
| `system.bash` | Direct/shell fallback — **deferred** by default; prefer `exec_command` |
| `PowerShell` | Registered only when `pwsh`/`powershell` is on `PATH` **and** a unified-exec manager is available; **deferred** |

Background processes and services. `exec_command` stops every process a
command leaves behind when the command returns (a background job, `nohup`,
`setsid`, a daemon that forks) and says so in the result, on a line after the
footer: `[note: this command left processes running ... detach: true]`. The
first such note of a session also says that nothing is left to stop and how to
check a server: wait for its port or log line in a bounded loop instead of a
fixed sleep, then make the requests and `kill $!` in the same command. Later
notes in that session are one line. A command that waited a fixed time for a
program it started without leaving it running (`server & sleep 1; curl ...;
kill $pid`, `timeout 2 node server.js`) gets the same server guidance once per
session. If such a check is still running when it yields, the note gives the
guidance without saying that nothing needs a later kill: its `session_id`
needs `kill_process` or a poll. In Light sessions on abliteration.ai's
`abliterated-model-large-v2`, the `exec_command` description gives this
guidance on every request, with a warning never to run `wait` on a server, so
the notes leave it out. A process kept alive with `yield_time_ms` has a
`session_id`, lives for the session, and is stopped by `closeAll` when the
session ends; a Light session loads `write_stdin` and `kill_process` when a
command yields one. `detach: true`
starts a service AgenC never stops: its own session, stdout and stderr in a
log file under the session temp root, an early-exit wait of `yield_time_ms`
(default 2 s) so a daemon that rejects its config still reports the error,
then `running=true pid=<pid> detached=true log=<path>` in the footer. It runs
only outside the sandbox: either the session already uses `danger-full-access`,
or the user approves this launch with `sandbox_permissions: "require_escalated"`.
The approval shows why the command needs to leave the sandbox. Ordinary command
approval does not grant that extra permission. There is no need to disable the
sandbox for the entire session. Inside the sandbox, use a foreground command
with `yield_time_ms`. It cannot be combined with `tty`, and
`kill_process` does not know detached processes; stop one with `kill <pid>`.
A detached service is not a managed session handle: it does not appear in
`list_processes`, and `kill_process all: true` does not reach it.

Long jobs. A command that is a flat list of simple commands (no subshell,
brace group, `case`, `if`, loop, function, or command or process substitution
anywhere; a backgrounded pipeline is fine) is refused before anything runs,
and the refusal names `background: true`, when its last command doing real
work is a background job followed by nothing but `echo`, `printf`, `true`,
`:`, `sleep` or `disown`: written as `nohup cmd &`, `setsid cmd &`,
`cmd & disown` or a trailing `cmd &`, that job would only be stopped by the
cleanup above a moment after it starts. Everything else runs as before: a job
followed by real work (`server & sleep 1; curl ...`, a test run, a `wait`)
serves it, and nested forms are not judged even when their job trails; the
cleanup stops what is left and the result says so. Commands with redirections after the job are treated as potentially useful work, including
redirected builtins that feed a FIFO or socket. Only POSIX shells are
scanned; quoted text, comments, here-document bodies and here-strings are
skipped, and a command the scan cannot parse runs as before.
`background: true` starts the command as a tracked session: the call returns
after about a second with its `session_id`, `write_stdin` polls it,
`kill_process` stops it, and session end stops it. It works inside the
sandbox and cannot be combined with `detach`. Linux sandbox commands have
private network namespaces: a server started with `background: true` is not
reachable over loopback from later commands, even in the same conversation.
For server checks, start the server with `&`, poll readiness in a bounded loop,
run its clients, then stop it in the same command. Background sessions remain
useful for builds and other long jobs whose results are files or output.
Every live session of a
conversation counts toward a ceiling of 8, ordinary yields included, and the
ceiling acts at two points only: a `background: true` start is refused before
it spawns, and a command that reaches its `timeoutMs` is stopped as before.
An ordinary yield is never refused or stopped by it; as before, the manager's
cap of 64 live processes bounds those. When a command reaches its `timeoutMs`
it is not stopped:
the call (or a `write_stdin` poll in progress) returns with its `session_id`
and the note `[note: timeoutMs=N passed and the command is still running ...]`,
and it stays a tracked session. Only an interrupt, a run deadline,
`kill_process`, session end, or the 8-session limit stop it (at the limit the
timeout stops it as before and the result says why). config.toml
`exec_hard_timeout = true`, or `AGENC_EXEC_HARD_TIMEOUT=1` in the session
environment, restores the hard timeout for exec_command (off by default; the
schema then calls timeoutMs a hard timeout). Other callers of the manager
(Monitor, PowerShell) keep the hard timeout. A background session that ends on
its own while nothing shows it adds one line to the next `exec_command`,
`write_stdin`, `kill_process` or `list_processes` result of its conversation:
`[session N ended after 6m21s: exit 1 (...). write_stdin session_id=N returns
its remaining output.]`, with the signal, and on Linux a likely out-of-memory
kill when the cgroup `oom_kill` counter rose while it ran. When the turn ended,
or the model kept to other tools, before any such result, the next turn of the
conversation starts with the same lines as a runtime-only reminder; an idle
session is never woken for it. A session the model or the user stopped gets no
such line. A poll of a session
that has printed nothing for a minute adds one line with its processes' state
and CPU time, the CPU used since the previous check and the members that
exited since then (Linux `/proc`, macOS `ps`; nothing on Windows). The line
names the command's own processes only: AgenC's process broker, bubblewrap
and session sandbox executor around the command are left out. In Light
sessions a wait does not end at its yield while the command is clearly still
working: when an `exec_command` yield passes (the default 30 s or a longer
explicit `yield_time_ms`; not `background: true`, `tty` or `detach`), or the
yield of an empty `write_stdin` poll passes (no yield or one of at least 30 s,
of a session not started with `background: true`), and the command's own processes
used at least a quarter of a CPU core since the previous check, the call keeps
waiting, checking every 5 s, until the command exits, stops using CPU (a
server waiting for requests, a `sleep`, a stalled script), its `timeoutMs`
passes, or 240 s have passed since the call started. The result is then the
command's exit with all its output instead of a `session_id` the model would
poll with another model call. A prompt queued for the conversation, which the
turn gives the model after the tool phase, ends the wait at once, with the
command still running as a session, and so does the start of the deadline
reserve of a run started with `--deadline`. An interrupt stops the wait as it
stops a yield.
Platforms without a process reader (Windows) keep the yield. A check that
finds no process of the command left (its root gone, or in the persistent
sandbox and the reusable command server only their executor) waits up to a
second for its exit, so the result is the exit rather than a session that has
ended. With
`AGENC_DIAGNOSTICS_FILE` set, every wait that went past its yield writes one
`exec_busy_wait` line: how it ended, how long it held the call, and the CPU
share measured at each check.
`AGENC_EXEC_WAIT_WHILE_BUSY=0` in the session environment turns this off;
Standard sessions never wait past the yield. On Linux
the environment note of the system prompt adds one line with the cgroup CPU
quota and memory limit (cgroup v2 `cpu.max` and `memory.max` on the process's
cgroup path, or the v1 controllers) when one is stricter than what `nproc` and
`free` report; macOS and Windows get no line.

Linux shell commands normally reuse a sandbox within their owning session.
Each command has separate process state, cwd, environment, and output pipes;
its remaining descendants are stopped before the next command starts. Stop,
session shutdown, policy changes, and changes to mounted objects retire the
sandbox. A failed command is never replayed automatically. If the reusable
sandbox cannot start, the command uses the existing per-command launcher.
TTY, proxy-mediated networking, device bindings, and unsupported mount layouts
continue to use that launcher. A failed session-sandbox startup is logged once
and keeps that session on the per-command launcher without repeated retries.
Set `sandbox.persistent_session = false` to use
it for every command.

Two tool defaults change for sandboxed commands that cannot write their usual
cache directories. Go's build cache moves to the session temp root when
`GOCACHE` (or its default) is not writable. npm's update check is turned off
(`npm_config_update_notifier=false`) when npm cannot record it in its cache
directory, because otherwise every `npm` and `npx` run would repeat it. An
explicit `GOCACHE` or update-notifier setting in the environment is kept.

#### Recovering background work

With bubblewrap, Linux sandbox commands have a private PID namespace. `ps`, `pgrep`, and `pidof`
inside it cannot see a server launched outside it, even if its saved PID is
still alive. The managed inventory also does not survive a daemon restart and
excludes detached services. Before starting another server after reconnecting,
check its known URL using the same sandbox permissions used for its launch.
A refused sandbox loopback connection or an empty process list does not prove
the host server stopped. A check outside the sandbox can require its own
approval. Empty `write_stdin` polls read an already-approved process's output
without a new escalation; sending input still requires the launch's compatible
sandbox profile and normal input approval. Ownership and lifetime checks apply
to both.

Recovery from hung or leftover work goes through the identities the manager
already owns, not through the process table. Every yielded `exec_command`
returns a `session_id` stamped with the owning conversation; `list_processes`
enumerates that conversation's sessions and their state (`running`,
`stopping`, `completed`, `failed`, `killed`); `kill_process` stops them by
`session_id`, by `session_ids`, or with `all: true`, and every `kill_process`
result carries `owned_live_sessions` so a `terminated: false` (the session had
already exited — a benign race, not an error) points straight at the work
that remains. The rules the manager enforces, shared by the single-id and
bulk paths:

- Owned-only: a conversation sees and bulk-stops only sessions it started.
  Another conversation's session is refused with `owner_denied`; a batch of
  `session_ids` is ownership-checked in full before any signal is sent, so a
  refused batch has no effect.
- Stale ids are harmless: an unknown or already-exited id reports
  `terminated: false`; no signal is sent anywhere.
- No command-line matching: nothing in this path reads `/proc`, `ps`, or a
  command string to find a process. This matters because a filename or task
  predicate applied to the process table also selects AgenC's own CLI (which
  once carried the prompt in its argv) and its process brokers (which once
  carried the shell payload in theirs). A Terminal-Bench run ended exactly
  that way: the model's cleanup SIGKILLed the CLI and two brokers along with
  its work ([#2477](https://github.com/tetsuo-ai/agenc-core/issues/2477)).
  [#2494](https://github.com/tetsuo-ai/agenc-core/pull/2494) removed those
  argv collisions (prompt over stdin, broker bootstrap over a private FD);
  the managed path above removes the reason to scan at all.

**What this does not guarantee.** Argv hygiene and managed cancellation are
reliability mitigations. They are not an OS-enforced boundary. Under
`danger-full-access` (and any mode where the agent's shell runs as the same
UID as, or as root over, the AgenC process), arbitrary shell or Python the
model runs can still `kill -9` the CLI, the daemon, or a process broker;
`PR_SET_CHILD_SUBREAPER`, cgroups, `setsid`, `PR_SET_PDEATHSIG`, a PID
denylist, command-string filters, and prompt instructions do not change who
is permitted to signal whom. Preventing that requires OS-enforced separation
of the controller from the workload (distinct users or namespaces with an
explicit permission model), which AgenC does not currently provide; see
[design/fail-closed-sandbox-execution.md](../design/fail-closed-sandbox-execution.md)
for what the sandbox does isolate. When a broker is killed before it
publishes cleanup proof, the run keeps its fail-closed diagnostic (`Linux
process containment broker exited without cleanup proof` / `could not verify
descendant process cleanup`) and closes execution authority; that error is
deliberately never suppressed or reported as a successful cleanup.

**Paused shell commands.** When a command is stopped, its settlement waits
500 ms after SIGTERM and then up to 10 s after SIGKILL for every process of
its tree to exit. A process blocked in uninterruptible disk I/O (an external
hard disk waking up, a slow read over USB) accepts SIGKILL but exits only when
that I/O returns, so it can need the full wait. If a process is still alive
after it, cleanup is unproven and the session's shell tools (`exec_command`,
`write_stdin`, `Monitor`, `kill_process`, `list_processes`) are refused with
`exec_unavailable`. The first refused call ends the turn with the bounded stop
`exec_unavailable`; its message names the command, its session id and the
pid still running, and says what to do. A call from a code-mode script ends
the turn the same way, even when the script catches the error or runs on
after `exec` yielded. That stop also outranks the task budget, the iteration
limit, and a model call that fails or runs out of output recovery: a refusal
that lands while the answer that reaches the task allocation is sampled, while
such a call runs, or while a subagent's step-limit summary is written (when
code mode can run nested tools) ends the turn with `exec_unavailable` instead
of `task_budget`, `max_turns` or the error, after any summary already written.
A user stop or an expired run deadline still comes first. A Stop hook that asks
for more work does not override
that stop. Before the next shell command AgenC
runs the same cleanup proof again; once every recorded process is gone,
commands run again and the transcript says so. It never resumes while a
recorded process may still be alive. A failure no later proof can clear (a
sandbox teardown, a lost process-table snapshot, Windows) keeps shell tools
disabled for the rest of the session; start a new session then.

### Search / discovery / code intel

| Name | Notes |
| --- | --- |
| `system.searchTools` | Discover deferred tools into the visible catalog |
| `system.repoInventory` | Deferred code-intel |
| `system.gitStatus` | Deferred |
| `system.gitDiff` | Deferred |
| `system.gitShow` | Deferred |
| `system.gitBranchInfo` | Deferred |
| `system.gitChangeSummary` | Deferred |
| `system.gitWorktreeList` | Deferred |
| `system.gitWorktreeCreate` | Deferred |
| `system.gitWorktreeRemove` | Deferred |
| `system.gitWorktreeStatus` | Deferred |
| `system.symbolSearch` | Deferred |
| `system.symbolDefinition` | Deferred |
| `system.symbolReferences` | Deferred |
| `LSP` | Language-server diagnostics / definition / references / symbols |
| `WebSearch` | Web search (provider-native Grok path when available; in a DeepSeek session DeepSeek's Search API, see [deepseek-direct.md](../providers/deepseek-direct.md#web-search); in an Ollama Cloud, OpenRouter, Venice or abliteration.ai session that provider's own search; else configured endpoint / DuckDuckGo) |
| `XSearch` | Live X/Twitter search through an independent direct-xAI backend. Any tool-capable reasoning provider may invoke it when xAI credentials exist and `[providers.grok] x_search = true` |
| `web_fetch` | Fetch URL → text/markdown (in a DeepSeek or direct Ollama Cloud session that never asks and has no `web_fetch` rule in effect, the provider's own fetch gets public pages after the same checks on the starting URL; both follow redirects on their servers, see [deepseek-direct.md](../providers/deepseek-direct.md#web-fetch) and [providers.md](providers.md#ollama-cloud); else a direct fetch that checks each redirect) |

When a sub-agent calls `WebSearch`, `XSearch`, `web_fetch` or a media tool
(`ImagineImage`, `ImagineVideo`, `ImagineSpeech`, `ImagineEdit`), the tool
works from the sub-agent's own session, and one session's authority covers
the whole call: endpoint, credential, auth mode (API key or sign-in),
credential home and connection settings resolve together.

- A tool on the session's own provider route (Grok's native search,
  `web_fetch`'s `prompt` extraction, `XSearch` in a Grok session, the
  session's own media route) uses the key or sign-in, base URL and auth
  selection that session's model calls use. An explicit API-key selection
  stays on its key even while a sign-in is stored. A ChatGPT sign-in does not
  authorize OpenAI's image or video APIs, so an OpenAI session on one uses
  `OPENAI_API_KEY` with `OPENAI_BASE_URL` (or OpenAI's URL) instead.
- A separate backend (`XSearch` or xAI media from another provider's
  session, a canonical media key, a configured search endpoint or search
  provider key) resolves from that session's own environment and credential
  home, honoring its `GROK_AUTH_MODE`, with each key and its URL taken as one
  pair.
- Requests a tool sends itself, or through a provider instance it builds or
  rebuilds for the call, use the calling session's transport, including that
  provider's sign-in refresh and discovery. Requests a tool makes through the
  session's own provider instance (`web_fetch` prompt extraction, token
  counting) use exactly the connection that session's model calls use.
  Native token-count caches and in-flight counts stay within one provider
  instance. A child with its own provider, a different transport, or a
  replacement provider after key rotation gets a fresh count.
  The transport is the session's own proxy (`HTTPS_PROXY`, `NO_PROXY`), client
  certificate and key (`AGENC_CLIENT_CERT`, `AGENC_CLIENT_KEY`) and CA trust,
  from the same environment its endpoint and key come from; it carries the
  tool's fetches, searches, media requests and their downloads, model lists,
  and the requests of a provider rebuilt for native search or `XSearch`.

A session gets its provider environment and credential home when it is
created: the root session from its client's environment and AgenC home, and
each sub-agent (one `spawn_agent` starts, a task worker, an in-process
teammate, a review delegate) its own copy of its parent's current ones. They
seed the session's own provider state, the state its model calls use, and
its tools read that state when they run: a key added or rotated in the
session applies to its next tool call, and after creation a change in one
session never reaches another. A sub-agent without its own provider state
fails the call with an error rather than using its parent's.
The session's permission mode and rules govern a provider fetch,
and the model calls a tool makes are admitted on its own budget and run. A
parent's key, sign-in, endpoint, connection settings or model is never used
for a sub-agent's call, and a call with no usable credential fails with an
error.

There is **no** separate LIVE tool named `web_search`; that string is only a
provider-native server-side tool id used internally by the Grok web-search
path. Model-facing search is `WebSearch` (plus backend-gated `XSearch` when
enabled). The reasoning provider does not have to be Grok; `XSearch` performs
its server-side native search through a separately authenticated Grok backend.

### Planning / workflow

| Name | Notes |
| --- | --- |
| `TodoWrite` | Checklist / todo list |
| `EnterPlanMode` | Enter plan permission posture |
| `ExitPlanMode` | Exit plan mode (approval path) |
| `VerifyPlanExecution` | Compare plan vs progress summary |
| `WorkflowTool` | Bounded event-driven agent DAG runner; **deferred**. See [workflows.md](workflows.md) |
| `CronCreate` / `CronDelete` / `CronList` | Local scheduled prompts (`.agenc/scheduled_tasks.json`); **deferred**. Delivery-routed `webhook` URLs are public-egress only and address-pinned at fire time; see [autonomy.md](autonomy.md#cron-delivery-runtimesrcgatewaycron-deliveryts) |

### Interaction / user input

| Name | Notes |
| --- | --- |
| `AskUserQuestion` | Multi-choice questions (TUI picker); **visible by default** in interactive sessions. Hidden in one-shot print mode (`agenc -p`, headless `-c`/`--resume`), where no human could answer. `requiresUserInteraction()` is true, so bypass/allowlist/hooks cannot skip the picker. Malformed or unanswered calls are confirmed no-effect. |
| `request_user_input` | Elicitation / free-form user input |
| `request_ledger_transfer` | Built-in typed Android/Ledger SOL transfer handoff; exact active root-turn `@ledger` authorization only |
| `ledger_wallet_cli_status` | Read-only Ledger Wallet CLI / device status |
| `install_ledger_wallet_cli` | Prompted install of the official wallet CLI under `AGENC_HOME` |
| `SendUserMessage` | Short progress message to the user |
| `Sleep` | Sleep / yield; **deferred** by default |
| `Monitor` | Canonical unified-exec background process monitor; **deferred** by default |

### Worktree

| Name | Notes |
| --- | --- |
| `EnterWorktree` | **Deferred** by default |
| `ExitWorktree` | **Deferred** by default |

### Media (backend-gated, provider-independent)

| Name | Notes |
| --- | --- |
| `ImagineImage` | Image generation via Meta Muse Image, QwenCloud, Z.AI GLM-Image, or direct xAI Imagine with isolated backend credentials; callable by any tool-capable reasoning provider; Z.AI Coding Plan keys are excluded |
| `ImagineVideo` | Video generation via an independently authenticated direct-xAI Imagine backend; callable by any tool-capable reasoning provider |

Registration follows execution-backend capability, not the provider doing the
reasoning. `ImagineImage` is included when a usable Meta, QwenCloud, Z.AI Pay-As-You-Go, or
xAI image credential is available; `ImagineVideo` is included when xAI credentials are available.
Provider session keys never cross backend trust boundaries. Operator guide:
[imagine.md](../imagine.md).

### Browser

| Name | Notes |
| --- | --- |
| `Browser` | Deferred. Drives an isolated Chromium (CDP over `--remote-debugging-pipe`) with a single `action` param: `navigate`, `snapshot`, `click`, `type`, `press_key`, `scroll`, `screenshot`, `get_text`, `new_tab`, `tabs`, `select_tab`, `close_tab`. Elements are addressed by stable `[ref=eN]` accessibility refs, never CSS selectors. |

All browser egress is forced through an in-process loopback proxy that resolves
each host once and connects to that exact IP (no DNS-rebinding window); private,
loopback, and cloud-metadata addresses are blocked by default (`[browser]
allow_private_network` opts in for local-dev targets; metadata stays blocked
regardless, in every address representation). Non-proxied WebRTC UDP is disabled
so it cannot open a side channel around the proxy. By default, root sessions
use `<agenc_home>/browser/profiles/<key>`, where the key is a digest of the
realpathed project trust root. Sessions in one project share logins; different
projects are isolated. Child sessions use temporary profiles. A configured
`profile_dir` is shared across projects. The old `<agenc_home>/browser/profile`
is left unused. The browser never uses the user's real profile and launches
lazily on first use. While one session's browser holds a persistent profile,
another session targeting that profile gets a private temporary profile that
is removed when it closes. `snapshot` / `screenshot` / `get_text` / `tabs` are
read-only and auto-approved; `navigate` and acting actions prompt in default
mode (`navigate` can be granted a persistent per-domain allow rule). Config:
`[browser]` (`executable_path`, `headless`, `allow_private_network`,
`profile_dir`, `no_sandbox`, `navigation_timeout_ms`) + `AGENC_BROWSER_*` env.
Operator guide (SSRF, env, profile): [`../browser.md`](../browser.md).
See the bundled `browser-automation` skill for the snapshot→act→re-snapshot
workflow.

### Notebook

| Name |
| --- |
| `NotebookRead` |
| `NotebookEdit` |

### Skill

| Name | Notes |
| --- | --- |
| `Skill` | Invoke a skill by name (`skill` + optional `args`) |

### Task board / background tasks

| Name | Notes |
| --- | --- |
| `TaskCreate` | Durable project task board; **deferred**. `description` is optional and defaults to `subject` |
| `TaskGet` | Durable project task board; **deferred** |
| `TaskUpdate` | Durable project task board; **deferred** |
| `TaskList` | Durable project task board; **deferred** |
| `TaskOutput` | In-process background-task output; **deferred** |
| `TaskStop` | Stop in-process background task; **deferred** |

`TodoWrite` is the session checklist and is visible. LIVE Task* tools are always
registered but deferred. TUI pool board tools also need `AGENC_ENABLE_TASKS`
or an interactive session; that gate is **not** the LIVE catalog.

### Multi-agent v2 + jobs

Canonical v2 surface (`runtime/src/agents/v2/`). Details:
[`agents.md`](agents.md).

| Name | Notes |
| --- | --- |
| `spawn_agent` | Spawn worker |
| `wait_agent` | Wait for worker result |
| `close_agent` | Tear down worker |
| `assign_task` | New task (triggers turn) |
| `send_message` | Follow-up (no turn trigger) |
| `list_agents` | Inspect agent tree |
| `spawn_agents_on_csv` | Batch CSV agent jobs (deferred) |
| `report_agent_job_result` | Record CSV job item result (visible: row subagents call it) |
| `inspect_csv_agent_job` | Read a bounded summary and keyset-paginated item page (deferred) |
| `read_csv_agent_job_result` | Read one bounded base64 result chunk (deferred) |
| `list_csv_job_reviews` | Bounded page of unknown-outcome CSV reviews (deferred) |
| `show_csv_job_review` | One bounded review record (deferred) |
| `resolve_csv_job_review` | Approval-gated operator resolution with canonical evidence (deferred) |

The CSV job family is deferred (`metadata.deferred`) because a coding turn
almost never touches it and its six schemas cost about 4 KB of every request.
`system.searchTools` lists and loads them (`select:spawn_agents_on_csv`), and
the loaded `spawn_agents_on_csv` description names its companion tools.
`report_agent_job_result` stays visible because the row subagents a job spawns
must call it without a discovery step.

The `spawn_agent` description states only what its schema needs. The
delegation rules (foreground vs background, parallel launches, how to brief an
agent, never predicting a result) live in the static `# Subagents` system
prompt section (`getAgentToolSection` in `runtime/src/prompts/system-prompt.ts`),
which is emitted only when `spawn_agent` is in the catalog and rides the cached
prefix once instead of the tool catalog of every request.

### MCP helpers (built-in) + bridge

| Name | Notes |
| --- | --- |
| `ListMcpResourcesTool` | List MCP resources (deferred) |
| `ReadMcpResourceTool` | Read MCP resource (deferred) |
| `mcp.<server>.<tool>` | Live tools from configured MCP servers (usually deferred until discovery) |

### Structured output / code-mode

| Name | Notes |
| --- | --- |
| `StructuredOutput` | Schema-bound when session has `outputSchema`; otherwise deferred passthrough |
| `exec` | Code-mode JS exec. Registered only when `AGENC_CODE_MODE` is `1`/`true`/`on` **and** `quickjs-emscripten` loads (from the runtime install, whatever the daemon's working directory). Then advertised. Not deferred-discoverable when off. REPL is gone. A script's nested tool calls run in the session and turn that started it, never in another session's turn (a parent and its sub-agents share the code-mode runtime), and are refused once that turn has ended; one still running then is cancelled, and a result it returns anyway is dropped (nothing shown, the script gets the refusal). Sub-agent scripts can call their permitted read-only, idempotent tools with object arguments, through the child's own permissions, sandbox restrictions and budget admission. Nested calls requiring approval or side effects remain refused. |
| `wait` | Code-mode wait (same enablement as `exec`) |

### Default-visible vs deferred (high level)

Exact visibility is request-scoped and config-dependent. As coded in
`buildToolRegistry` defaults:

- **Typically advertised early:** `exec_command`, `write_stdin`, `kill_process`,
  `list_processes`, `FileRead`, `Edit`, `MultiEdit`, `Write`, `Glob`, `Grep`, `Orient`,
  `AskUserQuestion`, `TodoWrite`, `EnterPlanMode`, `ExitPlanMode`,
  `system.searchTools`, plus non-deferred model-facing tools (web, multi-agent
  v2, Skill, `report_agent_job_result`, Imagine when registered). Task* /
  Cron* / `WorkflowTool` are **deferred**.
- **Deferred / discoverable examples:** `system.bash`, git/symbol `system.*`
  intel tools, the CSV job family (`spawn_agents_on_csv` and its five
  inspection/review tools), MCP tools when `deferMcpTools` is on, MCP resource
  helpers, passthrough `StructuredOutput`, and other tools marked
  `metadata.deferred`.

Coordinator mode further **allowlists** orchestration tools only — see
[`agents.md`](agents.md).

---

## Local TUI and worker pool (`tools.ts`)

`runtime/src/tools.ts` exports the local tool pool used by permission presets,
AgentTool workers, and REPL primitives. `buildToolRegistry` remains the sole
authority for the model-facing catalog.

Notable differences (non-exhaustive):

| Topic | LIVE | TUI pool |
| --- | --- | --- |
| Shell | `exec_command` (+ deferred `system.bash`) | `CanonicalBashTool` (bash-shaped) |
| Files | `FileRead` / `Edit` / `Write` / `MultiEdit` / `apply_patch` | Canonical read/edit/write/notebook set |
| Multi-agent | `spawn_agent` family | Not assembled here (Team\* gated) |
| Discovery | `system.searchTools` + deferred system intel | Not provided by this pool |
| Code-mode | `exec` / `wait` when enabled | Not in pool |
| Authority | Model-facing catalog | Local TUI and worker consumers |

When docs or code comments say “registered tools”, assume LIVE unless they
explicitly cite `tools.ts`.

---

## Permission modes

Source of truth: `runtime/src/permissions/types.ts` (and
`runtime/src/types/permissions.ts`).

**Ordinary user-addressable modes** (`--permission-mode`, settings, slash
`/permissions`):

| Mode | Intent |
| --- | --- |
| `default` | Ask on sensitive / unmatched actions |
| `acceptEdits` | Auto-approve common edit-class actions; still gate higher risk |
| `plan` | Planning posture (plan banner in TUI); constrained execution |
| `dontAsk` | Deny rather than prompt when an ask would be required |
| `auto` | Classifier-assisted auto decisions |

`/permissions add` and `/permissions remove` update the daemon's live rule set
before reporting success. An edit before the first message creates a session
without starting a model turn. Use `--persist user` to retain a rule in
`config.toml` for new sessions; `/permissions export` displays the current
rules. Persisted add/remove operations also refresh the live rule sources before
reporting success, without selecting a different model or effort. A matching
deny wins over allow rules in every mode, including bypass. A whole-tool ask
rule (for example `ImagineEdit`), and a PreToolUse hook that answers ask, still
ask about every call in a mode that asks, but the tool's own check runs first on
every path: a deny it reaches, such as a `FileRead` deny on the image the tool
would send, is returned as a deny, and a safety check (a protected path) keeps
its reason, so its card offers that one call only whether the ask came from the
rule, the hook, or both. Because the tool's own check (which includes the
permission mode) runs first, a hook that answers ask is refused in a mode that
never asks: in `dontAsk` a hook ask ends as a deny rather than a card (default
and `acceptEdits` still ask). In `auto` mode the safety classifier runs before a
hook's card, so a classifier deny refuses the call before any card appears.
Shell deny and ask rules with command content are checked before any approval
prompt, including exact commands, wildcard/prefix patterns, compound commands
and shell wrappers. Transparent launchers such as `env`, `command`, `nice`,
`nohup`, `timeout` and `sudo` are checked against the command they launch.
An approval cannot override a matching deny. With command-specific shell
restrictions, opaque syntax, unknown launcher options, script files and dynamic
`xargs` input fail closed; use a literal, inspectable command instead.
Commands exceeding the bounded rule-check limit are also refused. This
restriction parsing never grants a command. Saved rules remain visible after restart and resume;
live mode changes preserve the rule projection.
Legacy `Bash` deny and ask rules restrict the canonical shell tool family
(`exec_command`, `system.bash`, and process continuation tools). Legacy `Bash`
allow rules remain invalid; use canonical tool names for grants.

`bypassPermissions` is restricted. For file paths it skips ordinary workspace
boundary prompts; explicit deny rules still deny, and content-specific ask
rules, protected writes and malformed or ambiguous path safety checks still
require a person. With no approval resolver those requests are refused.
It does not disable the OS sandbox and it does not skip tools
that set `requiresUserInteraction()` — see
[Interactive tool prompts](#interactive-tool-prompts). `/permissions mode
bypassPermissions` refuses the transition until the operator runs
`/permissions accept-bypass`. That confirmation is stored in permission-owned
runtime state for the exact canonical workspace path and directory identity.
It does not authorize another path or a replacement directory at the same
path. Managed policy can disable bypass mode entirely.

A live daemon client can carry the same consent on
`session.setPermissionMode` as `bypassAuthority: "operator_tool_approval"`
(the only accepted value). The field is still checked against the exact
canonical cwd; it is not a remote or cross-workspace waiver. Without it,
the RPC is refused with "requires explicit consent for this exact cwd"
unless stored accept-bypass consent already matches.

`--permission-mode bypassPermissions` is an explicit startup opt-in for the
current session and workspace; it does not write durable consent.
`--bypass-approvals` is the same opt-in as a dedicated flag: approval prompts
off, the configured OS sandbox kept (Seatbelt on macOS, bubblewrap or Landlock
on Linux). It is the right default for unattended runs. When the host cannot
sandbox at all (`probeSandboxExecutionStatus` reports `unavailable`, for
example Windows or a Linux box without user namespaces and Landlock) the run
would otherwise fail closed on its first tool call, so the flag degrades that
session to `danger-full-access` and prints one stderr line naming the reason
(`runtime/src/bin/bypass-approvals.ts`). The
`--dangerously-bypass-approvals-and-sandbox` flag is the separate combined
escape hatch for bypassed prompts and `danger-full-access` on every host.
Passing `--bypass-approvals` together with a different `--permission-mode` is
an error.

The SDK mirrors the split: `createSession({ bypassApprovals: true })` sends
`permissionMode: "bypassPermissions"` and leaves the sandbox on, while
`dangerouslyBypassApprovalsAndSandbox: true` remains the no-sandbox option.

When the OS sandbox refuses a command (a server's bind, a lookup with the
network off, or git writing protected `.git` metadata such as `config`,
`worktrees` or `modules`), `exec_command` and `write_stdin` add one `[sandbox]`
line worded for how the session answers a retry with
`sandbox_permissions: "require_escalated"`: `bypassPermissions` in a
workspace-write sandbox runs it without a card; a mode with approvals asks the
user on a card (the git line asks for no `prefix_rule`, so the approval covers
that command only); where nobody can grant it (a scheduled routine, a read-only
delegation child, a `-p` run outside bypass, the `never` policy, a worktree
child for git) the line says so and names what the user can do instead. The git
line offers the retry only for a git operation the user asked for and never
suggests writing `.git` files directly. When a line offers the retry, the next
request presents `exec_command`'s full schema, so Light and deferred standard
sessions, whose lean schema hides the escalation fields, have them
(`runtime/src/tools/system/exec-sandbox-denial.ts`).

The shell write policy permits workspace content writes in `bypassPermissions`,
`acceptEdits` and `auto`, and after approval otherwise. Default mode presents
an approval card for a shell edit rather than rejecting an edit the user can
approve. Literal shell mutation targets are tracked for file-history restore,
including newly created files; dynamic targets may not be fully tracked. The
source and destination of `system.move` and the path of `system.delete` are
tracked as well, when they are regular files or do not exist.
Read operands, globs, pipes and redirects to `/dev/null` do not count as writes.
Read-only substitutions such as `$(pwd)` run without a write approval. Embedded
literal writes are classified, including protected targets. Opaque substitutions
retain their unknown-write classification and require edit permission or an
approval; preflight leaves that decision to the permission path. The OS sandbox
continues to enforce outside-workspace boundaries in restricted modes.

Protected writes and removals remain refused, including `.git`, `.agenc`,
`.agents`, the AgenC home, shell and git config files and dangerous root
removals. Outside-workspace deletion guards and the sandbox remain unchanged.
Under `workspace-write` a native file write (Write, Edit, MultiEdit,
apply_patch) is checked where it lands: through every link on its path,
dangling links included, against each protected entry where it really is on
disk (a `.git/hooks` linked to another folder), and for a file with other
hard links, against those links too. A write that reaches a protected entry
this way gets the same refusal and run-without-sandbox question as a write
naming it. A standalone nested repository (`sub/.git`, not a `.git/modules`
submodule) is protected the same way: its execution and redirection surface is
read-only so a later host-side git descending into it through a gitlink cannot
run a planted hook, config key or alternates redirect. Narrowing applies only to
a real repository (a `.git` with `HEAD` and an `objects` directory); a `.git`
that is not a repository stays fully read-only, so a confined command cannot
leave a repository skeleton under a `.git` the workspace never initialized.
A nested repository that appears while a command runs is moved aside, not
deleted: when the command ends, its `.git` is renamed in place to
`.git.agenc-moved-<time>-<id>`, a name git does not use, so the folder is no longer
a repository and no later git command runs its hooks or config, while every file
is kept. Only if it cannot be moved is its `.git` removed instead, and if it can be
neither moved nor removed it is left in place. In every case the command fails and
its output says which happened and where. AgenC cannot tell who made such a
repository: if you made it yourself, check its hooks and config before renaming it
back to `.git`.
AgenC's own git status refresh in the footer no longer descends into submodules,
so a submodule's own state is not shown there and its hooks never run from the
refresh. A nested `.git` that is a pointer (a gitfile or a symlink), not a
directory, is a descent redirect in the same way. The file tools refuse
creating or rewriting one. On the Linux shell path, an existing gitfile pointer
that points at writable workspace data, or that does not resolve, is bound
read-only. A benign one, such as a linked worktree's or an absorbed submodule's
`.git`, which points into the protected `.git/worktrees` or `.git/modules`, stays
writable so the worktree can still be removed. A pointer that a command creates,
rewrites or replaces during its run so that it points at writable data is moved
aside like a nested repository (removed only if it cannot be moved), and the
command fails; an existing pointer left unchanged is kept. On macOS the sandbox
profile refuses, at any depth below a writable root, writes to a nested `.git`
entry itself and to its execution surface: a command cannot create a nested
`.git`, rename a directory onto one, create a gitfile or symlink pointer there,
or write a nested hook or config, while inert writes inside an existing nested
repository (refs, objects, HEAD) still work. macOS has no run-time monitor, so it
refuses these up front where Linux moves them aside after the command. The one
exception is AgenC's own `git worktree add` and `git worktree remove` for a Goal
run or an isolated agent: each is granted exactly the new worktree's own `.git`
pointer, which it must create or delete. A command never gets that grant. Each
file tool call is also bound to the files it was checked
against before any approval prompt: if a link on its path is pointed
elsewhere before it runs, the tool changes, reads or sends nothing and says
to run the call again.
Only the combined approvals-and-sandbox bypass lifts the existing guards for
undeterminable targets and outside removals. `exec_command`'s `workdir` keeps
its existing workspace/additional-directory checks.

Under that combined bypass, the shell policy also permits moving an existing
whole `.git` directory to an absent `.git` path inside the same workspace.
This lets an application directory replacement restore its repository metadata
from the backup directory. Both paths must be concrete and resolve without
symlinks, and neither may sit under another protected directory or explicit
protected root. Existing destinations, worktree pointer files, deletion of
`.git`, and direct writes to its contents remain protected. Approval bypass
with an active sandbox does not enable this exception.

Calls in a model tool batch settle independently. A failed shell call does not
cancel other calls; the model receives every result before deciding what to do
next. Compact TUI errors appear once on the failed tool row, with protocol
JSON decoded to a readable reason. Expanded transcript mode retains details.

A refusal names only the editing tools the session has, read from the
session's own tool registry, and prefers the ones in the model's tool list:
a GPT-family Light session (OpenAI, or a GPT model through OpenRouter or
Venice), which lists apply_patch, is pointed at apply_patch.
When the session's editing tools are not listed yet, the refusal names them
and says that `system.searchTools` with `select:` loads them. A session with
none of Edit, Write, MultiEdit or apply_patch (the read-only `verification`,
`Plan` and `scanner` subagents) is told it cannot change those workspace
files, to keep scratch files under a generated directory such as `tmp/`, and
to write each target as a literal path. The refusal never sends the model to
a tool the session does not have.

The file tools (`FileRead`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`)
confine themselves to the workspace root plus the roots the permission layer
signs onto their input. When the layer allows a path outside the cwd on its
own, through `--add-dir`, an allow rule, or `bypassPermissions`, it hands the
tool that path's directory the same way it does after an approval; before,
such an allow ended in the tool's own `Path is outside allowed directories`
(the half-bypass seen with Edit on `/etc/nginx/nginx.conf`). Under the full
bypass the evaluator does not run at all, so the dispatcher does the same at
dispatch time (`filesystemRootsForDispatch`): a `file_path` inside a directory
the user added, or any `file_path` when the mode is `bypassPermissions` and
the sandbox is `danger_full_access`, carries its signed directory; `Glob` and
`Grep` get the search directory itself (`path`, or the directory an absolute
Glob pattern starts with) under the same conditions. Subagent tool calls
do not pass through the dispatcher, so the child tool path applies the same
rule from the parent-owned permission context the child shares; before, a
subagent under the full bypass with `--add-dir /` was refused on every path
outside its workspace. The safety
gates (`.git`, `.agenc`, `.agents`, dangerous removals) are not widened.

A file path is checked against the path rules in a fixed order: a matching
`deny` rule first, then the protected-path safety gates on writes, then a
matching `ask` rule, and only then the working-directory auto-allows (any read
inside the workspace; a write inside it under `acceptEdits`) and a matching
`allow` rule. A content-specific `ask` such as `FileRead(./.env)` or
`Write(migrations/**)` therefore prompts even for a path the mode would
otherwise approve on its own, and `bypassPermissions` does not turn that
prompt into an allow; it lifts only the working-directory prompt. This holds
for rules from every source, so a managed `permissions.ask` entry still
prompts when user settings allow the same path.

`auto` also preserves content-specific asks before its safe-tool allowlist,
acceptEdits simulation and classifier. An explicit path ask therefore requires
confirmation in every mode. Protected file writes (including IDE control
directories and shell startup files) cannot be approved by the classifier.

Retired `.agenc/commands` and `.agents/commands` files, and structural
`.agenc/worktrees` paths, are ordinary editable paths. These exceptions do not
exempt protected descendants or symlink targets; live skill directories still
require approval.

Relative path rules are anchored at their source: project and local settings
use the project root; user settings use the active AgenC home (`AGENC_HOME`,
or the platform default); flag and managed settings use the directory holding
their configuration file; CLI, command and session rules use the current
workspace. A leading `./` is normalized. Identical relative text in different
sources keeps each source's root. Exact paths, `~/` paths, recursive `/**`
and wildcard patterns retain their meaning; bare wildcards such as `**` and
`*.ts` remain unanchored, while `./**` explicitly names the source root.

Neither bypass setting removes a planning worker's permanent read-only
constraint. See [read-only planning workers](agents.md#read-only-planning-workers).
Normal coding and verification workers retain the configured bypass behavior.

Shell tools reject deterministically invalid commands before asking for
approval and recheck the command before execution. Approval cannot override
protected-path or shell-write-policy refusals. Operations that need ordinary
workspace deletion approval still use the configured permission mode.

Path rules (`FileRead(...)`, `Edit(...)`, `Write(...)`, exact paths, `/**`
prefixes and globs) and the working-directory containment check follow the
case semantics of the volume that holds the target. Where the filesystem
treats `C:/Work/Secret.txt` and `c:\work\SECRET.txt` as one file (default
Windows and macOS volumes, or a case-insensitive mount elsewhere), a rule
written either way governs both spellings, drive letter and separators
included. Where they are two files (Linux, case-sensitive APFS) they stay
distinct. The probe flips ASCII letters only and reads the directory entry,
so a symlink or hard link is not a second spelling of the same name, and the
comparison fold lowercases with Unicode `toLowerCase` only after that probe.
A case-sensitive mount does not inherit its parent volume's folding. A name
that does not exist yet inherits the nearest existing directory. An exact
spelling still matches a wildcard. An allow rule folds a wildcard segment
only when the directory that segment is matched inside is case-insensitive,
and every directory after it is too, so one insensitive mount cannot widen
the rule. A deny or ask rule folds that tail when any of those directories
is case-insensitive, so a block is not missed when the insensitive volume
sits above or below a case-sensitive one. The matcher defaults to that
wider fold; allow passes the narrower one. Neither mode uses `process.cwd()`.
On Windows a UNC
path keeps its `//server/share` root and probes that share. On other
platforms a leading `//` collapses the way any other repeated slash does.
The platform default
applies only when no existing directory on the path can be probed. Rule text
and the decision recorded for audit keep their original spelling.

**Internal-only** (valid runtime state, not CLI defaults):

| Mode | Intent |
| --- | --- |
| `unattended` | Background agents with no attached client; policy allow/deny/pause. A scheduled routine that would ask a person ends as `failed` with a fixed mode-specific `run.error`: [agents.md](agents.md#permission-blocked-explanation) |
| `bubble` | Nested/child contexts that bubble denials to the parent |

The daemon permission overlay classifies low / medium / destructive requests.
Destructive requests require typed confirmation. For low/medium requests,
Enter applies the selected row, including deny or session approval. The
explicit yes/no shortcuts remain available.

### Interactive tool prompts

Some tools collect a human answer as part of the call. They set
`requiresUserInteraction()` (`AskUserQuestion`, `request_user_input`,
`install_ledger_wallet_cli`, and `ExitPlanMode` on a non-teammate
session). The prompt is the input path, not an ordinary approval that
an allowlist or bypass can grant.

`classifyToolApproval` in `runtime/src/permissions/guardian/arbiter.ts`
returns `needs_approval` for those tools **before** it consults the
session allowlist or `bypassPermissions`. The orchestrator forwards
`requiresUserInteraction: true` into `requestApproval`. Automatic
denials still win; automatic allows do not.

| Skip path | Interactive tool |
| --- | --- |
| `bypassPermissions` / `--dangerously-bypass-approvals-and-sandbox` | Still asks (`reasonCode` `evaluator_asked`) |
| Tool allowlist, including the tool's own name | Still `needs_approval` |
| `PreToolUse` / permission-decision **allow** | Still asks (`reasonCode` `interactive_tool`) |
| Automatic guardian reviewer | Skipped; the answer-bearing resolver runs |
| Session approval cache | Disabled; a prior allow is not replayed |
| Hook / permission-decision **deny** | Honored; resolver is not called |
| Evaluator **deny** | Honored |

`AskUserQuestion` additionally attests two execute-time refusals as
`confirmed_no_effect` / `boundary_not_crossed` so they do not poison the
mutation gate:

| Evidence ref | When |
| --- | --- |
| `tool:ask-user-question:invalid-input` | Parser rejected the payload (for example `questions must contain 1-4 items`) |
| `tool:ask-user-question:missing-response` | No TUI-recorded answers for this `__callId` (`User did not provide answers.`) |

Model-supplied `answers` on the execute args are ignored. The TUI records
the picker result and ships it with `tool.approve` (`askUserQuestionInput`).
A deliberate picker skip (`metadata.skipped`) is **not** an error: the
model is told to proceed and not re-ask the same questions.

| Symptom | What to check |
| --- | --- |
| Picker still appears under bypass or an allowlist | Expected. The tool needs a user answer, not a permission grant. |
| `User did not provide answers.` with `confirmed_no_effect` | The call ran without a TUI-recorded `__callId` answer. Use the picker or skip; do not inject `answers` in the model payload. |
| Hook allowed `AskUserQuestion` but the picker still opened | Expected. Only a hook/evaluator **deny** short-circuits the prompt. |

### Running a refused call without the sandbox

Approving a call (its permission card, a session grant, extra sandbox
permissions, an exec-policy prompt) lets it run inside the sandbox only. When
the sandbox then refuses the call, it is never rerun without the sandbox on
that approval. Under the policies that escalate (`untrusted`, which a
permission card uses, `on_failure`, and `granular` with `sandbox_approval`),
the orchestrator asks a separate question after the refusal: the card is
titled "approval to run without the sandbox", like the other approval cards,
its summary asks "run without the sandbox?", and its reason names the tool,
quotes the refusal and says that the sandbox's limits on files and network will
not apply.
Approve runs the call once more with the sandbox off; deny keeps it refused and
stops the turn. The request carries `run_without_sandbox` in its `permissions`
and `sandbox_permissions: "require_escalated"` in its input, so hooks, the
guardian and session grants see a request to leave the sandbox, and a session
grant of the call never answers it (`runtime/src/tools/orchestrator.ts`,
`runtime/src/sandbox/escalation/sandboxing.ts`).

The refusal goes back to the model instead, with no question, when the policy
does not escalate (`never`, `on_request`, `granular` without
`sandbox_approval`), in a routine run, for a tool that opts out
(`escalateOnFailure: false`), for a tool whose own card collects its input,
in a worktree or read-only delegation child, and when the refused attempt
already ran without the sandbox (an approved `require_escalated` request, an
exec-policy rule, `danger-full-access`): such a refusal names a path that stays
protected with the sandbox off. The model's explicit way out is unchanged:
`sandbox_permissions: "require_escalated"` with a `justification`, asked as
one card before the call runs, or granted without a card under
`bypassPermissions`.

`sandbox_permissions` takes `"default"`, `"require_escalated"` or
`"with_additional_permissions"`. On `exec_command` and `write_stdin`, a value
that can only mean the default sandbox (`"use_default"`, `"none"`, an empty
string or `null`, in any letter case, with a space or hyphen for the
underscore) is read as `"default"` before any hook, rule or approval sees the
call; no value is ever read as an escalation. Any other value refuses the call
with a message that names the value and the three modes
(`runtime/src/tools/system/sandbox-permission-values.ts`,
`runtime/src/tools/schema-errors.ts`).

### Mobile session-wide approval

Remote clients may settle the currently pending request with
`scope: "session", allowAllToolsForSession: true`. This is an explicit opt-in
that transactionally promotes the owning daemon session to
`bypassPermissions`; it is not implied by ordinary session-scoped approval.
If the pending request is stale or settlement throws, Core restores the prior
permission context. The mode is session-local and does not authorize another
session or remove OS sandbox boundaries.

### `@ledger` turn policy

`request_ledger_transfer` is a privileged interaction tool with no
model-directed filesystem writes. It is available only when the exact active
root-human turn contains `@ledger`, and one atomic claim permits a single call
for that turn. Subagents and synthetic/autonomous turns cannot inherit the
token from prompt text or durable history.

During that turn, the router denies every other tool unless it is explicitly
read-only and has no mutating, interactive, or side-effecting metadata. The
tool accepts only a Solana recipient, positive decimal lamports, and an optional
short note, then emits a typed client action for a capable Android phone.
Physical approval and receipt validation are described in
[`../security/mobile-ledger-transfer.md`](../security/mobile-ledger-transfer.md).

### Rules, trust, unattended

- Rule evaluation / sources: `runtime/src/permissions/rules.ts`,
  `evaluator.ts`, `settings.ts`
- Project trust: `runtime/src/permissions/trust/`
- Unattended policy: `runtime/src/permissions/unattended-policy.ts`
- Approval cache / grants / audit log under `runtime/src/permissions/`
- Network approval: `network-approval.ts`
- Guardian / arbiter (reviewer circuit): `permissions/guardian/`

Path rules (`FileRead(...)`, `Edit(...)`, `Write(...)`) name files, not
spellings. A `deny` or `ask` rule is matched against the path as the tool call
wrote it and against every place that path resolves to. The rule itself is
tried as written and with the symlinks in its literal directory prefix
resolved. A rule written through a symlinked directory therefore holds
whichever way the path is spelled, and so does a relative rule whose folder
links out of its source root. An `allow` rule matches only where the path
resolves, and every place it resolves to must fall under the rule, so a link
inside an allowed directory, or a dangling link or chain of links, does not
carry the allow anywhere else (`runtime/src/permissions/path-validation.ts`).

CLI: `agenc permissions …` and TUI `/permissions`.

## Sandbox

OS-level confinement for shell execution lives in `runtime/src/sandbox/`:

| Platform | Engine |
| --- | --- |
| Linux | Primary: system `bwrap` via the Node helper `agenc-linux-sandbox`. Fallback: `agenc-landlock-run` when the probe reports Landlock fully enforced. `engine/landlock.ts` only serializes helper flags; kernel Landlock is the C binary. |
| macOS | In-tree Seatbelt (`engine/seatbelt.ts`, `engine/policies/*.sbpl`) via `/usr/bin/sandbox-exec`. No AgenC native binary. |
| Windows | Restricted-token isolation is not implemented (`windows_restricted_token_unimplemented`). Restricted modes fail closed. The TUI asks once before the first session whether to continue without a sandbox; continuing saves `sandbox_mode = "danger-full-access"` in the user `config.toml` and keeps approvals. Otherwise use WSL2, `external_sandbox`, or `--dangerously-bypass-approvals-and-sandbox` / `danger-full-access`. |

Native helpers:

| Binary | Source | Job |
| --- | --- | --- |
| `agenc-linux-sandbox` | `runtime/bin/agenc-linux-sandbox` → `dist/sandbox/linux-launcher/main.js` | Policy helper. Builds bwrap argv, or falls back to `agenc-landlock-run`. Must sit outside the writable workspace. Override path: `AGENC_LINUX_SANDBOX_EXE`. |
| `agenc-landlock-run` | `runtime/native/agenc-landlock-run.c` | Self-restrict then exec. `--ro` / `--rw` / `--probe` / `--seccomp <fd>`. Exit 125 on failure. Same seccomp network filter as bwrap. Cannot express deny-inside-allow (writable project with read-only `.git`). |
| `agenc-process-broker` | `runtime/native/agenc-process-broker.c` | Linux **lifecycle** subreaper (`PR_SET_CHILD_SUBREAPER`). Not filesystem isolation, and not a signal-permission boundary: it manages descendant lifetime and proves cleanup; it cannot stop a same-UID process from signalling the broker or the CLI (see [Recovering background work](#recovering-background-work)). Receives the target program/argv/env over a private bootstrap FD, not its command line. Preferred tree-kill path is cgroup-v2; this is the fallback. |
| `agenc-process-job-broker.exe` | `runtime/native/agenc-process-job-broker.cs` | Windows **lifecycle** Job Object (`KILL_ON_JOB_CLOSE`). Not a restricted-token sandbox. |

`npm run test:fast` typechecks these C/C# sources only. Use the kernel or
hosted native lanes in
[ci-required-gates.md](../ci-required-gates.md#fast-testfast-checks).

`AGENC_DISABLE_LANDLOCK_FALLBACK=1` restores bwrap-or-die. `agenc doctor`
warns `[sandbox_landlock_fallback]` when Linux is ready only via Landlock.
`[sandbox].allow_gpu` is the macOS Metal opt-in ([config.md](config.md)).

For a local dev server, set this in your AgenC home `config.toml` and start a
new session:

```toml
[sandbox.network]
allowLocalBinding = true
```

On Linux this requires bubblewrap. Start the server and run curl in the same
shell command: the listener is inside that command's private loopback network
namespace. A separate `exec_command` cannot reach it; `write_stdin` can send a
curl command to an existing interactive shell in that namespace. Host services
and external networking remain blocked. With the default setting, a refused
Python or Node server includes one line explaining this opt-in. This private
loopback is useful for sandboxed tests; the host browser cannot reach it. For
a preview in the user's browser, request one approved escalated server launch
and give the local URL, keeping the session's sandbox default in place.

### Home workspace vs helper containment

A userland install places `agenc-linux-sandbox` under
`$AGENC_HOME/runtime/<version>/…`. The helper must sit outside the writable
workspace (`resolveTrustedLinuxSandboxExecutable` in
`runtime/src/sandbox/execution-broker.ts`). A bare `agenc` in a fresh
terminal opens `$HOME` as the workspace, so the helper is inside that tree
and restricted startup fails closed:

```text
[sandbox_required_unavailable] required sandbox blocked startup: Linux sandbox
helper must be outside the writable workspace.
```

`linuxSandboxHelperRemediation` then names the cause. When the workspace is
the home directory, or an ancestor such as `/home` or `/`, the message says
so and tells the operator to open a project directory. When the helper is
misplaced inside an ordinary project, the original reinstall guidance stays
in force. `HOME` is used only when it is an absolute path; otherwise the
probe falls back to `os.homedir()`. Both sides are realpath'd, matching the
containment test they explain.

Do not carve `~/.agenc` out of a home workspace to make that layout work.
The Landlock fallback cannot express a read-only carve-out inside a writable
root, and home-as-workspace would also grant the agent write access to the
entire home directory.

### AgenC home under writable sandbox roots

A different layout: `AGENC_HOME` itself sits **under** a writable sandbox
ancestor. CI and tests often put home under `TMPDIR`; a workspace that is a
parent of home has the same shape. That ambient grant must not make config,
cookies, or plugin storage writable to a confined child.

`protectAgencHomeUnderWritableRoot`
(`runtime/src/sandbox/agenc-home-protection.ts`) adds the canonical home to
`reservedReadOnlyPaths` through `protectDesktopAuthority`. Detection checks
the writable roots of the **granted** profile (`grantedProfile`), so a
per-command extra write root that contains home still reserves it without
widening the base profile. It reads only the root paths
(`getWritableRootPathsWithCwd`, the same roots `getWritableRootsWithCwd`
lists): their read-only carve-outs and the nested-repository scan are
computed where a sandbox is built, not again for this check on every tool
call. `sandboxAgencHome` canonicalizes the bound
session home (`configStore.homeContext.path`) and prefers it over the
environment, including symlink aliases.

The reservation applies only when
`sandboxModeRequiresPlatformIsolation` is true (`read_only` /
`workspace_write`):

| Surface | When |
| --- | --- |
| `permissionProfileForRuntimeContext` | File-tool runtime check |
| `SandboxExecutionBroker.#protectProfile` | Every confined spawn |
| Per-command `additionalPermissions` | Re-check after a later grant introduces a containing root |

`danger-full-access` and `external_sandbox` skip platform isolation; the
reservation is not applied. Explicit unsandboxed modes remain operator
trust. There is no env or `config.toml` override.

A separately authorized child, such as a plugin's private data directory
that does not contain home, keeps that narrower write grant. The rest of
home stays unwritable.

**Host vs sandbox.** Sandboxed children cannot write home. `Write` / `Edit`
and `extractMemories` may still persist the owning session's plan file and
the durable memory roots (`$AGENC_HOME/memory/`, the project memory
directory) on the **host** through `agencHomeCarveOutAllowsWrite`. The
memory roots are the ones the session's memory prompt names, resolved from
the session's ConfigStore and working directory
(`sessionDurableMemoryWriteRoots`), never from the daemon process, whose own
working directory would key another project's memory directory. That
check uses the original unprotected profile so an operator deny, a
reserved path already on the profile, or an SDK/cowork memory-path
override still wins. Shell redirects never reach it
(`shellAccess === null`). `config.toml` and the rest of home stay
blocked. Unrestricted and `external_sandbox` policies never open through
the carve-out.

The file tools' permission checks (`FileRead`, `Write`, `Edit`,
`MultiEdit`, `NotebookEdit`, `apply_patch`, and read-only delegation) take
the same directories from the session (`sessionDurableMemoryDirectories`), so
a project memory file and a global one are treated alike: either is allowed
without a card unless an ask rule names it, and a deny rule wins. A cowork
override is readable but gets no write allowance, and with the session's auto
memory off neither directory is special. A caller without a session keeps the
process-wide directories. The file tools' own confinement
(`resolveToolAllowedPaths`, which is what lets `Glob` and `Grep` search the
memory directories) takes the directories of the session whose turn runs the
tool, a worktree child's write confinement takes only the directories its
session may write, and background memory extraction checks its directory with
the runtime sandbox's own question (`isSessionDurableMemoryWritePath`).

**Landlock vs bubblewrap.** Bubblewrap can express the reservation:
`--ro-bind` home after `--bind` of the writable ancestor. Landlock cannot
subtract a child from a writable root, so the spawn fails closed as
`[sandbox_policy_unexpressible]` with
`reserved Desktop authority paths require non-overridable read-only carve-outs; bubblewrap is required`.
Restore bubblewrap; do not treat this as the `.git` / `.agenc`
unexpressible case, and do not reinstall the helper. Distinct from
[home-as-workspace helper containment](#home-workspace-vs-helper-containment).

### Linux launcher argv contract

`agenc-linux-sandbox` (`runtime/src/sandbox/linux-launcher/cli.ts`) fails
closed on handoff input that would widen or hide the boundary:

| Refusal | Why |
| --- | --- |
| Missing `--sandbox-policy-cwd` (unless `--inherited-readonly-command-cwd`) | Policy cwd is never inferred from the launcher's own working directory |
| Relative cwd or session-temp-root | Would re-anchor grants to the launcher cwd |
| Repeated value flags | A second `--command-cwd` would silently replace the first |
| A value that spells another `--flag` | Missing argument, not a path |
| Unknown argv or unknown profile JSON fields | Policies cannot smuggle unvalidated settings |
| `globScanMaxDepth` above `MAX_GLOB_SCAN_DEPTH` (128) | One glob must not become an unbounded filesystem walk |
| Project-root `subpath` that is absolute or escapes `..` | Grants stay inside the project root |
| NUL bytes in paths, profile strings, or command argv | Would truncate at an exec / C-string boundary |
| `--proxy-route-spec` without `--allow-network-for-proxy` | Network grant is explicit |
| `--inherited-readonly-command-cwd` plus explicit cwd or `--apply-seccomp-then-exec` | Inherited cwd is only valid for the outer launcher stage |

Production sessions never invoke this helper with operator-typed argv. The
contract matters when diagnosing a spawn refusal or writing a regression.

### Plugin MCP confinement

Stdio MCP uses the same sandbox broker as other child processes. On
Landlock-fallback hosts, workspace-write policies that need a writable project
with read-only `.git` or `.agenc` carve-outs fail in pre-flight with
`[sandbox_policy_unexpressible]`. Plugin-declared stdio servers substitute a
tighter profile: root read access and writes confined to the plugin data
directory. Landlock can express this profile, so plugin servers keep working
when bubblewrap is blocked.

Restricted-network seccomp allows `getsockname`, `getpeername`, and
`getsockopt`; Node's inherited pipe stdio therefore remains usable. See
[install.md](../install.md#ubuntu-apparmor-and-bubblewrap) and
[mcp.md](mcp.md#plugin-declared-servers).

Runtime `read_only` and `workspace_write` profiles use a full-disk read
baseline. Explicit deny-read entries still override it. `read_only` grants no
write entries; `workspace_write` grants writes only to the workspace, approved
temporary paths, and explicit policy roots. Resolved write targets are checked
through the canonical permission profile before execution. This preserves the
agent's ability to inspect dependencies and toolchains outside the checkout
without granting writes there.

Landlock fallback never grants `/proc` or `/sys`, even under that full-disk
read baseline (`NEVER_GRANTED_ROOTS` in
`runtime/src/sandbox/linux-launcher/landlock-exec.ts`). Without a pid
namespace, host `/proc/<pid>/environ` would expose the daemon's provider
credentials. `/proc`-dependent commands fail visibly with `EACCES`; they are
not retried unsandboxed. `mountProc` is available only under bubblewrap. The
fallback has no readable `/proc`.

Search tools (`Grep` / `Glob` / `Orient`) replace the session profile with the
narrowed read-only child described under
[Search execution and limits](#search-execution-and-limits). That child has
no writable roots, so inherited-readonly cwd is expressible on Landlock.
`exec_command` and ordinary workspace-write MCP keep the session profile and
still fail when `.git` / `.agenc` carve-outs cannot be expressed.

Related:

- Permission-side sandbox policy glue: `runtime/src/permissions/sandbox.ts`
- Exec policy language: `runtime/src/sandbox/execpolicy/`
- Network policy: `runtime/src/sandbox/network-policy.ts`
- Escalation / approvals: `runtime/src/sandbox/escalation/`

`bypassPermissions` is an approval mode and does not by itself remove kernel
confinement. The CLI `--dangerously-bypass-approvals-and-sandbox` flag is the deliberate combined escape hatch: it
selects both bypassed prompts and `danger-full-access`. In `read-only` or
`workspace-write`, missing/unhealthy platform support, a failed behavioral
probe, a transform failure, or missing authenticated policy stops execution
before spawn. Inspect readiness and remediation with `agenc doctor`.

This invariant covers shell/unified-exec, Monitor, jobs, hooks/crons, stdio MCP,
daemon command exec, and the child-agent processes launched by workflows. The
design and stable error codes are documented in
[`../design/fail-closed-sandbox-execution.md`](../design/fail-closed-sandbox-execution.md).
Docker sandbox driver and SSH remote exec targets remain roadmap items
([`../roadmap.md`](../roadmap.md)).

### Troubleshooting

| Symptom | What to do |
| --- | --- |
| `[sandbox_required_unavailable]` + helper "outside the writable workspace" after a stock Linux install | The workspace is `$HOME` (or contains it). Open a project directory. Do not reinstall. |
| `[sandbox_landlock_fallback]` from `agenc doctor` | Bubblewrap is unusable; Linux is ready only via Landlock. On Ubuntu 24.04+ install the AppArmor profile in [install.md](../install.md). Otherwise restore `bwrap` or accept the fallback limits. |
| `[sandbox_policy_unexpressible]` on shell or workspace-write stdio MCP | Landlock cannot keep `.git` / `.agenc` read-only inside a writable project. Restore bubblewrap, use `sandbox_mode = "read-only"`, or choose `danger-full-access`. Plugin-declared MCP servers keep a tighter, Landlock-expressible profile. `Grep` / `Glob` / `Orient` use a narrowed read-only child and usually keep working. |
| `[sandbox_policy_unexpressible]` + `reserved Desktop authority paths require non-overridable read-only carve-outs` | `AGENC_HOME` sits under a writable workspace or session temp ancestor. Landlock cannot keep that home read-only. Restore bubblewrap, or move `AGENC_HOME` off the writable root. Do not reinstall the helper. Distinct from home-as-workspace helper containment. See [AgenC home under writable sandbox roots](#agenc-home-under-writable-sandbox-roots). |
| `/proc` or `/sys` reads fail with `EACCES` on Landlock fallback | Expected. The fallback never grants those roots, including under full-disk-read. Restore bubblewrap for a private procfs, or avoid `/proc`-dependent commands. |
| Windows restricted-mode spawn refused | Native restricted-token isolation is unimplemented. Start the TUI once and choose Continue on the "No sandbox on Windows" card (it saves `sandbox_mode = "danger-full-access"`), or use WSL2, `external_sandbox`, or the deliberate danger-mode escape hatch. A project or profile that sets a restricted `sandbox_mode` keeps failing closed. |

## Pre-execute guards

Order of concern on the LIVE path (conceptually):

1. **Permission mode + rules** → allow / deny / ask
2. **SLM transaction guard** (opt-in) for Solana-like mutating calls —
   fail closed by default ([`../security/slm-transaction-guard.md`](../security/slm-transaction-guard.md))
3. **OS sandbox** (when enabled) around shell / unified-exec
4. **Tool-specific safety** (read-before-write + mtime drift on edits;
   transactional multi-file `apply_patch`; bash dangerous-pattern checks)

Mutating file tools refuse silent clobber when disk state drifted under the
agent; `apply_patch` plans in memory, commits, and rolls back on any failure.

## Autonomous spend

Model and charged-tool boundaries traverse the daemon execution-admission
kernel — see [`autonomy.md`](autonomy.md) and
[`../design/execution-admission-kernel.md`](../design/execution-admission-kernel.md).
Budget is orthogonal to permission modes: a turn can be permission-approved
and still be denied before dispatch.

## Multi-agent tools

See [`agents.md`](agents.md) for `spawn_agent` / `wait_agent` / `close_agent` /
`assign_task` / `send_message` / `list_agents`. Spawn validation before
`delegate()` is confirmed no-effect:
[agents.md#spawn_agent-preflight](agents.md#spawn_agent-preflight).
Close/assign/send argument and identity refusals use
`tool:agents.v2:validation`:
[agents.md#agent-validation-refusals](agents.md#agent-validation-refusals).

## Related CLI / TUI

- `/permissions`, `/mcp`, `/hooks`, `/skills`, `/plugins`, `/agents`
- `agenc doctor` — includes transaction-guard status
- `agenc security audit` — exposure / posture checks
