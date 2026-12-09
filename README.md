# argus

VS Code extension: AI coding assistant with streaming tool calls, inline diff viewer,
and custom skill support. Built in TypeScript, active in 2026.

## Overview

Argus runs Claude Code or Codex conversations in a VS Code webview or browser.
The provider button beside the composer opens the account and model picker.
Switching provider starts a new conversation; existing conversations retain their
provider and can be resumed from history. Provider and model changes are saved
automatically for new conversations. Fresh settings start with Codex and GPT-6-Luna.
The permission picker remembers each provider's level separately and defaults to Full.

## Architecture

```text
React webview / browser
  <-> WebSocket server, workspace channels and conversation state
  <-> provider registry (AgentProvider + AgentSession)
       | Claude Code: existing streaming CLI execution
       | Codex: bidirectional app-server JSONL RPC over stdio
```

Adapters own native protocols, model discovery, account usage, skills and history.
The UI consumes shared events and capability descriptors. Session bindings and
selection are saved in `~/.argus/argus-provider-sessions.json` beside
`~/.argus/config.json`. Argus stores remote-access credentials and daemon
discovery in the same directory. Existing files under `~/.claude/` migrate on
first use; native provider transcripts and credentials remain with their runtimes.
`ARGUS_CONFIG`, `ARGUS_AUTH_FILE`, and `ARGUS_DAEMON_FILE` still override the
default paths.

Set `ARGUS_SUPER_NOTIFY_MODE=queue-only` in the daemon's environment to accept
and persist Workday Hub super notices without dispatching them to a native
session. Existing validation, replay and per-company backlog limits still apply.
The setting takes effect when the daemon starts; it does not establish writer
ownership or exclude older hosts. Without the setting, daemon behavior is unchanged.

For Codex, install the CLI on the **server machine** and sign in there with
`codex login`. Argus uses that login. If the executable is not on PATH, set
`ARGUS_CODEX_BIN` to its executable path before starting the server. The adapter
uses `codex app-server`; it was verified with 0.155.0-alpha.16. It discovers models
and supported effort levels from the signed-in runtime.

Codex supports text/images, command and file-change approvals, and user-input
requests. The composer offers Ask (workspace-write with on-request approvals),
Plan (read-only), and Full (unrestricted access without approval prompts).
Unsupported permission requests are rejected. A timed-out
turn is never automatically replayed. PDF input, Claude-specific usage attribution,
background-task markers and transcript tool-image preview remain Claude features.
Codex history currently lists conversations created through Argus. Provider switching
does not transfer context. Inline completions still use their existing Claude path.

Add a provider by implementing the contracts in src/backend/providers/types.ts,
registering it in registry.ts, and translating native events inside the adapter.
Do not add native protocol branches to React components. Run `npm run test:providers`
for the transport/lifecycle contract tests and the provider picker/switch Playwright
specs for the browser workflow.

## Local agent scope lookup

**Endpoint** `GET https://127.0.0.1:<trusted-https-port>/agent/scope`, over the
daemon's existing HTTPS listener. Send `Authorization: Bearer <ARGUS_AGENT_SCOPE_TOKEN>`.
The route attests the caller's own native session. Argus supplies this scope
token to execution children. It survives the initial session ID assignment and
expires on clear or replacement. A replacement execution receives a new token.

Successful requests return HTTP 200 with one of these JSON shapes.

```json
{"status":"verified","sessionId":"claude:00000000-0000-4000-8000-000000000001","company":"inventory","role":"work","goal":"stock-check"}
{"status":"unknown"}
```

The graph supplies the company and goal keys. A worker needs one matching
binding with role `work` or `review`. A coordinator with matching scope and a
direct supervisory link to an eligible worker has role `orchestrator`. Missing
or ambiguous membership returns `unknown`. These results attest current graph
membership. Company data access requires independent authorization of the graph
assignment.

Responses use `Cache-Control: no-store`. Errors include only an `error` field.
Status 400 indicates a supplied `sessionId`, 401 invalid or missing credentials,
403 a non-loopback peer, non-loopback Host or browser Origin, 405 a method other
than GET, and 503 an unavailable graph.

