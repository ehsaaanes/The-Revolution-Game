// THE REVOLUTION - Rise or Fall - online server
// Zero dependencies: Node 18+ (tested on Node 22). Serves the game from ./public
// and runs the multiplayer lobby, rooms ("revolutions"), relay and leaderboard
// over WebSocket at /ws.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = +process.env.PORT || 8080;
const MAX_PLAYERS = Math.max(2, Math.min(32, +process.env.MAX_PLAYERS || 9));
const MAX_ROOMS = +process.env.MAX_ROOMS || 300;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
// the game page: public/index.html if that folder exists, otherwise index.html next to this file
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, "public", "index.html")) ? path.join(__dirname, "public") : null;
const ROOT_INDEX = path.join(__dirname, "index.html");
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
const MAX_MSG = 64 * 1024;

// ---------------------------------------------------------------- helpers
const now = () => Date.now();
const clean = (s, max) => String(s == null ? "" : s).normalize("NFKC")
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "")
  .replace(/\s+/g, " ").trim().slice(0, max);
const cleanName = s => {
  const n = clean(s, 16).replace(/[^\p{L}\p{N} _.\-]/gu, "");
  return n.length >= 2 ? n : "Rebel" + (1000 + Math.floor(Math.random() * 9000));
};
const cleanRoomName = s => {
  const n = clean(s, 32).replace(/[<>&"'`]/g, "");
  return n.length >= 2 ? n : "Uprising " + (100 + Math.floor(Math.random() * 900));
};
const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => { let c; do { c = ""; for (let i = 0; i < 5; i++) c += CODE_ABC[crypto.randomInt(CODE_ABC.length)]; } while (rooms.has(c)); return c; };
const okUid = u => typeof u === "string" && /^[a-f0-9]{16,40}$/.test(u);

// ---------------------------------------------------------------- leaderboard (saved to disk)
fs.mkdirSync(DATA_DIR, { recursive: true });
const SCORE_FILE = path.join(DATA_DIR, "scores.json");
let scores = {};
try { scores = JSON.parse(fs.readFileSync(SCORE_FILE, "utf8")) || {}; } catch (_) { scores = {}; }
let saveTimer = null;
function saveScores() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = SCORE_FILE + ".tmp";
    fs.writeFile(tmp, JSON.stringify(scores), err => { if (!err) fs.rename(tmp, SCORE_FILE, () => {}); });
  }, 4000);
}
function scoreOf(uid, name) {
  if (!scores[uid]) scores[uid] = { name, pts: 0, games: 0, wins: 0, kills: 0, best: 0 };
  if (name) scores[uid].name = name;
  return scores[uid];
}
function top(n = 20) {
  return Object.values(scores).filter(s => s.pts > 0 || s.best > 0).sort((a, b) => (b.best || 0) - (a.best || 0) || b.pts - a.pts).slice(0, n)
    .map(s => ({ name: s.name, best: s.best || 0, wave: s.bestWave || 0, dif: s.bestDif || "", pts: s.pts, wins: s.wins, kills: s.kills, games: s.games }));
}

