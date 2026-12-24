import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { handleMessage, buildRequest, checkPublicHttpUrl, TOOLS } from "../src/server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "src", "server.mjs");

function mockFetch(status, payload, capture = {}) {
  return async (url, init) => {
    capture.url = url;
    capture.init = init;
    capture.body = JSON.parse(init.body);
    if (payload instanceof Error) throw payload;
    return { ok: status >= 200 && status < 300, status, text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)) };
  };
}

const KEY = { apiKey: "test_key_placeholder" };

test("initialize echoes a supported protocol version and server info", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(r.result.protocolVersion, "2025-03-26");
  assert.equal(r.result.serverInfo.name, "exa-local-mcp");
  assert.deepEqual(r.result.capabilities.tools, { listChanged: false });
  const r2 = await handleMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(r2.result.protocolVersion, "2025-06-18");
});

test("notifications get no response", async () => {
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("tools/list returns the five read-only tools", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(r.result.tools.map((t) => t.name), ["exa_search", "exa_get_contents", "exa_find_similar", "exa_answer", "exa_snapshot_search"]);
  for (const t of r.result.tools) assert.equal(t.annotations.readOnlyHint, true);
  assert.equal(TOOLS.length, 5);
});

test("exa_search calls /search with mapped body and shapes results", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "exa_search", arguments: { query: "open source mcp servers", num_results: 3, include_domains: ["Example.com"] } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [{ id: "a", title: "A", url: "https://example.com/a", text: "hello", image: "drop" }], requestId: "x" }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/search");
  assert.equal(cap.init.headers["x-api-key"], "test_key_placeholder");
  assert.deepEqual(cap.body, { query: "open source mcp servers", numResults: 3, includeDomains: ["example.com"], contents: { text: { maxCharacters: 4000 } } });
  assert.equal(r.result.isError, false);
  const out = JSON.parse(r.result.content[0].text);
  assert.deepEqual(out.results, [{ id: "a", title: "A", url: "https://example.com/a", text: "hello" }]);
});

test("exa_search default num results comes from env within bounds", async () => {
  process.env.EXA_DEFAULT_NUM_RESULTS = "7";
  const req = buildRequest("exa_search", { query: "q", include_text: false });
  assert.equal(req.body.numResults, 7);
  assert.equal(req.body.contents, undefined);
  delete process.env.EXA_DEFAULT_NUM_RESULTS;
});

test("exa_get_contents accepts urls or ids, not both", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "exa_get_contents", arguments: { urls: ["https://example.com/doc"] } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [{ url: "https://example.com/doc", text: "doc" }], statuses: [{ id: "https://example.com/doc", status: "success" }] }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/contents");
  assert.deepEqual(cap.body.urls, ["https://example.com/doc"]);
  assert.equal(r.result.isError, false);
  const both = await handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "exa_get_contents", arguments: { urls: ["https://example.com"], ids: ["x"] } } }, KEY);
  assert.equal(both.result.isError, true);
  const none = await handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "exa_get_contents", arguments: {} } }, KEY);
  assert.equal(none.result.isError, true);
});

test("exa_find_similar calls /findSimilar", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "exa_find_similar", arguments: { url: "https://example.com", exclude_source_domain: true } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [] }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/findSimilar");
  assert.equal(cap.body.url, "https://example.com/");
  assert.equal(cap.body.excludeSourceDomain, true);
  assert.equal(r.result.isError, false);
});

test("exa_answer calls /answer and returns citations", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "exa_answer", arguments: { query: "What is MCP?" } } },
    { ...KEY, fetchImpl: mockFetch(200, { answer: "A protocol.", citations: [{ url: "https://example.com/mcp", title: "MCP" }] }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/answer");
  assert.deepEqual(cap.body, { query: "What is MCP?", text: false });
  const out = JSON.parse(r.result.content[0].text);
  assert.equal(out.answer, "A protocol.");
  assert.equal(out.citations.length, 1);
});

