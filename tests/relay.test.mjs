import assert from "node:assert/strict";
import {createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, verify} from "node:crypto";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import worker from "../relay/worker/index.js";

const schema = readFileSync(new URL("../relay/drizzle/0000_relay.sql", import.meta.url), "utf8");
const origin = "https://pages.example.test";
const now = () => Math.floor(Date.now() / 1000);
const rnd = size => randomBytes(size).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");

function derive(seed, label) {
  return createHash("sha256").update("genie-desk/v1/" + label + "\0").update(seed).digest();
}

function seal(key, sid, rid, direction, data, iv = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("genie-desk/v1/" + sid + "/" + rid + "/" + direction));
  const ct = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]);
  return {iv: iv.toString("base64url"), ct: ct.toString("base64url")};
}

function unseal(key, sid, rid, direction, box) {
  const data = Buffer.from(box.ct, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64url"));
  cipher.setAAD(Buffer.from("genie-desk/v1/" + sid + "/" + rid + "/" + direction));
  cipher.setAuthTag(data.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString());
}

// D1's prepared-statement interface backed by real in-memory SQLite, including atomic batches and FK cascades.
class LocalD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec("PRAGMA foreign_keys=ON");
    this.sqlite.exec(schema);
    this.writes = 0;
  }
  prepare(sql) {
    const statement = this.sqlite.prepare(sql);
    const bound = (...values) => ({
      bind: bound,
      first: async () => statement.get(...values) || null,
      all: async () => {
        if (/^\s*UPDATE/i.test(sql)) this.writes++;
        return {results: statement.all(...values)};
      },
      run: async () => {
        this.writes++;
        return {meta: {changes: Number(statement.run(...values).changes)}};
      },
    });
    return bound();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const result = [];
      for (const statement of statements) result.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

function fixture(t) {
  const db = new LocalD1();
  t.after(() => db.sqlite.close());
  const token = rnd(32);
  const env = {DB: db, HOST_TOKEN: token, PAGES_ORIGIN: origin};
  const seed = randomBytes(32);
  const sid = rnd(16);
  const client = rnd(32);
  const proof = derive(seed, "login").toString("base64url");
  const key = derive(seed, "aes");
  async function send(path, value, headers = {}, method = "POST") {
    const req = new Request("https://relay.example.test" + path, {
      method, headers: {"Content-Type": "application/json", ...headers},
      body: method === "POST" ? JSON.stringify(value) : undefined,
    });
    const reply = await worker.fetch(req, env);
    const data = reply.status !== 204 ? await reply.json() : null;
    return {status: reply.status, headers: reply.headers, data};
  }
  const host = (path, value = {}) => send("/v1/host/" + path, value, {Authorization: "Bearer " + token});
  const browser = (path, value, secret = client) => send("/v1/" + path, value, {Origin: origin, Authorization: "Bearer " + secret});
  const invite = (more = {}) => host("invite", {sid, proof_hash: digest(proof), ...more});
  const open = (tab = client) => send("/v1/open", {sid, proof, client: tab}, {Origin: origin});
  const request = (rid, box) => browser("requests", {sid, rid, box});
  return {env, db, sid, seed, key, token, client, proof, send, host, browser, invite, open, request};
}

test("the AES vector also verified by Python's hashlib and macOS CommonCrypto", () => {
  const seed = Buffer.from(Array.from({length: 32}, (_, i) => i));
  const sid = "ICEiIyQlJicoKSorLC0uLw", rid = "MDEyMzQ1Njc4OTo7PD0-Pw";
  const proof = derive(seed, "login").toString("base64url");
  assert.equal(proof, "NipdjKW8QUAjnlyeWYYHSUM8Y6iSo8QN57ej87sshJQ");
  assert.equal(digest(proof), "5df6a7c431c075b9ec817b17ff2b7a9cc66306143575abb955166afc62ccb578");
  const key = derive(seed, "aes");
  assert.equal(key.toString("hex"), "37ffffeb18518b99a17734cc9616bc87798eebb95297bd24e9a3865e9f9288eb");
  const box = seal(key, sid, rid, "request", {operation: "snapshot", payload: {}}, Buffer.from("QEFCQ0RFRkdISUpL", "base64url"));
  assert.equal(box.ct, "oON4vCiOgiScGUR1mwGh9NOVkDGLV37kPYpMInDFz5_N5GbejLtP-ePjDiz-FPJpx06HbZ0");
  assert.throws(() => unseal(key, sid, rid, "result", box));
  assert.throws(() => unseal(key, sid, rnd(16), "request", box));
});

test("strict origin, method, HTTPS, JSON and host authorization", async t => {
  const f = fixture(t);
  assert.equal((await f.send("/", null, {}, "GET")).status, 200);
  assert.equal((await f.send("/v1/host/pull", {})).status, 401);
  assert.equal((await f.send("/v1/host/pull", {}, {Authorization: "Bearer " + f.token, Origin: origin})).status, 403);
  const denied = await f.send("/v1/open", {}, {Origin: "https://outside.example.test"});
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal((await f.send("/v1/open", {})).status, 403);
  const preflight = await f.send("/v1/requests", {}, {Origin: origin, "Access-Control-Request-Method": "POST"}, "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal((await f.send("/v1/open", {}, {Origin: origin, "Content-Type": "text/plain"})).status, 415);
  assert.equal((await f.send("/v1/open", {}, {Origin: origin}, "GET")).status, 405);
  assert.equal((await f.send("/v1/open?g=example", {}, {Origin: origin})).status, 404);
  assert.equal((await worker.fetch(new Request("http://relay.example.test/"), f.env)).status, 400);
  assert.equal(f.db.writes, 0);
});

test("invitation is single-client, retryable, and distinguishes bad proofs from expiry", async t => {
  const f = fixture(t);
  assert.equal((await f.invite({expires_in: 1})).status, 400);
  assert.equal((await f.invite()).status, 201);
  assert.equal((await f.invite()).status, 200);
  assert.equal((await f.invite({proof_hash: "0".repeat(64)})).status, 409);
  const wrong = await f.send("/v1/open", {sid: f.sid, proof: rnd(32), client: rnd(32)}, {Origin: origin});
  assert.equal(wrong.data.error, "invite_invalid");
  const clients = [rnd(32), rnd(32)];
  const claims = await Promise.all(clients.map(client => f.open(client)));
  assert.deepEqual(claims.map(x => x.status).sort(), [200, 409]);
  const winner = clients[claims.findIndex(reply => reply.status === 200)];
  f.db.sqlite.prepare("UPDATE relay_invites SET invite_expires=0 WHERE sid=?").run(f.sid);
  assert.equal((await f.open(winner)).status, 200);
  assert.equal((await f.open()).data.error, "invite_used");
  assert.equal((await f.browser("results", {sid: f.sid, rid: rnd(16)})).data.error, "session_expired");
  f.db.sqlite.prepare("UPDATE relay_invites SET expires=0 WHERE sid=?").run(f.sid);
  assert.equal((await f.open(winner)).data.error, "invite_expired");
  assert.equal((await f.browser("results", {sid: f.sid, rid: rnd(16)}, winner)).data.error, "session_expired");
});

test("opaque queue preserves retry identity, leases, first result, revoke and idle reads", async t => {
  const f = fixture(t);
  await f.invite(); await f.open();
  const before = f.db.writes;
  assert.deepEqual((await f.host("pull")).data, {items: []});
  assert.equal(f.db.writes, before);
  const rid = rnd(16);
  const box = seal(f.key, f.sid, rid, "request", {operation: "snapshot", payload: {}});
  assert.equal((await f.request(rid, box)).status, 201);
  assert.equal((await f.request(rid, box)).status, 200);
  const different = seal(f.key, f.sid, rid, "request", {operation: "snapshot", payload: {}});
  assert.equal((await f.request(rid, different)).data.error, "request_conflict");
  assert.equal((await f.browser("results", {sid: f.sid, rid})).status, 202);
  const pulls = await Promise.all([f.host("pull"), f.host("pull")]);
  assert.deepEqual(pulls.flatMap(reply => reply.data.items), [{sid: f.sid, rid, box}]);
  const after = f.db.writes;
  assert.deepEqual((await f.host("pull")).data, {items: []});
  assert.equal(f.db.writes, after);
  f.db.sqlite.prepare("UPDATE relay_messages SET lease_until=0 WHERE rid=?").run(rid);
  assert.deepEqual((await f.host("pull")).data.items, [{sid: f.sid, rid, box}]);
  const answer = seal(f.key, f.sid, rid, "result", {ok: true, result: {demo: 1}});
  assert.equal((await f.host("results", {sid: f.sid, rid, box: answer})).status, 200);
  assert.equal((await f.host("results", {sid: f.sid, rid, box: different})).status, 200);
  assert.deepEqual((await f.browser("results", {sid: f.sid, rid})).data, {box: answer});
  assert.equal((await f.host("revoke", {sid: f.sid})).status, 200);
  assert.equal((await f.host("revoke", {sid: f.sid})).status, 200);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) AS n FROM relay_messages").get().n, 0);
  assert.equal((await f.browser("results", {sid: f.sid, rid})).data.error, "session_expired");
  assert.equal((await f.request(rid, box)).status, 401);
});

test("body size and encoding bounds apply before storage, TTL purges inaccessible data", async t => {
  const f = fixture(t);
  await f.invite(); await f.open();
  const rid = rnd(16), iv = rnd(12);
  assert.equal((await f.request(rid, {iv, ct: "A=".repeat(16)})).status, 400);
  assert.equal((await f.request(rid, {iv, ct: rnd(17), extra: "field"})).status, 400);
  assert.equal((await f.request(rid, {iv, ct: "A".repeat(48000)})).status, 413);
  const tick = {iv, ct: rnd(32 * 1024 + 16)};
  assert.equal((await f.request(rid, tick)).status, 201);
  const max = {iv, ct: rnd(768 * 1024 + 16)};
  assert.equal((await f.host("results", {sid: f.sid, rid, box: max})).status, 200);
  assert.deepEqual((await f.browser("results", {sid: f.sid, rid})).data.box, max);
  f.db.sqlite.prepare("UPDATE relay_messages SET expires=? WHERE rid=?").run(now() - 1, rid);
  assert.equal((await f.browser("results", {sid: f.sid, rid})).data.error, "request_missing");
  await worker.scheduled(null, f.env);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) AS n FROM relay_messages").get().n, 0);
});

