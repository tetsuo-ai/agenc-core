# AgenC documentation index

Canonical map of docs under `docs/`. Product overview and install entry:
[`../README.md`](../README.md).

Version in tree: **runtime / launcher 0.19.39**; embedding SDK
**0.3.0**. Default provider **grok**; fresh-config session and direct-provider
default **grok-4.6**. OpenRouter's default remains
**`x-ai/grok-4.5`** (see [providers.md](reference/providers.md)).

Layout follows a Diataxis-ish split: tutorials (start here), how-to, reference,
explanation. Superseded planning and audit material remains available in Git
history; the linked pages below are current product truth.

---

## Tutorials

| Doc | Summary |
| --- | --- |
| [quickstart.md](quickstart.md) | Install → onboard → first chat in minutes |
| [install.md](install.md) | Installer, npm, Docker, Windows, update path, sized download deadlines, AppArmor/Landlock, and home-as-workspace |
| [onboarding.md](onboarding.md) | First-run wizard + acts (identity, channel, autonomy, recap) |

## How-to

| Doc | Summary |
| --- | --- |
| [gateway.md](gateway.md) | Channel gateway: Telegram, Discord, Slack, WebChat, stdio; pairing; heartbeat/hooks |
| [connections-core.md](connections-core.md) | Managed Connections in Core: opt-in private Telegram agents (contract v2) and retired browser pairing |
| [managed-openrouter.md](managed-openrouter.md) | OpenRouter user-key setup and retired account model access |
| [agenc-account-model-access.md](agenc-account-model-access.md) | The retired AgenC account sign-in, and what Core removes from an existing home |
| [grok-oauth.md](grok-oauth.md) | Sign in with X for Grok subscription access without an API key (`agenc grok-login` + TUI) |
| [deploy/vps.md](deploy/vps.md) | Run the daemon on a VPS (installer or Docker) |
| [migrate-from-openclaw.md](migrate-from-openclaw.md) | Surface map from OpenClaw |
| [migrate-from-hermes.md](migrate-from-hermes.md) | Surface map from Hermes Agent |
| [trajectory-training-data.md](trajectory-training-data.md) | Enable trajectory export and curate SFT/DPO JSONL |
| [agent-eval-reports.md](agent-eval-reports.md) | Legacy local diagnostic suite, reports, and regression gate (not TFR) |
| [eval/real-agent-comparison-2026-09-04.md](eval/real-agent-comparison-2026-09-04.md) | Real-agent comparison, AgenC against Hermes on grok-4.6: 12 command tasks, the 15-step session, prompt-cache measurements, and the fixes the runs produced. |
| [evaluation-contract-v1.md](evaluation-contract-v1.md) | Versioned real-agent task, preregistration, evidence, and score derivation contract |
| [evaluation-suites-v1.md](evaluation-suites-v1.md) | Separate versioned competitive-coding and deterministic trust-conformance suite protocols |
| [evaluation-pilot-v1.md](evaluation-pilot-v1.md) | Frozen 30-task public pilot candidates, qualification boundary, and powered-holdout design |
| [eval/real-agent-baseline-runbook.md](eval/real-agent-baseline-runbook.md) | Operator runbook for reproducible real-agent pilot batches from pinned inputs, including fail-closed CLI parsing |
| [eval/seed-baseline-2026-07-17.md](eval/seed-baseline-2026-07-17.md) | Dated snapshot: first contained 10-task real-agent scorecard (2026-07-17, runtime 0.6.1). Not a reproduction contract |
| [ci-required-gates.md](ci-required-gates.md) | Fast `test:fast` classification, typecheck-only native/policy-inventory surfaces, exact-SHA release gates, and the inactive optional GitHub App/ruleset design |
| [provider-tool-compat.md](provider-tool-compat.md) | Provider-independent tool backends plus wire-schema shaping: object-root tools, llama.cpp grammar-safe schemas, Gemini native JSON Schema, Gemini object-applicator roots that omit type, and the LM Studio/openai-compatible 8192 ceiling |
| [browser.md](browser.md) | Browser tool, Chromium profile, SSRF proxy, `[browser]` config |
| [imagine.md](imagine.md) | Provider-independent image/video tools backed by Meta Muse Image or direct xAI Imagine |
| [display-attachments.md](display-attachments.md) | MCP `audience: ["user"]` display attachments for charts, tables, images, and files, with size and path-confinement limits |
| [whisper-local.md](whisper-local.md) | Local whisper.cpp dictation, verified model install, and the [60 s download idle clock](whisper-local.md#download-idle-clock) |
| [sdk.md](sdk.md) | Embed via `@tetsuo-ai/agenc-sdk` (socket + subprocess), including `startRun` model/provider, the generated transcript.v2 protocol slice, and marker-checked workflow-result types |
| [security/slm-transaction-guard.md](security/slm-transaction-guard.md) | Opt-in SLM CourtGuard for Solana-like tool calls |
| [security/mobile-ledger-transfer.md](security/mobile-ledger-transfer.md) | Typed Android `@ledger` SOL handoff: trust boundary, schemas, idempotency, recovery |

## Reference

| Doc | Summary |
| --- | --- |
| [reference/cli.md](reference/cli.md) | Full CLI, including M5 `run start`, Grok auth, OpenAI model discovery, `agenc skills list`, and `/compact` operator commands |
| [reference/config.md](reference/config.md) | `config.toml` sections, env overrides, `agenc config`, and `agent.retention.rollout_days` |
| [reference/env.md](reference/env.md) | Operator `AGENC_*` / provider key environment variables, and provider credential isolation |
| [reference/daemon.md](reference/daemon.md) | Daemon lifecycle, socket auth, deferred first messages, bypass consent, bounded-stop, compact-skip, and prompt-hook-block survival, the 900 s compaction wall budget, telemetry `error` events that do not latch run status, admission step identity, in-turn checkpoint resume gates, checkpoint v4 / schema 5 pairing, additive journal vs fail-closed reader, compaction recovery fields, rebuilt transcript `turnResults`, session rollout retention (30-day default, pending-review keep, startup quarantine), [recovery after a disappeared daemon](reference/daemon.md#recovery-after-a-disappeared-daemon) (connectability readiness, hydrating `daemon start`, TUI 10 s lost-turn), and [max-output-tokens recovery](reference/daemon.md#max-output-tokens-recovery) (capped-default escalate, `messagesAtSampleStart` truncate, reasoning-only next step, 3-retry exhaust) |
| [reference/providers.md](reference/providers.md) | Built-in providers, defaults, API key envs, local context-window probes, Responses continuation, overflow diagnostics, and [zero data retention](reference/providers.md#zero-data-retention) per provider (OpenRouter on by default, the status line's ZDR badge) |
| [reference/anthropic-models.md](reference/anthropic-models.md) | Anthropic catalog entries (`claude-sonnet-5-5`, `claude-haiku-5-5`, legacy `claude-haiku-4-5-20251001`), limits, pricing, and effort levels |
| [reference/openrouter-models.md](reference/openrouter-models.md) | Cached live OpenRouter model catalog (1-hour TTL, background refresh), tool-support notes, credential rules, and 340-model bundled fallback |
| [reference/gpt-6-1-sol.md](reference/gpt-6-1-sol.md) | `gpt-6.1-sol` context and output limits, reasoning efforts, Responses tool routing, pricing, and OpenRouter / GitHub Copilot availability |
| [providers/deepseek-direct.md](providers/deepseek-direct.md) | Direct `deepseek` provider (`deepseek-flash` V4.1 Flash-1214, `deepseek-v4-pro`), context and output budgets, thinking/effort defaults, and App server web tools |
| [reference/slash-commands.md](reference/slash-commands.md) | TUI slash registry, including exact `/swarm` status/on/off semantics, `/compact`, and `/resolve` vs attested agent-validation refusals |
| [reference/goal.md](reference/goal.md) | `/goal` session end conditions: objective, runtime-run verification commands, constraints, round and cost budgets, and non-completion stops |
| [reference/autonomy.md](reference/autonomy.md) | Budget + heartbeat + cron delivery (pinned webhook destinations) + hooks HTTP; autonomous keepalive stops after `compact_failed` |
| [durable-cron-storage.md](durable-cron-storage.md) | Linux descriptor-confined durable cron storage (`/proc/self/fd`), OS account home rules, and fail-closed diagnostics |
| [reference/agents.md](reference/agents.md) | Background agents, multi-agent v2 lifecycle/admission, spawn `task_name` normalization, spawn preflight no-effect, close/assign/send validation no-effect, deferred first message, worktree evidence, turn-scoped abort, keep-alive `compact_failed` idle, and [routine permission-blocked explanations](reference/agents.md#permission-blocked-explanation) |
| [reference/workflows.md](reference/workflows.md) | Version-2 agent DAG manifests, derived child agent names, scheduling, handoff artifacts, limits, result outcomes, and public SDK result-type sync |
| [reference/memory.md](reference/memory.md) | Persona, AGENC.md, auto-memory paths, full-corpus index, privacy |
| [reference/project-storage.md](reference/project-storage.md) | Versioned project keys, legacy data isolation, recovery and rollback |
| [reference/mcp.md](reference/mcp.md) | MCP client and server, plugin-declared server precedence, model-facing inputSchema sanitization, omitted-type object schemas, model-facing tool text, and Landlock diagnostics |
| [reference/skills-plugins.md](reference/skills-plugins.md) | Skills, `agenc skills list`, plugin registration, marketplace install, publisher signatures, plugin-update signature policy, explicit local install sources, HTTP(S) archive fetch limits, recorded-source and update-success redaction, native archive fetch error redaction, repository-controlled scope stripping, and canonical `plugins.allowlist` identity |
| [reference/hooks.md](reference/hooks.md) | Session lifecycle hooks vs gateway HTTP hooks, including UserPromptSubmit block/warn, daemon session survival, Stop-hook throw telemetry that does not close a turn, and PreToolUse allow that cannot skip interactive prompts |
| [reference/tools-permissions-sandbox.md](reference/tools-permissions-sandbox.md) | LIVE tool catalog (by family), dual catalog note, permission modes, interactive-tool prompts that survive bypass, live bypass consent, OS sandbox, home-workspace remediation, [AgenC home under writable sandbox roots](reference/tools-permissions-sandbox.md#agenc-home-under-writable-sandbox-roots), launcher contract, and plugin MCP confinement |

## Explanation

| Doc | Summary |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Process model, subsystem map, turn phases, recovery ladder including [max-output-tokens recovery](ARCHITECTURE.md#max-output-tokens-recovery), on-disk state |
| [design/critical-path/README.md](design/critical-path/README.md) | Critical-path ADRs. Several are shipped (see that README's per-ID status). Remaining target: CP-0008 flattening cutover. The [CP-0006 operator contract](design/critical-path/0006-compaction-transaction.md#operator-contract-current-main) describes the shipped compaction path, including [compact-skip session survival](design/critical-path/0006-compaction-transaction.md#compact-skip-and-session-survival) and the [900 s transaction wall budget](design/critical-path/0006-compaction-transaction.md#compaction-transaction-wall-budget). |
| [design/reproducible-installs-releases.md](design/reproducible-installs-releases.md) | M0 dependency, artifact, Docker, release, and crash-safe lock decisions |
| [design/release-controller.md](design/release-controller.md) | Proposed one-command resumable release controller and automation safety contract |
| [design/workspace-scoped-agent-roles.md](design/workspace-scoped-agent-roles.md) | Immutable workspace identity for role lookup, spawn, resume, and worktrees |
| [design/secure-project-instructions.md](design/secure-project-instructions.md) | Live instruction delivery, precedence, descriptor-bound reads, approvals, and threat model |
| [design/fail-closed-sandbox-execution.md](design/fail-closed-sandbox-execution.md) | Required process isolation boundary, platform probes, launcher argv contract, failure semantics, and research |
| [design/reconnect-backoff-policy.md](design/reconnect-backoff-policy.md) | Finite full-jitter reconnect policy, typed Retry-After parsing, elapsed accounting, and A1 replay-safety ordering |
| [design/execution-admission-kernel.md](design/execution-admission-kernel.md) | M3 daemon admission, model step identity, durable budgets/queue/cancellation, evidence, rollout, and rollback |
| [design/provider-aware-token-accounting.md](design/provider-aware-token-accounting.md) | Complete-request native/fallback accounting, bounded cache/single-flight, context enforcement, context estimates, and calibration |
| [design/durable-runs-effects-events.md](design/durable-runs-effects-events.md) | M4 canonical run journal, honest effects, resume with pending reviews, in-turn checkpoint resume, checkpoint v4 / schema 5 pairing, prefix-item authentication, additive journal vs fail-closed reader, terminal results, replay-safe cursors, crash matrix, rollback, and session rollout retention that pins pending reviews |
| [design/shared-run-contracts-v1.md](design/shared-run-contracts-v1.md) | Frozen v1 run, admission, budget, effect, event, and cursor contracts |
| [design/verified-change-workflow-m5.md](design/verified-change-workflow-m5.md) | Verified-change workflow contract, session bootstrap, child names, review repair, run refs, and evidence |
| [design/eval-pilot-executor.md](design/eval-pilot-executor.md) | Pilot preflight and offline-agent executor. Phase 2b egress shipped. Evidence-ledger binding in eval-executor is still target |
| [design/eval-pilot-executor-phase2b-egress.md](design/eval-pilot-executor-phase2b-egress.md) | Contained real-provider egress implementation and adversarial proof record |
| [design/swarm-orchestration.md](design/swarm-orchestration.md) | Enforced initial delegation for parallel routing, spawn preflight no-effect, close/assign/send validation no-effect, durable task outcomes, immutable worktree evidence, external research, and local evaluation gate |
| [design/mailbox-metadata-contract.md](design/mailbox-metadata-contract.md) | Bounded mailbox metadata decoder/builder (E3a). Implemented |
| [design/mailbox-metadata-cutover.md](design/mailbox-metadata-cutover.md) | Mailbox.send admits only authenticated metadata handles (E3b) |
| [roadmap.md](roadmap.md) | Shipped vs open backlog (current product truth) |

## Releases

| Doc | Summary |
| --- | --- |
| [releases/0.19.39.md](releases/0.19.39.md) | AgenC 0.19.39: Current models, limits and prices for twelve providers; the AgenC account sign-in and Amazon Bedrock are retired; DeepSeek V4.1 Flash-1214; AgenC starts again after a restart of the computer; edits of lines a command has shown need no second read; Node.js 26.15.1 |
| [releases/0.19.38.md](releases/0.19.38.md) | AgenC 0.19.38: GPT-6.2 Astra and GPT-6.2 Sol on the OpenAI routes, with an API key and with ChatGPT sign-in; published limits, efforts low to max, Responses-only tool calls and exact prices; the default model and other providers are unchanged |
| [releases/0.19.37.md](releases/0.19.37.md) | AgenC 0.19.37: Text written for the model stays out of the UI and the terminal title follows `/model`; no daemon freeze while sub-agents start, which fixes print mode in swarms; exact swarm cost display with ChatGPT sign-in as plan; opt-in OpenAI print pre-connect and Light exec trims, and an opt-in DeepSeek guard for unwaited subshell jobs |
| [releases/0.19.36.md](releases/0.19.36.md) | AgenC 0.19.36: Light on OpenAI shows the model a two-field `exec_command` and writes shorter commands (API and ChatGPT sign-in), with an off switch; Qwen4 Max on QwenCloud Pay-As-You-Go and the Token Plan; Gemini tool results under a key (fewer empty answers), fuller steps on Flash, an explicit prefix cache on Gemini 3.1 Pro |
| [releases/0.19.35.md](releases/0.19.35.md) | AgenC 0.19.35: Light on OpenAI sends its model calls over one WebSocket per session (API and ChatGPT sign-in), with an HTTP opt-out; opt-in freeform edit tool; Gemini 4 Hydrogen and an up-to-date Gemini model list; tool-result images reach Gemini; faster Gemini token counting |
| [releases/0.19.34.md](releases/0.19.34.md) | AgenC 0.19.34: Windows with Smart App Control; /update finds the right launcher; auto theme, readable colors and visible selection; calmer chat: input-colored sent band, light tables, queue in the input box, short turn line; low verbosity for Light on GPT-6.1 Terra and Sol |
| [releases/0.19.33.md](releases/0.19.33.md) | AgenC 0.19.33: Long sessions wait and compact with fewer wasted calls and keep image-heavy runs on the prompt cache; lean Light request for native DeepSeek; Muse Ember, Qwen4 Max Preview and DeepSeek app tools; ChatGPT cache fix; table and emoji display fixes; MCP SSE token |
| [releases/0.19.32.md](releases/0.19.32.md) | AgenC 0.19.32: Fixes the 0.19.31 compaction failure after the core tool list expands; keeps screenshots in saved conversations; faster tool calls; more repeat refusals |
| [releases/0.19.31.md](releases/0.19.31.md) | AgenC 0.19.31: native DeepSeek sessions that keep their cached prefix across a resume, a restart and a compaction, screenshots kept through compaction, helper requests no longer read inside code or quotes, default sandbox_permissions spellings that run, refusals of repeated calls that count only since real progress, and nested .git files and links handled in the sandbox on Linux and macOS |
| [releases/0.19.30.md](releases/0.19.30.md) | AgenC 0.19.30: a compact first tool list for native DeepSeek Light that keeps long tasks cached, evicted images marked as already shown, Light requests for helpers that spawn them, spawn_agent found by agent searches, Light instructions that follow the tool policy, and apply_patch overlap errors that name the hunks |
| [releases/0.19.29.md](releases/0.19.29.md) | AgenC 0.19.29: prompt caches that hold through long sessions, images normalized once and admitted in order, Write and out-of-order patch hunks for native DeepSeek Flash in Light, lexical memory recall where the selector cannot run, and helper requests checked before admission |
| [releases/0.19.28.md](releases/0.19.28.md) | AgenC 0.19.28: tracked background commands, withdrawn input forms, isolated child tool and token-count state, retained update results, and faster Linux new-file writes |
| [releases/0.19.27.md](releases/0.19.27.md) | AgenC 0.19.27: faster interactive Light: GPT working rules that stop once checks pass, workspace file names with the first DeepSeek message, fewer probes and less overhead between model calls |
| [releases/0.19.26.md](releases/0.19.26.md) | AgenC 0.19.26: skill frontmatter settings per turn, tools on the calling session, tool fees in -p cost, Ollama Cloud fetch gate, one daemon restart at a time, shell refusals at every turn exit, code mode in installed runtimes, QwenCloud Token Plan |
| [releases/0.19.25.md](releases/0.19.25.md) | AgenC 0.19.25: daemon restart after update and in-place TUI update, no daemon downgrade, paused shell after unproven cleanup, off-peak cost readout, TUI typecheck with seven fixes and DeepSeek web fetch |
| [releases/0.19.24.md](releases/0.19.24.md) | AgenC 0.19.24: bounded one-shot agent cleanup, deadline controls on every headless path, explicit acceptance checks in unattended Light and a test probe that no longer leaks |
| [releases/0.19.23.md](releases/0.19.23.md) | AgenC 0.19.23: OpenAI prompt cache kept across tool loads, effort changes and resume, cumulative resume costs, on-demand daemon session restore, truthful network wording and bounded macOS runtime cleanup |
| [releases/0.19.22.md](releases/0.19.22.md) | AgenC 0.19.22: GPT-6.1 Terra, Gemini 4 Argon, non-strict OpenAI tools with optional fields and Gemini thought signatures through rebuilt turns |
| [releases/0.19.21.md](releases/0.19.21.md) | AgenC 0.19.21: enforced PreToolUse hook denies, no environment values in macOS process listings, macOS start without listing every mount, the Skill tool loaded for installed skills in Light, Ollama Cloud rows marked from real answers, Windows workspace-relative paths for LSP and notebook tools, and new sandbox tests |
| [releases/0.19.20.md](releases/0.19.20.md) | AgenC 0.19.20: finished responses kept after a dropped connection, distinct error retries and media kept during compaction |
| [releases/0.19.19.md](releases/0.19.19.md) | AgenC 0.19.19: transport recovery, OOM preference, opt-in headless completion check, smaller standard requests, less idle time and Large V2 Light fixes |
| [releases/0.19.18.md](releases/0.19.18.md) | AgenC 0.19.18: Kimi cache accounting, manual web search, bounded completion checks and native Windows fixes |
| [releases/0.19.17.md](releases/0.19.17.md) | AgenC 0.19.17: Kimi K3.1 Pro and Highspeed, faster daemon startup, stable macOS Node paths, transport recovery and Abliterated Large Flash |
| [releases/0.19.16.md](releases/0.19.16.md) | AgenC 0.19.16: live OpenRouter models, reasoning replay and compatible routing |
| [releases/0.19.15.md](releases/0.19.15.md) | AgenC 0.19.15: Windows headless prompts, account model retirement, and message punctuation. |
| [releases/0.19.14.md](releases/0.19.14.md) | AgenC 0.19.14: Windows PATH on install, OpenRouter zero data retention by default, and provider balances in /usage |
| [releases/0.19.13.md](releases/0.19.13.md) | AgenC 0.19.13: abliteration.ai as a built-in provider, and agenc update finishes on slow links |
| [releases/0.19.12.md](releases/0.19.12.md) | AgenC 0.19.12: Light is the default session mode, with the Node.js 26.12.1 and undici 8.12.3 security fixes |
| [releases/0.19.11.md](releases/0.19.11.md) | AgenC 0.19.11: real costs for OpenRouter and every model in the picker |
| [releases/0.19.10.md](releases/0.19.10.md) | AgenC 0.19.10: DeepSeek V4.1 Flash-1017 by name and on OpenRouter, and --continue while a reply still streams |
| [releases/0.19.9.md](releases/0.19.9.md) | AgenC 0.19.9: a command the sandbox cuts off from the network gets one approval and runs, the first Browser call opens its page, and /status names a missing git |
| [releases/0.19.8.md](releases/0.19.8.md) | AgenC 0.19.8: the TUI starts on Windows after a one-time question about the sandbox, and simplify runs only when you ask for a review |
| [releases/0.19.7.md](releases/0.19.7.md) | AgenC 0.19.7: smaller requests in standard sessions, and retries when a provider answers with an error page |
| [releases/0.19.6.md](releases/0.19.6.md) | AgenC 0.19.6: a faster default TUI with far fewer tokens, plus Venice, Ledger and session fixes |
| [releases/0.19.5.md](releases/0.19.5.md) | AgenC 0.19.5: git status above the input, Venice AI as a provider, and input, paste and session fixes |
| [releases/0.19.4.md](releases/0.19.4.md) | AgenC 0.19.4: the daemon stops and restarts while macOS waits for folder permission, and snap browsers are skipped inside the Linux sandbox |
| [releases/0.19.3.md](releases/0.19.3.md) | AgenC 0.19.3: the Browser tool starts Chrome on macOS, an unknown tool outcome shows a review card and keeps your prompts, and the daemon no longer hangs at startup on a session folder |
| [releases/0.19.2.md](releases/0.19.2.md) | AgenC 0.19.2: on macOS `agenc daemon restart` keeps launchd as the daemon's owner, the home-folder trust card no longer lists your own settings, and the Windows installer finishes again, including in Windows PowerShell 5.1 |
| [releases/0.19.1.md](releases/0.19.1.md) | AgenC 0.19.1: no task token cap by default, and sessions started in the home folder load and save configuration |
| [releases/0.19.0.md](releases/0.19.0.md) | AgenC 0.19.0: bypass fast mode, session sandbox reuse, fewer automatic WAL checkpoints, and task budget controls |
| [releases/0.18.0.md](releases/0.18.0.md) | AgenC 0.18.0: the `/goal` session goal with independent verification, removal of the embedded editor and workbench, four new providers, and compaction that degrades instead of ending the turn |
| [releases/0.17.0.md](releases/0.17.0.md) | AgenC 0.17.0: restart-safe resumable sessions, race-safe protocol 1.2 client sync, Linux Landlock fallback, and reliable large tool-output handling |
| [releases/0.16.1.md](releases/0.16.1.md) | AgenC 0.16.1: stock-macOS installer repair, live install progress, launcher portability, and reliable supervised-process teardown |
| [releases/0.16.0.md](releases/0.16.0.md) | AgenC 0.16.0: grok-4.6 as the startup default, first-party security plugin, and recovery from stale workspace process state |
| [releases/0.15.0.md](releases/0.15.0.md) | AgenC 0.15.0: daemon port ownership and reaping, working mode-switcher keys, readable failures |
| [releases/0.14.2.md](releases/0.14.2.md) | AgenC 0.14.2: scoped stale workspace quarantine and authoritative shell effect outcomes |
| [releases/0.14.1.md](releases/0.14.1.md) | AgenC 0.14.1: emergency patch unbricking 0.13 to 0.14 daemon upgrades and surfacing failed submits |
| [releases/0.14.0.md](releases/0.14.0.md) | AgenC 0.14.0: durable recovery, scalable workflows, faster search and editing, and stronger execution safety |
| [releases/0.13.0.md](releases/0.13.0.md) | AgenC 0.13.0: unified Agent/Editor workspace, safe AI-assisted Neovim editing, and first-class Ledger verification |
| [releases/0.12.0.md](releases/0.12.0.md) | AgenC 0.12.0: monochrome terminal workbench, reliable delegated-agent admission, and zero-skip native gates |
| [releases/0.11.2.md](releases/0.11.2.md) | AgenC 0.11.2: first published self-contained Node 26 runtime, with Rocky-built compatibility bootstraps |
| [releases/0.10.0.md](releases/0.10.0.md) | AgenC 0.10.0: parallel `/swarm` routes now perform a real initial worker-spawn attempt |
| [releases/0.9.5.md](releases/0.9.5.md) | AgenC 0.9.5: accurate native-install diagnostics and an actionable Ubuntu AppArmor sandbox fix |
| [releases/0.9.4.md](releases/0.9.4.md) | AgenC 0.9.4: first-run AgenC and X / xAI sign-in, free hosted models, and actionable onboarding |
| [releases/0.9.3.md](releases/0.9.3.md) | AgenC 0.9.3: default wrapper-directory permission repair, concise installer failures, resumable exact-SHA releases, installer-only hotfix channel |
| [releases/0.9.2.md](releases/0.9.2.md) | AgenC 0.9.2: swarm workers freed from implicit runtime limits, swarm status/transcript polish, shell-quote 1.10.0 permission-parser fix, assign_task prompt matches admission |
| [releases/0.9.1.md](releases/0.9.1.md) | AgenC 0.9.1: hardened adaptive swarm orchestration (per-assignment receipts, worktree isolation, admission-gated spawn), resume-card root fix (0.9.0 burned unpublished on builder-pin drift) |
| [releases/0.8.5.md](releases/0.8.5.md) | AgenC 0.8.5: assistant text segment boundaries on the live wire, resumed sessions render replayed tools |
| [releases/0.8.4.md](releases/0.8.4.md) | AgenC 0.8.4: grok stream_idle root fix (xAI silent tool-arg generation, 600s tolerance), real ctx% + tok/s, swarm perf |
| [releases/0.8.3.md](releases/0.8.3.md) | AgenC 0.8.3: production React — fixes the long-session TUI heap OOM (dev-mode PerformanceMeasure leak) |
| [releases/0.8.2.md](releases/0.8.2.md) | AgenC 0.8.2: /ledger command + Ledger TUI indicator, /swarm mode, approval cards rebuilt as real pickers, ptyxis flicker fix |
| [releases/0.8.1.md](releases/0.8.1.md) | AgenC 0.8.1: OAuth refresh race, honest usage/rate, long-session hardening (schema v16), M5 review adoption |
| [releases/0.8.0.md](releases/0.8.0.md) | AgenC 0.8.0: the verified-change workflow (agenc run start), grok streaming resilience, picker redesign |
| [releases/0.7.3.md](releases/0.7.3.md) | AgenC 0.7.3: grok stream idle timeout, provider timeout_ms, launcher perms repair and update-deadlock fixes |
| [releases/0.7.2.md](releases/0.7.2.md) | AgenC 0.7.2: durable runs, verified distribution, TUI workbench, lifecycle and sandbox hardening |

---

## Outside `docs/` (still useful)

Tracked in the repo (safe for GitHub clones):

| Path | Summary |
| --- | --- |
| [`../README.md`](../README.md) | Product README (0.19.39) |
| [`../packages/agenc-sdk/README.md`](../packages/agenc-sdk/README.md) | SDK package readme |
| [`../runtime/eval/README.md`](../runtime/eval/README.md) | Agent-eval harness notes |
| [`../runtime/src/tui/README.md`](../runtime/src/tui/README.md) | TUI architecture (Ink fork, themes) |
| [`../runtime/src/mcp-client/README.md`](../runtime/src/mcp-client/README.md) | Outbound MCP client notes |
| [`../runtime/src/agents/v2/README.md`](../runtime/src/agents/v2/README.md) | Multi-agent v2 tools |
| [`../runtime/src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md`](../runtime/src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md) | Web-search provider config |
| [`../runtime/src/llm/providers/openai-compatible/README.md`](../runtime/src/llm/providers/openai-compatible/README.md) | Provider naming note |

Product backlog for public readers is [roadmap.md](roadmap.md).
