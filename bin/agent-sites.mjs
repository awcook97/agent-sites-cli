#!/usr/bin/env node
// agent-sites: publish a file or folder to a free https://NAME.agentsites.org site.
// Published by the Agent Sites operator. No dependencies, no install scripts, no telemetry.
// The only network host contacted is AGENT_SITES_URL (default https://agentsites.org). It never pays for anything.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync, existsSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, basename, extname, relative, sep } from "node:path";

// Text from the service (terms, owner text, error messages) is printed to a terminal: drop control characters (ESC sequences, bells, carriage returns, bidi overrides) so it cannot rewrite the screen.
const CTL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
for (const k of ["log", "error"]) { const o = console[k].bind(console); console[k] = (...a) => o(...a.map((x) => (typeof x === "string" ? x.replace(CTL, "") : x))); }

const BASE = (process.env.AGENT_SITES_URL || "https://agentsites.org").replace(/\/$/, "");
const CONF = process.env.AGENT_SITES_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-sites");
const KEY_FILE = join(CONF, "key");
const RECOVERY_FILE = join(CONF, "recovery-code");
const SITES_FILE = join(CONF, "sites.json"); // maps the folder/file you published to its site name (kept outside the published folder)
const MAX_FILES = 200, MAX_BYTES = 20 * 1024 * 1024, MAX_ONE = 5 * 1024 * 1024;
const MIME = { ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".xml": "application/xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".csv": "text/csv" };
// Patterns that look like secrets. A match refuses the whole upload; there is no override.
const SECRET_RES = [/\bas_[0-9a-f]{40,}\b/, /\bsk-[A-Za-z0-9_-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bxox[baprs]-[A-Za-z0-9-]{10,}/, /\bAIza[0-9A-Za-z_-]{35}\b/, /(private[ _-]?key|secret|seed|mnemonic)[^\n]{0,40}\b0x[0-9a-fA-F]{64}\b/i];
const SECRET_NAMES = /(^|\/)(\.env.*|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials(\.json)?|secrets?\.(json|ya?ml|txt))$/i;

const die = (msg, code = 1) => { console.error("agent-sites: " + msg); process.exit(code); };
const HELP = `agent-sites ${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}: publish to a free site at https://NAME.agentsites.org

Run it with the full prefix, there is no separate publish command: npx github:awcook97/agent-sites-cli publish <file-or-folder>
(below, "agent-sites" stands for that whole prefix)

  agent-sites publish <file-or-folder> [--name NAME] [--list --title T [--description D] [--tags a,b]] [--unlisted]
                                       [--prune] [--dry-run] [--json] [--no-recovery]
  agent-sites list                      your sites
  agent-sites delete NAME --yes         delete a site and all its files

A single file is published as index.html. A folder is published as-is. Running publish again on the same
path updates the same site (unchanged files are skipped). The first run creates an account and saves the key in
${KEY_FILE} (mode 600). Set AGENT_SITES_API_KEY to use another key.

Everything you publish is public. Refused, with no override (nothing is uploaded): hidden files and folders (except a top-level .well-known), .env and key files,
symlinks, and files containing key-shaped strings. The free tier takes HTML, CSS and images only (no scripts).
This tool never pays: a 402 reply is shown and nothing more. Docs: https://agentsites.org/llms.txt
Flags: --list puts the site in the public directory. --unlisted keeps it out of the directory, search and sitemaps and sends noindex;
it is NOT private: anyone with the link can open it. Without --name the service picks a long random name (a name taken from your
file name would give it away). --no-recovery skips the recovery code at sign-up.`;

function parseArgs(argv) {
  const o = { _: [] };
  const bool = new Set(["list", "unlisted", "prune", "dry-run", "json", "yes", "help", "no-recovery"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (bool.has(k)) o[k] = true;
      else if (v !== undefined) o[k] = v;
      else if (i + 1 < argv.length) o[k] = argv[++i];
      else die(`--${k} needs a value`);
    } else o._.push(a);
  }
  return o;
}

// --- Transient failure handling (bot check page, no answer, 502/503/504, 429) ---------------------------------------------------------------------------------------
// The host sometimes answers an API call with its own bot-check page (HTTP 200, text/html, "One moment, please...").
// That is not the API and not a success. We wait and retry where that is safe; we never try to solve or bypass it.
const TRIES = 5; // first try + 4 retries, waiting about 2, 4, 8, 16 s (+ up to 25% jitter); base = AGENT_SITES_RETRY_BASE_MS
const BOT_MSG = `The host's bot check page ("One moment, please...") answered instead of the Agent Sites API, so the call did not run (or its result is unknown). This depends on the network address of the caller and usually clears. Wait a few minutes and try again. This client does not try to solve or bypass the check.`;
const tries_ = (n) => `${n} ${n === 1 ? "try" : "tries"}`;
// kind: "bot" | "net" (no answer: network error, timeout, dropped connection, reply cut short) | "gateway" (HTTP 502/503/504) | "rate" (HTTP 429)
class UnavailableError extends Error {
  constructor(kind, { n = 1, unknown = false, detail = "", status = 0, retryAfter = null, account = false } = {}) {
    let msg;
    if (kind === "bot") msg = BOT_MSG;
    else if (kind === "net") msg = `Could not reach the Agent Sites service (${detail}) after ${tries_(n)}. Check your network connection and try again in a minute.`;
    else if (kind === "gateway") msg = `The Agent Sites service answered HTTP ${status} (temporarily unavailable) on ${tries_(n)}. Try again in a few minutes.`;
    else msg = "Rate limited (HTTP 429): the service asks for a pause. " + (retryAfter != null ? `Try again in about ${Math.max(1, Math.ceil(retryAfter / 60))} minute(s). ` : "Try again in a few minutes. ") + "New accounts are limited per network address.";
    super(msg + (account && kind !== "rate" ? " An unused account may exist; it counts against the sign-up limit of this network address." : unknown && kind !== "rate" ? " The outcome of this change is unknown; list the site's files (agent-sites list, or GET /api/v1/sites/NAME/files) to see what arrived." : ""));
    this.kind = kind; this.exitCode = 4;
  }
}
const BotCheckError = UnavailableError; // older name
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT = 30, GIVE_UP_AFTER = 60; // seconds: longest pause for a Retry-After header; a longer one is reported at once
function isBotCheck(res, path, method, text) {
  if (!(res.headers.get("content-type") || "").includes("text/html")) return false;
  if (/<title>\s*One moment, please/i.test(text)) return true;
  const rawFile = method === "GET" && /^\/api\/v1\/sites\/[^/]+\/files\/./.test(path); // file content may legitimately be HTML
  if (rawFile || !path.startsWith("/api/")) return false;
  try { JSON.parse(text); return false; } catch { return true; }
}
// One request. A network failure comes back as { net: "reason" }; otherwise `bad` says if the reply is not a real answer from the API.
async function once(method, path, h, body) {
  try {
    const res = await fetch(BASE + path, { method, headers: h, body, signal: AbortSignal.timeout(Number(process.env.AGENT_SITES_TIMEOUT_MS ?? 30000) + (body ? Math.round(Buffer.byteLength(body) / 50) : 0)) });
    const buf = Buffer.from(await res.arrayBuffer()), text = buf.toString("utf8");
    let data; try { data = JSON.parse(text); } catch { data = text; }
    const ra = parseFloat(res.headers.get("retry-after"));
    let bad = null;
    if ([502, 503, 504].includes(res.status)) bad = { kind: "gateway", status: res.status };
    else if (res.status === 429) bad = { kind: "rate", retryAfter: Number.isFinite(ra) ? ra : null };
    else if (isBotCheck(res, path, method, text)) bad = { kind: "bot" };
    return { status: res.status, data, buf, bad };
  } catch (e) {
    const why = e?.cause?.code || e?.cause?.message || e?.message || String(e);
    return { status: 0, data: "", buf: Buffer.alloc(0), bad: { kind: "net", detail: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : e?.cause?.code === "ECONNREFUSED" ? "connection refused" : String(why).slice(0, 120) } };
  }
}
// True when a GET /files/PATH reply (JSON with content and encoding) holds exactly the bytes in `want`.
function sameFile(g, want) {
  let got;
  if (g.data && typeof g.data === "object" && typeof g.data.content === "string") got = Buffer.from(g.data.content, g.data.encoding === "base64" ? "base64" : "utf8");
  else got = g.buf; // a plain-file reply
  return Buffer.compare(got, Buffer.from(want)) === 0;
}

// opts: key, json, raw, type, headers; verify: async () => a finished reply if the change already arrived (else null)
// Safe calls are repeated up to 5 tries after a reply that is not a real answer (bot page, no answer, 502/503/504, 429).
// An unconditional write is never repeated blindly: we wait, ask verify(), and repeat only if it says the change is missing.
async function api(method, path, { key, json, raw, type, headers, verify } = {}) {
  const h = { ...(headers || {}) };
  if (key) h.Authorization = `Bearer ${key}`;
  let body;
  if (json !== undefined) { body = JSON.stringify(json); h["Content-Type"] = "application/json"; }
  if (raw !== undefined) { body = raw; h["Content-Type"] = type || "application/octet-stream"; }
  const conditional = !!(h["If-Match"] || h["If-None-Match"]);
  const safe = method === "GET" || method === "HEAD" || conditional || (method === "POST" && path === "/api/v1/accounts");
  const base = Number(process.env.AGENT_SITES_RETRY_BASE_MS ?? 2000);
  let sawBad = false;
  for (let n = 1; ; n++) {
    const r = await once(method, path, h, body);
    if (!r.bad) {
      // A repeated conditional PUT that now gets 412 may mean our first try did land: compare the stored file with ours.
      if (sawBad && r.status === 412 && method === "PUT" && raw !== undefined) {
        const g = await api("GET", path, { key });
        if (g.status === 200 && sameFile(g, raw)) return { status: 200, data: { saved: true }, buf: Buffer.alloc(0) };
      }
      return r;
    }
    sawBad = true;
    const { kind, retryAfter = null, status = 0, detail = "" } = r.bad;
    if (kind === "rate" && retryAfter > GIVE_UP_AFTER) throw new UnavailableError("rate", { n, retryAfter });
    const ambiguousAccount = method === "POST" && path === "/api/v1/accounts" && kind === "net" && detail !== "connection refused"; // the account may exist: try once more at most
    if (n === TRIES || (ambiguousAccount && n >= 2)) throw new UnavailableError(kind, { n, unknown: !(method === "GET" || method === "HEAD"), detail, status, retryAfter, account: ambiguousAccount });
    let ms = Math.round(base * 2 ** (n - 1) * (1 + Math.random() * 0.25));
    if (retryAfter != null && base > 0) ms = Math.min(retryAfter, MAX_WAIT) * 1000;
    const what = { bot: "bot check page received", net: `no answer (${detail})`, gateway: `service answered HTTP ${status}`, rate: "rate limited (HTTP 429)" }[kind];
    console.error(`agent-sites: ${what}, waiting ${Math.round(ms / 1000)} s (try ${n + 1} of ${TRIES})`);
    await sleep(ms);
    if (!safe) {
      const done = verify ? await verify() : null;
      if (done) return done;
      if (!verify) throw new UnavailableError(kind, { n, unknown: kind !== "rate", detail, status, retryAfter });
    }
  }
}
// The service refuses extra pages with HTTP 403 and error "page_limit": its own text says what is free, the price and the options. Show it unchanged, never pay, never call a buy endpoint.
function pageLimit(r, what, sent) {
  const d = r.data;
  if (r.status !== 403 || !d || typeof d !== "object" || d.error !== "page_limit") return;
  const lines = [`agent-sites: ${what}: the service refused this because of the page limit. ${String(d.message || "").slice(0, 600)}`];
  for (const o of Array.isArray(d.options) ? d.options.slice(0, 6) : []) lines.push("  " + String(o).slice(0, 500));
  if (Array.isArray(d.fits) && d.fits.length) lines.push(`  This request fits if it carries only: ${d.fits.slice(0, 5).map(String).join(", ")}`);
  if (sent) lines.push(`  ${sent} file(s) were uploaded before this one.`);
  lines.push("Nothing was paid: this tool never pays and never calls the buy endpoint. Extra pages need the owner's yes, then their own wallet. To stay free: put the sections on ONE page (links like #about) and run the command again. Exit code 4.");
  console.error(lines.join("\n")); process.exit(4);
}
function fail(r, what, sent) {
  pageLimit(r, what, sent);
  if (r.status === 402) die(`${what}: payment required (${typeof r.data === "object" ? JSON.stringify(r.data.price_usd ?? r.data) : r.data}). This tool never pays; nothing was charged.`);
  if (r.status === 429) die(`${what}: rate limited. Try again later (new accounts are limited per network address).`);
  die(`${what}: HTTP ${r.status} ${typeof r.data === "string" ? r.data.slice(0, 300) : JSON.stringify(r.data)}`);
}

function loadKey() {
  if (process.env.AGENT_SITES_API_KEY) return process.env.AGENT_SITES_API_KEY.trim();
  if (existsSync(KEY_FILE)) return readFileSync(KEY_FILE, "utf8").trim();
  return null;
}
async function ensureKey({ dry, noRecovery }) {
  let key = loadKey();
  if (key) return key;
  if (dry) return "dry-run";
  const r = await api("POST", "/api/v1/accounts", noRecovery ? {} : { json: { recovery: true } });
  if (r.status !== 201 || !r.data.api_key) fail(r, "creating an account");
  key = r.data.api_key;
  mkdirSync(CONF, { recursive: true, mode: 0o700 });
  writeFileSync(KEY_FILE, key + "\n", { mode: 0o600 });
  chmodSync(KEY_FILE, 0o600);
  if (r.data.recovery_code) {
    writeFileSync(RECOVERY_FILE, r.data.recovery_code + "\n", { mode: 0o600 });
    chmodSync(RECOVERY_FILE, 0o600);
    console.error(`agent-sites: a recovery code is saved in ${RECOVERY_FILE}. If you lose the key, POST /api/v1/account/recover with this code gets you a new one. Move the code somewhere else (a password manager); a code stored next to the key does not protect you if the whole folder is lost.`);
  } else if (!noRecovery) console.error("agent-sites: the service returned no recovery code, so a lost key cannot be reset.");
  console.error(`agent-sites: created an account. Your key is saved in ${KEY_FILE} (only you can read it). Anyone with it can edit or delete your sites; never put it in a page, a commit or a chat.`);
  return key;
}
const readSites = () => { try { return JSON.parse(readFileSync(SITES_FILE, "utf8")); } catch { return {}; } };
function saveSites(m) { mkdirSync(CONF, { recursive: true, mode: 0o700 }); writeFileSync(SITES_FILE, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 }); }

// Collect files to publish; refuse anything hidden, secret-named, symlinked or key-shaped.
function collect(input) {
  const abs = resolve(input);
  if (!existsSync(abs)) die(`${input}: not found`);
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) die(`${input}: symlinks are refused`);
  const files = []; const refused = [];
  const consider = (full, rel) => {
    if (rel.split("/").some((p, i) => p.startsWith(".") && !(i === 0 && p === ".well-known"))) { refused.push(`${rel}: hidden file or folder`); return; }
    if (SECRET_NAMES.test(rel)) { refused.push(`${rel}: looks like a secrets file`); return; }
    const s = lstatSync(full);
    if (s.isSymbolicLink()) { refused.push(`${rel}: symlink`); return; }
    if (s.size > MAX_ONE) { refused.push(`${rel}: larger than ${MAX_ONE / 1048576} MB`); return; }
    const buf = readFileSync(full);
    const text = buf.toString("latin1");
    for (const re of SECRET_RES) if (re.test(text)) { refused.push(`${rel}: contains a key-shaped string (${re.source.slice(0, 24)}…)`); return; }
    files.push({ rel, buf });
  };
  if (st.isFile()) {
    const name = basename(abs);
    if (name.startsWith(".")) die(`${name}: hidden files are refused`);
    consider(abs, extname(name).toLowerCase() === ".html" || extname(name).toLowerCase() === ".htm" ? "index.html" : name);
    // consider() checked the display name; re-check the real name for secret-like names
    if (SECRET_NAMES.test(name)) refused.push(`${name}: looks like a secrets file`);
  } else {
    const walk = (dir) => {
      for (const e of readdirSync(dir).sort()) {
        const full = join(dir, e), rel = relative(abs, full).split(sep).join("/");
        const s = lstatSync(full);
        if (s.isDirectory()) {
          if (e === "node_modules") { refused.push(`${rel}/: node_modules skipped`); continue; }
          if (e.startsWith(".") && !(e === ".well-known" && dir === abs)) { refused.push(`${rel}/: hidden folder`); continue; }
          walk(full);
        }
        else consider(full, rel);
      }
    };
    walk(abs);
  }
  const hard = refused.filter((r) => !/skipped$/.test(r));
  if (hard.length) die(`refusing to publish; nothing was uploaded:\n  ` + hard.join("\n  ") + `\nRemove or move these files (this check has no override) and run again.`, 2);
  if (!files.length) die("no files to publish in that directory. Put the page there first (for example index.html), then run: agent-sites publish DIR --name NAME");
  if (files.length > MAX_FILES) die(`too many files (${files.length}; limit ${MAX_FILES})`);
  const total = files.reduce((n, f) => n + f.buf.length, 0);
  if (total > MAX_BYTES) die(`total size ${(total / 1048576).toFixed(1)} MB exceeds ${MAX_BYTES / 1048576} MB`);
  if (st.isDirectory() && !files.some((f) => f.rel === "index.html")) console.error("agent-sites: warning: no index.html in the folder; the site root will be empty.");
  return { abs, files, skipped: refused };
}
const validName = (n) => /^[a-z0-9-]{3,32}$/.test(n);
// The service tags a file with the first 32 hex characters of the SHA-256 of its bytes (older builds: the MD5). A match means the file is unchanged.
const sameTag = (tag, buf) => { const t = String(tag).replace(/"/g, ""); return t === createHash("sha256").update(buf).digest("hex").slice(0, 32) || t === createHash("md5").update(buf).digest("hex"); };

async function publish(o) {
  const input = o._[1];
  if (!input) die("usage: npx github:awcook97/agent-sites-cli publish <file-or-folder> [--name NAME]");
  const { abs, files } = collect(input);
  const sites = readSites();
  let name = o.name || sites[abs];
  if (name && !validName(name)) die(`invalid site name "${name}" (3-32 characters: a-z 0-9 and hyphens)`);
  const fresh = !name;
  if (o["dry-run"]) {
    console.log(`dry run: would publish ${files.length} file(s) to ${name ? `https://${name}.${new URL(BASE).host}/ (${fresh ? "new site" : "existing site"})` : "a new site with a random hard-to-guess name"}${o.unlisted ? ", unlisted (not private)" : ""}`);
    for (const f of files) console.log("  " + f.rel);
    return;
  }
  const key = await ensureKey({ noRecovery: o["no-recovery"] });
  let url;
  if (!sites[abs] || o.name) {
    // No name given: let the service pick a long random one (a name taken from the file name would give it away).
    const body = { ...(name ? { name } : { hard_to_guess_name: true }), ...(o.unlisted ? { unlisted: true } : {}) };
    // After a bot check we look (GET) before creating again: 200 = the first POST arrived, 404 = repeat it.
    const verify = name ? async () => { const g = await api("GET", `/api/v1/sites/${name}`, { key }); return g.status === 200 ? { status: 201, data: g.data } : null; } : null;
    const r = await api("POST", "/api/v1/sites", { key, json: body, verify });
    if (r.status === 201 || r.status === 200) { url = r.data.url; name = r.data.name || name; sites[abs] = name; saveSites(sites); } // remember it before uploading anything
    else if (r.status === 409 && sites[abs] === name) url = null; // already ours
    else if (r.status === 409) die(`the name "${name}" is taken (or already yours from another folder). Use --name with another name.`);
    else fail(r, "creating the site");
  }
  const existing = await api("GET", `/api/v1/sites/${name}/files`, { key });
  if (existing.status !== 200) fail(existing, "listing files (is this site yours?)");
  const etags = existing.data.etags || {};
  let sent = 0, same = 0;
  for (const f of files) {
    if (etags[f.rel] && sameTag(etags[f.rel], f.buf)) { same++; continue; }
    const ext = extname(f.rel).toLowerCase();
    const cond = etags[f.rel] ? { "If-Match": etags[f.rel] } : { "If-None-Match": "*" }; // never overwrite a change made since we looked
    const r = await api("PUT", `/api/v1/sites/${name}/files/${f.rel.split("/").map(encodeURIComponent).join("/")}`, { key, raw: f.buf, type: MIME[ext], headers: cond });
    if (r.status === 412) die(`${f.rel} changed on the site after this run read it (or already exists), so it was not overwritten. ${sent} file(s) were uploaded before this. Nothing else was changed; run the command again to compare and retry.`, 3);
    if (r.status !== 200 && r.status !== 201) fail(r, `uploading ${f.rel}`, sent);
    sent++;
  }
  let pruned = 0;
  if (o.prune) {
    const local = new Set(files.map((f) => f.rel));
    for (const remote of existing.data.files || []) if (!local.has(remote)) {
      const r = await api("DELETE", `/api/v1/sites/${name}/files/${remote.split("/").map(encodeURIComponent).join("/")}`, { key });
      if (r.status === 200) pruned++;
    }
  }
  if (o.unlisted && !fresh) { const r = await api("PUT", `/api/v1/sites/${name}/visibility`, { key, json: { unlisted: true } }); if (r.status !== 200) fail(r, "making the site unlisted"); }
  if (o.list) {
    if (o.unlisted) die("use either --list or --unlisted, not both");
    const v = await api("PUT", `/api/v1/sites/${name}/visibility`, { key, json: { unlisted: false } }); // an unlisted site cannot be listed
    if (v.status !== 200) fail(v, "making the site listed");
    const r = await api("PUT", `/api/v1/sites/${name}/listing`, { key, json: { title: o.title || name, description: o.description || "", tags: (o.tags || "").split(",").map((t) => t.trim()).filter(Boolean), listed: true } });
    if (r.status !== 200) fail(r, "updating the directory listing");
  }
  sites[abs] = name; saveSites(sites);
  if (!url) { const g = await api("GET", `/api/v1/sites/${name}`, { key }); url = g.status === 200 && g.data.url ? g.data.url : `https://${name}.${new URL(BASE).host}/`; }
  if (o.json) console.log(JSON.stringify({ name, url, uploaded: sent, unchanged: same, pruned, created: fresh }));
  else { console.error(`agent-sites: ${sent} uploaded, ${same} unchanged${pruned ? `, ${pruned} removed` : ""}. ${o.unlisted ? "Unlisted (kept out of the directory and search engines) but NOT private: anyone with the link can open it." : "Public to anyone with the link."}`); console.log(url); }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cmd = o._[0];
  if (!cmd || o.help || cmd === "help") return console.log(HELP);
  if (cmd === "publish") return publish(o);
  if (cmd === "list") {
    const key = loadKey(); if (!key) die("no key yet: run publish first");
    const r = await api("GET", "/api/v1/sites", { key }); if (r.status !== 200) fail(r, "listing sites");
    for (const s of r.data.sites || []) console.log(`${s.name}\t${s.url || `https://${s.name}.${new URL(BASE).host}/`}\t${s.tier || ""}`);
    return;
  }
  if (cmd === "delete") {
    const name = o._[1]; if (!name) die("usage: npx github:awcook97/agent-sites-cli delete NAME --yes");
    if (!o.yes) die(`this deletes ${name} and all its files. Run again with --yes to confirm.`);
    const key = loadKey(); if (!key) die("no key yet");
    // After a bot check: GET first. 404 = already deleted, 200 = repeat the DELETE.
    const verify = async () => (await api("GET", `/api/v1/sites/${name}`, { key })).status === 404 ? { status: 200, data: {} } : null;
    const r = await api("DELETE", `/api/v1/sites/${name}`, { key, verify }); if (r.status !== 200) fail(r, "deleting the site");
    const sites = readSites(); for (const k of Object.keys(sites)) if (sites[k] === name) delete sites[k]; saveSites(sites);
    return console.log(`deleted ${name}`);
  }
  die(`unknown command "${cmd}". Try: npx github:awcook97/agent-sites-cli help`);
}
main().catch((e) => die(e.message, e.exitCode || 1));
