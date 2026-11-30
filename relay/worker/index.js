const text = new TextEncoder();
const REQUEST_BYTES = 32 * 1024;
const RESULT_BYTES = 768 * 1024;
const MESSAGE_TTL = 600;
const HOST_PATHS = new Set(["invite", "pull", "results", "revoke"]);
const CLIENT_PATHS = new Set(["open", "requests", "results"]);
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

class Problem extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) {
  throw new Problem(status, code);
}

function response(status, value, origin = null) {
  const headers = new Headers({
    "Cache-Control": "no-store, max-age=0",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST");
    headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    headers.set("Access-Control-Max-Age", "600");
  }
  if (status === 429) headers.set("Retry-After", "15");
  if (value === null) return new Response(null, {status, headers});
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(value), {status, headers});
}

async function readBody(request, limit) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    fail(415, "json_required");
  }
  if (Number(request.headers.get("Content-Length")) > limit) fail(413, "too_large");
  if (!request.body) fail(400, "bad_request");
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      fail(413, "too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes));
  } catch {
    fail(400, "bad_request");
  }
}

function fields(object, names) {
  if (!object || typeof object !== "object" || Array.isArray(object) ||
      Object.keys(object).some(key => !names.includes(key))) fail(400, "bad_request");
}

// Reject aliases with padding or nonzero unused bits so IDs and envelopes have one representation.
function isBase64(value, minBytes, maxBytes = minBytes) {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(maxBytes * 4 / 3)) return false;
  const size = Math.floor(value.length * 3 / 4);
  const remainder = value.length % 4;
  if (remainder === 1 || size < minBytes || size > maxBytes || /[^A-Za-z0-9_-]/.test(value)) return false;
  const tail = ALPHABET.indexOf(value.at(-1));
  return !(remainder === 2 && (tail & 15)) && !(remainder === 3 && (tail & 3));
}

function boxText(box, maxPlaintext) {
  fields(box, ["iv", "ct"]);
  if (!isBase64(box.iv, 12) || !isBase64(box.ct, 17, maxPlaintext + 16)) fail(400, "bad_box");
  return JSON.stringify({iv: box.iv, ct: box.ct});
}