// ---------------------------------------------------------------- accounts (profiles), saved games and records
const ACC_FILE = path.join(DATA_DIR, "accounts.json"), USER_DIR = path.join(DATA_DIR, "users");
fs.mkdirSync(USER_DIR, { recursive: true });
let acc = { users: {}, byName: {}, sess: {} };
try { acc = Object.assign(acc, JSON.parse(fs.readFileSync(ACC_FILE, "utf8")) || {}); } catch (_) {}
for (const k in acc.users) delete acc.users[k].email;   // profiles don't keep email
let accTimer = null;
function saveAcc(now_) {
  const w = () => { accTimer = null; const tmp = ACC_FILE + ".tmp"; try { fs.writeFileSync(tmp, JSON.stringify(acc)); fs.renameSync(tmp, ACC_FILE); } catch (e) { console.error("accounts save", e.message); } };
  if (now_) { if (accTimer) clearTimeout(accTimer); return w(); }
  if (!accTimer) accTimer = setTimeout(w, 1500);
}
const SESS_DAYS = 90, MAX_SAVES = 20;
const hashTok = t => crypto.createHash("sha256").update(String(t)).digest("hex");
const okName = n => /^[\p{L}\p{N}_.\-]{3,16}$/u.test(n);
const cleanBio = b => String(b == null ? "" : b).normalize("NFKC").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 160);
const pwHash = (pass, salt) => new Promise((res, rej) => crypto.scrypt(String(pass), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? rej(e) : res(k.toString("hex"))));
function newSession(uid) { const tok = crypto.randomBytes(32).toString("hex"); acc.sess[hashTok(tok)] = { uid, exp: now() + SESS_DAYS * 864e5 }; saveAcc(true); return tok; }
function sessUser(tok) { if (typeof tok !== "string" || tok.length !== 64) return null; const s = acc.sess[hashTok(tok)]; if (!s || s.exp < now() || !acc.users[s.uid]) return null; return s.uid; }
setInterval(() => { const t = now(); let ch = 0; for (const k in acc.sess) if (acc.sess[k].exp < t) { delete acc.sess[k]; ch = 1; } if (ch) saveAcc(); }, 3600e3);
// per-player file: records and saved games
const udCache = new Map(), udTimers = new Map();
function ud(uid) {
  if (udCache.has(uid)) return udCache.get(uid);
  let d = null; try { d = JSON.parse(fs.readFileSync(path.join(USER_DIR, uid + ".json"), "utf8")); } catch (_) {}
  d = d && typeof d === "object" ? d : {}; d.saves = Array.isArray(d.saves) ? d.saves : []; d.rec = d.rec && typeof d.rec === "object" ? d.rec : null;
  udCache.set(uid, d); if (udCache.size > 500) udCache.delete(udCache.keys().next().value); return d;
}
function udSave(uid) {
  if (udTimers.has(uid)) return;
  udTimers.set(uid, setTimeout(() => { udTimers.delete(uid); const d = udCache.get(uid); if (!d) return; const f = path.join(USER_DIR, uid + ".json"), tmp = f + ".tmp";
    fs.writeFile(tmp, JSON.stringify(d), e => { if (!e) fs.rename(tmp, f, () => {}); }); }, 800));
}
function profileOf(uid) { const u = acc.users[uid]; return { id: uid, name: u.name, bio: u.bio || "", since: u.created }; }
// records: keep the best results, totals and the last games; numbers are capped to what a real game can reach
const num = (v, max) => Math.max(0, Math.min(max, Math.round(+v || 0)));
function cleanRec(r) {
  r = r && typeof r === "object" ? r : {}; const b = r.best || {}, t = r.tot || {};
  return { best: { pts: num(b.pts, 60000), wave: num(b.wave, 10), kills: num(b.kills, 3000), cpr: num(b.cpr, 500), surv: num(b.surv, 86400), win: num(b.win, 86400) },
    tot: { games: num(t.games, 1e6), wins: num(t.wins, 1e6), kills: num(t.kills, 1e8), pts: num(t.pts, 1e9) },
    last: (Array.isArray(r.last) ? r.last : []).slice(0, 8).map(g => ({ d: num(g && g.d, 4e12), res: clean(g && g.res, 20), wv: num(g && g.wv, 10), pts: num(g && g.pts, 60000), k: num(g && g.k, 3000), on: !!(g && g.on), dif: clean(g && g.dif, 8) })),
    bestDif: clean(r.bestDif, 8) };
}
async function auth(c, uid, tok, rid) {
  c.acct = uid; c.uid = uid; c.name = acc.users[uid].name; acc.users[uid].last = now(); saveAcc();
  const sc = scoreOf(uid, c.name); saveScores();
  const d = ud(uid);
  c.json({ t: "auth", rid, token: tok || undefined, p: profileOf(uid), me: sc, rec: d.rec, saves: d.saves.length });
}

