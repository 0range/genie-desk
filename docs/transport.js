import {RELAY} from "./config.js";

const utf8 = new TextEncoder();
const REQUEST_LIMIT = 32 * 1024;
const RESULT_LIMIT = 768 * 1024;
const PAIR_WAIT = 4 * 60 * 1000;
const REQUEST_WAIT = 45 * 1000;
const WRITE_WAIT = 90 * 1000;
const PUBLIC_OPERATIONS = new Set(["snapshot", "save", "advance", "wish_decision"]);
const TRANSIENT = new Set(["offline", "relay_unavailable", "too_many_requests"]);

function fault(code, message = code) {
  return Object.assign(new Error(message), {code});
}

function takeInvite() {
  const location = globalThis.location;
  if (!location || !/^#g(?:=|$)/.test(location.hash)) return null;
  const fragment = location.hash;
  const clean = location.pathname + location.search;
  try {
    globalThis.history.replaceState(globalThis.history.state, "", clean);
  } catch {
    location.replace(clean + "#");
  }
  return fragment;
}

// Module evaluation removes the invite before the first asynchronous operation.
// The tab keeps the client token and non-extractable AES key in memory for this document only.
let fragment = takeInvite();
let staged = null;
let active = null;
let opening = null;
let generation = 0;
const observers = new Set();

function toBase64(bytes) {
  let binary = "";
  for (let pos = 0; pos < bytes.length; pos += 16384) {
    binary += String.fromCharCode(...bytes.subarray(pos, pos + 16384));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(value, min, max, code) {
  if (typeof value !== "string" || value.length > Math.ceil(max * 4 / 3) ||
      value.length < Math.ceil(min * 4 / 3) || /[^A-Za-z0-9_-]/.test(value)) throw fault(code);
  let binary;
  try {
    binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw fault(code);
  }
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (bytes.length < min || bytes.length > max || toBase64(bytes) !== value) throw fault(code);
  return bytes;
}

function randomBytes(size) {
  return crypto.getRandomValues(new Uint8Array(size));
}

async function derive(label, seed) {
  const prefix = utf8.encode("genie-desk/v1/" + label + "\0");
  const input = new Uint8Array(prefix.length + seed.length);
  input.set(prefix);
  input.set(seed, prefix.length);
  try {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  } finally {
    input.fill(0);
  }
}

async function readInvite(value) {
  const match = /^#g=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) throw fault("invite_invalid");
  if (!globalThis.crypto?.subtle) throw fault("crypto_unavailable");
  const sid = match[1];
  fromBase64(sid, 16, 16, "invite_invalid");
  const seed = fromBase64(match[2], 32, 32, "invite_invalid");
  const [login, rawKey] = await Promise.all([derive("login", seed), derive("aes", seed)]);
  seed.fill(0);
  try {
    const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt", "decrypt"]);
    return {
      sid, key, proof: toBase64(login), client: toBase64(randomBytes(32)), opened: false,
      pair: null, controller: new AbortController(), mutations: new Map(),
    };
  } finally {
    login.fill(0);
    rawKey.fill(0);
  }
}

function relayUrl(path) {
  let url;
  try { url = new URL(RELAY); } catch { throw fault("relay_unavailable"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw fault("relay_unavailable");
  }
  return url.href.replace(/\/+$/, "") + path;
}

async function readJson(reply) {
  const limit = Math.ceil((RESULT_LIMIT + 16) * 4 / 3) + 1024;
  if (Number(reply.headers.get("Content-Length")) > limit) throw fault("result_invalid");
  const reader = reply.body?.getReader();
  if (!reader) throw fault("result_invalid");
  const chunks = [];
  let length = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw fault("result_invalid");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes));
  } catch {
    throw fault("result_invalid");
  }
}

function safeCode(value) {
  return typeof value === "string" && /^[a-z0-9_.-]{1,64}$/i.test(value);
}

async function post(path, body, {token, signal, timeout = 8500, keepalive = false} = {}) {
  const url = relayUrl(path);
  if (signal?.aborted) throw fault("not_connected");
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timer = setTimeout(cancel, Math.max(1, timeout));
  signal?.addEventListener("abort", cancel, {once: true});
  try {
    const headers = {"Content-Type": "application/json"};
    if (token) headers.Authorization = "Bearer " + token;
    const reply = await fetch(url, {
      method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
      referrerPolicy: "no-referrer", body: JSON.stringify(body), headers, signal: abort.signal, keepalive,
    });
    const value = await readJson(reply);
    if (!reply.ok) {
      throw fault(safeCode(value?.error) ? value.error : "relay_unavailable");
    }
    return value;
  } catch (error) {
    if (signal?.aborted) throw fault("not_connected");
    if (error instanceof Error && safeCode(error.code)) throw error;
    throw fault("offline");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

function pause(ms, signal) {
  if (signal.aborted) return Promise.reject(fault("not_connected"));
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(fault("not_connected"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, {once: true});
  });
}

function gcm(sid, rid, direction, iv) {
  return {name: "AES-GCM", iv, tagLength: 128, additionalData: utf8.encode("genie-desk/v1/" + sid + "/" + rid + "/" + direction)};
}

function message(operation, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw fault("bad_payload");
  let value;
  try { value = JSON.stringify({operation, payload}); } catch { throw fault("bad_payload"); }
  const bytes = utf8.encode(value);
  if (bytes.length > REQUEST_LIMIT) throw fault("too_large");
  return {value, bytes};
}

function newTicket(session, bytes) {
  const rid = toBase64(randomBytes(16));
  const iv = randomBytes(12);
  const encrypted = crypto.subtle.encrypt(gcm(session.sid, rid, "request", iv), session.key, bytes)
    .then(ct => ({iv: toBase64(iv), ct: toBase64(new Uint8Array(ct))}));
  return {rid, encrypted, attempted: false, accepted: false, created: Date.now(), running: null};
}

async function unpack(session, rid, box) {
  if (!box || typeof box !== "object") throw fault("result_invalid");
  const iv = fromBase64(box.iv, 12, 12, "result_invalid");
  const ct = fromBase64(box.ct, 17, RESULT_LIMIT + 16, "result_invalid");
  let value;
  try {
    const plain = await crypto.subtle.decrypt(gcm(session.sid, rid, "result", iv), session.key, ct);
    value = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(plain));
  } catch {
    throw fault("result_invalid");
  }
  if (value?.ok === true && Object.hasOwn(value, "result")) return value.result;
  if (value?.ok === false && safeCode(value.error?.code)) {
    const message = typeof value.error.message === "string" ? value.error.message.slice(0, 2000) : value.error.code;
    throw Object.assign(fault(value.error.code, message), {confirmed: true});
  }
  throw fault("result_invalid");
}

async function deliver(session, ticket, deadline, timeoutCode) {
  const box = await ticket.encrypted;
  const body = {sid: session.sid, rid: ticket.rid};
  const signal = session.controller.signal;
  let delay = 650;
  let failures = 0;
  const options = () => ({token: session.client, signal, timeout: Math.min(8500, deadline - Date.now())});
  while (Date.now() < deadline) {
    try {
      if (!ticket.accepted) {
        ticket.attempted = true;
        const receipt = await post("/v1/requests", {...body, box}, options());
        if (receipt?.ok !== true) throw fault("result_invalid");
        ticket.accepted = true;
      }
      const reply = await post("/v1/results", body, options());
      if (reply?.box) return await unpack(session, ticket.rid, reply.box);
      if (reply?.pending !== true) throw fault("result_invalid");
      failures = 0;
    } catch (error) {
      if (error.confirmed || !TRANSIENT.has(error.code) || ++failures >= 2) throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await pause(Math.min(delay, remaining), signal);
    delay = Math.min(2400, Math.ceil(delay * 1.45));
  }
  throw fault(timeoutCode);
}

function deviceName() {
  const ua = globalThis.navigator?.userAgent || "";
  let os = "устройство";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) os = "iPad";
  else if (/iPhone/.test(ua)) os = "iPhone";
  else if (/iPod/.test(ua)) os = "iOS";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Macintosh|Mac OS X/.test(ua)) os = "Mac";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";
  let browser = "Браузер";
  if (/Telegram/i.test(ua)) browser = "Telegram";
  else if (/Edg(?:e|A|iOS)?\//.test(ua)) browser = "Edge";
  else if (/OPR\/|OPiOS\//.test(ua)) browser = "Opera";
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = "Firefox";
  else if (/Chrome\/|CriOS\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua)) browser = "Safari";
  return browser + " · " + os;
}

function pairingCode() {
  const random = new Uint32Array(1);
  const limit = Math.floor(2 ** 32 / 1000000) * 1000000;
  do { crypto.getRandomValues(random); } while (random[0] >= limit);
  return String(random[0] % 1000000).padStart(6, "0");
}

let identityPromise;

function validIdentity(record) {
  const key = record?.privateKey;
  return key?.type === "private" && key.extractable === false && key.algorithm?.name === "ECDSA" &&
    key.algorithm.namedCurve === "P-256" && key.usages.includes("sign") &&
    typeof record.publicPoint === "string" && /^B[A-Za-z0-9_-]{86}$/.test(record.publicPoint);
}

function rememberIdentity(candidate) {
  // A read/write transaction makes two tabs choose the same identity on their first visit.
  // This store contains only the signing identity. It cannot decrypt an invite or authorize D1 requests.
  return new Promise(resolve => {
    let db, transaction, finished = false;
    const done = value => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      db?.close();
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { transaction?.abort(); } catch {}
      done(candidate);
    }, 2000);
    try {
      const opened = globalThis.indexedDB.open("genie-desk-device", 1);
      opened.onupgradeneeded = () => {
        if (!opened.result.objectStoreNames.contains("identity")) opened.result.createObjectStore("identity");
      };
      opened.onerror = opened.onblocked = () => done(candidate);
      opened.onsuccess = () => {
        db = opened.result;
        if (finished) { db.close(); return; }
        try {
          transaction = db.transaction("identity", "readwrite");
          const store = transaction.objectStore("identity");
          const read = store.get("current");
          let selected = candidate;
          read.onsuccess = () => {
            if (validIdentity(read.result)) selected = read.result;
            else {
              try { store.put(candidate, "current"); } catch { transaction.abort(); }
            }
          };
          transaction.oncomplete = () => done(selected);
          transaction.onerror = transaction.onabort = () => done(candidate);
        } catch { done(candidate); }
      };
    } catch { done(candidate); }
  });
}