async function sha256(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", text.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function equalDigest(left, right) {
  // Both callers supply fixed-length hexadecimal SHA-256 digests.
  let difference = 0;
  for (let i = 0; i < 64; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function bearer(request) {
  const header = request.headers.get("Authorization") || "";
  return header.length <= 520 && header.startsWith("Bearer ") ? header.slice(7) : "";
}

async function hostAccess(request, env) {
  const secret = env.HOST_TOKEN;
  if (typeof secret !== "string" || secret.length < 32 || secret.length > 512) fail(503, "relay_unavailable");
  const supplied = bearer(request);
  if (!supplied) fail(401, "unauthorized");
  const [actual, expected] = await Promise.all([sha256(supplied), sha256(secret)]);
  if (!equalDigest(actual, expected)) fail(401, "unauthorized");
}

// Bound unauthenticated database lookups even with forged Origin headers. Counters never touch D1.
let minute = -1;
let browserCounts = new Map();
let browserTotal = 0;
let openTotal = 0;
function limitBrowser(request, open, now) {
  const window = Math.floor(now / 60);
  if (minute !== window) {
    minute = window;
    browserCounts = new Map();
    browserTotal = 0;
    openTotal = 0;
  }
  const address = request.headers.get("CF-Connecting-IP") || "local";
  const key = (open ? "open/" : "client/") + address;
  const used = browserCounts.get(key) || 0;
  if (browserTotal >= 1800 || (open && openTotal >= 240) || used >= (open ? 32 : 240)) {
    fail(429, "too_many_requests");
  }
  browserCounts.set(key, used + 1);
  browserTotal++;
  if (open) openTotal++;
}

let nextSweep = 0;
async function sweep(db, now) {
  const stale = await db.prepare(
    "SELECT EXISTS(SELECT 1 FROM relay_messages WHERE expires <= ?) OR " +
    "EXISTS(SELECT 1 FROM relay_invites WHERE expires <= ?) AS stale"
  ).bind(now, now).first();
  if (!stale.stale) return;
  await db.batch([
    db.prepare("DELETE FROM relay_messages WHERE rowid IN (SELECT rowid FROM relay_messages WHERE expires <= ? LIMIT 256)").bind(now),
    db.prepare("DELETE FROM relay_invites WHERE rowid IN (SELECT rowid FROM relay_invites WHERE expires <= ? LIMIT 32)").bind(now),
  ]);
}

async function sweepOccasionally(db, now) {
  if (now < nextSweep) return;
  nextSweep = now + 60;
  await sweep(db, now);
}

function requireSid(sid) {
  if (!isBase64(sid, 16)) fail(400, "bad_request");
}

function requireIds(body) {
  requireSid(body.sid);
  if (!isBase64(body.rid, 16)) fail(400, "bad_request");
}

async function invite(db, body, now) {
  fields(body, ["sid", "proof_hash", "expires_in"]);
  requireSid(body.sid);
  if (typeof body.proof_hash !== "string" || !/^[a-f0-9]{64}$/.test(body.proof_hash)) fail(400, "bad_request");
  const ttl = body.expires_in === undefined ? 14400 : body.expires_in;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 28800) fail(400, "bad_request");
  await sweepOccasionally(db, now);
  const created = await db.prepare(
    "INSERT INTO relay_invites(sid,proof_hash,invite_expires,expires) " +
    "SELECT ?,?,?,? WHERE (SELECT count(*) FROM relay_invites WHERE expires > ?) < 32 " +
    "ON CONFLICT(sid) DO NOTHING"
  ).bind(body.sid, body.proof_hash, now + Math.min(600, ttl), now + ttl, now).run();
  if (created.meta.changes) return response(201, {ok: true});
  const existing = await db.prepare("SELECT proof_hash,expires FROM relay_invites WHERE sid=?").bind(body.sid).first();
  if (!existing) fail(429, "queue_full");
  if (!equalDigest(existing.proof_hash, body.proof_hash) || existing.expires <= now) fail(409, "invite_conflict");
  return response(200, {ok: true});
}

async function openInvite(db, body, now) {
  fields(body, ["sid", "proof", "client"]);
  requireSid(body.sid);
  if (!isBase64(body.proof, 32) || !isBase64(body.client, 32)) fail(400, "bad_request");
  const [proof, client] = await Promise.all([sha256(body.proof), sha256(body.client)]);
  const entry = await db.prepare("SELECT * FROM relay_invites WHERE sid=?").bind(body.sid).first();
  if (!entry || !equalDigest(entry.proof_hash, proof)) fail(403, "invite_invalid");
  if (entry.expires <= now) fail(410, "invite_expired");
  if (entry.client_hash) {
    if (!equalDigest(entry.client_hash, client)) fail(409, "invite_used");
    return;
  }
  if (entry.invite_expires <= now) fail(410, "invite_expired");
  const claim = await db.prepare(
    "UPDATE relay_invites SET client_hash=? WHERE sid=? AND client_hash IS NULL AND invite_expires>? AND expires>?"
  ).bind(client, body.sid, now, now).run();
  if (!claim.meta.changes) {
    const winner = await db.prepare("SELECT client_hash FROM relay_invites WHERE sid=?").bind(body.sid).first();
    if (!winner?.client_hash || !equalDigest(winner.client_hash, client)) fail(409, "invite_used");
  }
}

async function sessionAccess(db, sid, token, now) {
  const hash = await sha256(token);
  const session = await db.prepare("SELECT expires FROM relay_invites WHERE sid=? AND client_hash=? AND expires>?")
    .bind(sid, hash, now).first();
  if (!session) fail(401, "session_expired");
  return session;
}

async function enqueue(db, body, session, now) {
  const value = boxText(body.box, REQUEST_BYTES);
  const expires = Math.min(session.expires, now + MESSAGE_TTL);
  const inserted = await db.prepare(
    "INSERT INTO relay_messages(sid,rid,request_box,created,expires) " +
    "SELECT sid,?,?,?,? FROM relay_invites WHERE sid=? AND expires>? " +
    "AND (SELECT count(*) FROM relay_messages WHERE sid=? AND expires>?) < 64 " +
    "AND (SELECT count(*) FROM relay_messages WHERE expires>?) < 256 " +
    "ON CONFLICT(sid,rid) DO NOTHING"
  ).bind(body.rid, value, now, expires, body.sid, now, body.sid, now, now).run();
  if (inserted.meta.changes) return 201;
  const existing = await db.prepare("SELECT request_box, expires FROM relay_messages WHERE sid=? AND rid=?")
    .bind(body.sid, body.rid).first();
  if (!existing) fail(429, "queue_full");
  if (existing.expires <= now) fail(410, "request_expired");
  if (existing.request_box !== value) fail(409, "request_conflict");
  return 200;
}

async function pull(db, now) {
  await sweepOccasionally(db, now);
  const ready = "SELECT rowid FROM relay_messages WHERE result_box IS NULL AND lease_until<=? AND expires>?";
  const candidate = await db.prepare(ready + " LIMIT 1").bind(now, now).first();
  if (!candidate) return [];
  // One statement claims the rows. Concurrent host polls cannot both claim an unexpired lease.
  const rows = await db.prepare(
    "UPDATE relay_messages SET lease_until=? WHERE rowid IN (" + ready +
    " ORDER BY created,rowid LIMIT 3) RETURNING sid,rid,request_box"
  ).bind(now + 90, now, now).all();
  return rows.results.map(row => ({sid: row.sid, rid: row.rid, box: JSON.parse(row.request_box)}));
}

async function complete(db, body, now) {
  fields(body, ["sid", "rid", "box"]);
  requireIds(body);
  const value = boxText(body.box, RESULT_BYTES);
  const saved = await db.prepare(
    "UPDATE relay_messages SET result_box=? WHERE sid=? AND rid=? AND expires>? AND result_box IS NULL"
  ).bind(value, body.sid, body.rid, now).run();
  if (saved.meta.changes) return;
  const existing = await db.prepare("SELECT 1 AS found FROM relay_messages WHERE sid=? AND rid=? AND expires>?")
    .bind(body.sid, body.rid, now).first();
  if (!existing) fail(404, "request_missing");
}

async function hostRoute(path, request, env, now) {
  await hostAccess(request, env);
  const resultLimit = Math.ceil((RESULT_BYTES + 16) * 4 / 3) + 256;
  const body = await readBody(request, path === "results" ? resultLimit : 512);
  const db = env.DB;
  if (path === "invite") return invite(db, body, now);
  if (path === "pull") {
    fields(body, []);
    return response(200, {items: await pull(db, now)});
  }
  if (path === "revoke") {
    fields(body, ["sid"]);
    requireSid(body.sid);
    await db.prepare("DELETE FROM relay_invites WHERE sid=?").bind(body.sid).run();
  } else {
    await complete(db, body, now);
  }
  return response(200, {ok: true});
}

async function clientRoute(path, request, db, now, origin) {
  limitBrowser(request, path === "open", now);
  const token = bearer(request);
  if (path !== "open" && !isBase64(token, 32)) fail(401, "session_expired");
  const requestLimit = Math.ceil((REQUEST_BYTES + 16) * 4 / 3) + 256;
  const body = await readBody(request, path === "requests" ? requestLimit : 512);
  if (path === "open") {
    await openInvite(db, body, now);
    return response(200, {ok: true}, origin);
  }
  fields(body, path === "requests" ? ["sid", "rid", "box"] : ["sid", "rid"]);
  requireIds(body);
  const session = await sessionAccess(db, body.sid, token, now);
  if (path === "requests") {
    return response(await enqueue(db, body, session, now), {ok: true}, origin);
  }
  const entry = await db.prepare("SELECT result_box FROM relay_messages WHERE sid=? AND rid=? AND expires>?")
    .bind(body.sid, body.rid, now).first();
  if (!entry) fail(404, "request_missing");
  if (!entry.result_box) return response(202, {pending: true}, origin);
  return response(200, {box: JSON.parse(entry.result_box)}, origin);
}

export default {
  async fetch(request, env) {
    let origin = null;
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:") fail(400, "https_required");
      if (url.pathname === "/" && request.method === "GET") return response(200, {service: "Genie Desk", version: 1});
      const match = /^\/v1\/(host\/)?([a-z]+)$/.exec(url.pathname);
      if (url.search || !match || !(match[1] ? HOST_PATHS : CLIENT_PATHS).has(match[2])) fail(404, "not_found");
      if (match[1]) {
        if (request.headers.has("Origin")) fail(403, "origin_denied");
      } else {
        const supplied = request.headers.get("Origin");
        if (!supplied || !supplied.startsWith("https://") || supplied !== env.PAGES_ORIGIN) fail(403, "origin_denied");
        origin = supplied;
        if (request.method === "OPTIONS") {
          if (request.headers.get("Access-Control-Request-Method") !== "POST") fail(405, "method_denied");
          return response(204, null, origin);
        }
      }
      if (request.method !== "POST") fail(405, "method_denied");
      const now = Math.floor(Date.now() / 1000);
      if (match[1]) return await hostRoute(match[2], request, env, now);
      return await clientRoute(match[2], request, env.DB, now, origin);
    } catch (error) {
      if (error instanceof Problem) return response(error.status, {error: error.code}, origin);
      return response(503, {error: "relay_unavailable"}, origin);
    }
  },
  async scheduled(_event, env) {
    await sweep(env.DB, Math.floor(Date.now() / 1000));
  },
};