// ---------------------------------------------------------------- rooms
const rooms = new Map();   // code -> room
const clients = new Set();
let nextId = 1;

function roomInfo(r) {
  return { code: r.code, name: r.name, n: r.players.size, max: MAX_PLAYERS, wave: r.wave, dif: r.dif, host: r.host ? r.host.name : "", age: Math.round((now() - r.created) / 1000) };
}
function publicRooms() {
  return [...rooms.values()].filter(r => r.pub && r.players.size > 0).sort((a, b) => b.players.size - a.players.size || a.created - b.created).slice(0, 50).map(roomInfo);
}
function toRoom(r, msg, except) {
  const s = JSON.stringify(msg);
  for (const c of r.players) if (c !== except) c.send(s, msg.t === "st" || msg.t === "snap");
}
function leaveRoom(c, why) {
  const r = c.room;
  if (!r) return;
  r.players.delete(c);
  c.room = null;
  toRoom(r, { t: "pl", id: c.id, why: why || "left" });
  if (r.players.size === 0) { rooms.delete(r.code); return; }
  if (r.host === c) {
    // host migration: the longest-standing player takes over the world simulation
    r.host = [...r.players].sort((a, b) => a.joinedAt - b.joinedAt)[0];
    toRoom(r, { t: "host", id: r.host.id });
  }
}
function joinRoom(c, r) {
  if (c.room) leaveRoom(c, "switched");
  if (r.players.size >= MAX_PLAYERS) return c.json({ t: "err", m: "That revolution is full." });
  c.room = r; c.joinedAt = now(); c.state = null;
  r.players.add(c);
  if (!r.host) r.host = c;
  scoreOf(c.uid, c.name).games++; saveScores();
  c.json({ t: "joined", code: r.code, name: r.name, pub: r.pub, id: c.id, host: r.host.id, wave: r.wave, dif: r.dif,
    players: [...r.players].filter(p => p !== c).map(p => ({ id: p.id, name: p.name, s: p.state })) });
  toRoom(r, { t: "pj", id: c.id, name: c.name }, c);
}

