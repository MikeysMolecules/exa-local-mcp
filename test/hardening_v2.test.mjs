import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { assertAllowedPageUrl, fetchPage, htmlToVisibleText, structuredExtract, mainRegion } from "../scripts/benchmark-tokens.mjs";
import { checkPublicHttpUrl, callExa, handleMessage } from "../src/server.mjs";

// ---------- ELM2-01: benchmark page downloads reject non public hosts ----------
const BLOCKED_PAGE_URLS = [
  "http://127.0.0.1/",
  "http://127.0.0.2/direct",
  "http://localhost/",
  "http://foo.localhost/",
  "http://LOCALHOST./",
  "http://foo.localhost./",
  "http://2130706433/",
  "http://0x7f000001/",
  "http://0177.0.0.1/",
  "http://127.1/",
  "http://10.0.0.1/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.1.1/",
  "http://169.254.169.254/latest/meta-data/",
  "http://2852039166/",
  "http://0.0.0.0/",
  "http://0/",
  "http://100.64.0.1/",
  "http://[::1]/",
  "http://[::]/",
  "http://[fc00::1]/",
  "http://[fd12:3456::1]/",
  "http://[fe80::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:7f00:1]/",
  "http://[::ffff:169.254.169.254]/",
  "http://[::ffff:10.0.0.1]/",
  "http://[::ffff:0:127.0.0.1]/",
  "http://[::127.0.0.1]/",
  "http://[64:ff9b::7f00:1]/",
  "http://[64:ff9b::a9fe:a9fe]/",
  "http://[2002:7f00:1::]/",
  "http://metadata.google.internal/",
  "http://metadata.google.internal./",
  "http://foo.internal/",
  "http://printer.local/",
  "http://intranet/",
  "http://[::ffff:8.8.8.8]/".replace("8.8.8.8", "192.168.0.1"),
];

test("ELM2-01 assertAllowedPageUrl rejects private, loopback, link local, metadata, mapped, and NAT64 hosts", () => {
  for (const u of BLOCKED_PAGE_URLS) {
    assert.throws(() => assertAllowedPageUrl(u), /public page hosts/, u);
  }
});

test("ELM2-01 assertAllowedPageUrl still accepts public pages and keeps the scheme, credential, and port checks", () => {
  for (const u of ["https://example.com/", "http://example.com:80/", "https://example.com:443/x", "https://nodejs.org/api/fs.html", "http://8.8.8.8/", "https://[2606:4700::1111]/", "http://example.com./"]) {
    assert.equal(assertAllowedPageUrl(u).protocol.startsWith("http"), true, u);
  }
  assert.throws(() => assertAllowedPageUrl("file:///etc/passwd"), /only http and https/);
  assert.throws(() => assertAllowedPageUrl("http://example.com:8080/"), /port 80 or port 443/);
  assert.throws(() => assertAllowedPageUrl("https://user:pw@example.com/"), /user name or password/);
});

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

