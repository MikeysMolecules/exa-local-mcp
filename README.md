# exa-local-mcp

A small local MCP server that gives an MCP client access to the Exa API over stdio. It runs on your own machine as a child process of the client. It has no dependencies and needs only Node.js 18 or newer.

## What it does

| Tool | Exa endpoint | Purpose |
|---|---|---|
| `exa_search` | `POST /search` | Search the web and return ranked results, with page text by default |
| `exa_get_contents` | `POST /contents` | Get extracted text for Exa result ids or public URLs |
| `exa_find_similar` | `POST /findSimilar` | Find pages similar to a public URL |
| `exa_answer` | `POST /answer` | Answer a question with citations |

All four tools are read only.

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

## Test

```bash
node --test test/
```

The tests mock all HTTP calls, so they make no live Exa requests and cost nothing.

## License

MIT. Copyright (c) 2026 Michael York / Intergalactic Services Unlimited.
