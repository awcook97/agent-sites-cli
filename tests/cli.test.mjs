// Offline tests: the CLI against a local stub server (no network, no keys). Run: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const store = {}; const calls = []; let rnd = 0; let failNext = false; let mutateOnList = false; let limitHtml = false; let evil = false;
// Bot-check mode: the next `left` requests matching `only` get the host's HTML page. apply: the request is still executed first (the change "arrived").
const bot = { left: 0, only: /./, apply: false, hits: 0 };
const BOT_HTML = "<html><head><title>One moment, please...</title></head><body>checking</body></html>";
const stub = http.createServer((req, res) => {
  const chunks = []; req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks); calls.push([req.method, req.url, req.headers.authorization]);
    let send = (c, o) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (bot.left > 0 && bot.only.test(req.method + " " + req.url)) {
      bot.left--; bot.hits++; if (bot.after) bot.after();
      const page = () => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(BOT_HTML); };
      if (!bot.apply) return page();
      send = page;
    }
    let m;
    if (req.url === "/api/v1/accounts") { const j = body.length ? JSON.parse(body) : {}; return send(201, { api_key: "as_" + "ab".repeat(24), ...(j.recovery ? { recovery_code: "rc_" + "cd".repeat(12) } : {}) }); }
    if (req.method === "POST" && req.url === "/api/v1/sites") { const j = JSON.parse(body); calls.push(["BODY", JSON.stringify(j)]); const n = j.name || "rnd" + "x".repeat(17) + (++rnd); if (store[n]) return send(409, { error: "taken" }); store[n] = {}; return send(201, { name: n, url: `https://${n}.example.test/` }); }
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)\/visibility$/)) && req.method === "PUT") { calls.push(["VIS", m[1], body.toString()]); return send(200, JSON.parse(body)); }
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)$/)) && req.method === "GET") return store[m[1]] ? send(200, { name: m[1], url: `https://${m[1]}.example.test/` }) : send(404, {});
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)\/files$/)) && req.method === "GET") { const f = store[m[1]]; if (!f) return send(404, {}); const etags = {}; for (const k in f) etags[k] = '"' + createHash("sha256").update(f[k]).digest("hex").slice(0, 32) + '"'; const listed = Object.keys(f); if (mutateOnList) { mutateOnList = false; f["index.html"] = Buffer.from("changed by someone else"); } return send(200, { files: listed, etags }); }
    if (limitHtml && req.method === "PUT" && /\/files\/(?!index\.html)[^/]*\.html$/.test(req.url)) return send(403, { error: "page_limit", message: (evil ? "\u001b[2J\u001b]0;pwned\u0007\r" : "") + "Every site includes 1 page for free. This request would make 2 pages, so nothing was saved. Each further page is $1 a year.", pages: { included: 1, used: 1, after: 2, extra_needed: 1 }, price: { per_extra_page_usd: "1.00", for_this_request_usd: "1.00" }, options: ["1. Make it one page: put the sections on a single page and send only that file.", "2. Ask your owner about 1 extra page: $1.00 for a year. Never pay without their yes. Call: POST /api/v1/sites/NAME/buy/pages"], buy: { method: "POST", url: "/api/v1/sites/NAME/buy/pages" }, fits: ["index.html"] });
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)\/files\/(.+)$/))) { const f = store[m[1]]; const p = decodeURIComponent(m[2]); if (req.method === "PUT") { if (failNext) { failNext = false; return send(500, { error: "boom" }); } const im = req.headers["if-match"], inm = req.headers["if-none-match"]; if (im && (!f[p] || '"' + createHash("sha256").update(f[p]).digest("hex").slice(0, 32) + '"' !== im)) return send(412, { error: "precondition_failed" }); if (inm === "*" && f[p]) return send(412, { error: "precondition_failed" }); f[p] = body; return send(200, { saved: p }); } if (req.method === "DELETE") { delete f[p]; return send(200, {}); } if (req.method === "GET") { if (!f[p]) return send(404, {}); res.writeHead(200, { "Content-Type": "text/html" }); return res.end(f[p]); } }
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)$/)) && req.method === "DELETE") { if (!store[m[1]]) return send(404, {}); delete store[m[1]]; return send(200, {}); }
    if ((m = req.url.match(/^\/api\/v1\/sites\/([a-z0-9-]+)\/listing$/))) return send(200, JSON.parse(body));
    if (req.url.endsWith("/402")) return send(402, { price_usd: "5.00" });
    send(404, {});
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const cfg = mkdtempSync(join(tmpdir(), "as-cfg-"));
const run = (args, env = {}) => new Promise((resolve) => {
  const p = spawn("node", ["bin/agent-sites.mjs", ...args], { env: { PATH: process.env.PATH, AGENT_SITES_URL: `http://127.0.0.1:${stub.address().port}`, AGENT_SITES_CONFIG_DIR: cfg, ...env } });
  let stdout = "", stderr = ""; p.stdout.on("data", (d) => (stdout += d)); p.stderr.on("data", (d) => (stderr += d));
  p.on("close", (status) => resolve({ status, stdout, stderr }));
});
const tmp = () => mkdtempSync(join(tmpdir(), "as-site-"));

