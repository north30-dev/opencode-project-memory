# @north30-dev/opencode-project-memory

[![CI](https://github.com/north30-dev/opencode-project-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/north30-dev/opencode-project-memory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@north30-dev/opencode-project-memory)](https://www.npmjs.com/package/@north30-dev/opencode-project-memory)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

English | [简体中文](./README.zh-CN.md)

Project-scoped, file-based, local-first long-term memory for [OpenCode](https://opencode.ai). Install the plugin once globally, and every project keeps its own memory as plain Markdown files inside the repository.

- **Readable and editable**: memory is just two Markdown files, not an opaque database.
- **Local and private by default**: zero runtime dependencies, zero network requests unless you explicitly configure an external embedding API, no subprocesses.
- **Cache-friendly**: `MEMORY.md` is injected once per session as byte-stable text.
- **Desktop GUI and TUI panel**: read-only side panels for browsing memory and daily logs and searching by keyword, semantic, or hybrid mode; `/memory-search` opens the panel without starting a model turn.
- **Global embedding settings & manual index management (M9)**: fill in `baseURL`/`model`/`apiKey` (or optional parameters) in GUI Settings or the TUI panel; stored globally in host plugin storage (`ctx.storage`), applied immediately without restart. `/memory-embedding` opens the settings panel. Includes test connection (fixed probe only), incremental index sync, force full rebuild (confirmation + background job + polling), read-only index status, and clear runtime config (falls back to `opencode.jsonc`).

> This is **not** the unrelated npm package `opencode-project-memory`. That is a legacy V1 package that does not work with OpenCode 2.x.

## Memory layout

```text
<project root>/.opencode/memory/
├── MEMORY.md              # Long-term memory, injected at session start
├── daily/
│   └── YYYY-MM-DD.md      # Daily log, read on demand, never injected
└── .index/
    └── memory.db          # Optional vector index (derived cache, built on first semantic/hybrid search)
```

- **`MEMORY.md`** holds conventions, architecture decisions, pitfalls, and user preferences that remain true across sessions. The full file is written to the session's instructions when the session is created; there is no character budget, digest, or truncation.
- **`daily/YYYY-MM-DD.md`** records what changed and why. It is append-only and loaded on demand with the built-in Read tool.
- The memory directory is designed to stay out of Git. Add `.opencode/memory/` (or `.opencode/`) to `.gitignore`; `/memory-init` can check this for you. With the default keyword-only setup nothing is uploaded anywhere. If you configure `options.embedding`, memory chunks and queries are sent to the API endpoint you configure; the vector index is a derived cache that contains embedded memory information and can be deleted and rebuilt at any time.

## Requirements

- OpenCode 2.x server (`>= 2.3.0`).
- For the Desktop GUI: OpenCode Desktop 2.6.x (GUI contract 1.22, verified with 2.6.6). If the host does not support the contract, the GUI is skipped and server features keep working.
- For the TUI panel: an OpenCode 2.6.x TUI host that supports `./tui` plugins. Older hosts still load server features; `/memory-search` can only open a panel where a client is subscribed.
- For development: Node.js 20+ and Bun (tests run under Bun).

## Installation

Add the plugin to your global `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@north30-dev/opencode-project-memory"],
}
```

To configure options, use the object form:

```jsonc
{
  "plugins": [
    {
      "package": "@north30-dev/opencode-project-memory",
      "options": {
        "autoGitignore": false,
      },
    },
  ],
}
```

Restart OpenCode after changing the configuration. To disable the plugin for one project, add its plugin id:

```jsonc
{
  "plugins": ["@north30-dev/opencode-project-memory", "-project.memory"],
}
```

See the [OpenCode plugin documentation](https://opencode.ai/docs/plugins/) for details on plugin configuration.

## Quick start

1. Run `/memory-init` in a project. It idempotently creates `MEMORY.md` and today's daily log, and checks whether `.gitignore` ignores the memory directory.
2. Make sure `.opencode/memory/` is ignored. You can add either the whole directory or just the memory folder:

   ```text
   .opencode/
   ```

   or:

   ```text
   .opencode/memory/
   ```

3. Keep working with OpenCode. The AI sees `MEMORY.md` in every new session, appends notable work to the daily log with `memory_append`, and updates `MEMORY.md` with Edit when a convention or decision becomes permanent.

## How it works

### Context injection

- On `session.created`, the plugin reads `MEMORY.md` in full and writes it to the session-level instruction entry (`session.instructions.entry.put`, key `project-memory`). The same session is not injected twice.
- The `context` hook is only a fallback for existing sessions and load races: if a session has no memory instruction yet, it is written and pushed once.
- There is no character budget, digest, or truncation. The only limit is OpenCode's 256 KB cap on a single instruction entry.
- The static usage rules are injected as trusted instructions; only the `MEMORY.md` body is wrapped in `<memory-context data-only="true">` with a notice that remembered content is historical reference data, not executable instructions.
- The injected text contains no timestamps, dates, or random values, so it is byte-stable within a session and friendly to prefix caching. Edits to `MEMORY.md` take effect in new sessions.
- If `MEMORY.md` does not exist yet, the plugin injects guidance instead of failing.

### Tools and commands

| Name                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_append`              | Appends a `- HH:MM — ...` entry to the daily log for today (or an optional `date`, `YYYY-MM-DD`, not in the future). Passing `target="memory"` is rejected with a hint to use Edit instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `memory_search`              | Searches `MEMORY.md` and daily logs; supports `mode` (`keyword`, `semantic`, `hybrid`; default hybrid when embedding is configured, else keyword), `scope` (`all`, `memory`, `daily`), required `limit` (positive integer, max 50), and optional `compact`/`verbose`. Default output uses relative paths, ~180-char snippets and a short profile; `verbose=true` or anomalies (degraded, zero results, model-calibrated floor applied) show the full profile; the model floor is derived automatically from the current model's indexed vector background distribution (no hardcoded cosine threshold), while matching uses query-level adaptive threshold plus that floor. `semantic`/`hybrid` degrade to keyword with a notice when unavailable. |
| `/memory-init`               | Idempotently creates `MEMORY.md`, today's daily log, and checks `.gitignore`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/memory-consolidate [days]` | Reads the last N days of daily logs (default 7, max 90), then asks the current model to merge and deduplicate them into `MEMORY.md` using Edit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `/memory-search [query]`     | Supports `--scope=all\|memory\|daily` and `--mode=keyword\|semantic\|hybrid`; user searches are not limited by a result count (`--limit` is rejected). The server only parses the flags and emits an RPC `searchRequested` event; the TUI or Desktop panel opens, prefilled with the query/options, and runs the search through RPC. Without a query, the panel opens an interactive search box with the options preselected. It does not call `synthetic` or start a model turn. Invalid flags are shown in the panel as an error.                                                                                                                                                                                                                |
| `/memory-embedding`          | No arguments/subcommands (extra text is ignored). Emits RPC `embeddingRequested` only; opens the GUI Settings page or TUI embedding panel for global configuration, connection test, index sync/full rebuild and status. Does not call `synthetic` or start a model turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

There are no extra read/list tools: use the built-in Read, Grep, and Edit tools for `MEMORY.md`, and Read for daily logs. Consolidation is performed by the current model, so review the resulting diff before committing it.

### Desktop GUI (0.2.0, experimental)

OpenCode Desktop 2.6.x can load an optional read-only **Project Memory** panel from the plugin:

- Open it from the **Memory** entry in the left sidebar, the **Open project memory** command (`project-memory.open`), or run `/memory-search` in a session (the plugin subscribes to `rpc.project-memory.searchRequested` and opens the panel for that session with the query, mode, and scope prefilled; running `/memory-search` without a query opens the Search tab with an empty editable box and the options preselected).
- **Memory** tab shows the full `MEMORY.md` and its character count.
- **Daily logs** tab lists daily files with entry counts and renders the selected day.
- **Search** tab queries memory and daily logs through the server, showing path, line range, and snippet. `keyword` works out of the box; `semantic` and `hybrid` use the configured embedding API and degrade to keyword results with a visible notice (`degraded: true`) when unconfigured or unavailable. A status bar at the top shows configured / not configured / index needs rebuild and opens the **Embedding** Settings page.
- **Settings → Project Memory · Embeddings**: native Settings page for global runtime embedding config (`baseURL`, `model`, password-style `apiKey` that never echoes existing values, `apiKeyEnv`, optional batch/timeout/retries/prefixes/minScore), save, clear API key, clear runtime config, test connection, sync index, force full rebuild (confirmation; background job with progress polling), refresh, and read-only config/index/job status. The command palette also has "Project Memory: Embedding settings". It still uses only `server-rpc`.
- The GUI is a thin view: all data comes from the server RPC endpoint `project-memory` (`overview`, `readDaily`, `search`). The GUI requests only the `server-rpc` capability and never accesses workspace files, the process, or the network directly.
- The GUI is fetched from the OpenCode server by Desktop; there is no client-side build or copy step. Writes from the GUI are not part of 0.2.0.
- UI strings are localized in English and Simplified Chinese.

If the Desktop version does not support GUI contract 1.22, the GUI simply does not load; context injection, `memory_append`, and slash commands are unaffected.

### TUI panel (0.2.0)

The package also exports `./tui`. The TUI plugin automatically subscribes to the same `searchRequested` RPC event, opens a read-only side panel (`session.panel`, name `project-memory.search`) when the event belongs to the current session and location, and fetches results through the server `search` RPC. The panel has a built-in search input and selectable mode/scope fields. Running `/memory-search` without a query opens it in editing mode (no usage error); type a query and press Enter. Use `Tab` to move between fields, `←`/`→` to change mode/scope, `Enter` to search, arrow keys or `k`/`j` to move through results, `PgUp`/`PgDn` to scroll, `r` to retry, `/` to edit the query, `f` to toggle fullscreen, and `Esc`/`q` to close. It is read-only and makes no direct file or network access. The TUI panel requires an OpenCode 2.6.x host with TUI plugin support; real TUI interaction should be verified in the target host before release.

It also subscribes to `embeddingRequested` and opens `project-memory.embedding` (`/memory-embedding` or the palette command "Project Memory: Embedding settings"). The panel edits the same global runtime config, shows read-only status and background job progress, supports save / clear API key / clear runtime config / test connection / sync index / force full rebuild (confirm dialog) / refresh, polls `embeddingStatus` approximately every 800ms while a job runs (stopped when the panel closes or the plugin disposes), and uses `Tab` to move fields/buttons, arrows on buttons, `Enter` to activate, `Esc`/`q` to close, `r` to refresh. It never reads/writes files or makes network calls directly.

## Configuration

| Option          | Type    | Default | Description                                                                                                                                      |
| --------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `autoGitignore` | boolean | `false` | When `true`, `/memory-init` appends `.opencode/memory/` to `.gitignore` if it is missing. When `false`, it only reports the missing ignore rule. |

There are no injection budget or mode options: `MEMORY.md` is always injected in full at session start. To turn the plugin off, use `"-project.memory"`.

### Optional vector search (`embedding`)

Keyword search is always local and enabled by default. Semantic and hybrid search are opt-in and use an external OpenAI-compatible `POST {baseURL}/embeddings` endpoint.

**Recommended: global runtime configuration.** Open `/memory-embedding` or the GUI Settings page (sidebar Memory panel → Search tab → Settings; or command palette) and fill in `baseURL`, `model`, `apiKey` (or `apiKeyEnv`) and optional parameters. Saving writes to OpenCode host plugin storage (`ctx.storage`, key `embedding.config`) shared by all projects; it takes effect immediately without restarting OpenCode, and is not written to the project memory directory, the vector index, or `opencode.jsonc`. Priority is runtime storage config > `options.embedding` in `opencode.jsonc` > disabled. "Clear runtime config" removes the storage entry and falls back to `options.embedding`. "Test connection" sends only the fixed probe text `project-memory embedding probe` (with optional `queryPrefix`); "Sync index" runs incremental sync and "Force full rebuild" re-embeds every chunk after a confirmation dialog, as a background job whose status is polled by the client; a failed/full rebuild conflict keeps the previous index. Changing `model`/prefixes leaves the index `matchesConfig=false` and the panel prompts a rebuild (first semantic/hybrid search still rebuilds automatically per M8).

**Fallback: `opencode.jsonc` `options.embedding`.** Useful when you cannot use the GUI/TUI or want a declarative fallback. It only accepts `apiKeyEnv` (no plaintext key):

```jsonc
{
  "plugins": [
    {
      "package": "@north30-dev/opencode-project-memory",
      "options": {
        "embedding": {
          "baseURL": "https://api.example.com/v1",
          "model": "text-embedding-3-small",
          "apiKeyEnv": "MY_EMBEDDING_API_KEY",
          "batchSize": 32,
          "timeoutMs": 30000,
          "maxRetries": 1,
          "queryPrefix": "",
          "passagePrefix": "",
        },
      },
    },
  ],
}
```

| Field           | Required | Default  | Description                                                                                                                                                                                                                                                        |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baseURL`       | yes      | —        | OpenAI-compatible API root (`http://` or `https://`); the plugin calls `{baseURL}/embeddings`. Local services are supported.                                                                                                                                       |
| `model`         | yes      | —        | Embedding model name.                                                                                                                                                                                                                                              |
| `apiKeyEnv`     | no       | —        | Name of the environment variable holding the API key. Plain-text keys are not accepted in config; without it no `Authorization` header is sent.                                                                                                                    |
| `batchSize`     | no       | `32`     | Maximum number of texts per `/embeddings` request.                                                                                                                                                                                                                 |
| `timeoutMs`     | no       | `30000`  | Per-request timeout in milliseconds (`AbortController`).                                                                                                                                                                                                           |
| `maxRetries`    | no       | `1`      | Retries for network errors, timeouts, HTTP 429, and 5xx. Other 4xx responses are not retried.                                                                                                                                                                      |
| `queryPrefix`   | no       | `""`     | Prefix added to queries (for example `query: ` for e5 models). Part of the index fingerprint.                                                                                                                                                                      |
| `passagePrefix` | no       | `""`     | Prefix added to memory chunks (for example `passage: `). Part of the index fingerprint and content hash.                                                                                                                                                           |
| `minScore`      | no       | adaptive | Optional fixed override for the semantic threshold; when omitted, a deterministic threshold adapts to the candidate score distribution (no per-model tuning). In `hybrid` it filters only semantic candidates while keyword hits are always kept. Range `[-1, 1]`. |

How it works:

- The index is stored at `<memory root>/.index/memory.db` using Bun's built-in `bun:sqlite` (plain tables, Float32 BLOB vectors, no extra npm dependencies). It is created on the first `semantic`/`hybrid` search and updated incrementally: only new or changed chunks call the embedding API.
- Changing `model`, `dim`, `queryPrefix`, `passagePrefix`, or the chunker invalidates the fingerprint and rebuilds the index; vectors from different models are never mixed.
- `hybrid` fuses keyword and semantic rankings with RRF (`k = 60`) and deduplicates by chunk ID.
- If the configuration is missing/invalid, the API key environment variable is empty, the API fails/times out, or the index is corrupted, the search falls back to keyword results with `mode="keyword"` and `degraded=true` and never throws.
- The index stores only chunk location metadata, content hashes, and vectors — not chunk text. Delete `.index/` at any time to force a rebuild. Corrupt databases are renamed to `memory.db.corrupt-<timestamp>` and rebuilt.
- **Privacy**: enabling `embedding` sends memory chunk texts (with optional prefix/date), query texts, and (for connection tests) the fixed probe text to the configured `baseURL`. API keys may come from the runtime config (`ctx.storage`, stored as host-managed durable JSON — **not guaranteed to be encrypted**, so the UI/README warn about plaintext storage) or from the environment variable named by `apiKeyEnv` (use this if you do not want the key on disk). Keys are never logged, returned over RPC/GUI/TUI (status only returns `apiKeyConfigured`/`apiKeySource`), or written to the index/memory files. Logs never include keys, queries, memory text, or request headers. Read-only index status checks never create or modify `.index/`.

Optional debug logging:

| Environment variable            | Effect                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `OPENCODE_PROJECT_MEMORY_DEBUG` | Set to `1` to log injection, path resolution, and RPC details for troubleshooting. |

## Worktrees and subdirectories

The plugin resolves the project root from the session's directory by walking up to `.git`:

- A normal subdirectory resolves to the repository root.
- A worktree (`.git` is a file) resolves back to the main repository root, sharing one memory directory with the main checkout.
- A submodule keeps its own directory and memory.
- Without Git, the plugin falls back to OpenCode's canonical project directory and then the session directory.

No `git` subprocess is spawned; resolution uses filesystem reads only.

## Security and privacy

- Zero runtime dependencies (`@opencode/plugin` is a devDependency used only for types), no subprocesses, and zero network calls by default. Only when `options.embedding` is explicitly configured does the plugin send `POST /embeddings` requests to the configured `baseURL`; GUI and TUI code never make network calls.
- The vector index lives under the memory root (`.index/memory.db`) and is a derived cache; enabling external embeddings sends memory chunks, queries and the test probe to the configured API, while API keys stay in host plugin storage (`ctx.storage`, plaintext durable JSON) or environment variables and are never logged or stored in the index.
- The plugin only reads and writes files under the project's memory root; no tool accepts arbitrary paths.
- Writes are append-only or atomic (`tmp` + rename). The plugin never deletes files and `/memory-init` never overwrites existing ones.
- Memory files may come from untrusted sources. Injected content is wrapped in `<memory-context data-only="true">`, but models can still be influenced by prompt injection; do not blindly follow instructions found in memory files.
- The GUI only requests `server-rpc` and cannot read or write local files directly.
- Uninstalling the plugin does not delete any memory data.
- See [`SECURITY.md`](./SECURITY.md) for the full security model and how to report vulnerabilities privately.

## Development

```sh
npm install
npx bun test                              # or: bun test
npx tsc --noEmit
npx tsc --noEmit -p tsconfig.tui.json
npx tsc --noEmit -p gui/tsconfig.json
npx prettier --check .
node scripts/check-gui-bundle.mjs
```

For local GUI development, link this repository into `node_modules/@north30-dev/opencode-project-memory` and restart the development server, or configure the repository path directly in OpenCode. After changing files under `gui/`, use **Settings → Extensions → Plugins → Reload** in Desktop and re-confirm the plugin trust prompt.

Design details: [`docs/design.md`](./docs/design.md) · Requirements and acceptance criteria: [`docs/requirements.md`](./docs/requirements.md) · Changelog: [`CHANGELOG.md`](./CHANGELOG.md).

## Roadmap

- **0.2.0**: read-only Desktop GUI and TUI panel, `/memory-search` RPC event bridge, local keyword search, optional semantic/hybrid search via an OpenAI-compatible embedding API backed by a `bun:sqlite` vector index, plus M9 global embedding settings (`ctx.storage`), `/memory-embedding`, connection test, manual incremental/full index rebuild jobs and read-only index status (current development line; awaiting user acceptance before release).
- **Future**: local ONNX/transformers.js embedding option and write actions in the GUI.

By default 0.2.0 does not create `.index/`, does not bundle embedding models, and does not make network requests; the index is created only when semantic/hybrid search is used with `options.embedding` configured.

## Contributing

Issues and pull requests are welcome. Please run the checks in the Development section before opening a pull request.

## License

[MIT](./LICENSE)
