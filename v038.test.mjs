// v038.test.mjs — `node v038.test.mjs`
// v0.2.38: canvas optimistic concurrency, parity with block/buzz-app#4365 / block/buzz#9945 (expected-revision
// precondition + post-write read-back).
// Pure units first, then the REAL shim over stdio against in-process mock relays. Fully offline.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { getPublicKey, finalizeEvent } from "nostr-tools/pure";
import { canvasWriteTags, isCanvasConflict, canvasWriteSurvived, classifyCanvasReadBack } from "./parity34.mjs";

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

console.log(`\n${fail ? "FAIL" : "ALL PASS"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
