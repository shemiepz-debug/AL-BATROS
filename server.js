"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");

const onRailway = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);
let setupError = "", DATA_DIR = "", TEMPORARY = false;
function problem(msg) { if (!setupError) { setupError = msg; console.error("SETUP NEEDED: " + msg); } }
function mounted(d) { try { return fs.statSync(d).isDirectory() && fs.statSync(d).dev !== fs.statSync("/").dev; } catch (e) { return false; } }

// Where the data lives: an explicit folder, the Railway Volume, or (only when nothing is attached) a temporary test folder.
const configured = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || (onRailway && mounted("/data") ? "/data" : "");
if (configured) DATA_DIR = configured;
else if (onRailway) { TEMPORARY = true; DATA_DIR = "/tmp/albatros-data"; console.warn("WARNING: NO VOLUME. TEST MODE. Server data is erased on every restart or deploy."); }
else DATA_DIR = path.join(__dirname, "data");

try {   // prove the folder can really be written before accepting any data
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const probe = path.join(DATA_DIR, ".probe-" + process.pid);
  fs.writeFileSync(probe, "ok");
  if (fs.readFileSync(probe, "utf8") !== "ok") throw new Error("read-back mismatch");
  fs.unlinkSync(probe);
} catch (e) {
  problem("The storage folder " + DATA_DIR + " cannot be written (" + (e.code || e.message) + "). In Railway open this service > Variables, add RAILWAY_RUN_UID with value 0, then redeploy. Also check that the Volume is attached to THIS service with mount path /data.");
}
const DB_FILE = path.join(DATA_DIR, "albatros-db.json");

let db = { epoch: crypto.randomBytes(8).toString("hex"), rev: 0, records: {}, users: [], tokens: {} };
if (!setupError && fs.existsSync(DB_FILE)) {   // a damaged file is never overwritten
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    db.records = db.records || {}; db.users = db.users || []; db.tokens = db.tokens || {};
  } catch (e) { problem("The database file in " + DATA_DIR + " could not be read (" + e.message + "). It was NOT changed. Restore one of the backup-DATE.json files from the same folder, or contact support."); }
}

let lastBackup = "";
function persist() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== lastBackup && fs.existsSync(DB_FILE)) {
    fs.copyFileSync(DB_FILE, path.join(DATA_DIR, "backup-" + day + ".json")); lastBackup = day;
    fs.readdirSync(DATA_DIR).filter(f => /^backup-.*\.json$/.test(f)).sort().slice(0, -14).forEach(f => fs.unlinkSync(path.join(DATA_DIR, f)));
  }
  const tmp = DB_FILE + ".tmp", fd = fs.openSync(tmp, "w", 0o600);
  fs.writeFileSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); fs.closeSync(fd);
  fs.renameSync(tmp, DB_FILE);
}

/* ---------- users ---------- */
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
function setPassword(u, p) { u.salt = crypto.randomBytes(16).toString("hex"); u.hash = crypto.scryptSync(p, u.salt, 32).toString("hex"); }
function checkPassword(u, p) { return crypto.timingSafeEqual(Buffer.from(u.hash, "hex"), crypto.scryptSync(p, u.salt, 32)); }
let admin = db.users.find(u => u.role === "admin");
if (!setupError && (!admin || process.env.ADMIN_RESET === "1")) {
  const p = process.env.ADMIN_PASSWORD || "";
  if (p.length < 8) problem("Add the variable ADMIN_PASSWORD (8 or more characters) to this service in Railway > Variables, then redeploy.");
  else try {
  if (!admin) { admin = { id: "admin", role: "admin", enabled: true }; db.users.push(admin); }
  admin.name = process.env.ADMIN_USER || "admin"; setPassword(admin, p); dropTokens(admin.id); persist();
  } catch (e) { problem("Could not save the admin account (" + (e.code || e.message) + ")."); }
}
function dropTokens(uid) { for (const k of Object.keys(db.tokens)) if (db.tokens[k].uid === uid) delete db.tokens[k]; }
function auth(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer /, ""), s = t && db.tokens[sha(t)];
  if (!s || s.expires < Date.now()) return null;
  return db.users.find(u => u.id === s.uid && u.enabled) || null;
}
const publicUser = u => ({ id: u.id, name: u.name, role: u.role, enabled: u.enabled });
const taken = (name, id) => db.users.some(u => u.id !== id && u.name.toLowerCase() === name.toLowerCase());
const fails = new Map();