From a local Node tool, require `scripts/agent-scope.cjs` from the Argus checkout
or vendor the dependency-free file.

```js
const { getCallerScope } = require('./scripts/agent-scope.cjs');

async function requireCallerScope(trustedEndpoint) {
  const scope = await getCallerScope(trustedEndpoint);
  if (scope.status !== 'verified') throw new Error('Verified Argus scope required');
  return scope;
}
```

The trusted launcher supplies `trustedEndpoint = { port, certificate }` from
operator-controlled configuration. Use the daemon's HTTPS port and its exact
leaf certificate in PEM format, provisioned before launch. Keep launcher
configuration and the daemon private key outside the caller's control. Only the
scope token comes from the calling session. The helper pins the service
certificate on a fresh TLS connection before sending the bearer and validates
both response shapes. The daemon can restart on the same port with the same
certificate. A port or certificate change requires updated launcher
configuration.

Run the helper in a trusted per-session process, or pass credentials from an
authenticated per-caller transport. Resolve membership for each authorization
decision so clear and replacement take effect. A shared Hub process cannot
identify several callers from one startup environment. Treat `unknown`,
malformed replies and lookup failures as denied. The trust boundary includes the
launcher's executable and runtime configuration and the operating system's
protection of its files and processes.

## Commands

Run `yarn dev` and open `http://localhost:5173`. When the Argus daemon is running,
the browser shares live sessions with VS Code. A launch without a registered
daemon starts the watched development backend. Use `yarn dev --standalone` for
isolated backend development, or `yarn dev:daemon` for a daemon-only frontend on
`http://localhost:5174`.

| Command | Shortcut | Description |
|---------|----------|-------------|
| Argus: Open Chat | `Ctrl+Shift+A` | Open a new chat panel |
| Argus: Ask About Selection | `Ctrl+Shift+Q` | Send highlighted code with a question |
| Argus: Edit Selection with AI | - | Apply an AI edit to the selection |
| Argus: Review Selection | - | Run a code review on the selection |
| Argus: New Session | - | Start a fresh conversation |

## Features

- Streaming chat with real-time tool calls (read, write, edit, bash, grep, glob, web fetch).
- Live token counter: input and output counts update during streaming.
- Context usage pill showing how full the window is, as a share of the active model's own window (200k or 1M depending on the model, not a fixed number).
- Collapsible thinking blocks with token estimate; click to expand.
- Plan mode: dry-run exploration without file edits.
- Slash commands: built-in and custom skills from `~/.claude/skills/`.
- Model picker with live model list and per-family descriptions; model data (list, descriptions, detected CLI default) auto-refreshes daily via the daemon (`yarn update-models` to force).
- Image paste via `Ctrl+V`.
- Inline diff and file viewers next to tool calls. Codex file changes show added and removed line counts; click a path for the current file text or Diff for the saved patch. An `.html` file opens as the rendered document, painted in the panel's own theme, with its source one click away.
- Command rows use shell-specific icons and show the inner command instead of repeated PowerShell, Bash, or cmd executable paths. Hover to see the full invocation.
- Images a tool read open from the conversation itself, so a file the agent has since renamed, packaged or deleted still previews; the bytes are fetched per click instead of travelling inside the message.
- Clickable paths and URLs everywhere in messages, including code blocks: a file path opens an in-app preview (dotted underline), a URL opens in the browser.
- A path pointing at a **folder** opens a browsable listing with file-type icons and sizes, sorted folders-first like an explorer: click a sub-folder to walk in, a file to preview it, Back to walk out.
- OS toast notifications on task completion. A turn the CLI started by itself, to report a finished background task, stays silent while more are still running, so a long watch does not ping every few minutes; the one that ends the chain still notifies.
- A `✻ N` pill beside the context pill counts the background tasks running right now, for as long as they run.
- A turn the CLI started by itself says so: it opens with the report of the background task that woke it ("Background command "Watch CI until all checks complete" completed (exit code 0)") and a link to that task's output, instead of appearing out of nowhere. Its completion time is shown in a neutral colour rather than the success green while any task is still running.
- A CLI process panel, opened from the process counts in Settings > Info: every Claude CLI running on the server's machine with its pid, session, uptime, CPU and memory, grouped under the process that started each one (the daemon, a dev server, a terminal). Any single one can be terminated from its row, and a session that is mid-turn is marked as such.
- Optional idle-CLI timeout (Settings > Watchdog): a finished turn keeps its CLI alive for reuse, which costs ~250MB per abandoned panel, so a limit in seconds reclaims them. Only ever an idle process - one mid-turn is never touched - and the conversation survives, since the next message respawns with `--resume`.
- Configurable error retries (Settings > Watchdog): enter one case-insensitive regular expression per line to choose which terminal errors trigger a retry across providers. Defaults to five retries, ten seconds apart, with a model-capacity pattern; an empty list disables error retries.
- Optional connection idle timeout (Settings > Network): closes a WebSocket connection that has sat unused this long, to stop an abandoned panel showing up in "Active connections" indefinitely. A connection mid-turn is never touched, and a panel reconnects on its own once it is looked at again.
- Optional "Ask Argus" code lens above functions and classes.
- Optional inline completions (Haiku model, Copilot-style).

