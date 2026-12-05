// v038.test.mjs — `node v038.test.mjs`
// v0.2.38: (1) canvas optimistic concurrency, parity with block/buzz-app#4365 / block/buzz#9945 (expected-revision
// precondition + post-write read-back); (2) buzz_doctor's roster verdict (#1397 follow-up, #1685 contract: a failed
// membership read is never an empty roster; an empty roster while reads + auth work is never "healthy").
// Pure units first, then the REAL shim over stdio against in-process mock relays. Fully offline.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { getPublicKey, finalizeEvent } from "nostr-tools/pure";
import { canvasWriteTags, isCanvasConflict, canvasWriteSurvived, classifyCanvasReadBack } from "./parity34.mjs";
import { classifyRosterRead, rosterLine } from "./roster.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "buzz-mcp.mjs");
let pass = 0, fail = 0;
const ok = (c, m) => (c ? (pass++, console.log("  ✅ " + m)) : (fail++, console.log("  ❌ " + m)));
const hex = (b) => Uint8Array.from(Buffer.from(b, "hex"));
const now = () => Math.floor(Date.now() / 1000);
const sign = (sk, kind, tags, content, created_at = now() - 60) => finalizeEvent({ kind, tags, content, created_at }, hex(sk));
const SK_ME = "a1".repeat(32), PK_ME = getPublicKey(hex(SK_ME));
const SK_O = "b2".repeat(32);
const G = "11111111-1111-4111-8111-111111111111";
const has = (s, re) => re.test(s || "");

// ───────────── units: canvas ─────────────
console.log("\ncase 1: canvas helpers (pure)");
{
  ok(JSON.stringify(canvasWriteTags(G, null)) === JSON.stringify([["h", G], ["expected-revision", "none"]]), "first write → expected-revision none");
  ok(JSON.stringify(canvasWriteTags(G, "ab".repeat(32))) === JSON.stringify([["h", G], ["expected-revision", "ab".repeat(32)]]), "replace → expected-revision = head read");
  ok(isCanvasConflict(new Error("/events -> HTTP 409: conflict: canvas changed since it was loaded")) && isCanvasConflict(new Error("/events -> HTTP 409: conflict: canvas revision does not exist")), "409 conflict: canvas … → conflict");
  ok(!isCanvasConflict(new Error("/events -> HTTP 409: conflict: workflow update was superseded")) && !isCanvasConflict(new Error("/events -> HTTP 500: conflict: canvas")) && !isCanvasConflict(null), "other 409s / 500 / null → not a canvas conflict");
  const t = now() - 1000;
  const a = sign(SK_O, 40100, [["h", G]], "A", t);
  const b = sign(SK_ME, 40100, [["h", G], ["expected-revision", a.id]], "B (ours)", t + 1);
  const c = sign(SK_O, 40100, [["h", G], ["expected-revision", b.id]], "C builds on ours", t + 2);
  const x = sign(SK_O, 40100, [["h", G]], "X unconditional", t + 2);
  const y = sign(SK_O, 40100, [["h", G], ["expected-revision", a.id]], "Y raced from A", t + 3);
  ok(canvasWriteSurvived(b.id, [a, b], G), "ours is the head → survived");
  ok(canvasWriteSurvived(b.id, [a, b, c], G), "a later write built on ours (expected-revision chain) → survived");
  ok(!canvasWriteSurvived(b.id, [a, b, x], G) && !canvasWriteSurvived(b.id, [a, b, y], G), "an unconditional / sibling write is the head → not survived");
  ok(classifyCanvasReadBack(b.id, a.id, [a, b], G) === "live" && classifyCanvasReadBack(b.id, a.id, [a, b, c], G) === "live", "read-back: live");
  ok(classifyCanvasReadBack(b.id, a.id, [a, b, y], G) === "superseded", "read-back: ours in history, another head → superseded");
  ok(classifyCanvasReadBack(b.id, a.id, [a, y], G) === "superseded", "read-back: ours absent, head moved → superseded");
  ok(classifyCanvasReadBack(b.id, a.id, [a], G) === "unverified" && classifyCanvasReadBack(b.id, null, [], G) === "unverified", "read-back: ours not visible yet, head unchanged → unverified (read lag, not a conflict)");
  const loop1 = { ...sign(SK_O, 40100, [["h", G], ["expected-revision", "cd".repeat(32)]], "L", t + 9) };
  ok(!canvasWriteSurvived(b.id, [loop1], G), "dangling / cyclic chains terminate → not survived");
}

