// ekamscope.test.mjs — ekam-scope-reissue: Ekam #535 refuses agent tokens whose frozen scope carries a
// self-granted sign / resolve scope (400 invalid_scope "the blueprint no longer grants the frozen scope").
// buzz-mcp maps that (and invalid_grant carrying one of Ekam's scope-grant phrases) to ONE fixed message,
// stops at once (no invalid_grant attempt spent) and never logs the token, scope names or the description.
// Everything else — success, plain invalid_grant, 401 re-mint, 403 — is unchanged (harmless pre-#535).
// Fully offline: mock fetch; HOME is a throwaway dir set BEFORE signer.mjs is imported.
import { mkdtempSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPublicKey, finalizeEvent } from "nostr-tools/pure";

const HOME = mkdtempSync(join(tmpdir(), "buzz-ekamscope-test-"));
process.env.HOME = HOME; process.env.USERPROFILE = HOME;
const S = await import("./signer.mjs");
const { makeWireTokenProvider, wireRefreshSet, wireRefreshGet, wireDeadGet, WIRE_REFRESH_DIR, resolveSigner, makeHostedWireSigner, wireSign,
  EKAM_SCOPE_REISSUE_MESSAGE, EKAM_SCOPE_DISALLOWED, isEkamScopeDisallowed, WIRE_FINAL_REFUSAL_RE } = S;

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log("  ✅ " + m); } else { failed++; console.log("  ❌ " + m); } };
const MSG = "Your Ekam agent token uses scopes that are no longer allowed. Reissue your token (re-run agent onboarding) to continue.";
const f = (id, ext) => join(WIRE_REFRESH_DIR, id + ext);
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
const ENV = (id, extra = {}) => ({ BUZZ_EKAM_BASE: "https://ekam.test", BUZZ_EKAM_CLIENT_ID: "cid", BUZZ_WIRE_ID: id, ...extra });
const capture = () => { const lines = []; const log = (m) => lines.push(String(m)); log.lines = lines; return log; };
const fastSleep = { sleep: async () => {} };
// Ekam #535 strings (ola-silicon/ekam#535, src/server.ts):
const E535_REFRESH = { error: "invalid_scope", error_description: "the blueprint no longer grants the frozen scope" }; // service-refresh rotation
const E535_ISSUE_ECHO = { error: "invalid_scope", error_description: "the blueprint does not grant: wire-keys:sign wire-keys:resolve" }; // issuance, echoes scopes
const SECRET_RT = "rt-SECRET-refresh-7f3a";
const SECRET_ACC = "acc-SECRET-access-91bc";
const leaks = (s) => [SECRET_RT, SECRET_ACC, "wire-keys:", "wire:sign", "does not grant", "frozen scope"].filter((x) => String(s).includes(x));
mkdirSync(WIRE_REFRESH_DIR, { recursive: true, mode: 0o700 });

console.log("ekamscope.test.mjs — Ekam #535 disallowed-scope → reissue message\n");

console.log("matcher");
ok(EKAM_SCOPE_REISSUE_MESSAGE === MSG, "message text is exactly the agreed wording");
ok(EKAM_SCOPE_DISALLOWED === "ekam_scope_disallowed", "fixed log code ekam_scope_disallowed");
ok(isEkamScopeDisallowed("invalid_scope", "") && isEkamScopeDisallowed("invalid_scope", E535_REFRESH.error_description), "invalid_scope (any description) → disallowed");
ok(isEkamScopeDisallowed("invalid_grant", "the blueprint no longer grants the frozen scope") && isEkamScopeDisallowed("invalid_grant", "The blueprint does not grant: x"), "invalid_grant + Ekam scope phrase → disallowed");
for (const d of ["refresh token is invalid", "refresh token is expired or revoked", "refresh_token_replay", "agent blueprint/owner no longer exists", "client_id names an agent outside the subject's tenant", "", undefined])
  ok(!isEkamScopeDisallowed("invalid_grant", d), `plain invalid_grant "${d}" → NOT disallowed`);