function windowMock(t, hash) {
  const restored = [];
  function replace(key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, writable: true, value});
    restored.push(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const location = {hash, pathname: "/desk/", search: ""};
  replace("location", location);
  replace("history", {state: null, replaceState(_state, _unused, path) {
    assert.equal(path, "/desk/");
    location.hash = "";
  }});
  t.after(() => restored.reverse().forEach(fn => fn()));
  return replace;
}

function verifyDevice(payload, sid) {
  const point = Buffer.from(payload.device_key, "base64url");
  const signature = Buffer.from(payload.device_signature, "base64url");
  assert.equal(point.length, 65); assert.equal(point[0], 4); assert.equal(signature.length, 64);
  const publicKey = createPublicKey({format: "jwk", key: {
    kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
  }});
  const auth = {key: publicKey, dsaEncoding: "ieee-p1363"};
  const challenge = "genie-desk/v1/device\0" + sid + "\0" + payload.code;
  assert.equal(verify("sha256", Buffer.from(challenge), auth, signature), true);
  assert.equal(verify("sha256", Buffer.from(challenge + "0"), auth, signature), false);
}

test("browser removes invite, waits for signed Telegram approval, resumes a lost mutation and logs out", async t => {
  const f = fixture(t);
  assert.equal((await f.invite()).status, 201);
  const replace = windowMock(t, "#g=" + f.sid + "." + f.seed.toString("base64url"));
  replace("navigator", {userAgent: "Telegram iPhone Safari/1", maxTouchPoints: 5});
  const frames = [], commands = [], saveIds = [];
  const displays = [];
  const onPairing = display => displays.push(display);
  let pairing, onPairSeen, allowPair = false, loseSaveReceipt = false, invalidResult = false;
  const seen = new Promise(resolve => { onPairSeen = resolve; });
  async function complete(rid, data, direction = "result") {
    const result = await f.host("results", {sid: f.sid, rid, box: seal(f.key, f.sid, rid, direction, data)});
    assert.equal(result.status, 200);
  }
  replace("fetch", async (url, options) => {
    assert.equal(options.credentials, "omit"); assert.equal(options.redirect, "error");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(new URL(url).protocol, "https:");
    const path = new URL(url).pathname;
    frames.push(options.body);
    const body = JSON.parse(options.body);
    if (path === "/v1/results" && allowPair && pairing?.rid === body.rid) {
      await complete(pairing.rid, {ok: true, result: {paired: true, expires_at: Date.now() + 3600000}});
      allowPair = false;
    }
    const request = new Request(url, {...options, headers: {...options.headers, Origin: origin}});
    const reply = await worker.fetch(request, f.env);
    if (path === "/v1/requests" && reply.ok) {
      const {data} = await f.host("pull");
      for (const item of data.items) {
        const command = unseal(f.key, item.sid, item.rid, "request", item.box);
        commands.push(command);
        if (command.operation === "recognize") {
          assert.equal(displays.length, 0);
          verifyDevice(command.payload, item.sid);
          await complete(item.rid, {ok: true, result: {confirmation_required: true}});
        } else if (command.operation === "pair") {
          pairing = {rid: item.rid, ...command.payload};
          assert.deepEqual(command.payload, commands.find(command => command.operation === "recognize").payload);
          onPairSeen();
        } else if (command.operation === "advance") {
          await complete(item.rid, {ok: false, error: {code: "conflict", message: "Demo revision changed"}});
        } else {
          await complete(item.rid, {ok: true, result: {example: "synthetic value"}}, invalidResult ? "request" : "result");
        }
      }
      const command = unseal(f.key, body.sid, body.rid, "request", body.box);
      if (command.operation === "save") {
        saveIds.push(body.rid);
        if (loseSaveReceipt) throw new TypeError("Synthetic connection reset");
      }
    }
    return reply;
  });
  const transport = await import("../docs/transport.js?browser=" + rnd(8));
  assert.equal(globalThis.location.hash, "");
  const connecting = transport.connect({onPairing});
  assert.equal(transport.connect({onPairing}), connecting);
  await seen;
  assert.equal(transport.connect({onPairing}), connecting);
  assert.equal(displays.length, 1);
  const [display] = displays;
  assert.match(display.code, /^[0-9]{6}$/);
  assert.equal(display.code, pairing.code);
  assert.equal(display.device, "Telegram · iPhone");
  assert.ok(display.expiresAt > Date.now());
  await assert.rejects(transport.request("snapshot"), {code: "not_connected"});
  allowPair = true;
  assert.equal(await connecting, true);
  assert.deepEqual(await transport.request("snapshot"), {example: "synthetic value"});
  loseSaveReceipt = true;
  const edit = {title: "Synthetic confidential title"};
  await assert.rejects(transport.request("save", edit), {code: "uncertain"});
  loseSaveReceipt = false;
  assert.deepEqual(await transport.request("save", edit), {example: "synthetic value"});
  assert.equal(new Set(saveIds).size, 1);
  assert.equal(commands.filter(c => c.operation === "save").length, 1);
  await assert.rejects(transport.request("advance", {}), {code: "conflict", message: "Demo revision changed"});
  invalidResult = true;
  await assert.rejects(transport.request("snapshot"), {code: "result_invalid"});
  invalidResult = false;
  const logout = transport.disconnect();
  await assert.rejects(transport.request("snapshot"), {code: "not_connected"});
  assert.equal(await logout, true);
  assert.equal(commands.at(-1).operation, "logout");
  const plaintextWire = frames.join("\n");
  for (const secret of ["Synthetic confidential title", "Telegram", "device_signature", "recognize", "snapshot", f.seed.toString("base64url")]) {
    assert.equal(plaintextWire.includes(secret), false);
  }
  assert.equal(await transport.connect(), false);
});