// ───────────── units: roster ─────────────
console.log("\ncase 2: roster classifier (pure, #1685 contract)");
{
  const mem = (d) => ({ kind: 39002, tags: [["d", d], ["p", PK_ME]] });
  ok(classifyRosterRead({ status: 200, text: JSON.stringify([mem("a"), mem("b"), mem("a")]) }).count === 2, "200 + memberships → ok, distinct channel count");
  ok(classifyRosterRead({ status: 200, text: "[]" }).state === "empty", "200 + [] → empty (a real empty roster)");
  ok(classifyRosterRead({ status: 200, text: JSON.stringify([{ kind: 39000, tags: [["d", "a"]] }]) }).state === "empty", "200 + no 39002 events → empty");
  const r500 = classifyRosterRead({ status: 500, text: '{"error":"internal server error"}' });
  ok(r500.state === "failed" && /HTTP 500/.test(r500.detail) && /not an empty roster/.test(r500.detail), "HTTP 500 on /query → FAILED read, not empty");
  ok(classifyRosterRead({ status: 503, text: "" }).state === "failed" && classifyRosterRead({ status: 404, text: "[]" }).state === "failed", "any non-2xx → failed");
  ok(classifyRosterRead({ status: 200, text: JSON.stringify([["CLOSED", "sub1", "error: membership lookup failed"]]) }).state === "failed", "CLOSED \"error: …\" framing → failed");
  ok(classifyRosterRead({ status: 200, text: JSON.stringify(["error: membership lookup failed"]) }).state === "failed", "\"error: …\" string → failed");
  ok(classifyRosterRead({ status: 200, text: '{"error":"internal server error"}' }).state === "failed", "200 with an error object → failed");
  ok(classifyRosterRead({ status: 200, text: "<html>" }).state === "failed", "unparseable body → failed");
  ok(classifyRosterRead({ error: new Error("roster probe timeout") }).state === "failed" && classifyRosterRead({}).state === "failed", "thrown / missing status → failed");
  ok(/ROSTER EMPTY/.test(rosterLine({ state: "empty" })) && /FAILED/.test(rosterLine(r500)) && /roster OK/.test(rosterLine({ state: "ok", count: 3 })) && rosterLine(null, "skip") === "skip", "roster line renders each state");
}