ok(!isEkamScopeDisallowed("invalid_client", "the blueprint no longer grants the frozen scope") && !isEkamScopeDisallowed("unauthorized", "x") && !isEkamScopeDisallowed("insufficient_scope", "x") && !isEkamScopeDisallowed(null, "the blueprint does not grant: x"), "other codes (invalid_client / unauthorized / insufficient_scope / none) → NOT disallowed");
ok(!WIRE_FINAL_REFUSAL_RE.test(E535_REFRESH.error_description), "a–e final-refusal matcher itself unchanged (does not claim #535 text)");

console.log("\ninvalid_scope at refresh (Ekam #535 rotation) → final at once, no retry budget spent");
{
  wireRefreshSet("sc1", SECRET_RT);
  let calls = 0; const log = capture();
  const p = makeWireTokenProvider(ENV("sc1"), async () => { calls++; return json(400, E535_REFRESH); }, { log, invalidGrantAttempts: 3, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 1, `attempts=3 → exactly 1 /oauth/token call (got ${calls})`);
  ok(err && err.message === MSG && err.code === "EKAM_SCOPE_DISALLOWED" && err.reissueRequired === true && err.signInRequired === true, "error message is exactly the reissue message");
  ok(!existsSync(f("sc1", ".tok")) && wireDeadGet("sc1") && wireDeadGet("sc1").reason === EKAM_SCOPE_DISALLOWED, "stored refresh cleared; tombstone reason ekam_scope_disallowed");
  ok(!existsSync(f("sc1", ".state")), "no invalid_grant attempt / backoff state written");
  ok(p.needsSignIn(), "provider reports sign-in needed");
  let err2 = null; try { await p.get(); } catch (e) { err2 = e; }
  ok(calls === 1 && err2 && err2.message === MSG, "second get(): no Ekam call, same message");
  const p2 = makeWireTokenProvider(ENV("sc1"), async () => { calls++; return json(200, { access_token: "x" }); }, { log, ...fastSleep });
  let err3 = null; try { await p2.get(); } catch (e) { err3 = e; }
  ok(calls === 1 && err3 && err3.message === MSG, "restarted process: tombstone → same message, no Ekam call");
  wireRefreshSet("sc1", "rt-fresh-after-reissue");
  const p3 = makeWireTokenProvider(ENV("sc1"), async () => { calls++; return json(200, { access_token: "acc-new", expires_in: 900 }); }, { log, ...fastSleep });
  ok(await p3.get() === "acc-new" && calls === 2, "after a fresh sign-in lands on disk, it resumes normally");
  p.stopKeepAlive(); p2.stopKeepAlive(); p3.stopKeepAlive();
  ok(log.lines.some((l) => l.includes("ekam_scope_disallowed")), "log line carries the fixed code");
  ok(leaks(log.lines.join("\n") + err.message + err.stack).length === 0, `no token / scope / description in logs or error (leaks: ${leaks(log.lines.join("\n") + err.message + err.stack).join(",") || "none"})`);
}
{
  // a sibling process holding the same refresh sees the tombstone and stops without calling Ekam
  wireRefreshSet("sc1b", SECRET_RT);
  let calls = 0;
  const fetchFn = async () => { calls++; return json(400, E535_REFRESH); };
  const a = makeWireTokenProvider(ENV("sc1b"), fetchFn, { log: () => {}, ...fastSleep });
  const b = makeWireTokenProvider(ENV("sc1b"), fetchFn, { log: () => {}, ...fastSleep });
  let ea = null, eb = null;
  try { await a.get(); } catch (e) { ea = e; }
  try { await b.get(); } catch (e) { eb = e; }
  ok(calls === 1 && ea && ea.message === MSG && eb && eb.message === MSG, `sibling with the same refresh: 1 Ekam call total, both get the reissue message (calls ${calls})`);
  a.stopKeepAlive(); b.stopKeepAlive();
}
{
  // env-seed only (no .tok): same final behaviour, seed blocked on restart
  let calls = 0; const log = capture();
  const p = makeWireTokenProvider(ENV("sc1c", { BUZZ_WIRE_REFRESH: SECRET_RT }), async () => { calls++; return json(400, E535_REFRESH); }, { log, invalidGrantAttempts: 3, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  const p2 = makeWireTokenProvider(ENV("sc1c", { BUZZ_WIRE_REFRESH: SECRET_RT }), async () => { calls++; return json(200, { access_token: "x" }); }, { log, ...fastSleep });
  let err2 = null; try { await p2.get(); } catch (e) { err2 = e; }
  ok(calls === 1 && err && err.message === MSG && err2 && err2.message === MSG, "env-seed refresh: 1 call; restart with the same seed → message, no call");
  p.stopKeepAlive(); p2.stopKeepAlive();
}
{
  // description that echoes scope names (Ekam's issuance wording) → still nothing echoed
  wireRefreshSet("sc2", SECRET_RT);
  const log = capture();
  const p = makeWireTokenProvider(ENV("sc2"), async () => json(400, E535_ISSUE_ECHO), { log, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  const all = log.lines.join("\n") + "\n" + err.message + "\n" + err.stack + "\n" + readFileSync(f("sc2", ".dead"), "utf8");
  ok(err && err.message === MSG, "scope-echoing invalid_scope → reissue message");
  ok(leaks(all).length === 0, `scope names / description never in logs, error or tombstone (leaks: ${leaks(all).join(",") || "none"})`);
  p.stopKeepAlive();
}

console.log("\ninvalid_grant with Ekam's scope hint at refresh → reissue message, no retry");
{
  wireRefreshSet("sc3", SECRET_RT);
  let calls = 0; const log = capture();
  const p = makeWireTokenProvider(ENV("sc3"), async () => { calls++; return json(400, { error: "invalid_grant", error_description: "the blueprint no longer grants the frozen scope" }); }, { log, invalidGrantAttempts: 3, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 1 && err && err.message === MSG && wireDeadGet("sc3").reason === EKAM_SCOPE_DISALLOWED, `attempts=3 → 1 call, reissue message, tombstone (got ${calls})`);
  ok(leaks(log.lines.join("\n") + err.message).length === 0, "no token / scope / description in logs");
  p.stopKeepAlive();
}

console.log("\nplain invalid_grant unchanged (default 1 attempt, opt-in up to 3)");
{
  wireRefreshSet("sc4", SECRET_RT);
  let calls = 0;
  const p = makeWireTokenProvider(ENV("sc4"), async () => { calls++; return json(400, { error: "invalid_grant", error_description: "refresh token is invalid" }); }, { log: () => {}, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 1 && err && err.code === "WIRE_SIGNIN_REQUIRED" && err.message !== MSG && /sign in again/i.test(err.message) && wireDeadGet("sc4").reason === "invalid_grant", "default: 1 call, generic sign-in error, tombstone reason invalid_grant");
  p.stopKeepAlive();
}
{
  wireRefreshSet("sc5", SECRET_RT);
  let calls = 0, t = 1_800_000_000_000;
  const clock = () => t;
  const p = makeWireTokenProvider(ENV("sc5"), async () => { calls++; return json(400, { error: "invalid_grant", error_description: "refresh token is invalid" }); }, { log: () => {}, invalidGrantAttempts: 3, now: clock, sleep: async (ms) => { t += ms; } });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 3 && err && err.code === "WIRE_SIGNIN_REQUIRED" && err.message !== MSG, `attempts=3: still 3 calls then sign-in (got ${calls})`);
  p.stopKeepAlive();
}
{
  wireRefreshSet("sc6", SECRET_RT);
  let calls = 0;
  const p = makeWireTokenProvider(ENV("sc6"), async () => { calls++; return json(400, { error: "invalid_grant", error_description: "refresh token is expired or revoked" }); }, { log: () => {}, invalidGrantAttempts: 3, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 1 && err && err.code === "WIRE_SIGNIN_REQUIRED" && err.message !== MSG, "(a–e item e) 'expired or revoked' still final with the generic sign-in error");
  p.stopKeepAlive();
}
{
  wireRefreshSet("sc7", SECRET_RT);
  let calls = 0;
  const p = makeWireTokenProvider(ENV("sc7"), async () => { calls++; return json(403, { error: "access_denied", error_description: "nope" }); }, { log: () => {}, ...fastSleep });
  let err = null; try { await p.get(); } catch (e) { err = e; }
  ok(calls === 1 && err && err.code === "WIRE_REFRESH_BACKOFF" && existsSync(f("sc7", ".tok")), "other 4xx still backs off and keeps the refresh (unchanged)");
  p.stopKeepAlive();
}
{
  wireRefreshSet("sc8", SECRET_RT);
  const p = makeWireTokenProvider(ENV("sc8"), async () => json(200, { access_token: SECRET_ACC, refresh_token: "rt-rot", expires_in: 900 }), { log: () => {}, ...fastSleep });
  ok(await p.get() === SECRET_ACC && wireRefreshGet("sc8") === "rt-rot" && !wireDeadGet("sc8"), "success path unchanged (rotate + no tombstone)");
  p.stopKeepAlive();
}

console.log("\ninvalid_scope at token use (wire-sign)");
const USER_SK = Uint8Array.from(Buffer.from("0404040404040404040404040404040404040404040404040404040404040404", "hex"));
const USER_PK = getPublicKey(USER_SK);
const signed = (tmpl) => ({ event: finalizeEvent({ kind: tmpl.kind, created_at: 1, tags: tmpl.tags || [], content: tmpl.content ?? "" }, USER_SK), pubkey: USER_PK });
const T = { kind: 27235, tags: [["u", "https://relay/x"], ["method", "GET"], ["payload", ""]], content: "" };
{
  let r = null; try { await wireSign("https://ekam.test", SECRET_ACC, T, async () => json(400, E535_ISSUE_ECHO)); } catch (e) { r = e; }
  ok(r && r.message === MSG && r.code === "EKAM_SCOPE_DISALLOWED" && leaks(r.message + r.stack).length === 0, "wireSign: invalid_scope body → reissue message, nothing echoed");
  let r2 = null; try { await wireSign("https://ekam.test", SECRET_ACC, T, async () => json(401, { error: "unauthorized", error_description: "token revoked" })); } catch (e) { r2 = e; }
  ok(r2 && r2.message !== MSG && /HTTP 401/.test(r2.message), "wireSign: 401 unauthorized unchanged");
  let r3 = null; try { await wireSign("https://ekam.test", SECRET_ACC, T, async () => json(403, { error: "forbidden", error_description: "the token must carry the wire:sign scope" })); } catch (e) { r3 = e; }
  ok(r3 && r3.message !== MSG && /HTTP 403/.test(r3.message), "wireSign: 403 forbidden unchanged");
}
{
  // stdio wire signer with a stored refresh: access token refused at use → final, no re-mint, no further calls
  wireRefreshSet("sc9", SECRET_RT);
  const calls = { token: 0, sign: 0 }; const log = capture();
  const fetchFn = async (url) => {
    if (url.endsWith("/oauth/token")) { calls.token++; return json(200, { access_token: SECRET_ACC, expires_in: 900 }); }
    calls.sign++; return json(401, E535_ISSUE_ECHO);
  };
  const s = await resolveSigner({ env: { BUZZ_WIRE_SIGN: "1", BUZZ_USER_PUBKEY: USER_PK, ...ENV("sc9") }, fetch: fetchFn, wireTokenOpts: { log, startupKeepAlive: false } });
  let err = null; try { await s.sign(T); } catch (e) { err = e; }
  ok(err && err.message === MSG && calls.token === 1 && calls.sign === 1, `refused at use → reissue message, no forced re-mint (token ${calls.token}, sign ${calls.sign})`);
  ok(!existsSync(f("sc9", ".tok")) && wireDeadGet("sc9") && wireDeadGet("sc9").reason === EKAM_SCOPE_DISALLOWED, "stored refresh cleared, tombstone ekam_scope_disallowed");
  let err2 = null; try { await s.sign(T); } catch (e) { err2 = e; }
  ok(err2 && err2.message === MSG && calls.token === 1 && calls.sign === 1, "next sign: no Ekam call at all, same message");
  ok(leaks(log.lines.join("\n") + err.message).length === 0, "no token / scope / description in logs");
  s.wipe();
}
{
  // static token (BUZZ_EKAM_HUMAN_TOKEN) refused at use → final too, not re-sent
  let signCalls = 0;
  const s = await resolveSigner({ env: { BUZZ_WIRE_SIGN: "1", BUZZ_USER_PUBKEY: USER_PK, BUZZ_EKAM_HUMAN_TOKEN: SECRET_ACC, ...ENV("sc10") }, fetch: async () => { signCalls++; return json(400, E535_REFRESH); }, wireTokenOpts: { log: () => {}, startupKeepAlive: false } });
  let e1 = null, e2 = null; try { await s.sign(T); } catch (e) { e1 = e; } try { await s.sign(T); } catch (e) { e2 = e; }
  ok(e1 && e1.message === MSG && e2 && e2.message === MSG && signCalls === 1, `static token: reissue message, not re-sent (calls ${signCalls})`);
  s.wipe();
}
{
  // harmless: 401 at use still triggers exactly one forced re-mint, then succeeds
  wireRefreshSet("sc11", SECRET_RT);
  const calls = { token: 0, sign: 0 };
  const fetchFn = async (url, init) => {
    if (url.endsWith("/oauth/token")) { calls.token++; return json(200, { access_token: `acc-${calls.token}`, expires_in: 900 }); }
    calls.sign++;
    if (init.headers.Authorization === "Bearer acc-1") return json(401, { error: "unauthorized", error_description: "token revoked" });
    return json(200, signed(JSON.parse(init.body).event));
  };
  const s = await resolveSigner({ env: { BUZZ_WIRE_SIGN: "1", BUZZ_USER_PUBKEY: USER_PK, ...ENV("sc11") }, fetch: fetchFn, wireTokenOpts: { log: () => {}, startupKeepAlive: false } });
  const ev = await s.sign(T);
  ok(ev && ev.pubkey === USER_PK && calls.token === 2 && calls.sign === 2 && !wireDeadGet("sc11"), "401 at use: one re-mint + retry, unchanged");
  s.wipe();
}
{
  // hosted signer: invalid_scope passes through as the reissue message, no forced re-exchange
  let gets = 0, signs = 0;
  const h = makeHostedWireSigner({ pubkey: USER_PK, base: "https://ekam.test", getToken: async () => { gets++; return SECRET_ACC; }, fetch: async () => { signs++; return json(401, E535_ISSUE_ECHO); } });
  let err = null; try { await h.sign(T); } catch (e) { err = e; }
  ok(err && err.message === MSG && gets === 1 && signs === 1, `hosted: reissue message, no re-exchange (gets ${gets}, signs ${signs})`);
  let gets2 = 0;
  const h2 = makeHostedWireSigner({ pubkey: USER_PK, base: "https://ekam.test", getToken: async () => { gets2++; return SECRET_ACC; }, fetch: async () => json(401, { error: "unauthorized", error_description: `token ${SECRET_ACC} revoked` }) });
  let e2 = null; try { await h2.sign(T); } catch (e) { e2 = e; }
  ok(e2 && e2.message !== MSG && gets2 === 2 && !e2.message.includes(SECRET_ACC), "hosted: plain 401 unchanged (one re-exchange, body not echoed)");
}

console.log(`\n${failed ? "FAIL" : "ALL PASS"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