/* ---------- records ---------- */
const COLLS = ["sale", "purchase", "quote", "product", "party", "expense", "company"];
const NUMBERED = { sale: "", purchase: "PU-", quote: "QT-" };
const isNum = n => typeof n === "number" && Number.isFinite(n);
function valid(c) {
  if (!c || !COLLS.includes(c.coll) || typeof c.id !== "string" || !/^[\w-]{1,80}$/.test(c.id)) return false;
  const d = c.data;
  if (d === null) return true;
  if (typeof d !== "object" || Array.isArray(d)) return false;
  if (c.coll === "company") return c.id === "company" && Object.values(d).every(v => typeof v === "string") && (!d.logo || /^data:image\/[\w+.-]+;base64,[A-Za-z0-9+/=]+$/.test(d.logo));
  if (d.id !== c.id) return false;
  if (c.coll in NUMBERED) return typeof d.no === "string" && typeof d.date === "string" && typeof d.customer === "string" && isNum(d.total) &&
    Array.isArray(d.items) && d.items.every(i => i && isNum(i.qty) && isNum(i.price) && isNum(i.amt));
  return true;
}
function numberUsed(coll, no, id) {
  return Object.values(db.records).some(r => r.coll === coll && r.id !== id && r.data && r.data.no === no);
}
function freeNumber(coll) {
  let max = 0;
  for (const r of Object.values(db.records)) if (r.coll === coll && r.data) max = Math.max(max, parseInt(String(r.data.no).replace(/\D/g, ""), 10) || 0);
  const n = String(max + 1);
  return NUMBERED[coll] + (coll === "sale" ? n : n.padStart(4, "0"));
}
function apply(change, user) {
  const key = change.coll + "/" + change.id, cur = db.records[key];
  const out = extra => Object.assign({ coll: change.coll, id: change.id }, extra);
  const current = reason => out({ ok: false, reason, rev: cur ? cur.rev : 0, data: cur ? cur.data : null });
  if (user.role !== "admin" && (change.coll === "company" || (change.data === null && (change.coll === "sale" || change.coll === "purchase")))) return current("denied");
  if ((cur ? cur.rev : 0) !== change.base) return current("conflict");   // someone else changed it first
  let data = change.data, renumbered;
  if (data && change.coll in NUMBERED && numberUsed(change.coll, data.no, change.id)) {
    renumbered = freeNumber(change.coll); data = Object.assign({}, data, { no: renumbered });
  }
  db.records[key] = { coll: change.coll, id: change.id, rev: ++db.rev, by: user.name, at: new Date().toISOString(), data };
  return out({ ok: true, rev: db.rev, data, renumbered });
}
const changesSince = n => Object.values(db.records).filter(r => r.rev > n).sort((a, b) => a.rev - b.rev).map(r => ({ coll: r.coll, id: r.id, rev: r.rev, data: r.data }));

let waiting = [];
function wake() { const w = waiting; waiting = []; w.forEach(f => f()); }