// ───────────── integration harness ─────────────
// A relay mock: GET → NIP-11-ish; /events stores (or a hook decides); /query matches a tiny filter subset.
function match(f, e) {
  if (f.kinds && !f.kinds.includes(e.kind)) return false;
  if (f.authors && !f.authors.includes(e.pubkey)) return false;
  for (const k of Object.keys(f)) if (k.startsWith("#")) { const n = k.slice(1); if (!(e.tags || []).some((t) => t[0] === n && f[k].includes(t[1]))) return false; }
  return true;
}
async function relay(seed, { onEvent = null, onQuery = null } = {}) {
  const store = [...seed], published = [];
  const srv = createServer((rq, rs) => {
    let body = ""; rq.on("data", (c) => (body += c));
    rq.on("end", () => {
      const reply = (obj, code = 200) => { rs.writeHead(code, { "Content-Type": "application/json" }); rs.end(typeof obj === "string" ? obj : JSON.stringify(obj)); };
      if (rq.method === "GET") return reply({ name: "mock", version: "0", software_sha: "v038" });
      if (rq.url === "/events") {
        let ev = null; try { ev = JSON.parse(body); } catch {}
        if (ev && onEvent) { const r = onEvent(ev, store); if (r) return reply(r.body, r.code); }
        if (ev) { published.push(ev); store.push(ev); }
        return reply({ message: "response:{}" });
      }
      if (rq.url === "/query") {
        let filters = []; try { filters = JSON.parse(body); } catch {}
        if (onQuery) { const r = onQuery(filters); if (r) return reply(r.body, r.code); }
        const out = [];
        for (const f of filters) for (const h of store.filter((e) => match(f, e)).sort((a, b) => b.created_at - a.created_at).slice(0, f.limit || 500)) if (!out.includes(h)) out.push(h);
        return reply(out);
      }
      reply({});
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { port: srv.address().port, published, store, close: () => srv.close() };
}
async function session(port, calls, { perCallMs = 6000 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "v038-home-"));
  const p = spawn("node", [SHIM], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), BUZZ_AUTH_TAG: "", BUZZ_NAME: "v038-test", BUZZ_WIRE_SIGN: "",
      BUZZ_PRIVATE_KEY: SK_ME, BUZZ_RELAY_HTTP: `http://127.0.0.1:${port}`, BUZZ_RELAY_URL: `ws://127.0.0.1:${port}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", () => {});
  const send = (o) => { try { p.stdin.write(JSON.stringify(o) + "\n"); } catch {} };
  const replyOf = (id) => out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j && j.id === id);
  const waitFor = async (id, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const r = replyOf(id); if (r) return r; await new Promise((r) => setTimeout(r, 50)); } return null; };
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "v038-test", version: "1" } } });
  await waitFor(1, 10000);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const res = []; let id = 10;
  for (const c of calls) {
    id++;
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: c.name, arguments: c.args || {} } });
    const r = await waitFor(id, c.ms || perCallMs);
    const result = r && (r.result ?? r.error);
    res.push({ text: result ? ((result.content || []).map((x) => x.text).join("\n") || result.message || JSON.stringify(result)) : null, isError: !!(result && (result.isError || r.error)) });
  }
  p.kill(); rmSync(home, { recursive: true, force: true });
  return res;
}
const t0 = now() - 3 * 86400;
const meta = sign(SK_O, 39000, [["d", G], ["name", "general"]], "", t0);
const memb = sign(SK_O, 39002, [["d", G], ["p", PK_ME], ["p", getPublicKey(hex(SK_O))]], "", t0);
const base = [meta, memb];

// ───────────── integration: canvas ─────────────
console.log("\ncase 3: buzz_canvas_write — a concurrent write lands right after ours → error naming the new head, not a hollow success");
{
  const c1 = sign(SK_O, 40100, [["h", G]], "# v1", now() - 100);
  let rival = null;
  const r = await relay([...base, c1], { onEvent: (ev, store) => {
    if (ev.kind !== 40100) return null;
    store.push(ev);  // ours is accepted…
    rival = sign(SK_O, 40100, [["h", G]], "# rival (unconditional, old client)", ev.created_at + 1); // …and an old client's write lands after it
    store.push(rival);
    return { body: { message: "response:{}" }, code: 200 };
  } });
  const res = await session(r.port, [{ name: "buzz_canvas_write", args: { channel: "general", content: "# v2 (ours)", expected_head: c1.id } }]);
  r.close();
  ok(res[0].isError && has(res[0].text, /concurrent write replaced it/) && rival && res[0].text.includes(rival.id), "superseded write → isError, names the new head");
  ok(has(res[0].text, /buzz_canvas_read/) && has(res[0].text, /history/), "…tells the agent to re-read and merge; its text is in history");
}
console.log("\ncase 4: buzz_canvas_write — relay with canvas CAS refuses a stale write (409) → clear refusal, nothing applied");
{
  const c1 = sign(SK_O, 40100, [["h", G]], "# v1", now() - 100);
  const c2 = sign(SK_O, 40100, [["h", G], ["expected-revision", c1.id]], "# v2 by someone else", now() - 50);
  let tagSeen = null, hidden = true;
  const r = await relay([...base, c1], { onEvent: (ev, store) => {
    if (ev.kind !== 40100) return null;
    tagSeen = (ev.tags.find((t) => t[0] === "expected-revision") || [])[1];
    if (hidden) { store.push(c2); hidden = false; }  // c2 won at the relay between our check and our submit
    return { body: { error: "conflict: canvas changed since it was loaded" }, code: 409 };
  } });
  const res = await session(r.port, [{ name: "buzz_canvas_write", args: { channel: "general", content: "# v2 (ours)", expected_head: c1.id } }]);
  r.close();
  ok(tagSeen === c1.id, "the submitted write carried expected-revision = the head we read");
  ok(res[0].isError && has(res[0].text, /refused by the relay/) && has(res[0].text, /another write changed the canvas first/) && has(res[0].text, /Nothing of yours was applied/), "409 conflict → refusal with the re-read hint");
}
console.log("\ncase 5: buzz_canvas_write — 409 for a retry of a write that DID land (lost response) → reported as written");
{
  const c1 = sign(SK_O, 40100, [["h", G]], "# v1", now() - 100);
  const r = await relay([...base, c1], { onEvent: (ev, store) => {
    if (ev.kind !== 40100) return null;
    store.push(ev); // stored on the first try, but the client only sees the retry's conflict
    return { body: { error: "conflict: canvas changed since it was loaded" }, code: 409 };
  } });
  const res = await session(r.port, [{ name: "buzz_canvas_write", args: { channel: "general", content: "# v2 (ours)", expected_head: c1.id } }]);
  r.close();
  ok(!res[0].isError && has(res[0].text, /wrote the canvas/) && has(res[0].text, /read back/), "reconciled: our write is the head → success, not a false conflict");
}

// ───────────── integration: buzz_doctor roster ─────────────
const doctor = (port) => session(port, [{ name: "buzz_doctor", args: { timeout_s: 3 }, ms: 12000 }]);
const is39002 = (filters) => filters.some((f) => (f.kinds || []).includes(39002) && (f["#p"] || []).length);
console.log("\ncase 6: buzz_doctor — reads + auth OK, roster empty → ROSTER EMPTY, never healthy");
{
  const r = await relay([meta]); // no membership for me
  const [d] = await doctor(r.port); r.close();
  ok(has(d.text, /diagnosis: ROSTER EMPTY \(reads\+auth OK\)/) && !has(d.text, /diagnosis: healthy/), "empty roster → ROSTER EMPTY verdict");
  ok(has(d.text, /roster: 0 channel memberships/) && has(d.text, /#buzz-help/), "roster line + report hint");
}
console.log("\ncase 7: buzz_doctor — roster read answers HTTP 500 → ROSTER READ FAILED, not empty, not healthy");
{
  const r = await relay(base, { onQuery: (f) => (is39002(f) ? { body: { error: "internal server error" }, code: 500 } : null) });
  const [d] = await doctor(r.port); r.close();
  ok(has(d.text, /diagnosis: roster read failed/) && !has(d.text, /ROSTER EMPTY|diagnosis: healthy/), "500 on the membership read → failed read verdict");
  ok(has(d.text, /HTTP 500/) && has(d.text, /NOT known to be empty|not an empty roster/), "says the list could not be read, not that it is empty");
}
console.log("\ncase 8: buzz_doctor — roster read closed with \"error:\" → ROSTER READ FAILED");
{
  const r = await relay(base, { onQuery: (f) => (is39002(f) ? { body: [["CLOSED", "r", "error: membership lookup failed"]], code: 200 } : null) });
  const [d] = await doctor(r.port); r.close();
  ok(has(d.text, /diagnosis: roster read failed/) && has(d.text, /membership lookup failed/), "CLOSED error framing → failed read verdict");
}
console.log("\ncase 9: buzz_doctor — the authed probe itself gets HTTP 500 → RELAY READS FAILING, not 'grant OK'");
{
  const r = await relay(base, { onQuery: () => ({ body: { error: "internal server error" }, code: 500 }) });
  const [d] = await doctor(r.port); r.close();
  ok(has(d.text, /diagnosis: relay reads failing/) && has(d.text, /relay read failed/) && !has(d.text, /grant OK/), "5xx authed probe → relay reads failing");
  ok(has(d.text, /roster: not probed/), "roster not probed when reads already fail");
}
console.log("\ncase 10: buzz_doctor — roster present → healthy, roster OK");
{
  const r = await relay(base);
  const [d] = await doctor(r.port); r.close();
  ok(has(d.text, /diagnosis: healthy/) && has(d.text, /roster: 1 channel membership\(s\) visible → roster OK/), "membership visible → healthy + roster OK");
}

console.log(`\n${fail ? "FAIL" : "ALL PASS"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