async function createIdentity() {
  const pair = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
  const publicPoint = toBase64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const record = {privateKey: pair.privateKey, publicPoint};
  return rememberIdentity(record);
}

async function signedPair(sid, device, code) {
  identityPromise ||= createIdentity().catch(error => { identityPromise = null; throw error; });
  const identity = await identityPromise;
  const challenge = utf8.encode("genie-desk/v1/device\0" + sid + "\0" + code);
  const signature = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, identity.privateKey, challenge);
  if (signature.byteLength !== 64) throw fault("crypto_unavailable");
  return {device, code, device_key: identity.publicPoint, device_signature: toBase64(new Uint8Array(signature))};
}

function showPairing(observer, pair) {
  if (pair.notified.has(observer)) return;
  pair.notified.add(observer);
  const {code, device} = pair.payload;
  try { observer({code, device, expiresAt: pair.expiresAt}); } catch {}
}

async function establish(epoch) {
  if (!staged) {
    const value = fragment;
    fragment = null;
    const session = await readInvite(value);
    if (epoch !== generation) throw fault("not_connected");
    staged = session;
  }
  const session = staged;
  try {
    if (!session.opened) {
      const response = await post("/v1/open", {sid: session.sid, proof: session.proof, client: session.client},
        {signal: session.controller.signal});
      if (response?.ok !== true) throw fault("result_invalid");
      session.opened = true;
      session.proof = null;
    }
    if (!session.pair) {
      const payload = await signedPair(session.sid, deviceName(), pairingCode());
      if (epoch !== generation) throw fault("not_connected");
      session.pair = {payload, expiresAt: Date.now() + PAIR_WAIT, notified: new WeakSet(),
        recognition: newTicket(session, message("recognize", payload).bytes), confirmation: null};
    }
    const pair = session.pair;
    let result;
    if (!pair.confirmation) {
      try {
        result = await deliver(session, pair.recognition, pair.expiresAt, "pair_timeout");
      } catch (error) {
        // A Mac running the previous protocol requires every new link to use Telegram.
        if (!error.confirmed || error.code !== "pair_required") throw error;
        result = {confirmation_required: true};
      }
      if (epoch !== generation) throw fault("not_connected");
      if (result?.confirmation_required === true) {
        pair.expiresAt = Date.now() + PAIR_WAIT;
        pair.confirmation = newTicket(session, message("pair", pair.payload).bytes);
        for (const observer of observers) showPairing(observer, pair);
      }
    }
    if (pair.confirmation) {
      result = await deliver(session, pair.confirmation, pair.expiresAt, "pair_timeout");
    }
    if (result?.paired !== true) throw fault("pair_rejected");
    if (!Number.isSafeInteger(result.expires_at)) throw fault("result_invalid");
    if (result.expires_at <= Date.now()) throw fault("session_expired");
    session.expiresAt = Math.min(result.expires_at, Date.now() + 4 * 3600000);
    if (Date.now() > pair.expiresAt) throw fault("pair_timeout");
    if (epoch !== generation) throw fault("not_connected");
    // Prepare the small encrypted exit message while the tab is open. A later click can
    // dispatch a keepalive fetch immediately, even when the browser is closing the tab.
    const logoutTicket = newTicket(session, message("logout", {}).bytes);
    session.logout = {rid: logoutTicket.rid, box: await logoutTicket.encrypted};
    if (epoch !== generation) throw fault("not_connected");
    session.pair = null;
    active = session;
    staged = null;
    return true;
  } catch (error) {
    if (epoch === generation && !TRANSIENT.has(error.code)) {
      session.controller.abort();
      staged = null;
    }
    throw error;
  }
}

