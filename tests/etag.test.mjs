// Pins the live ETag format: first 32 hex characters of the SHA-256 of the file's bytes (NOT MD5).
// The literal below is sha256("hello")[:32]; the server here is a fixed script, so a client that
// compared with MD5 (5d41402a...) would re-upload the file and this test would fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIVE_ETAG = "2cf24dba5fb0a30e26e83b2ac5b9e29e"; // sha256("hello")[:32]
test("a file whose live ETag is SHA-256[:32] is skipped as unchanged", async () => {
  let puts = 0;
  const srv = http.createServer((req, res) => {
    req.resume(); req.on("end", () => {
      const j = (c, o) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.method === "GET" && /\/api\/v1\/sites\/etag-site\/files$/.test(req.url)) return j(200, { files: ["index.html"], etags: { "index.html": '"' + LIVE_ETAG + '"' } });
      if (req.method === "GET" && /\/api\/v1\/sites\/etag-site$/.test(req.url)) return j(200, { name: "etag-site", url: "https://etag-site.agentsites.org/" });
      if (req.method === "POST" && req.url === "/api/v1/sites") return j(201, { name: "etag-site", url: "https://etag-site.agentsites.org/" });
      if (req.method === "PUT") { puts++; return j(200, { saved: true }); }
      j(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const d = mkdtempSync(join(tmpdir(), "etag-")); writeFileSync(join(d, "index.html"), "hello");
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL("../bin/agent-sites.mjs", import.meta.url).pathname, "publish", d, "--name", "etag-site"],
      { env: { ...process.env, AGENT_SITES_URL: "http://127.0.0.1:" + srv.address().port, AGENT_SITES_API_KEY: "k", AGENT_SITES_CONFIG_DIR: join(d, "cfg"), AGENT_SITES_RETRY_BASE_MS: "0" } });
    let e = ""; p.stderr.on("data", (c) => (e += c)); p.on("close", (code) => resolve({ code, e }));
  });
  srv.close();
  assert.equal(puts, 0, out.e);
  assert.match(out.e, /0 uploaded, 1 unchanged/);
});
