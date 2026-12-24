# exa-local-mcp

> Powered by [Exa](https://exa.ai), the default web search and historical snapshot provider for local AI agents.

A small local MCP server that gives an MCP client access to the Exa API over stdio. It runs on your own machine as a child process of the client. It has no dependencies and needs only Node.js 18 or newer.

## What is new in v0.2.0

* New read only tool `exa_snapshot_search`, which uses [Exa Snapshot](https://exa.ai/docs/search/snapshot) to search or read pages as they were stored by a date you choose.
* New zero dependency benchmark, `npm run benchmark`, that measures how many tokens a focused extract uses compared with raw page HTML and visible page text on real developer docs pages.
* The four existing tools are unchanged.

## What it does

| Tool | Exa endpoint | Purpose |
|---|---|---|
| `exa_search` | `POST /search` | Search the web and return ranked results, with page text by default |
| `exa_get_contents` | `POST /contents` | Get extracted text for Exa result ids or public URLs |
| `exa_find_similar` | `POST /findSimilar` | Find pages similar to a public URL |
| `exa_answer` | `POST /answer` | Answer a question with citations |
| `exa_snapshot_search` | `POST /search` or `POST /contents` with `snapshotAsOf` | Search or read pages as stored by a past date |

All five tools are read only.

## Install

```bash
git clone https://github.com/MikeysMolecules/exa-local-mcp.git
cd exa-local-mcp
node --version   # must be 18 or newer
node --test test/
```

There is nothing to install with npm. The server uses only Node.js built in modules.

## Configure

Get an API key from the Exa dashboard and pass it to the server as the `EXA_API_KEY` environment variable. See `.env.example` for the variable names. Do not commit a real key.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `EXA_API_KEY` | yes | none | Your Exa API key. Without it, tool calls return a clear error and no request is sent. |
| `EXA_DEFAULT_NUM_RESULTS` | no | `5` | Default result count, clamped to 1 through 25 |
| `EXA_TIMEOUT_MS` | no | `20000` | Per request timeout, clamped to 1000 through 60000 |

## Use with an MCP client

Most desktop MCP clients use a JSON config like this:

```json
{
  "mcpServers": {
    "exa-local": {
      "command": "node",
      "args": ["/absolute/path/to/exa-local-mcp/src/server.mjs"],
      "env": { "EXA_API_KEY": "your_exa_api_key_here" }
    }
  }
}
```

### Grok Bot

In the Grok Bot desktop app, open `Connect apps`, choose `Add a custom connector` at the bottom, enter a name, pick the `Command` type, and fill in:

* Command: `node`
* Arguments: `/absolute/path/to/exa-local-mcp/src/server.mjs`

Then choose `Add plugin`. Set `EXA_API_KEY` for that command in the connector settings if your version offers environment variables. Note that Grok Bot runs stdio (local command) servers on the Bot's cloud computer, and a server started there is available to every Bot on the account, according to the Grok Bot MCP support docs. Put the repo on that computer first.

## Historical snapshots with exa_snapshot_search

Exa Snapshot pins a request to the newest stored version of each page by a cutoff date. The parameter names and date format below follow the official docs at [exa.ai/docs/search/snapshot](https://exa.ai/docs/search/snapshot) and the [Exa OpenAPI spec](https://exa.ai/docs/exa-spec.yaml).

* `snapshot_as_of` is required. Use an ISO 8601 date (`YYYY-MM-DD`, read as midnight UTC) or an ISO 8601 date time with a zone (`2026-06-01T00:00:00Z`).
* With `query`, the server calls `POST /search` and sends `snapshotAsOf` inside `contents`, as the docs specify. Optional `type` is `auto` (default) or `lite`, the two search types Snapshot supports. `num_results`, `include_domains` and `exclude_domains` also work.
* With `urls` or `ids` (exactly one of them), the server calls `POST /contents` and sends `snapshotAsOf` at the top level.
* `content` chooses what comes back from the stored version: `highlights` (default), `text`, `both`, or `none`.
* The server never sends `livecrawl`, `livecrawlTimeout`, `maxAgeHours`, or `subpages`, because Exa rejects them together with `snapshotAsOf`.
* Plan limits: according to the Exa docs, Snapshot is not included on the free Starter plan (requests return HTTP 403 `SNAPSHOT_NOT_ON_PLAN`), Developer and Growth plans can look back 8 months, and Enterprise plans can query all stored history. Snapshot requests are billed like normal Search or Contents requests.

Example tool calls (JSON arguments for `tools/call`):

```json
{ "name": "exa_snapshot_search", "arguments": { "query": "latest stable Python release notes", "snapshot_as_of": "2026-07-01", "num_results": 3 } }
```

```json
{ "name": "exa_snapshot_search", "arguments": { "urls": ["https://www.python.org/downloads/source/"], "snapshot_as_of": "2026-06-01", "content": "text" } }
```

The same server command works in every stdio MCP client. Client setup differs only in where the command is entered:

* **Claude Desktop**: add the `mcpServers` entry above to `claude_desktop_config.json`.
* **Cursor**: add the same `mcpServers` entry to `.cursor/mcp.json` in a project or `~/.cursor/mcp.json`.
* **LM Studio**: add the same `mcpServers` entry to the LM Studio `mcp.json` file.
* **Ollama based clients** that support MCP servers (for example through an MCP bridge or an MCP capable app) start the server with command `node` and argument `/absolute/path/to/exa-local-mcp/src/server.mjs`, with `EXA_API_KEY` in its environment. Ollama itself runs the local model; the MCP client passes tool results to it.

## How it works

```
MCP client  <-- stdio, newline delimited JSON-RPC 2.0 -->  src/server.mjs  -- HTTPS -->  api.exa.ai
```

* Transport: stdio only. The server opens no network port.
* Protocol: `initialize`, `ping`, `tools/list`, `tools/call`. Supported protocol versions are 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05.
* Input checks: queries are capped at 2000 characters, result counts at 25, and id or URL lists at 20 items. URLs must be public http or https. Localhost, private, loopback, link local and metadata addresses, other schemes, and URLs with credentials are rejected before any request is sent.
* Timeouts: every Exa request has a timeout.
* Errors: Exa HTTP errors such as 401, 402 and 429 are returned as tool errors with a short explanation. The API key is never included in output.
* Privacy: no telemetry, no analytics, no logging, and nothing written to disk. Requests go only to `api.exa.ai`.

## Token savings benchmark

`scripts/benchmark-tokens.mjs` compares three ways of giving a page to a local model:

1. Raw HTML, exactly as downloaded.
2. Visible text, after removing scripts, styles and tags.
3. A focused extract. In offline mode this is the page title plus each heading with the first paragraph or code block under it, capped at 2500 characters. In live Exa mode it is the highlights returned by Exa `POST /contents`.

```bash
npm run benchmark
# or: node scripts/benchmark-tokens.mjs
# custom pages: node scripts/benchmark-tokens.mjs --urls https://example.com/a,https://example.com/b

# live Exa highlights instead of the offline extract (uses your Exa key and Exa credits)
EXA_API_KEY=your_exa_api_key_here npm run benchmark

# optional: ask a local Ollama model for its own prompt token counts
OLLAMA_HOST=http://127.0.0.1:11434 OLLAMA_MODEL=gemma3 npm run benchmark
```

Results are written to `benchmarks/token-savings-latest.json` and `benchmarks/token-savings-latest.md`.

### Measured results

Run on 2026-12-24T04:38:50.029Z in mode `offline_html_vs_structured_extract` (no `EXA_API_KEY` was set, so the focused column is the offline structured extract, not Exa highlights). Token counts are estimates: `chars/4` is `Math.ceil(chars / 4)`, and the word based estimate is `Math.ceil(words * 1.3)`. They are not output from a model tokenizer. The offline extract is capped at 2500 characters, so its size stays near that cap on long pages.

| URL | HTTP | Raw HTML chars | Raw HTML tokens (chars/4) | Visible text chars | Visible text tokens (chars/4) | Focused chars | Focused tokens (chars/4) | Focused vs raw HTML | Focused vs visible text |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| https://nodejs.org/api/fs.html | 200 | 1129918 | 282480 | 273393 | 68349 | 2500 | 625 | 99.8% | 99.1% |
| https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map | 200 | 179237 | 44810 | 12328 | 3082 | 2503 | 626 | 98.6% | 79.7% |
| https://www.typescriptlang.org/docs/handbook/2/everyday-types.html | 200 | 325046 | 81262 | 30896 | 7724 | 2497 | 625 | 99.2% | 91.9% |
| https://docs.python.org/3/library/json.html | 200 | 116145 | 29037 | 27407 | 6852 | 2285 | 572 | 98% | 91.7% |
| https://www.sqlite.org/lang_select.html | 200 | 2035674 | 508919 | 37973 | 9494 | 2503 | 626 | 99.9% | 93.4% |
| **Total (5 pages)** | | **3786020** | **946508** | **381997** | **95501** | **12288** | **3074** | **99.7%** | **96.8%** |

Word based estimates, totals: raw HTML 306589, visible text 79480, focused 2594.

In short, on these five pages the focused extract used about 99.7% fewer estimated tokens than raw HTML and about 96.8% fewer than visible text. Live Exa highlights were not measured in this run.

## Test

```bash
node --test test/
```

The tests mock all HTTP calls, so they make no live Exa requests and cost nothing.

## License

MIT. Copyright (c) 2026 Michael York / Intergalactic Services Unlimited.