test("input validation rejects bad queries, counts, and private URLs before any network call", async () => {
  let called = 0;
  const spy = async () => { called++; throw new Error("should not be called"); };
  const bad = [
    { name: "exa_search", arguments: {} },
    { name: "exa_search", arguments: { query: "   " } },
    { name: "exa_search", arguments: { query: "x".repeat(2001) } },
    { name: "exa_search", arguments: { query: "ok", num_results: 0 } },
    { name: "exa_search", arguments: { query: "ok", num_results: 26 } },
    { name: "exa_search", arguments: { query: "ok", num_results: 2.5 } },
    { name: "exa_search", arguments: { query: "ok", type: "magic" } },
    { name: "exa_search", arguments: { query: "ok", start_published_date: "not a date" } },
    { name: "exa_find_similar", arguments: { url: "http://localhost:3000" } },
    { name: "exa_find_similar", arguments: { url: "http://127.0.0.1/" } },
    { name: "exa_find_similar", arguments: { url: "http://169.254.169.254/latest/meta-data" } },
    { name: "exa_find_similar", arguments: { url: "http://10.0.0.5/" } },
    { name: "exa_find_similar", arguments: { url: "http://192.168.1.1/" } },
    { name: "exa_find_similar", arguments: { url: "http://[::1]/" } },
    { name: "exa_find_similar", arguments: { url: "file:///etc/passwd" } },
    { name: "exa_find_similar", arguments: { url: "https://user:pw@example.com/" } },
    { name: "exa_get_contents", arguments: { urls: ["https://example.com", "http://172.16.0.1/"] } },
    { name: "exa_get_contents", arguments: { ids: new Array(21).fill("id") } },
    { name: "exa_answer", arguments: { query: 42 } },
  ];
  for (const params of bad) {
    const r = await handleMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params }, { ...KEY, fetchImpl: spy });
    assert.equal(r.result.isError, true, JSON.stringify(params));
    assert.match(r.result.content[0].text, /Invalid input/);
  }
  assert.equal(called, 0);
  assert.equal(checkPublicHttpUrl("https://example.com/x"), "https://example.com/x");
});

test("unknown tool returns JSON-RPC invalid params error", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "exa_delete", arguments: {} } }, KEY);
  assert.equal(r.error.code, -32602);
});

test("unknown method returns method not found", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 12, method: "resources/list" });
  assert.equal(r.error.code, -32601);
});

test("missing key guard: no network call and clear error", async () => {
  let called = 0;
  const spy = async () => { called++; };
  const saved = process.env.EXA_API_KEY;
  delete process.env.EXA_API_KEY;
  for (const apiKey of [undefined, "", "your_exa_api_key_here"]) {
    const r = await handleMessage({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "exa_answer", arguments: { query: "q" } } }, { apiKey, fetchImpl: spy });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /EXA_API_KEY is not set/);
  }
  if (saved !== undefined) process.env.EXA_API_KEY = saved;
  assert.equal(called, 0);
});

test("Exa HTTP errors are reported without leaking the key", async () => {
  for (const [status, re] of [[401, /HTTP 401 \(check EXA_API_KEY\)/], [402, /credits exhausted/], [429, /rate limited/], [500, /HTTP 500/]]) {
    const r = await handleMessage({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "exa_search", arguments: { query: "q" } } }, { ...KEY, fetchImpl: mockFetch(status, { error: "upstream" }) });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, re);
    assert.doesNotMatch(r.result.content[0].text, /test_key_placeholder/);
  }
});

test("timeout aborts and reports", async () => {
  process.env.EXA_TIMEOUT_MS = "1000";
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); }));
  const r = await handleMessage({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "exa_search", arguments: { query: "q" } } }, { ...KEY, fetchImpl: hang });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /timed out after 1000 ms/);
  delete process.env.EXA_TIMEOUT_MS;
});

test("stdio smoke: spawn server, initialize, list tools, call without key, bad JSON", async () => {
  const env = { ...process.env };
  delete env.EXA_API_KEY;
  const child = spawn(process.execPath, [serverPath], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const send = (o) => child.stdin.write((typeof o === "string" ? o : JSON.stringify(o)) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "exa_search", arguments: { query: "test" } } });
  send("{not json");
  await new Promise((r) => setTimeout(r, 800));
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 4);
  assert.equal(lines[0].result.serverInfo.name, "exa-local-mcp");
  assert.equal(lines[1].result.tools.length, 5);
  assert.equal(lines[2].result.isError, true);
  assert.match(lines[2].result.content[0].text, /EXA_API_KEY is not set/);
  assert.equal(lines[3].error.code, -32700);
  assert.equal(err, "");
});

// ---- v1.1.0: exa_snapshot_search ----

test("initialize reports server version 1.1.0", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 20, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(r.result.serverInfo.version, "1.1.0");
});

test("tools/list includes exa_snapshot_search as a read-only tool", async () => {
  const r = await handleMessage({ jsonrpc: "2.0", id: 21, method: "tools/list" });
  const t = r.result.tools.find((x) => x.name === "exa_snapshot_search");
  assert.ok(t);
  assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(t.inputSchema.required, ["snapshot_as_of"]);
});

