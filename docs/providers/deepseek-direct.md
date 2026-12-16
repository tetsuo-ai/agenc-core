# Direct DeepSeek in AgenC

Since [December 14, 2026](https://api-docs.deepseek.com/updates/), the native
`deepseek` provider runs DeepSeek V4.1 Flash-1214 under the default ID
`deepseek-flash`. Saved sessions using `deepseek-v4-flash` or
`deepseek-v4-flash-vision-exp` reach that same model at the same price.
`deepseek-v4-pro` still serves V4 Pro-0813. Third-party routes have separate contracts.

Both [API models](https://api-docs.deepseek.com/api/list-models/) have a
1,048,576-token context and a 393,216-token output ceiling. AgenC asks for
64,000 output tokens by default. An explicit `max_output_tokens` sets the
per-call budget within those limits. Reasoning and tool arguments use that budget.
Both models offer Low, High and Max effort. High is the default.

AgenC enables thinking by default. Recovery can turn it off for a retry.
Ordinary function requests omit `tool_choice`, `parallel_tool_calls` and
temperature. With [App web tools](https://api-docs.deepseek.com/guides/web_tools/)
enabled, a required choice becomes `tool_choice: "auto"`.
AgenC replays `reasoning_content` only for messages from the same provider
and model. Tool arguments
must finish streaming before execution. `deepseek-flash` accepts image
input. Pro takes text only. Flash can return several function calls together.
AgenC matches each result to its call ID. The normal endpoint uses automatic
tool selection and omits the beta strict flag. See [Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/).

DeepSeek supports [Computer Use](https://api-docs.deepseek.com/guides/computer_use/)
on Flash-1214 and later models. Older models are not recommended.
A client must capture screens and perform actions. Selecting Flash alone
grants no control over apps.

Native tool-enabled requests retain matching provider-owned reasoning even
when the visible assistant body is empty. This includes output-cap responses
followed by recovery and re-enabled thinking, so appending a continuation does
not remove an earlier reasoning message from the cached prefix. This follows
[DeepSeek's reasoning replay contract](https://api-docs.deepseek.com/guides/thinking_mode/).
`AGENC_DEEPSEEK_REASONING_ONLY_REPLAY=0` disables this retention for diagnostics.
Only matching provider and model provenance permits retention; returned text
is replayed unchanged, including during thinking-off recovery.
Token admission counts retained reasoning. The session captures the switch
at ingress rather than reading mutable process environment during a turn.

On Node, native DeepSeek uses HTTP/1.1 through the existing dispatcher without
changing its TLS or proxy policy. The HTTP/2 fetch path can queue a POST body
behind another streaming response: a Low request was observed waiting 44 seconds
before its body was sent while a High conversation ran. The provider-scoped
transport lets separate conversations use concurrent HTTPS connections. Explicit
`fetchImpl` transports remain authoritative, and Bun keeps its native stack.
The regression test keeps one verified HTTPS response open and requires a second
POST to finish before the first is released.

The same rule applies to DeepSeek through AgenC's managed gateway, constructed
by `buildManagedGatewayProvider`, rather than the ordinary OpenRouter adapter.
Its internal model key is prefixed `openrouter/deepseek/`. Both direct and
managed construction paths are exercised against the verified HTTPS fixture.
Managed admission, idempotency, credit reservations and route policy remain
owned by the backend. This transport change does not relax those controls.

Managed DeepSeek also preserves its returned plaintext `reasoning` when runtime
reminders or a later user message follow tool results. The earlier adjacent-only
rule discarded it at those boundaries. Replay remains restricted to the same
provider and exact model; it does not copy reasoning to another route.
The managed wire tests cover streaming and complete responses at Low/High/Max,
with both runtime reminders and subsequent user requests between calls.
This follows the [OpenRouter reasoning continuity contract](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#preserving-reasoning).

Generated context following a tool result is included in that result's wire
message for managed DeepSeek. A standalone user-role reminder started a new
turn on the hosted route and the model repeatedly abandoned the actual task.
Only the runtime's `user_context` marker permits this projection; user-authored
reminder text remains a user message. The context is never promoted to system
authority. Canonical history, original tool evidence, and other providers keep
their existing representation. Tests use the actual attachment renderer for
deferred MCP discovery and check that subsequent human instructions remain
separate.

Desktop can send the internal `session.applyConfig` request with an exclusive
`reasoningEffort` field before a turn. It validates the selected model's
native levels, rejects a running turn, records the durable runtime setting,
and changes neither permission policy nor disk configuration. It cannot be
combined with `profile` or `reload`. `reasoningEffort: null` clears the
session's effort so the model runs at its default; daemons that accept it
advertise `session.applyConfig.reasoningEffortClear`. Desktop must wait for acknowledgement
and reapply the captured selection after a cold resume.

The provider contract tests cover native effort, explicit output overrides,
reasoning provenance, and streaming tool continuation. Runner and dispatcher
tests cover the idle-session update and its validation. Desktop generates
its model metadata from `runtime/src/llm/registry/deepseek-api.ts` using
`scripts/generate-deepseek-models.mjs` in the Desktop repository.

Provider references checked on 2026-12-14

- https://api-docs.deepseek.com/guides/thinking_mode/
- https://api-docs.deepseek.com/quick_start/pricing/
- https://api-docs.deepseek.com/guides/kv_cache/

Native DeepSeek Light sessions publish their core tools and the `write_stdin` and `kill_process` companions from the first request, in a compact form: `exec_command` with `cmd`, `workdir`, `timeoutMs`, `background`, `yield_time_ms`, `max_output_tokens` and the approval fields `sandbox_permissions`, `justification` and `prefix_rule`; `write_stdin` with `session_id`, `chars`, `yield_time_ms`, `max_output_tokens`, `sandbox_permissions` and `justification`; `kill_process` with shorter text; and the short `FileRead` and `system.searchTools` schemas. Starting, polling or stopping a shell process therefore keeps the tool catalog stable for prompt caching. The fields the compact schemas leave out (`tty`, `login`, `shell`, `detach`, `additional_permissions`, PDF `pages`, `dense_line_numbers` and the search filters) are still accepted. Selecting `exec_command`, `write_stdin`, `kill_process`, `FileRead` or `system.searchTools` through `system.searchTools`, or a sandbox notice that advises escalation, switches the session once to the full core schemas. The switch is saved with the conversation when it happens, so a resumed or restarted session keeps the catalog it last sent, also after a crash in the turn that switched; a Light sub-agent starts from its parent's catalog and switches on its own selections and notices. Disabled tools stay disabled, and execution permissions are unchanged. Loading a genuinely new tool can still change the catalog and incur a cold cache boundary.

Native DeepSeek sessions keep every sent tool result unchanged until compaction instead of clearing older results, so a growing session keeps its cached prefix. Other providers keep clearing old tool output when it grows past a share of the context window.

Images are normalized when read or attached, preserving inspection resolution up to 1568 pixels and using a smaller high-quality encoding where possible. Admitted images stay unchanged while new images fit the 6 MiB image budget. When a new image does not fit, the oldest images leave the request in one batch, down to half the budget, and the new image is sent, so the cached prefix changes once per batch. The current turn's images leave last. An image that leaves after a request showed it is replaced by a short note saying the model already saw it and asking it to record what it needs from each image as it goes, instead of inviting it to read the image again. An image no request showed, such as one a text-only model never received, keeps the neutral note. Which images a request showed is saved with the conversation as image digests, so a resumed or restarted session gives an evicted image the same note as before. The images themselves are saved too: secret redaction's base58 wallet-key rule does not apply to the base64 body of an image block that is a complete PNG, JPEG, GIF or WebP image, so a restarted session keeps the screenshots it was showing (every other rule still applies, and a body that does not validate is redacted as text). Image pressure does not trigger an extra summary call. If natural compaction removes an image before any request showed it to the model, its recovery notice names the missing source. Every request since the last compaction counts while the image is still in the conversation, so a request to a text-only model in between does not make an image the model already saw look unseen. An image that left the conversation, through /clear or a manual compaction, stops counting at the next request. An image that a request carried only behind a budget note, because it did not fit or exceeds the limit, counts as shown, since the model read that note, and it is not named again. The notice needs that evidence from the running session: a resumed session or a restarted daemon sends none, and neither do images the model cannot view or that are not valid images. Durable secret redaction remains in effect.

## App server web tools

Flash sessions can opt into DeepSeek's server-side web search and URL reading. Set both switches:

```toml
web_search = "on"

[providers.deepseek]
app_tools = true
```

The session environment can override them with `AGENC_WEB_SEARCH=on` and
`AGENC_DEEPSEEK_APP_TOOLS=on` (`off` disables App tools). This defaults off.
Full and lean requests replace `WebSearch` and `web_fetch` with `deepseek_web_search`
and `deepseek_read_url`, while keeping coding functions. Both web tools must be available
in the session catalog; explicit ask/deny or domain web rules keep the local path.
The standalone Search/Fetch settings below retain their meanings.

Mixed server and local tools require thinking mode. The transcript shows server steps and
cited sources, and subsequent native requests replay the signed provider blocks unchanged.
Search history does not preserve earlier thinking; URL pages survive through their signatures.
Since [November 18, 2026](https://api-docs.deepseek.com/quick_start/pricing/),
these server tools incur only token charges. The `webSearchRequests` field
records operation counts for display. The standalone APIs below keep their per-call fees.
App tools have a per-step output cap, so hard token or dollar budget admission rejects them.
See the [dated API contract and live findings](../models/deepseek-app-tools-2026-11.md).

## Web search

In a `deepseek` session the WebSearch tool searches through DeepSeek's Search
API (`POST /v1/tools/search`, DeepSeek's own engine) with the session's key.
The API takes no model, so it serves `deepseek-flash` and `deepseek-v4-pro`
alike. The Responses API's `web_search` tool works only on Pro. The optional
Chat Completions web tools above use separate names.

A search runs only when the model calls WebSearch. The request carries the
model's query and a result count, nothing else from the conversation. The
query is cut at a word boundary to DeepSeek's 128-character limit (the result
then shows the text sent as `query_sent`), and `allowed_domains` and
`blocked_domains` are sent as `site:` and `-site:` operators when they fit and
are also applied to the results. The model receives each result's title, URL,
snippet, publication date, site name and DeepSeek's summary, capped at 600
characters, under `source: "deepseek_search"`, so its answer can cite them.

Each successful search costs $0.75 per 1,000; a search with no results is free.
The charge is counted in the session cost as the WebSearch call's own price,
and the results count as ordinary input on the next model call.

`[providers.deepseek] web_search` sets it in `config.toml`, and
`AGENC_DEEPSEEK_WEB_SEARCH` in the session environment wins over it:

| Value | Behavior |
| --- | --- |
| unset (default) | On when the session uses DeepSeek's own API host (`https://api.deepseek.com`) and no `tools_config.web_search_endpoint` or `AGENC_WEB_SEARCH_ENDPOINT` is set |
| `true` / `1` | On for any DeepSeek base URL (its `/v1/tools/search` path), ahead of a configured search endpoint |
| `false` / `0` | Off; WebSearch uses the configured endpoint or DuckDuckGo |

If a search fails (an HTTP error such as 402 for insufficient balance, a
timeout or a network error) or finds nothing, WebSearch continues with its
usual chain, the configured endpoint and then DuckDuckGo, and the result
carries `deepseek_search_fallback` with the reason. The TUI shows it on the
WebSearch row, for example `8 results via DuckDuckGo (DeepSeek search: HTTP
404: Not Found)`; a row from DeepSeek reads `8 results via DeepSeek search`,
and ctrl+o lists each source's title and URL. The first failure in a session
is also recorded as a `deepseek_web_search_failed` warning event for the
daemon log and SDK clients. Other providers' sessions are unchanged.

Provider references checked on 2026-10-19:

- https://api-docs.deepseek.com/guides/search
- https://api-docs.deepseek.com/api/search
- https://api-docs.deepseek.com/guides/responses_api
- https://api-docs.deepseek.com/quick_start/pricing/

## Web fetch

In a `deepseek` session the `web_fetch` tool can read pages through
DeepSeek's Fetch API (`POST /v1/tools/fetch`) with the session's key.
DeepSeek's servers load the page and return its title and its content as
Markdown. Like Search, the API takes no model, so it serves `deepseek-flash`
and `deepseek-v4-pro` alike.

DeepSeek follows redirects on its own servers and does not report them, so
AgenC can check only the starting URL. The local fetcher checks every
redirect: it stays on the same host, refuses plain http, and keeps a
preapproved URL's redirects inside the preapproved scope. A page DeepSeek
reaches through a redirect is therefore never checked against your
`web_fetch` rules. For that reason DeepSeek fetch is used only when no
per-domain decision exists to bypass:

- the session's permission mode is "never asks" (`bypassPermissions`, for
  example `--bypass-approvals`), so no domain needs an approval, and
- no `web_fetch` rule is in effect after settings loading: no allow, ask or
  deny rule, by domain or for the whole tool. A rule that settings loading
  discards (for example an allow rule from project settings) has no effect on
  either fetcher and does not count.

Every other session, including the default "asks first" mode, keeps the
local fetcher for every page. A sub-agent decides from its own session: its
own provider, key, permission mode and rules, never its parent's.

Because DeepSeek's servers fetch the page, the only request that leaves your
machine goes to the session's DeepSeek host (`api.deepseek.com`). Local
network controls such as an HTTP proxy, an egress filter or a firewall rule
for the page's host see only that request, and the page's host sees
DeepSeek's servers, not you. If those controls must apply to page fetches,
turn the setting off (below).

A fetch runs only when the model calls `web_fetch`, and the request carries
the URL and nothing else from the conversation. Every check the local fetcher
runs before it fetches still runs first on the starting URL: the permission
check, the https upgrade, the refusal of URLs with a username or password,
and the refusal of private, loopback and link-local addresses. A URL then
goes to DeepSeek only when its host is a public DNS name: no IP address, no
single-label name, no `localhost`, `.local`, `.internal`, `.lan`,
`.home.arpa` or similar name, at most 8,192 characters, and a name that does
not resolve to a private, loopback or link-local address on your machine.
URLs on AgenC's built-in list of preapproved documentation sites also stay
with the local fetcher. Anything else takes the local fetcher under its usual
rules, which refuse it when they would have refused it before.

The model sees the same result shape as for a local fetch: the page text is
capped at `max_chars` with the same `[truncated N chars]` marker, a `prompt`
runs against large pages the same way (the full text is saved to disk), and
the result carries `source: "deepseek_fetch"`, the page `title` (cut to 200
characters, which also sets `truncated`), `rendered_as: "markdown"` and
`ok: true`. DeepSeek does not report the origin's HTTP status, final URL or
content type, so those fields are absent rather than guessed.

Each successful fetch costs $0.75 per 1,000 (DeepSeek bills an HTTP 200 that
carries page content); failures, empty pages and timeouts are free. AgenC
counts the charge in the session cost as the `web_fetch` call's own price
once it holds non-empty page content; a response that stalls, breaks off,
is too large or has no content is not counted. A call reserves the fee in
the run budget only when it would use DeepSeek, so a fetch that stays local
needs no budget. The page counts as ordinary input on the next model call.

`[providers.deepseek] web_fetch` sets it in `config.toml`, and
`AGENC_DEEPSEEK_WEB_FETCH` in the session environment wins over it. Both
apply only where the permission conditions above hold:

| Value | Behavior |
| --- | --- |
| unset (default) | On when the session uses DeepSeek's own API host (`https://api.deepseek.com`) |
| `true` / `1` | On for any DeepSeek base URL (its `/v1/tools/fetch` path, keeping a proxy's path prefix) |
| `false` / `0` | Off; `web_fetch` fetches every page from your machine |

```toml
[providers.deepseek]
web_fetch = false
```

The call's timeout (30 seconds unless the model sets `timeout_ms`, at most
120) covers the DeepSeek attempt as a whole: resolving the URL's host, the
request, and one retry of a 408, 429 or 5xx answer after a short wait
(DeepSeek's `Retry-After`, at most two seconds). If a fetch fails (an HTTP
error such as 402 for insufficient balance or 404 when DeepSeek could not get
usable content, the timeout, or a network error) or returns an empty page,
`web_fetch` continues with the local fetcher, which gets its own timeout, and
the result carries `deepseek_fetch_fallback` with the reason. The TUI shows
the outcome on the `web_fetch` row: `65 lines via DeepSeek fetch` from
DeepSeek, or `1 line via local fetch (DeepSeek fetch: HTTP 404: failed to
fetch URL)` after a fallback, also when the local fetch fails too; ctrl+o
adds the page title and URL. The first failure in a session is also recorded
as a `deepseek_web_fetch_failed` warning event for the daemon log and SDK
clients. Other providers' sessions are unchanged.

Provider references checked on 2026-10-30:

- https://api-docs.deepseek.com/guides/search
- https://api-docs.deepseek.com/api/fetch