test("ELM2-01 fetchPage refuses loopback directly and on every redirect hop", async (t) => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === "/to-loopback") { res.writeHead(302, { location: "http://127.0.0.2/secret" }); res.end(); return; }
    if (req.url === "/to-relative") { res.writeHead(301, { location: "//127.0.0.2/secret" }); res.end(); return; }
    if (req.url === "/to-decimal") { res.writeHead(302, { location: "http://2130706434/secret" }); res.end(); return; }
    if (req.url === "/to-mapped") { res.writeHead(302, { location: "http://[::ffff:127.0.0.2]/secret" }); res.end(); return; }
    if (req.url === "/to-metadata") { res.writeHead(307, { location: "http://169.254.169.254/" }); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<p>internal</p>");
  });
  try { await listen(server, 80); } catch (e) { t.skip("cannot bind port 80 here: " + e.code); return; }
  try {
    await assert.rejects(fetchPage("http://127.0.0.1/direct"), /public page hosts/);
    assert.deepEqual(hits, []);
    for (const p of ["/to-loopback", "/to-relative", "/to-decimal", "/to-mapped", "/to-metadata"]) {
      await assert.rejects(fetchPage("http://127.0.0.1" + p), /public page hosts/, p);
    }
    assert.deepEqual(hits, [], "no request should reach a loopback server");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ---------- ELM2-02: linear HTML parsing ----------
const LIMIT_MS = 200;
function timed(fn) {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

test("ELM2-02 htmlToVisibleText and structuredExtract stay linear on hostile markup", () => {
  const cases = [];
  for (const size of [200_000, 1_900_000]) {
    cases.push(["< only", "<".repeat(size)]);
    cases.push(["<div id=\"content\" repeated", "<div id=\"content\"".repeat(Math.ceil(size / 16)).slice(0, size)]);
    cases.push(["unclosed <!--", "<!--".repeat(Math.ceil(size / 4)).slice(0, size)]);
    cases.push(["<a repeated", "<a".repeat(Math.ceil(size / 2)).slice(0, size)]);
    cases.push(["unclosed <script>", "<script>".repeat(Math.ceil(size / 8)).slice(0, size)]);
    cases.push(["unclosed <title>", "<title>".repeat(Math.ceil(size / 7)).slice(0, size)]);
    cases.push(["unclosed <h1>", "<h1>".repeat(Math.ceil(size / 4)).slice(0, size)]);
    cases.push(["many <p>", "<p>x".repeat(Math.ceil(size / 4)).slice(0, size)]);
    cases.push(["<main repeated", "<main ".repeat(Math.ceil(size / 6)).slice(0, size)]);
  }
  const timings = [];
  for (const [name, input] of cases) {
    for (const [fnName, fn] of [["htmlToVisibleText", htmlToVisibleText], ["structuredExtract", structuredExtract], ["mainRegion", mainRegion]]) {
      const ms = timed(() => fn(input));
      timings.push(name + " " + input.length + " " + fnName + " " + ms.toFixed(1) + " ms");
      assert.ok(ms < LIMIT_MS, name + " " + input.length + " " + fnName + " took " + ms.toFixed(1) + " ms");
    }
  }
  console.log(timings.join("\n"));
});

test("ELM2-02 normal pages still extract title, headings, and text", () => {
  const html = "<html><head><title>Doc &amp; Title</title><style>p{}</style></head><body><main><h1>Head</h1><p>Para one<br>line two</p><h2>Next</h2><p>More text</p></main></body></html>";
  assert.equal(htmlToVisibleText(html), "Doc & Title Head\nPara one\nline two\nNext\nMore text");
  const ex = structuredExtract(html);
  assert.ok(ex.startsWith("# Doc & Title"), ex);
  assert.ok(ex.includes("# Head"));
  assert.ok(ex.includes("Para one line two"));
});

// ---------- ELM2-03 and ELM2-06 need a public looking host; use a stubbed fetch ----------
test("ELM2-03 the download timeout stays active while the body is read", async () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  // Shorten the 30 s timer to 300 ms so the test is fast, without changing behavior.
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 30000 ? 300 : ms, ...rest);
  globalThis.fetch = async (url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<p>start"));
        init.signal.addEventListener("abort", () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
  };
  try {
    const t0 = Date.now();
    await assert.rejects(fetchPage("https://example.com/slow"));
    const ms = Date.now() - t0;
    assert.ok(ms < 5000, "stalled body should abort, took " + ms + " ms");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
  }
});

test("ELM2-06 a declared Content-Length over 8 MiB is rejected before reading the body", async () => {
  const realFetch = globalThis.fetch;
  let pulled = 0;
  let cancelled = false;
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { status: 200, headers: { "content-length": String(12 * 1024 * 1024) } });
  };
  try {
    await assert.rejects(fetchPage("https://example.com/big"), /page larger than 8388608 bytes/);
    assert.ok(pulled <= 1, "body should not be downloaded, pulls=" + pulled);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ELM2-06 a streamed body without Content-Length is cut off once it passes 8 MiB", async () => {
  const realFetch = globalThis.fetch;
  let produced = 0;
  let cancelled = false;
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      pull(controller) { produced++; controller.enqueue(new Uint8Array(256 * 1024)); },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { status: 200 });
  };
  try {
    await assert.rejects(fetchPage("https://example.com/stream"), /page larger than 8388608 bytes/);
    assert.ok(produced < 40, "stream should stop soon after 8 MiB, chunks=" + produced);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ELM2-06 a normal page under the cap is returned intact", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html><body><p>hello</p></body></html>", { status: 200 });
  try {
    const r = await fetchPage("https://example.com/ok");
    assert.equal(r.status, 200);
    assert.equal(r.html, "<html><body><p>hello</p></body></html>");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("redirects between public pages are followed and re-checked", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push([String(url), init.redirect]);
    if (String(url) === "https://example.com/a") return new Response(null, { status: 302, headers: { location: "/b" } });
    return new Response("<p>b</p>", { status: 200 });
  };
  try {
    const r = await fetchPage("https://example.com/a");
    assert.equal(r.html, "<p>b</p>");
    assert.deepEqual(seen, [["https://example.com/a", "manual"], ["https://example.com/b", "manual"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- ELM2-04: server public URL check ----------
test("ELM2-04 checkPublicHttpUrl rejects mapped IPv6, NAT64, and trailing dot localhost", async () => {
  const bad = [
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b::7f00:1]/",
    "http://LOCALHOST./",
    "http://foo.localhost./",
    "http://[::ffff:0:127.0.0.1]/",
    "http://metadata.google.internal./",
  ];
  for (const u of bad) assert.throws(() => checkPublicHttpUrl(u), /public URL/, u);
  assert.equal(checkPublicHttpUrl("https://example.com/x"), "https://example.com/x");
  assert.equal(checkPublicHttpUrl("https://[2606:4700::1111]/"), "https://[2606:4700::1111]/");
  assert.equal(checkPublicHttpUrl("https://example.com./"), "https://example.com./");
  let called = 0;
  const spy = async () => { called++; throw new Error("should not be called"); };
  for (const u of bad) {
    const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "exa_get_contents", arguments: { urls: [u] } } }, { apiKey: "test_key_placeholder", fetchImpl: spy });
    assert.equal(r.result.isError, true, u);
  }
  assert.equal(called, 0);
});

// ---------- ELM2-05: callExa does not follow redirects ----------
test("ELM2-05 callExa sends redirect manual and treats a 3xx as an error", async () => {
  let calls = 0;
  let seenRedirect;
  const fetchImpl = async (url, init) => {
    calls++;
    seenRedirect = init.redirect;
    return { ok: false, status: 307, headers: new Map([["location", "https://other.example/steal"]]), text: async () => "" };
  };
  const r = await callExa("/search", { query: "q" }, { apiKey: "test_key_placeholder", fetchImpl });
  assert.equal(seenRedirect, "manual");
  assert.equal(calls, 1);
  assert.equal(r.ok, false);
  assert.match(r.error, /redirect/);
});

test("ELM2-05 a stubbed 307 from the Exa base is not followed and the key is not forwarded", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), redirect: init.redirect, key: init.headers["x-api-key"] });
    return new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } });
  };
  const r = await callExa("/search", { query: "q" }, { apiKey: "test_key_placeholder", fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, "manual");
  assert.equal(r.ok, false);
  assert.match(r.error, /redirect \(HTTP 307\)/);
  assert.doesNotMatch(r.error, /test_key_placeholder/);
});