// ---------------------------------------------------------------- message handling
function onMessage(c, raw) {
  let m;
  try { m = JSON.parse(raw); } catch (_) { return; }
  if (!m || typeof m.t !== "string") return;
  if (!c.take(m.t === "chat" ? 8 : 1)) return;           // rate limit
  const r = c.room;
  switch (m.t) {
    case "hello": {
      c.hello = 1;
      c.json({ t: "welcome", id: c.id, max: MAX_PLAYERS });
      const uid = sessUser(m.token);
      if (uid) auth(c, uid, null, 0); else if (m.token) c.json({ t: "signedout", why: "expired" });
      c.json({ t: "rooms", l: publicRooms(), online: clients.size });
      return;
    }
    case "signup": case "login": {
      if (c.busy) return; const t0 = now();
      if (c.lockUntil > t0) return c.json({ t: "autherr", rid: m.rid, m: "Too many tries. Wait a minute and try again." });
      const name = clean(m.name, 16), lname = name.toLowerCase(), pass = String(m.pass == null ? "" : m.pass);
      if (pass.length > 200) return c.json({ t: "autherr", rid: m.rid, m: "That password is too long." });
      if (m.t === "signup") {
        if (!okName(name)) return c.json({ t: "autherr", rid: m.rid, f: "name", m: "Usernames are 3 to 16 letters, numbers, dots, dashes or underscores." });
        if (acc.byName[lname]) return c.json({ t: "autherr", rid: m.rid, f: "name", m: "That username is taken. Try another." });
        if (pass.length < 6) return c.json({ t: "autherr", rid: m.rid, f: "pass", m: "Use a password of at least 6 characters." });
        if (Object.keys(acc.users).length > 200000) return c.json({ t: "autherr", rid: m.rid, m: "Sign-ups are closed for now." });
        c.busy = 1; const salt = crypto.randomBytes(16).toString("hex");
        pwHash(pass, salt).then(hash => {
          c.busy = 0; if (acc.byName[lname]) return c.json({ t: "autherr", rid: m.rid, f: "name", m: "That username is taken. Try another." });
          const uid = crypto.randomBytes(12).toString("hex");
          acc.users[uid] = { name, bio: "", salt, hash, created: now(), last: now() }; acc.byName[lname] = uid;
          const tok = newSession(uid); auth(c, uid, tok, m.rid);
        }).catch(() => { c.busy = 0; c.json({ t: "autherr", rid: m.rid, m: "Something went wrong. Try again." }); });
        return;
      }
      const uid = acc.byName[lname], u = uid && acc.users[uid];
      const fail = () => { c.fails = (c.fails || 0) + 1; if (c.fails >= 5) { c.lockUntil = now() + 60000; c.fails = 0; } if (u) { u.fails = (u.fails || 0) + 1; if (u.fails >= 10) { u.lockUntil = now() + 5 * 60000; u.fails = 0; } saveAcc(); }
        c.json({ t: "autherr", rid: m.rid, m: "Wrong username or password." }); };
      if (u && u.lockUntil > t0) return c.json({ t: "autherr", rid: m.rid, m: "This profile is locked for a few minutes after too many wrong passwords." });
      c.busy = 1;
      pwHash(pass, u ? u.salt : "x".repeat(32)).then(h => {
        c.busy = 0;
        if (!u || !crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(u.hash, "hex"))) return fail();
        u.fails = 0; const tok = newSession(uid); auth(c, uid, tok, m.rid);
      }).catch(() => { c.busy = 0; c.json({ t: "autherr", rid: m.rid, m: "Something went wrong. Try again." }); });
      return;
    }
    case "logout": { if (m.token) { delete acc.sess[hashTok(m.token)]; saveAcc(); } leaveRoom(c); c.acct = null; c.uid = null; c.name = ""; c.json({ t: "signedout", rid: m.rid }); return; }
    case "lb": c.json({ t: "lb", l: top(20), me: c.acct ? scoreOf(c.uid, c.name) : null }); return;
    case "lobby": c.json({ t: "rooms", l: publicRooms(), online: clients.size }); return;
    case "leave": leaveRoom(c); c.json({ t: "left" }); return;
  }
  // everything below needs a signed-in profile
  if (!c.acct || !acc.users[c.acct]) { if (["create", "join", "prof", "passwd", "sv.list", "sv.put", "sv.del", "rec.put"].includes(m.t)) c.json({ t: "autherr", rid: m.rid, need: 1, m: "Sign in or create a profile first." }); if (!r) return; }
  switch (m.t) {
    case "prof": {   // edit username and/or bio
      const u = acc.users[c.acct];
      if (m.name != null) {
        const name = clean(m.name, 16), ln = name.toLowerCase(), old = u.name.toLowerCase();
        if (!okName(name)) return c.json({ t: "autherr", rid: m.rid, f: "name", m: "Usernames are 3 to 16 letters, numbers, dots, dashes or underscores." });
        if (ln !== old && acc.byName[ln]) return c.json({ t: "autherr", rid: m.rid, f: "name", m: "That username is taken. Try another." });
        if (ln !== old) { delete acc.byName[old]; acc.byName[ln] = c.acct; }
        u.name = name; scoreOf(c.acct, name); saveScores();
        for (const o of clients) if (o.acct === c.acct) { o.name = name; if (o.room) toRoom(o.room, { t: "pn", id: o.id, name }, o); }
      }
      if (m.bio != null) u.bio = cleanBio(m.bio);
      saveAcc(); c.json({ t: "prof", rid: m.rid, p: profileOf(c.acct) }); return;
    }
    case "passwd": {
      const u = acc.users[c.acct], nw = String(m.pass == null ? "" : m.pass);
      if (nw.length < 6 || nw.length > 200) return c.json({ t: "autherr", rid: m.rid, f: "pass", m: "Use a new password of at least 6 characters." });
      if (c.busy) return; c.busy = 1;
      pwHash(String(m.old == null ? "" : m.old), u.salt).then(h => {
        if (!crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(u.hash, "hex"))) { c.busy = 0; return c.json({ t: "autherr", rid: m.rid, f: "old", m: "Your current password is wrong." }); }
        const salt = crypto.randomBytes(16).toString("hex");
        return pwHash(nw, salt).then(h2 => { c.busy = 0; u.salt = salt; u.hash = h2; for (const k in acc.sess) if (acc.sess[k].uid === c.acct) delete acc.sess[k]; const tok = newSession(c.acct); c.json({ t: "pwok", rid: m.rid, token: tok }); });
      }).catch(() => { c.busy = 0; c.json({ t: "autherr", rid: m.rid, m: "Something went wrong. Try again." }); });
      return;
    }
    case "sv.list": c.json({ t: "saves", rid: m.rid, l: ud(c.acct).saves }); return;
    case "sv.put": {
      const sv = m.s; if (!sv || typeof sv !== "object" || typeof sv.id !== "string" || !/^[a-z0-9]{1,24}$/i.test(sv.id)) return;
      if (JSON.stringify(sv).length > 60000) return c.json({ t: "autherr", rid: m.rid, m: "That save is too big to keep." });
      const d = ud(c.acct); d.saves = d.saves.filter(x => x.id !== sv.id && !(sv.auto && x.auto)); d.saves.unshift(sv);
      const by = (a, b) => (b.d || 0) - (a.d || 0), au = d.saves.filter(x => x.auto).sort(by).slice(0, 1), mn = d.saves.filter(x => !x.auto).sort(by).slice(0, MAX_SAVES);
      d.saves = au.concat(mn).sort(by); udSave(c.acct); c.json({ t: "ok", rid: m.rid }); return;
    }
    case "sv.del": { const d = ud(c.acct); d.saves = d.saves.filter(x => x.id !== String(m.id)); udSave(c.acct); c.json({ t: "ok", rid: m.rid }); return; }
    case "rec.put": {
      const d = ud(c.acct), rec = cleanRec(m.rec); d.rec = rec; udSave(c.acct);
      const sc = scoreOf(c.acct, c.name); if (rec.best.pts > (sc.best || 0)) { sc.best = rec.best.pts; sc.bestDif = rec.bestDif || sc.bestDif || ""; } sc.bestWave = Math.max(sc.bestWave || 0, rec.best.wave); sc.wins = Math.max(sc.wins || 0, rec.tot.wins); sc.kills = Math.max(sc.kills || 0, rec.tot.kills); saveScores();
      c.json({ t: "ok", rid: m.rid }); return;
    }
    case "lobby": c.json({ t: "rooms", l: publicRooms(), online: clients.size }); return;
    case "create": {
      if (!c.uid) return;
      if (rooms.size >= MAX_ROOMS) return c.json({ t: "err", m: "The server is full of revolutions. Try again soon." });
      const room = { code: newCode(), name: cleanRoomName(m.name), pub: !!m.pub, players: new Set(), host: null, created: now(), wave: 0, dif: ["easy", "med", "pro"].includes(m.dif) ? m.dif : "med" };
      rooms.set(room.code, room);
      joinRoom(c, room);
      return;
    }
    case "join": {
      if (!c.uid) return;
      const code = clean(m.code, 8).toUpperCase();
      const room = rooms.get(code);
      if (!room) return c.json({ t: "err", m: "No revolution with code " + code + " is running." });
      joinRoom(c, room);
      return;
    }
    case "leave": leaveRoom(c); c.json({ t: "left" }); return;
  }
  if (!r) return;
  switch (m.t) {
    case "st":   // a player's own avatar state, ~15/s
      if (m.s && typeof m.s === "object") { c.state = m.s; toRoom(r, { t: "st", id: c.id, s: m.s }, c); }
      return;
    case "snap": // the host's world state, ~12/s
      if (r.host !== c || !m.d) return;
      if (Number.isFinite(m.d.w)) r.wave = Math.max(0, Math.min(10, m.d.w | 0));
      toRoom(r, { t: "snap", d: m.d }, c);
      return;
    case "hit": case "fx":   // a guest's hits on enemies / effects it created -> host only
      if (r.host && r.host !== c && Array.isArray(m.l)) r.host.json({ t: m.t, from: c.id, l: m.l.slice(0, 64) });
      return;
    case "dmg": case "cred": { // host -> one player: damage taken / points credited
      if (r.host !== c) return;
      const to = [...r.players].find(p => p.id === m.to);
      if (to) to.json(m.t === "dmg" ? { t: "dmg", a: Math.max(0, Math.min(200, +m.a || 0)) } : { t: "cred", p: Math.max(0, Math.min(500, +m.p || 0)), why: clean(m.why, 40) });
      return;
    }
    case "chat": {
      const msg = clean(m.m, 140);
      if (msg) toRoom(r, { t: "chat", id: c.id, name: c.name, m: msg });
      return;
    }
    case "pts": { // points a player earned; capped so a modified client can't flood the board
      const a = Math.max(0, Math.min(300, Math.round(+m.a || 0)));
      if (!a) return;
      const t = now();
      if (t - c.ptsWin > 60000) { c.ptsWin = t; c.ptsUsed = 0; }
      const allow = Math.min(a, 1500 - c.ptsUsed);
      if (allow <= 0) return;
      c.ptsUsed += allow;
      const sc = scoreOf(c.uid, c.name); sc.pts += allow;
      if (m.why === "kill") sc.kills++;
      if (m.why === "win") sc.wins++;
      saveScores();
      c.json({ t: "me", me: sc });
      return;
    }
  }
}