### Dashboard obligations

Open **Agent dashboard → Obligations** to view the Workday Hub's in-progress and upcoming summaries.
The **Refresh obligations** button fetches a fresh summary. Expand a card to see its linked Work and Review sessions.
Drag a card's move handle or use the arrow keys on the focused handle to reorder cards in their group.
Argus saves the order in the current browser or webview and reads card content from the hub.

Set `ARGUS_WORKDAY_HUB_URL` in the Argus backend's environment to the hub web inbox's loopback origin, including its listening port.
The default is `http://127.0.0.1` (standard HTTP port). Set the variable when the hub listens on another port.
Argus queries company names from its agent graph by default. Set `ARGUS_WORKDAY_HUB_COMPANIES` to a comma-separated
list of exact hub company names to use a specific set, including companies with no recorded sessions yet.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `argus.model` | _(CLI default)_ | Chat model (any CLI-supported name) |
| `argus.inlineCompletions.enabled` | `false` | Enable inline code completions |
| `argus.inlineCompletions.debounceMs` | `500` | Debounce for inline completions |
| `argus.codeLens.enabled` | `true` | Show "Ask Argus" code lens |
| `argus.bash.useIntegratedTerminal` | `true` | Run bash tool calls in integrated terminal |

## Requirements

- At least one installed, authenticated provider CLI: Claude Code (`claude` to
  log in) or Codex (`codex login`). Codex requires the `app-server` command.
- On Windows, Codex uses `ARGUS_CODEX_BIN` when set, then `codex.exe` on PATH,
  then the newest executable in the installed desktop app's local bin cache.
  This also works from terminals that do not inherit the desktop app's PATH.
- VS Code 1.85 or newer.

## Webview controls

Style buttons and selects explicitly with the VS Code theme tokens. Use the shared action button styles in `webview/src/components/shared/actionButton.module.css` for ordinary primary and secondary actions, and use scoped component styles for specialized controls. Check contrast, hover, keyboard focus, and disabled states where applicable in the VS Code panel and browser hosts. Include controls that only appear during loading, errors, or retries.

## Provider integration tests

Run `npm run test:e2e:integration -- --retries=0` for the full integration project.
Shared scenarios use the real Codex runtime by default. The fixture selects and
restores `e2e/argus.json` for each case; integration tests run with one worker.

- `@shared`: provider-independent behavior, exercised with Codex by default.
- `@codex`: native Codex capabilities and protocol behavior.
- `@claude`: Claude-specific formats, configuration or launch arguments; local
  checks still run without Claude network access.
- `@claude-live`: requires a working Claude account/network connection and is
  skipped unless `ARGUS_TEST_CLAUDE=1`. Existing unsupported AskUserQuestion cases
  remain explicitly skipped even with that switch.

Set `ARGUS_TEST_PROVIDER=claude` to exercise shared cases with Claude when access
is available. `npm run test:providers` runs the isolated app-server contract tests.
For Codex-only shared/native integration coverage, use
`npm run test:e2e:integration -- --grep "@shared|@codex" --retries=0`.

## License

Proprietary.
