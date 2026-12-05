"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");

const onRailway = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || (onRailway ? "" : path.join(__dirname, "data"));
function stop(msg) { console.error("STARTUP STOPPED: " + msg); process.exit(1); }
if (!DATA_DIR) stop("Attach a Railway Volume to this service (for example at /data). Without it, data is erased on every deploy.");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, "albatros-db.json");

let db;
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));   // a damaged file stops startup; it is never overwritten
else db = { epoch: crypto.randomBytes(8).toString("hex"), rev: 0, records: {}, users: [], tokens: {} };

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
if (!admin || process.env.ADMIN_RESET === "1") {
  const p = process.env.ADMIN_PASSWORD || "";
  if (p.length < 8) stop("Set the ADMIN_PASSWORD variable (8 characters or more).");
  if (!admin) { admin = { id: "admin", role: "admin", enabled: true }; db.users.push(admin); }
  admin.name = process.env.ADMIN_USER || "admin"; setPassword(admin, p); dropTokens(admin.id); persist();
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
  res.setHeader("Access-Control-Allow-Origin", "*");           // the APK calls from its own origin; access needs a token
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (!url.pathname.startsWith("/api/")) {
    if (url.pathname !== "/" && url.pathname !== "/index.html") { res.writeHead(302, { Location: "/" }); return res.end(); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, "public", "index.html")).pipe(res);
  }
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, rev: db.rev });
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
server.listen(process.env.PORT || 3000, () => console.log("Al-Batros server running. Data folder: " + DATA_DIR));