// ---------------------------------------------------------------- minimal WebSocket (RFC 6455)
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function makeClient(sock) {
  const c = { id: nextId++, sock, buf: Buffer.alloc(0), frags: [], uid: null, name: "", room: null, state: null, alive: now(),
    tokens: 80, last: now(), ptsWin: now(), ptsUsed: 0, closed: false, joinedAt: 0 };
  c.send = (str, droppable) => {
    if (c.closed) return;
    if (droppable && sock.writableLength > 512 * 1024) return;   // slow connection: drop old world states
    const p = Buffer.from(str);
    let h;
    if (p.length < 126) h = Buffer.from([0x81, p.length]);
    else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(p.length, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
    sock.write(Buffer.concat([h, p]));
  };
  c.json = o => c.send(JSON.stringify(o));
  c.take = cost => {   // token bucket: 80 burst, 60 per second
    const t = now(); c.tokens = Math.min(80, c.tokens + (t - c.last) * 0.06); c.last = t;
    if (c.tokens < cost) return false; c.tokens -= cost; return true;
  };
  c.close = code => {
    if (c.closed) return; c.closed = true;
    try { const b = Buffer.alloc(4); b[0] = 0x88; b[1] = 2; b.writeUInt16BE(code || 1000, 2); sock.end(b); } catch (_) {}
    setTimeout(() => sock.destroy(), 1000);
  };
  return c;
}
function onData(c, chunk) {
  c.alive = now();
  c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
  if (c.buf.length > MAX_MSG * 2) return c.close(1009);
  while (c.buf.length >= 2) {
    const b0 = c.buf[0], b1 = c.buf[1], fin = b0 & 0x80, op = b0 & 0x0f, masked = b1 & 0x80;
    let len = b1 & 0x7f, off = 2;
    if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (c.buf.length < 10) return; const big = c.buf.readBigUInt64BE(2); if (big > BigInt(MAX_MSG)) return c.close(1009); len = Number(big); off = 10; }
    if (!masked) return c.close(1002);                     // browsers always mask
    if (len > MAX_MSG) return c.close(1009);
    if (c.buf.length < off + 4 + len) return;
    const mask = c.buf.subarray(off, off + 4), data = Buffer.from(c.buf.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    c.buf = c.buf.subarray(off + 4 + len);
    if (op === 8) return c.close(1000);
    if (op === 9) { const h = Buffer.from([0x8a, data.length]); c.sock.write(Buffer.concat([h, data.subarray(0, 125)])); continue; }
    if (op === 10) continue;
    if (op === 1 || op === 0) {
      c.frags.push(data);
      if (c.frags.reduce((a, b) => a + b.length, 0) > MAX_MSG) return c.close(1009);
      if (fin) { const msg = Buffer.concat(c.frags).toString("utf8"); c.frags = []; try { onMessage(c, msg); } catch (e) { console.error("message error", e); } }
    } else if (op === 2) { if (fin) c.frags = []; }
  }
}

// ---------------------------------------------------------------- HTTP: static files + health
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".mp3": "audio/mpeg", ".glb": "model/gltf-binary", ".webp": "image/webp" };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, online: clients.size, rooms: rooms.size })); }
  if (u.pathname === "/api/leaderboard") { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); return res.end(JSON.stringify(top(50))); }
  let p; try { p = decodeURIComponent(u.pathname); } catch (_) { res.writeHead(400); return res.end(); }
  if (p === "/") p = "/index.html";
  let f;
  if (PUBLIC_DIR) { f = path.normalize(path.join(PUBLIC_DIR, p)); if (!f.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); } }
  else { if (p !== "/index.html") { res.writeHead(404, { "content-type": "text/plain" }); return res.end("Not found"); } f = ROOT_INDEX; }
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("Not found"); }
    res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": p.endsWith(".html") ? "no-cache" : "public, max-age=3600" });
    res.end(buf);
  });
});
server.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"];
  const origin = req.headers.origin || "";
  if (new URL(req.url, "http://x").pathname !== "/ws" || !key || (req.headers.upgrade || "").toLowerCase() !== "websocket" ||
      (ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(origin))) { sock.write("HTTP/1.1 400 Bad Request\r\n\r\n"); return sock.destroy(); }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  sock.setNoDelay(true);
  const c = makeClient(sock);
  clients.add(c);
  sock.on("data", d => onData(c, d));
  const bye = () => { if (!clients.has(c)) return; clients.delete(c); c.closed = true; leaveRoom(c, "disconnected"); };
  sock.on("close", bye); sock.on("end", bye); sock.on("error", bye);
});

// lobby refresh, keep-alive and dead-connection cleanup
setInterval(() => {
  const list = JSON.stringify({ t: "rooms", l: publicRooms(), online: clients.size });
  for (const c of clients) if (!c.room && c.hello) c.send(list, true);
}, 2000);
setInterval(() => {
  const t = now();
  for (const c of clients) {
    if (t - c.alive > 60000) { c.sock.destroy(); continue; }
    try { c.sock.write(Buffer.from([0x89, 0])); } catch (_) {}
  }
}, 25000);

server.listen(PORT, () => console.log(`THE REVOLUTION online server on http://localhost:${PORT}  (max ${MAX_PLAYERS} per revolution)`));
const shutdown = () => { try { fs.writeFileSync(SCORE_FILE, JSON.stringify(scores)); } catch (_) {} try { fs.writeFileSync(ACC_FILE, JSON.stringify(acc)); } catch (_) {} for (const [uid, d] of udCache) try { fs.writeFileSync(path.join(USER_DIR, uid + ".json"), JSON.stringify(d)); } catch (_) {} process.exit(0); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