/* ---------- HTTP ---------- */
function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((ok, fail) => {
    const parts = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > 8e6) { fail(new Error("too large")); req.destroy(); } else parts.push(c); });
    req.on("end", () => { try { ok(JSON.parse(Buffer.concat(parts).toString("utf8") || "{}")); } catch (e) { fail(e); } });
    req.on("error", fail);
  });
}
async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  if (setupError) {
    if (url.pathname === "/api/health") return send(res, 200, { ok: false, setup: setupError });
    const safe = setupError.replace(/[&<>"]/g, c => "&#" + c.charCodeAt(0) + ";");
    res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Setup needed</title><body style="font:16px Arial;margin:0;padding:24px;max-width:560px;margin:auto"><h2 style="color:#b91c1c">Al-Batros: setup needed</h2><p style="line-height:1.6;background:#fef2f2;padding:14px;border-radius:8px">' + safe + '</p><p style="color:#6b7280">After fixing it in Railway, redeploy and reload this page.</p></body>');
  }
  res.setHeader("Access-Control-Allow-Origin", "*");           // the APK calls from its own origin; access needs a token
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (!url.pathname.startsWith("/api/")) {
    if (url.pathname !== "/" && url.pathname !== "/index.html") { res.writeHead(302, { Location: "/" }); return res.end(); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    const page = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
    const banner = '<div style="background:#b91c1c;color:#fff;text-align:center;padding:8px;font:bold 13px sans-serif">TEST MODE: server data is temporary. Do not use for real invoices.</div>';
    return res.end(TEMPORARY ? page.replace('<div id="app">', () => banner + '<div id="app">') : page);
  }
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, rev: db.rev, temporary: TEMPORARY, storage: TEMPORARY ? "temporary" : "persistent" });
  const body = req.method === "POST" ? await readBody(req) : {};

  if (url.pathname === "/api/login" && req.method === "POST") {
    const name = String(body.name || "").toLowerCase(), now = Date.now();
    const f = fails.get(name) || { n: 0, until: 0 };
    if (f.until > now) return send(res, 429, { error: "Too many attempts. Wait 5 minutes." });
    const u = db.users.find(x => x.name.toLowerCase() === name);
    if (!u || !checkPassword(u, String(body.password || ""))) {
      f.n++; if (f.n >= 8) { f.n = 0; f.until = now + 300000; }
      if (fails.size > 1000) fails.clear(); fails.set(name, f);
      return send(res, 401, { error: "Wrong name or password" });
    }
    if (!u.enabled) return send(res, 403, { error: "This account is disabled" });
    fails.delete(name);
    for (const k of Object.keys(db.tokens)) if (db.tokens[k].expires < now) delete db.tokens[k];
    const token = crypto.randomBytes(32).toString("hex");
    db.tokens[sha(token)] = { uid: u.id, expires: now + 90 * 864e5 }; persist();
    return send(res, 200, { token, user: publicUser(u) });
  }

  const user = auth(req);
  if (!user) return send(res, 401, { error: "Please sign in again" });

  if (url.pathname === "/api/sync" && req.method === "POST") {
    const list = Array.isArray(body.changes) ? body.changes.slice(0, 500) : [];
    const since = body.epoch === db.epoch ? Number(body.since) || 0 : 0;
    const before = db.rev;
    const results = body.epoch === db.epoch || !list.length
      ? list.map(c => valid(c) ? apply(c, user) : { coll: c && c.coll, id: c && c.id, ok: false, reason: "invalid" }) : [];
    if (db.rev !== before) { persist(); wake(); }
    return send(res, 200, { epoch: db.epoch, rev: db.rev, results, changes: changesSince(since), user: publicUser(user) });
  }
  if (url.pathname === "/api/wait") {                            // long poll: answers as soon as anything changes
    const since = Number(url.searchParams.get("since")) || 0;
    if (db.rev !== since) return send(res, 200, { rev: db.rev });
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); send(res, 200, { rev: db.rev }); };
    const timer = setTimeout(finish, 25000);
    waiting.push(finish);
    res.on("close", () => { done = true; clearTimeout(timer); waiting = waiting.filter(f => f !== finish); });
    return;
  }
  if (url.pathname === "/api/password" && req.method === "POST") {
    if (user.role !== "admin") return send(res, 403, { error: "Admin only" });
    const name = String(body.name || "").trim(), p = String(body.password || "");
    if (!name || p.length < 8) return send(res, 400, { error: "Admin password needs 8 or more characters" });
    if (taken(name, user.id)) return send(res, 400, { error: "That name is already used" });
    user.name = name; setPassword(user, p); dropTokens(user.id); persist();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === "/api/users") {
    if (user.role !== "admin") return send(res, 403, { error: "Admin only" });
    if (req.method === "POST") {
      const u = db.users.find(x => x.id === body.id && x.role === "staff");
      const name = String(body.name || "").trim().slice(0, 60), p = String(body.password || "");
      if (body.action === "add" || body.action === "rename") {
        if (!name || taken(name, u && u.id)) return send(res, 400, { error: "Enter a name that is not already used" });
      }
      if ((body.action === "add" || body.action === "reset") && p.length < 6) return send(res, 400, { error: "Password needs 6 or more characters" });
      if (body.action === "add") { const n = { id: crypto.randomBytes(8).toString("hex"), role: "staff", name, enabled: true }; setPassword(n, p); db.users.push(n); }
      else if (!u) return send(res, 404, { error: "Staff not found" });
      else if (body.action === "rename") u.name = name;
      else if (body.action === "reset") { setPassword(u, p); dropTokens(u.id); }
      else if (body.action === "toggle") { u.enabled = !u.enabled; if (!u.enabled) dropTokens(u.id); }
      else if (body.action === "delete") { db.users = db.users.filter(x => x !== u); dropTokens(u.id); }
      else return send(res, 400, { error: "Unknown action" });
      persist(); wake();
    }
    return send(res, 200, { users: db.users.filter(x => x.role === "staff").map(publicUser) });
  }
  send(res, 404, { error: "Not found" });
}
const server = http.createServer((req, res) => handle(req, res).catch(e => { console.error(e.message); if (!res.headersSent) send(res, 400, { error: "Request failed" }); }));
process.on("unhandledRejection", e => console.error("Unhandled:", e && e.message));
process.on("SIGTERM", () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
server.listen(process.env.PORT || 3000, () => console.log(setupError ? "Al-Batros server running in SETUP mode. See the message above." : "Al-Batros server running. Data folder: " + DATA_DIR + (TEMPORARY ? " (TEMPORARY)" : " (persistent)")));