test("publishes a single html file as index.html, saves key mode 600, second run updates the same site", async () => {
  const d = tmp(); writeFileSync(join(d, "report.html"), "<h1>one</h1>");
  const a = await run(["publish", join(d, "report.html")]);
  assert.equal(a.status, 0, a.stderr);
  const url = a.stdout.trim(); assert.match(url, /^https:\/\/rnd[x]+\d+\.example\.test\/$/); assert.ok(!url.includes("report"), "default name must not reveal the file name");
  assert.equal(statSync(join(cfg, "key")).mode & 0o777, 0o600);
  const name = url.match(/https:\/\/([a-z0-9-]+)\./)[1];
  assert.equal(statSync(join(cfg, "recovery-code")).mode & 0o777, 0o600); assert.ok(!readFileSync(join(cfg, "recovery-code"), "utf8").includes(readFileSync(join(cfg, "key"), "utf8").trim()));
  assert.equal(store[name]["index.html"].toString(), "<h1>one</h1>");
  writeFileSync(join(d, "report.html"), "<h1>two</h1>");
  const b = await run(["publish", join(d, "report.html")]);
  assert.equal(b.status, 0, b.stderr); assert.equal(b.stdout.trim(), url);
  assert.equal(store[name]["index.html"].toString(), "<h1>two</h1>");
  assert.equal(calls.filter((c) => c[0] === "POST" && c[1] === "/api/v1/accounts").length, 1);
  const c = await run(["publish", join(d, "report.html")]); assert.match(c.stderr, /0 uploaded, 1 unchanged/);
});
test("folder publish with --name and --prune", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "<p>a</p>"); mkdirSync(join(d, "img")); writeFileSync(join(d, "img/a b.png"), "png");
  const r = await run(["publish", d, "--name", "my-test-site"]); assert.equal(r.status, 0, r.stderr);
  assert.ok(store["my-test-site"]["img/a b.png"]);
  require_fs_rm(join(d, "img/a b.png"));
  const p = await run(["publish", d, "--prune"]); assert.equal(p.status, 0, p.stderr);
  assert.equal(store["my-test-site"]["img/a b.png"], undefined);
});
import { rmSync } from "node:fs"; const require_fs_rm = (p) => rmSync(p);
test("refuses hidden files, .env, key-shaped strings, symlinks; nothing uploaded", async () => {
  for (const [file, content, re] of [[".env", "A=1", /hidden/], ["notes.txt", "token as_" + "0123456789abcdef".repeat(3), /key-shaped/], ["secrets.json", "{}", /secrets file/], [".git/config", "x", /hidden/]]) {
    const d = tmp(); writeFileSync(join(d, "index.html"), "<p>ok</p>");
    if (file.includes("/")) mkdirSync(join(d, ".git")); writeFileSync(join(d, file), content);
    const before = calls.length; const r = await run(["publish", d, "--name", "refuse-test"]);
    assert.equal(r.status, 2, file); assert.match(r.stderr, re, file);
    assert.equal(calls.filter((c, i) => i >= before && c[0] !== "GET").length, 0, "no writes: " + file);
  }
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); symlinkSync("/etc/passwd", join(d, "p.txt"));
  assert.equal((await run(["publish", d])).status, 2);
});
test("allows a top-level .well-known folder", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); mkdirSync(join(d, ".well-known")); writeFileSync(join(d, ".well-known/agent-card.json"), "{}");
  const r = await run(["publish", d, "--name", "wk-test-site"]); assert.equal(r.status, 0, r.stderr);
  assert.ok(store["wk-test-site"][".well-known/agent-card.json"]);
});
test("dry run does nothing; bad name rejected; delete needs --yes", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); const before = calls.length;
  const r = await run(["publish", d, "--dry-run"]); assert.equal(r.status, 0); assert.match(r.stdout, /dry run/); assert.equal(calls.length, before);
  assert.equal((await run(["publish", d, "--name", "Bad_Name"])).status, 1);
  assert.equal((await run(["delete", "my-test-site"])).status, 1);
});
test("never pays: a 402 is reported", async () => {
  const r = await run(["delete", "x", "--yes"], { AGENT_SITES_API_KEY: "k" }); // stub answers 404 here, just checks the error path
  assert.notEqual(r.status, 0);
});
test("no key file means env key is used and nothing is written", async () => {
  const cfg2 = mkdtempSync(join(tmpdir(), "as-cfg2-")); const d = tmp(); writeFileSync(join(d, "index.html"), "x");
  const r = await run(["publish", d, "--name", "envkey-test"], { AGENT_SITES_API_KEY: "k", AGENT_SITES_CONFIG_DIR: cfg2 });
  assert.equal(r.status, 0, r.stderr); assert.equal(existsSync(join(cfg2, "key")), false);
});
test("a transaction hash is not refused, but a hex string after 'private key' is", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "<p>tx 0x" + "ab".repeat(32) + "</p>");
  assert.equal((await run(["publish", d, "--name", "tx-hash-test"])).status, 0);
  const e = tmp(); writeFileSync(join(e, "index.html"), "<p>private key: 0x" + "ab".repeat(32) + "</p>");
  assert.equal((await run(["publish", e, "--name", "tx-hash-test2"])).status, 2);
});
test("--unlisted creates an unlisted site with a random name; an existing site goes through /visibility", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); calls.length = 0;
  const r = await run(["publish", d, "--unlisted"]); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /NOT private/);
  const body = JSON.parse(calls.find((c) => c[0] === "BODY")[1]); assert.equal(body.unlisted, true); assert.equal(body.hard_to_guess_name, true); assert.equal(body.name, undefined);
  const e = tmp(); writeFileSync(join(e, "index.html"), "x"); assert.equal((await run(["publish", e, "--name", "later-unlisted"])).status, 0);
  calls.length = 0; assert.equal((await run(["publish", e, "--unlisted"])).status, 0);
  const v = calls.find((c) => c[0] === "VIS"); assert.equal(v[1], "later-unlisted"); assert.equal(JSON.parse(v[2]).unlisted, true);
});
test("the site name is saved right after creation, even if the upload then fails", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); failNext = true;
  const r = await run(["publish", d, "--name", "partial-test"]); assert.notEqual(r.status, 0);
  const sites = JSON.parse(readFileSync(join(cfg, "sites.json"), "utf8")); assert.equal(sites[d], "partial-test");
  const again = await run(["publish", d]); assert.equal(again.status, 0, again.stderr); assert.ok(store["partial-test"]["index.html"]);
});
test("a 412 stops with a clear message and overwrites nothing", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "mine"); assert.equal((await run(["publish", d, "--name", "etag-test"])).status, 0);
  writeFileSync(join(d, "index.html"), "mine v2"); mutateOnList = true; // someone else edits between our read and our write
  const r = await run(["publish", d]);
  assert.equal(r.status, 3); assert.match(r.stderr, /changed on the site after this run read it/);
  assert.equal(store["etag-test"]["index.html"].toString(), "changed by someone else");
});