test("exa_snapshot_search query mode puts snapshotAsOf inside contents on /search", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "exa_snapshot_search", arguments: { query: "python release notes", snapshot_as_of: "2026-07-01", num_results: 3, include_domains: ["Python.org"] } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [{ id: "a", url: "https://www.python.org/downloads/", title: "Download", highlights: ["## Releases"], image: "drop" }] }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/search");
  assert.deepEqual(cap.body, { query: "python release notes", numResults: 3, includeDomains: ["python.org"], contents: { highlights: true, snapshotAsOf: "2026-07-01" } });
  assert.equal(r.result.isError, false);
  const out = JSON.parse(r.result.content[0].text);
  assert.equal(out.mode, "search");
  assert.equal(out.snapshot_as_of, "2026-07-01");
  assert.deepEqual(out.results, [{ id: "a", url: "https://www.python.org/downloads/", title: "Download", highlights: ["## Releases"] }]);
});

test("exa_snapshot_search contents mode puts snapshotAsOf at the top level of /contents", async () => {
  const cap = {};
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "exa_snapshot_search", arguments: { urls: ["https://www.python.org/downloads/source/"], snapshot_as_of: "2026-06-01T00:00:00Z", content: "both", max_characters: 500 } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [{ url: "https://www.python.org/downloads/source/", text: "old" }], statuses: [{ id: "https://www.python.org/downloads/source/", status: "success", source: "cached" }] }, cap) },
  );
  assert.equal(cap.url, "https://api.exa.ai/contents");
  assert.deepEqual(cap.body, { urls: ["https://www.python.org/downloads/source/"], text: { maxCharacters: 500 }, highlights: true, snapshotAsOf: "2026-06-01T00:00:00Z" });
  const out = JSON.parse(r.result.content[0].text);
  assert.equal(out.mode, "contents");
  assert.equal(out.statuses[0].source, "cached");

  const cap2 = {};
  await handleMessage(
    { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "exa_snapshot_search", arguments: { ids: ["abc"], snapshot_as_of: "2026-06-01", content: "none" } } },
    { ...KEY, fetchImpl: mockFetch(200, { results: [] }, cap2) },
  );
  assert.deepEqual(cap2.body, { ids: ["abc"], snapshotAsOf: "2026-06-01" });
});

test("exa_snapshot_search validates dates, modes, search types, and private URLs before any network call", async () => {
  let called = 0;
  const spy = async () => { called++; throw new Error("should not be called"); };
  const bad = [
    { query: "q" },
    { query: "q", snapshot_as_of: "July 1 2026" },
    { query: "q", snapshot_as_of: "2026-02-30" },
    { query: "q", snapshot_as_of: "2026-6-1" },
    { query: "q", snapshot_as_of: "2026-06-01T00:00:00" },
    { query: "q", snapshot_as_of: "2026-06-01T25:00:00Z" },
    { query: "q", snapshot_as_of: 20260601 },
    { snapshot_as_of: "2026-06-01" },
    { query: "q", urls: ["https://example.com"], snapshot_as_of: "2026-06-01" },
    { query: "q", snapshot_as_of: "2026-06-01", type: "deep" },
    { query: "q", snapshot_as_of: "2026-06-01", content: "summary" },
    { urls: ["http://127.0.0.1/"], snapshot_as_of: "2026-06-01" },
    { urls: ["http://169.254.169.254/latest"], snapshot_as_of: "2026-06-01" },
    { urls: ["http://10.1.2.3/"], snapshot_as_of: "2026-06-01" },
    { urls: ["file:///etc/passwd"], snapshot_as_of: "2026-06-01" },
    { urls: ["https://example.com"], snapshot_as_of: "2026-06-01", num_results: 3 },
  ];
  for (const args of bad) {
    const r = await handleMessage({ jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "exa_snapshot_search", arguments: args } }, { ...KEY, fetchImpl: spy });
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.match(r.result.content[0].text, /Invalid input/);
  }
  assert.equal(called, 0);
});

test("exa_snapshot_search missing key guard sends no request", async () => {
  let called = 0;
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 26, method: "tools/call", params: { name: "exa_snapshot_search", arguments: { query: "q", snapshot_as_of: "2026-06-01" } } },
    { apiKey: "", fetchImpl: async () => { called++; } },
  );
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /EXA_API_KEY is not set/);
  assert.equal(called, 0);
});

test("exa_snapshot_search explains a plan that does not include Snapshot", async () => {
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 27, method: "tools/call", params: { name: "exa_snapshot_search", arguments: { query: "q", snapshot_as_of: "2026-06-01" } } },
    { ...KEY, fetchImpl: mockFetch(403, { error: "SNAPSHOT_NOT_ON_PLAN" }) },
  );
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /HTTP 403 \(Exa Snapshot is not included on this Exa plan\)/);
});

test("existing tools never send snapshotAsOf", () => {
  assert.equal(JSON.stringify(buildRequest("exa_search", { query: "q" }).body).includes("snapshotAsOf"), false);
  assert.equal(JSON.stringify(buildRequest("exa_get_contents", { urls: ["https://example.com"] }).body).includes("snapshotAsOf"), false);
});