// Match the storage operations the page uses. Each reload gets a structured clone of the nonextractable key.
function deviceStore() {
  let identity;
  return {open() {
    const opened = {};
    queueMicrotask(() => {
      opened.result = {close() {}, transaction() {
        const tx = {objectStore: () => ({
          get() {
            const read = {};
            queueMicrotask(() => {
              read.result = structuredClone(identity);
              read.onsuccess();
              tx.oncomplete();
            });
            return read;
          },
          put(record) { identity = structuredClone(record); },
        })};
        return tx;
      }};
      opened.onsuccess();
    });
    return opened;
  }};
}

test("fresh private links recognize a remembered signing key across page loads without showing a code", async t => {
  const first = fixture(t), next = fixture(t), changedBrowser = fixture(t), invalid = fixture(t);
  const links = new Map([first, next, changedBrowser, invalid].map(link => [link.sid, link]));
  for (const link of links.values()) await link.invite();
  const replace = windowMock(t, "");
  replace("indexedDB", deviceStore());
  const prompts = [], commands = [];
  const expiresAt = Date.now() + 120000;
  let trustedKey;
  replace("fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    const link = links.get(body.sid);
    const reply = await worker.fetch(new Request(url, {...options, headers: {...options.headers, Origin: origin}}), link.env);
    if (new URL(url).pathname !== "/v1/requests" || !reply.ok) return reply;
    const {data} = await link.host("pull");
    for (const {sid, rid, box} of data.items) {
      const {operation, payload} = unseal(link.key, sid, rid, "request", box);
      commands.push([link, operation]);
      let result = {ok: true, result: {logged_out: true}};
      if (operation === "recognize" || operation === "pair") {
        verifyDevice(payload, sid);
        if (link === invalid) {
          result = {ok: false, error: {code: "validation", message: "Invalid proof"}};
        } else if (operation === "pair" && link === first) {
          trustedKey = payload.device_key;
          result = {ok: true, result: {paired: true, expires_at: expiresAt}};
        } else if (operation === "pair") {
          result = {ok: false, error: {code: "pair_rejected", message: "Denied"}};
        } else if (trustedKey === payload.device_key) {
          result = {ok: true, result: {paired: true, expires_at: expiresAt}};
        } else if (link === first) {
          // The previous Mac version answers this way until it receives the legacy pair request.
          result = {ok: false, error: {code: "pair_required", message: "Confirm in Telegram"}};
        } else {
          result = {ok: true, result: {confirmation_required: true}};
        }
      }
      await link.host("results", {sid, rid, box: seal(link.key, sid, rid, "result", result)});
    }
    return reply;
  });
  async function load(link) {
    globalThis.location.hash = "#g=" + link.sid + "." + link.seed.toString("base64url");
    const transport = await import("../docs/transport.js?fresh=" + link.sid);
    return transport;
  }
  const connect = (page, link) => page.connect({onPairing: () => prompts.push(link)});
  const firstPage = await load(first);
  assert.equal(await connect(firstPage, first), true);
  await firstPage.disconnect();
  const nextPage = await load(next);
  assert.equal(await connect(nextPage, next), true);
  assert.equal(nextPage.sessionExpiresAt(), expiresAt);
  await nextPage.disconnect();
  replace("indexedDB", deviceStore());
  const otherPage = await load(changedBrowser);
  await assert.rejects(connect(otherPage, changedBrowser), {code: "pair_rejected"});
  const invalidPage = await load(invalid);
  await assert.rejects(connect(invalidPage, invalid), {code: "validation"});
  assert.deepEqual(prompts, [first, changedBrowser]);
  assert.deepEqual(commands.filter(([link]) => link === next).map(([, op]) => op), ["recognize", "logout"]);
});

test("public landing makes zero relay calls; malformed invites are erased", async t => {
  const replace = windowMock(t, "");
  replace("fetch", () => assert.fail("Public landing should be offline"));
  const plain = await import("../docs/transport.js?public=" + rnd(8));
  assert.equal(await plain.connect(), false);
  globalThis.location.hash = "#g=malformed";
  await assert.rejects(plain.connect(), {code: "invite_invalid"});
  assert.equal(globalThis.location.hash, "");
});