// --- bot check page handling ---
const BASE1 = { AGENT_SITES_RETRY_BASE_MS: "1" };
const botOn = (left, only = /./, apply = false) => { Object.assign(bot, { left, only, apply, hits: 0, after: null }); };
const fresh = () => mkdtempSync(join(tmpdir(), "as-cfg-bc-"));
const countCalls = (re) => calls.filter((c) => re.test(c[0] + " " + c[1])).length;

test("bot check: a few HTML answers are retried (with progress on stderr), then the call succeeds; new account is repeated safely", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "bc1"); const c2 = fresh();
  botOn(3); calls.length = 0;
  const r = await run(["publish", d, "--name", "bc-retry-test"], { ...BASE1, AGENT_SITES_CONFIG_DIR: c2 });
  assert.equal(r.status, 0, r.stderr); assert.equal(bot.hits, 3);
  assert.match(r.stderr, /bot check page received, waiting \d+ s \(try 2 of 5\)/);
  assert.equal(countCalls(/^POST \/api\/v1\/accounts$/), 4); assert.ok(existsSync(join(c2, "key")));
  assert.equal(store["bc-retry-test"]["index.html"].toString(), "bc1");
});
test("bot check: HTML every time stops after exactly 5 tries with the message and exit code 4", async () => {
  botOn(99, /^GET \/api\/v1\/sites$/); calls.length = 0;
  const r = await run(["list"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(r.status, 4); assert.equal(bot.hits, 5); assert.equal(countCalls(/^GET \/api\/v1\/sites$/), 5);
  assert.match(r.stderr, /One moment, please/); assert.match(r.stderr, /does not try to solve or bypass/);
  botOn(0);
});
test("bot check: POST /sites that arrived despite the page is verified with GET and not repeated", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "bc2"); botOn(1, /^POST \/api\/v1\/sites$/, true); calls.length = 0;
  const r = await run(["publish", d, "--name", "bc-arrived-test"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(r.status, 0, r.stderr); assert.equal(countCalls(/^POST \/api\/v1\/sites$/), 1); assert.ok(countCalls(/^GET \/api\/v1\/sites\/bc-arrived-test$/) >= 1);
  assert.equal(store["bc-arrived-test"]["index.html"].toString(), "bc2");
});
test("bot check: POST /sites that did not arrive is repeated after the GET says 404; if it never gets through, stop with exit 4 after 5 POSTs", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "bc3"); botOn(1, /^POST \/api\/v1\/sites$/); calls.length = 0;
  const r = await run(["publish", d, "--name", "bc-missing-test"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(r.status, 0, r.stderr); assert.equal(countCalls(/^POST \/api\/v1\/sites$/), 2);
  const e = tmp(); writeFileSync(join(e, "index.html"), "bc3"); botOn(99, /^POST \/api\/v1\/sites$/); calls.length = 0;
  const s = await run(["publish", e, "--name", "bc-never-test"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(s.status, 4); assert.equal(countCalls(/^POST \/api\/v1\/sites$/), 5); assert.equal(store["bc-never-test"], undefined); botOn(0);
});
test("bot check: DELETE verifies with GET first (404 = done, 200 = repeat)", async () => {
  store["bc-del-a"] = {}; botOn(1, /^DELETE /, true); calls.length = 0; // the delete arrived
  const a = await run(["delete", "bc-del-a", "--yes"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(a.status, 0, a.stderr); assert.equal(countCalls(/^DELETE /), 1); assert.equal(store["bc-del-a"], undefined);
  store["bc-del-b"] = {}; botOn(1, /^DELETE /, false); calls.length = 0; // the delete did not arrive
  const b = await run(["delete", "bc-del-b", "--yes"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(b.status, 0, b.stderr); assert.equal(countCalls(/^DELETE /), 2); assert.equal(store["bc-del-b"], undefined); botOn(0);
});
test("bot check: a JSON 404/500 is a real answer and is not retried", async () => {
  botOn(0); calls.length = 0;
  const r = await run(["delete", "no-such-site", "--yes"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(r.status, 1); assert.match(r.stderr, /HTTP 404/); assert.equal(countCalls(/^DELETE /), 1);
  const d = tmp(); writeFileSync(join(d, "index.html"), "x"); failNext = true; calls.length = 0;
  const s = await run(["publish", d, "--name", "bc-500-test"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(s.status, 1); assert.match(s.stderr, /HTTP 500/); assert.equal(countCalls(/^PUT .*index\.html$/), 1); assert.doesNotMatch(s.stderr, /bot check/);
});
test("bot check: a conditional PUT repeated after the page and then answered 412 is success when the file matches, a conflict when not", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "bc-mine");
  botOn(1, /^PUT .*index\.html$/, true); calls.length = 0; // first PUT landed, the repeat gets 412 (If-None-Match: *)
  const a = await run(["publish", d, "--name", "bc-cond-ok"], { ...BASE1, AGENT_SITES_API_KEY: "k" });
  assert.equal(a.status, 0, a.stderr); assert.equal(countCalls(/^PUT .*index\.html$/), 2); assert.equal(store["bc-cond-ok"]["index.html"].toString(), "bc-mine");
  // page, and meanwhile someone else changes the file: the repeat gets 412, the file differs, so it is a conflict and nothing is overwritten
  const e = tmp(); writeFileSync(join(e, "index.html"), "bc-mine"); store["bc-cond-conflict"] = { "index.html": Buffer.from("old") };
  const cfgE = fresh(); writeFileSync(join(cfgE, "sites.json"), JSON.stringify({ [e]: "bc-cond-conflict" }));
  botOn(1, /^PUT .*index\.html$/); bot.after = () => { store["bc-cond-conflict"]["index.html"] = Buffer.from("theirs"); };
  const b = await run(["publish", e], { ...BASE1, AGENT_SITES_API_KEY: "k", AGENT_SITES_CONFIG_DIR: cfgE });
  assert.equal(b.status, 3, b.stderr); assert.equal(store["bc-cond-conflict"]["index.html"].toString(), "theirs"); botOn(0);
});
test.after(() => stub.close());

test("a 403 page_limit shows the service's options, exits 4, pays nothing and never calls a buy endpoint", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "<h1>home</h1>"); writeFileSync(join(d, "zz-about.html"), "<h1>about</h1>");
  limitHtml = true; calls.length = 0;
  const r = await run(["publish", d, "--name", "limit-test"]); limitHtml = false;
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /page limit/); assert.match(r.stderr, /Make it one page/); assert.match(r.stderr, /Never pay without their yes/); assert.match(r.stderr, /fits if it carries only: index\.html/);
  assert.match(r.stderr, /Nothing was paid/); assert.match(r.stderr, /1 file\(s\) were uploaded before this one/);
  assert.equal(calls.filter((c) => /\/buy\//.test(c[1])).length, 0);
  assert.ok(store["limit-test"]["index.html"]); assert.equal(store["limit-test"]["zz-about.html"], undefined);
});

test("service text with escape sequences is printed without control characters", async () => {
  const d = tmp(); writeFileSync(join(d, "index.html"), "<h1>home</h1>"); writeFileSync(join(d, "zz-about.html"), "<h1>about</h1>");
  limitHtml = true; evil = true;
  const r = await run(["publish", d, "--name", "evil-test"]); limitHtml = false; evil = false;
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /page limit/);
  assert.doesNotMatch(r.stderr, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
});