export function connect({onPairing} = {}) {
  const fresh = takeInvite();
  if (fresh !== null) {
    void disconnect();
    fragment = fresh;
  }
  if (active) return Promise.resolve(true);
  if (!opening && !staged && fragment === null) return Promise.resolve(false);
  if (typeof onPairing === "function") {
    observers.add(onPairing);
    if (staged?.pair?.confirmation) showPairing(onPairing, staged.pair);
  }
  if (!opening) {
    const epoch = generation;
    opening = establish(epoch).finally(() => {
      if (epoch === generation) {
        opening = null;
        observers.clear();
      }
    });
  }
  return opening;
}

export function sessionExpiresAt() {
  return active?.expiresAt || 0;
}

export async function request(operation, payload = {}) {
  if (!PUBLIC_OPERATIONS.has(operation)) throw fault("bad_operation");
  const session = active;
  if (!session) throw fault("not_connected");
  const {value, bytes} = message(operation, payload);
  if (operation === "snapshot") {
    return deliver(session, newTicket(session, bytes), Date.now() + REQUEST_WAIT, "mac_offline");
  }
  let ticket = session.mutations.get(value);
  if (!ticket) {
    if (session.mutations.size >= 12) throw fault("uncertain");
    ticket = newTicket(session, bytes);
    session.mutations.set(value, ticket);
  }
  // A lost HTTP response must never cause a second intent under a fresh request ID.
  if (Date.now() - ticket.created >= 590000) throw fault("uncertain");
  if (!ticket.running) {
    ticket.running = deliver(session, ticket, Date.now() + WRITE_WAIT, "mac_offline")
      .then(result => {
        session.mutations.delete(value);
        return result;
      })
      .catch(error => {
        if (error.confirmed || !ticket.attempted) session.mutations.delete(value);
        if (!error.confirmed && ticket.attempted &&
            (TRANSIENT.has(error.code) || ["mac_offline", "request_missing", "request_expired", "result_invalid"].includes(error.code))) {
          throw fault("uncertain");
        }
        throw error;
      })
      .finally(() => { ticket.running = null; });
  }
  return ticket.running;
}

async function sendLogout(session) {
  try {
    let exit = session.logout;
    if (!exit) {
      const ticket = newTicket(session, message("logout", {}).bytes);
      exit = {rid: ticket.rid, box: await ticket.encrypted};
    }
    const answer = await post("/v1/requests", {sid: session.sid, ...exit},
      {token: session.client, timeout: 3500, keepalive: true});
    return answer?.ok === true;
  } catch {
    return false;
  }
}

export function disconnect() {
  const session = active || staged;
  generation++;
  session?.controller.abort();
  session?.mutations.clear();
  observers.clear();
  active = staged = opening = fragment = null;
  return session?.opened ? sendLogout(session) : Promise.resolve(false);
}
