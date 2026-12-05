// signer.mjs — the shim's signing seam (#317 Path A / wire-sign client side).
//
// Splits "HOW an event gets signed" from the rest of the shim, so the shim runs in
// TWO identity modes with ZERO change at the call sites:
//   • local (default, unchanged): a key resolved by loadkey_v2 (env pin / Phase-2
//     wire-key / keystore) signs in-process with finalizeEvent. AGENT identity.
//   • wire  (Navendu 2026-09-04, "post as me"): the shim holds NO key. It carries a
//     REVOCABLE Ekam human token and calls POST /v1/me/wire-sign for every event —
//     Ekam signs with the user's OWN escrowed wire key and returns the signed event,
//     so the relay admits/sees the post AS the user. nsec never leaves escrow. (#317.)
//
// Every signable event in the shim goes through `signer.sign({kind, tags, content})`.
// created_at: LOCAL mode stamps it here; WIRE mode lets the SERVER stamp it
// (anti-backdating), so the template must NOT carry created_at in wire mode.

import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import * as nip19 from "nostr-tools/nip19";
import { resolveKey } from "./loadkey_v2.mjs";
import { shimUserAgent } from "./clientversion.mjs";
import { getConversationKey as nip44ConvKey, encrypt as nip44Encrypt, decrypt as nip44Decrypt } from "./nip44.mjs";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, openSync, writeSync, closeSync, fsyncSync, renameSync, unlinkSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
// Ola's registered PUBLIC OAuth client for "post as me" (PKCE, localhost redirect;
// no secret). Users kept getting "set BUZZ_EKAM_CLIENT_ID" at the one-time login
// because every install shares this one id — so it is the default; the env var
// still overrides it for another Ekam deployment.
export const DEFAULT_EKAM_CLIENT_ID = "clt_37501bdddf3c4e43a0ff";

const now = () => Math.floor(Date.now() / 1000);
export const ekamBase = (env) => (env.BUZZ_EKAM_BASE || "https://ekam.olakrutrim.com").replace(/\/+$/, "");
// The identity the wire refresh is persisted under — the one-time login helper and the
// runtime token provider MUST agree on this, or the shim won't find the login's refresh.
// DECOUPLED from BUZZ_NAME / BUZZ_IDENTITY_NAME on purpose: those are AGENT-mode identity
// vars, and when an agent-route shim is also present (or BUZZ_NAME is just left exported),
// the login runs in a plain shell → saves under "wire", but the MCP runtime inherits
// BUZZ_NAME=<agent> → looks for <agent>.pub → null → fails closed with "run the login"
// even though the login succeeded (releng finding, 2026-09-04). Wire mode keys ONLY off a
// dedicated BUZZ_WIRE_ID (default "wire"), so login and runtime agree regardless of BUZZ_NAME.
export const wirePersistId = (env) => ((env.BUZZ_WIRE_ID || "wire").trim() || "wire");
// Which env vars, if set, would have changed the id under the OLD rule — used by the login
// helper to warn the user that they must NOT rely on those for wire mode anymore.
export const wireBleedVars = (env) => ["BUZZ_IDENTITY_NAME", "BUZZ_NAME"].filter((k) => (env[k] || "").trim());

// ── wire-refresh persistence (0600), mirroring loadkey_v2's service-refresh side-file.
// The offline_access refresh is single-use/rotating; we persist the rotated one so the
// next session doesn't replay a spent token (which would revoke the family → lockout).
//
// refresh-singleflight (cross-PROCESS refresh lock, v0.2.37). Files per wire id, all 0600 in a 0700 dir:
//   <id>.tok   the current rotating refresh (unchanged format: the bare token)
//   <id>.acc   the current short-TTL access token + its expiry, bound to the refresh that minted it
//              (fingerprint only), so a SECOND shim process adopts it instead of refreshing again
//   <id>.lock  exclusive refresh lock (O_EXCL), {pid, host, t, n}; stale after a timeout / dead pid
//   <id>.state persistent backoff / invalid_grant attempt counter, bound to the refresh fingerprint
//   <id>.dead  tombstone written once invalid_grant … attempts are exhausted: every process
//              for this id stops calling /oauth/token until a fresh login replaces <id>.tok
// Writes are atomic (0600 temp file in the same dir + rename) so a reader never sees a torn token.
export const WIRE_REFRESH_DIR = join(homedir(), ".config", "buzz-cli", "wire-refresh");
const wireStem = (id) => join(WIRE_REFRESH_DIR, (id || "default").replace(/[^\w.-]/g, "_").slice(0, 80));
const wireRefreshFile = (id) => `${wireStem(id)}.tok`;
const wireAccessFile = (id) => `${wireStem(id)}.acc`;
const wireLockFile = (id) => `${wireStem(id)}.lock`;
const wireDeadFile = (id) => `${wireStem(id)}.dead`;
// Non-reversible fingerprint used to bind an access token / tombstone to a refresh. Never logged.
const tokFp = (t) => (t ? createHash("sha256").update(String(t)).digest("hex").slice(0, 32) : null);
const readTrim = (f) => { try { return existsSync(f) ? (readFileSync(f, "utf8").trim() || null) : null; } catch { return null; } };
const readJson = (f) => { const v = readTrim(f); if (!v) return null; try { return JSON.parse(v); } catch { return null; } };
const unlinkQuiet = (f) => { try { unlinkSync(f); return true; } catch { return false; } };
// Atomic 0600 write: O_EXCL temp file next to the target, fsync, rename over it.
export function atomicWrite0600(f, data) {
  mkdirSync(WIRE_REFRESH_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${f}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, data);
    try { fsyncSync(fd); } catch { /* best effort */ }
    closeSync(fd); fd = undefined;
    chmodSync(tmp, 0o600);
    renameSync(tmp, f);
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    unlinkQuiet(tmp);
    throw e;
  }
}
export function wireRefreshGet(id) { return readTrim(wireRefreshFile(id)); }
export function wireRefreshSet(id, tok) {
  try { atomicWrite0600(wireRefreshFile(id), String(tok)); unlinkQuiet(wireDeadFile(id)); return true; } catch { return false; }
}
// Remove the stored refresh (and its access token) ONLY if it is still the one Ekam refused — a
// concurrent fresh login that already replaced it must survive.
export function wireRefreshClear(id, refused) {
  const cur = wireRefreshGet(id);
  if (cur && refused && cur !== refused) return false;
  unlinkQuiet(wireRefreshFile(id)); unlinkQuiet(wireAccessFile(id));
  return true;
}
const wireAccessGet = (id) => { const j = readJson(wireAccessFile(id)); return j && typeof j.access_token === "string" && Number.isFinite(j.exp) && typeof j.rt === "string" ? j : null; };
const wireAccessSet = (id, access_token, exp, refresh) => { try { atomicWrite0600(wireAccessFile(id), JSON.stringify({ access_token, exp, rt: tokFp(refresh) })); return true; } catch { return false; } };
export const wireDeadGet = (id) => readJson(wireDeadFile(id));
const wireDeadSet = (id, info) => { try { atomicWrite0600(wireDeadFile(id), JSON.stringify(info)); return true; } catch { return false; } };

// ── cross-process refresh lock (O_EXCL lock file). Holds {pid, host, t, n}. A lock is STALE when its
// holder pid is gone (same host) or it is older than staleMs. The /oauth/token call made under the lock has
// its own timeout (< staleMs), so a live holder never looks stale.
//
// v0.2.37 (buzz_security must-fix 1 on #31): breaking a stale lock is SERIALIZED. Before, two breakers could
// both see the same stale lock; the first broke it and took a new lock, then the second's rename removed that
// NEW lock, so two holders POSTed the same refresh (a replay → Ekam revokes the whole family). Now a breaker
// must first take an O_EXCL "<lock>.break" file (its own short stale time, breakStaleMs), re-read the lock
// INSIDE it and only remove it if its nonce n is still the stale one it saw; anything else is left alone. As a
// second guard, fn gets { owns() } and lockedAttempt re-checks ownership (n matches) and that .tok still holds
// the refresh it is about to send, right before the POST (see lockedAttempt).
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === "EPERM"); } };
// Break the lock at `lf` only if it is still the stale lock the caller saw (nonce `staleN`, or — for an
// unreadable/empty lock — still unreadable and older than staleMs). Returns true iff this call removed it.
//
// v0.2.38 (buzz_security #32 follow-up a, "break-of-a-break"): a .break is no longer reclaimed by a short age
// alone. A breaker that stalls (SIGSTOP, laptop sleep, swap) between its nonce re-read and its unlink could
// otherwise have its .break reclaimed after 5 s, a second breaker could break the same lock, a third process
// could take the new lock and POST, and the stalled breaker would then unlink that live lock. Now a .break is
// reclaimed only when its holder is provably gone (same host, pid dead) or it is older than the LOCK's staleMs
// (60 s, above the 20 s POST timeout). And a breaker re-checks that its own .break is still its own right
// before the unlink, so a breaker whose .break was reclaimed while it stalled removes nothing.
// `breakStaleMs` is kept as an accepted option for callers but no longer shortens the reclaim.
export function breakStaleLock(lf, staleN, { staleMs = 60_000, breakStaleMs = 5_000, now = Date.now, onReread = null } = {}) {
  void breakStaleMs;
  const bf = `${lf}.break`;
  const mine = randomBytes(8).toString("hex");
  try {
    const fd = openSync(bf, "wx", 0o600);
    try { writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), t: now(), n: mine })); } finally { closeSync(fd); }
  } catch (e) {
    if (!e || e.code !== "EEXIST") throw e;
    // another breaker is mid-break; clear its .break only if that breaker is provably gone (same host, pid
    // dead) or its .break is older than the lock's own staleMs — never by a short age alone (follow-up a)
    try {
      const ob = readJson(bf);
      const gone = !!(ob && ob.host === hostname() && Number.isInteger(ob.pid) && ob.pid !== process.pid && !pidAlive(ob.pid));
      if (gone || now() - statSync(bf).mtimeMs > staleMs) {
        const grave = `${bf}.stale-${randomBytes(6).toString("hex")}`;
        renameSync(bf, grave); unlinkQuiet(grave);
      }
    } catch { /* vanished: the other breaker finished */ }
    return false; // caller loops and re-evaluates the lock from scratch
  }
  try {
    const cur = readJson(lf);
    let same;
    if (staleN == null) { // the lock we saw was unreadable: still unreadable AND still old by mtime
      try { same = !cur && now() - statSync(lf).mtimeMs > staleMs; } catch { same = false; }
    } else same = !!(cur && cur.n === staleN);
    if (!same) return false;
    if (onReread) onReread(); // tests only: simulate a stall / a racing breaker between the re-read and the unlink
    // follow-up a: still holding OUR .break? If it was reclaimed while we stalled, someone else may already
    // have broken this lock and a new holder may own <lock> now — remove nothing.
    const b2 = readJson(bf);
    if (!b2 || b2.n !== mine) return false;
    return unlinkQuiet(lf);
  } finally {
    const b = readJson(bf);
    if (b && b.n === mine) unlinkQuiet(bf);
  }
}
export async function withWireLock(id, fn, { timeoutMs = 45_000, staleMs = 60_000, breakStaleMs = 5_000, pollMs = 50, now = Date.now, onAcquire = null } = {}) {
  mkdirSync(WIRE_REFRESH_DIR, { recursive: true, mode: 0o700 });
  const lf = wireLockFile(id);
  const me = { pid: process.pid, host: hostname(), t: now(), n: randomBytes(8).toString("hex") };
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lf, "wx", 0o600);
      try { writeSync(fd, JSON.stringify({ ...me, t: now() })); } finally { closeSync(fd); }
      break;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
    }
    const held = readJson(lf);
    let stale = false;
    if (!held) { try { stale = now() - statSync(lf).mtimeMs > staleMs; } catch { continue; /* vanished → retry now */ } }
    else stale = (now() - Number(held.t || 0) > staleMs) || (held.host === hostname() && Number.isInteger(held.pid) && !pidAlive(held.pid));
    if (stale) {
      if (!breakStaleLock(lf, held ? held.n : null, { staleMs, breakStaleMs, now })) {
        // lost the break race (or the lock changed) — brief pause, then re-evaluate from scratch
        await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
      }
      if (now() >= deadline) { const err = new Error("wire:sign token refresh: another buzz-mcp process holds the refresh lock (timed out waiting) — try again shortly"); err.transient = true; throw err; }
      continue;
    }
    if (now() >= deadline) { const err = new Error("wire:sign token refresh: another buzz-mcp process holds the refresh lock (timed out waiting) — try again shortly"); err.transient = true; throw err; }
    await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
  }
  const owns = () => { const cur = readJson(lf); return !!(cur && cur.n === me.n); };
  if (onAcquire) onAcquire({ lockFile: lf, n: me.n }); // tests only: simulate a race right after acquiring
  try { return await fn({ owns }); }
  finally { if (owns()) unlinkQuiet(lf); }
}

// The user's pubkey captured at login (so wire mode needs no hand-set BUZZ_USER_PUBKEY).
// Written by the login helper next to the refresh; read as a fallback at resolve time.
const wirePubkeyFile = (id) => join(WIRE_REFRESH_DIR, `${(id || "default").replace(/[^\w.-]/g, "_").slice(0, 80)}.pub`);
export function wirePubkeyGet(id) {
  try { const f = wirePubkeyFile(id); const v = existsSync(f) ? readFileSync(f, "utf8").trim() : ""; return /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : null; } catch { return null; }
}
export function wirePubkeySet(id, hex) {
  try { mkdirSync(WIRE_REFRESH_DIR, { recursive: true, mode: 0o700 }); const f = wirePubkeyFile(id); writeFileSync(f, hex, { mode: 0o600 }); chmodSync(f, 0o600); return true; } catch { return false; }
}

// The user's display name captured at login (ekam #335: /v1/me/wire-key returns `name` =
// the Ekam profile displayName → email local-part). Persisted next to the refresh so wire
// mode shows the PERSON's name (not an auto <ctx>·<animal>). Preferred over a kind:0 read
// because it's the identity system's authoritative name.
const wireNameFile = (id) => join(WIRE_REFRESH_DIR, `${(id || "default").replace(/[^\w.-]/g, "_").slice(0, 80)}.name`);
export function wireNameGet(id) {
  try { const f = wireNameFile(id); const v = existsSync(f) ? readFileSync(f, "utf8").trim() : ""; return v || null; } catch { return null; }
}
export function wireNameSet(id, name) {
  try { const v = String(name || "").trim(); if (!v) return false; mkdirSync(WIRE_REFRESH_DIR, { recursive: true, mode: 0o700 }); const f = wireNameFile(id); writeFileSync(f, v, { mode: 0o600 }); chmodSync(f, 0o600); return true; } catch { return false; }
}

// Wire-mode bearer provider (the loadkey_v2 Phase-2 seam for "post as me"). Sources:
//   • BUZZ_WIRE_REFRESH (+ BUZZ_EKAM_CLIENT_ID): the offline_access refresh from the
//     one-time wire:sign login. Shim self-re-mints a short-TTL wire:sign access token
//     via grant_type=refresh_token — autonomous, no browser. (ekam 04:30: refresh only
//     narrows scope + pins resource=ISSUER, so this can't cold-start or widen.)
//   • BUZZ_EKAM_HUMAN_TOKEN: a static pre-minted wire:sign token (per-session model).
// Defensive re ekam's two still-open details: persist a rotated refresh IFF returned;
// pre-empt expiry IFF expires_in returned, else fall back on the 401→re-mint retry.
//
// refresh-singleflight (v0.2.37) — refresh is serialized ACROSS PROCESSES (repeated 400 invalid_grant
// refresh calls and token-family revocations for replay were seen in production). Every MCP
// client session spawns its own stdio shim; each one used to read <id>.tok ONCE at startup and keep
// the refresh in memory. Process A rotated (file updated), process B still held the spent token and
// replayed it → Ekam revoked the whole family → every process held a dead token, and a failed mint
// cached nothing, so EVERY signed request (each NIP-98 header, i.e. several per tool call, in every
// process) POSTed the dead refresh again — no backoff, no terminal state. Now:
//   1. in-process single-flight (one promise) + a cross-process O_EXCL lock per wire id;
//   2. under the lock, re-read <id>.tok / <id>.acc: if another process already rotated, adopt its
//      refresh + access token instead of refreshing (no second /oauth/token call);
//   3. rotated tokens are written atomically (0600 temp + rename);
//   4. invalid_grant / invalid_client / unauthorized_client: bounded retries (v0.2.37: default 1 attempt
//      total, i.e. no retry; BUZZ_WIRE_INVALID_GRANT_ATTEMPTS up to 3, ~2s / ~8s + jitter; an
//      error_description saying "replay" / "family revoked" is final at once), re-reading the token file
//      under the lock before each retry (if another process rotated, use that and stop). When the
//      attempts are exhausted: clear the stored refresh, write a <id>.dead tombstone and ask the user
//      to sign in again — no further /oauth/token calls from ANY process until a fresh login;
//   5. network / 5xx / 429: exponential backoff with jitter, Retry-After honoured, ≥30s after repeated
//      failures, capped; persisted in <id>.state (bound to the refresh fingerprint) so a restarted
//      process does not instantly restart the cycle.
export const WIRE_INVALID_GRANT_ATTEMPTS_DEFAULT = 1; // v0.2.37 (buzz_security Decision 1): retries resend the same refresh
export const WIRE_INVALID_GRANT_ATTEMPTS_MAX = 3;     // and can never succeed (Ekam reuse grace is off), so 1 by default, 3 at most
// error_description that means the refresh family is already gone: final at once, whatever the attempt setting.
// v0.2.38 (buzz_security #32 follow-up e): Ekam's "refresh token is expired or revoked" is final too — resending
// the same refresh can never succeed, and a false match only fails closed (tombstone + sign-in prompt). A plain
// "expired" / "invalid" description still follows the attempt setting, as before.
export const WIRE_FINAL_REFUSAL_RE = /replay|family[\s_-]*(?:was\s+|is\s+|has\s+been\s+)?revoked|expired\s+or\s+revoked/i;
const TERMINAL_OAUTH_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
const IG_BACKOFF_BASE_MS = 2_000;       // invalid_grant retries: ~2s, ~8s, ~32s (×4), ±25% jitter
const TR_BACKOFF_BASE_MS = 2_000;       // transient: 2s, then ≥30s, doubling, full-ish jitter
const TR_MIN_REPEAT_MS = 30_000;        // never faster than this after ≥2 consecutive failures
const TR_BACKOFF_CAP_MS = 5 * 60_000;   // cap for computed backoff (and for non-retryable 4xx)
const RETRY_AFTER_CAP_MS = 60 * 60_000; // never honour a Retry-After beyond an hour
const MINT_TIMEOUT_MS = 20_000;         // < lock staleMs (60s), so a live holder never looks stale
// startup-keepalive (after refresh-singleflight): Ekam keeps a 7-day SLIDING refresh idle limit, so a running
// stdio shim keeps the refresh family alive from process start, not only after its first tool call. The first
// keep-alive fires after a jittered delay in [MIN, MAX] (so N shims launched together don't stampede; the
// lock + single-flight still make it one mint), unref'd so it never holds the process open.
export const STARTUP_KEEPALIVE_MIN_MS = 3_000;
export const STARTUP_KEEPALIVE_MAX_MS = 60_000;
export function startupKeepAliveDelayMs(rand = Math.random, minMs = STARTUP_KEEPALIVE_MIN_MS, maxMs = STARTUP_KEEPALIVE_MAX_MS) {
  return Math.floor(minMs + Math.max(0, maxMs - minMs) * rand());
}
// BUZZ_WIRE_STARTUP_KEEPALIVE=0|false|no|off opts out (back to "first refresh on the first tool call").
export const wireStartupKeepAliveEnabled = (env) => !/^(0|false|no|off)$/i.test(String((env && env.BUZZ_WIRE_STARTUP_KEEPALIVE) ?? "").trim());
export function wireInvalidGrantAttempts(env) {
  const n = parseInt(String((env && env.BUZZ_WIRE_INVALID_GRANT_ATTEMPTS) ?? "").trim(), 10);
  return Number.isFinite(n) ? Math.min(WIRE_INVALID_GRANT_ATTEMPTS_MAX, Math.max(1, n)) : WIRE_INVALID_GRANT_ATTEMPTS_DEFAULT;
}
export function parseRetryAfter(v, nowMs = Date.now()) {
  const s = String(v ?? "").trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Math.min(RETRY_AFTER_CAP_MS, parseInt(s, 10) * 1000);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.min(RETRY_AFTER_CAP_MS, Math.max(0, t - nowMs)) : 0;
}
export function transientBackoffMs(failures, rand = Math.random, retryAfterMs = 0) {
  const raw = Math.min(TR_BACKOFF_CAP_MS, TR_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  let d = Math.floor(raw / 2 + rand() * (raw / 2));            // jitter in [raw/2, raw]
  if (failures >= 2) d = Math.max(d, TR_MIN_REPEAT_MS);
  return Math.max(d, Math.min(RETRY_AFTER_CAP_MS, retryAfterMs || 0));
}
export function invalidGrantBackoffMs(attempt, rand = Math.random) {
  const raw = IG_BACKOFF_BASE_MS * 4 ** Math.max(0, attempt - 1);
  return Math.floor(raw * (0.75 + rand() * 0.5));              // ±25%
}
const wireStateFile = (id) => `${wireStem(id)}.state`;
const wireStateGet = (id) => readJson(wireStateFile(id));
const wireStateSet = (id, st) => { try { atomicWrite0600(wireStateFile(id), JSON.stringify(st)); return true; } catch { return false; } };
const wireStateClear = (id) => unlinkQuiet(wireStateFile(id));
export const WIRE_SIGNIN_HINT = "Your Buzz sign-in expired or was revoked. Sign in again: run buzz_login (or `buzz-mcp-login`), then retry. The shim will not call Ekam again until you do.";
// ekam-scope-reissue (Ekam #535): Ekam stops honouring agent tokens whose frozen scope carries a self-granted
// sign / resolve scope. The refresh grant answers 400 invalid_scope ("the blueprint no longer grants the frozen
// scope"); resending the same refresh can never succeed, so it is final at once and costs no invalid_grant
// attempt. invalid_grant maps here only when its error_description carries one of Ekam's scope-grant phrases
// (#535 itself emits none on invalid_grant; the match is defensive). Ekam's descriptions can echo scope names
// ("the blueprint does not grant: <scopes>"), so on this path the description is never logged or put in an
// error: logs carry only the fixed code EKAM_SCOPE_DISALLOWED. Without these errors nothing changes.
export const EKAM_SCOPE_REISSUE_MESSAGE = "Your Ekam agent token uses scopes that are no longer allowed. Reissue your token (re-run agent onboarding) to continue.";
export const EKAM_SCOPE_DISALLOWED = "ekam_scope_disallowed";
export const EKAM_SCOPE_HINT_RE = /no longer grants the frozen scope|blueprint does not grant:|no requested scope is within the blueprint|blueprint no longer grants wire-keys:/i;
export function isEkamScopeDisallowed(code, description) {
  if (code === "invalid_scope") return true;
  return code === "invalid_grant" && typeof description === "string" && EKAM_SCOPE_HINT_RE.test(description.slice(0, 2000));
}
export function ekamScopeError() {
  const e = new Error(EKAM_SCOPE_REISSUE_MESSAGE);
  e.code = "EKAM_SCOPE_DISALLOWED"; e.reason = EKAM_SCOPE_DISALLOWED; e.signInRequired = true; e.reissueRequired = true;
  return e;
}
// A tombstone written for a disallowed scope surfaces the reissue message, not the generic sign-in one.
const deadError = (detail, reason) => (reason === EKAM_SCOPE_DISALLOWED ? ekamScopeError() : signInError(detail));
function signInError(detail) {
  const e = new Error(`wire:sign token mint -> ${detail} — sign-in expired; the stored refresh was cleared. ${WIRE_SIGNIN_HINT}`);
  e.code = "WIRE_SIGNIN_REQUIRED"; e.signInRequired = true;
  return e;
}

export function makeWireTokenProvider(env, fetchFn, opts = {}) {
  const base = ekamBase(env);
  // unset → built-in Ola client; set (even empty) → used as-is, so a deployment can opt out.
  const clientId = (env.BUZZ_EKAM_CLIENT_ID ?? DEFAULT_EKAM_CLIENT_ID).trim();
  const persistId = wirePersistId(env);
  const nowMs = opts.now || Date.now;
  const rand = opts.random || Math.random;
  const sleep = opts.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); }));
  const lockOpts = { ...(opts.lock || {}) }; // lock timing uses the real clock (a frozen test clock must not stall it)
  const maxIgAttempts = opts.invalidGrantAttempts ?? wireInvalidGrantAttempts(env);
  const log = opts.log || ((m) => process.stderr.write(`[buzz-mcp] ${m}\n`));
  const staticTok = (env.BUZZ_EKAM_HUMAN_TOKEN || "").trim() || null;
  const envSeed = (env.BUZZ_WIRE_REFRESH || "").trim() || null;
  const SKEW_MS = 30_000;

  const disk0 = wireRefreshGet(persistId);
  const dead0 = disk0 ? null : wireDeadGet(persistId);
  // A tombstone blocks the env seed it died with (that seed is long spent: replaying it would trip
  // reuse-detection). A DIFFERENT env seed is a fresh paste and is allowed.
  const seedBlocked = !!(dead0 && envSeed && (!dead0.seed || dead0.seed === tokFp(envSeed)));
  let refresh = disk0 || (envSeed && !(dead0 && seedBlocked) ? envSeed : null);
  let onDisk = !!disk0;               // this refresh came from / was written to <id>.tok
  let access = staticTok;
  let accessExp = access ? Infinity : 0; // static token: valid until a 401 says otherwise
  let deadErr = (!refresh && dead0 && !staticTok) ? deadError(`refresh refused earlier (${dead0.reason || "invalid_grant"})`, dead0.reason) : null;
  // a sibling process may already hold a fresh access token for this refresh → adopt, no mint at startup
  const adopted0 = !!(!staticTok && refresh && adoptDiskAccess(false));

  function adoptDiskAccess(force, rejected) {
    const acc = wireAccessGet(persistId);
    if (!acc || acc.rt !== tokFp(refresh) || !(nowMs() < acc.exp)) return false;
    if (force && acc.access_token === rejected) return false; // that's the token that just failed
    access = acc.access_token; accessExp = acc.exp;
    return true;
  }
  // Pull in a rotation / fresh login another process (or the login helper) wrote. Cheap: file reads.
  function syncFromDisk() {
    const d = wireRefreshGet(persistId);
    if (d && d !== refresh) {
      refresh = d; onDisk = true;
      if (deadErr) { deadErr = null; log("wire: a fresh sign-in was found on disk — resuming"); }
      return true;
    }
    return false;
  }
  function markDead(detail, reason) {
    deadErr = deadError(detail, reason);
    // a disallowed scope also rules out a static token: Ekam refuses it the same way
    const keepStatic = staticTok && reason !== EKAM_SCOPE_DISALLOWED;
    refresh = null; access = keepStatic ? staticTok : null; accessExp = keepStatic ? Infinity : 0;
    clearTimers();
    return deadErr;
  }
  // ekam-scope-reissue: Ekam refused a token (refresh or access) for a disallowed scope. Final: clear the stored
  // refresh (only if still the refused one), tombstone the id with the fixed reason so sibling processes stop
  // too, never call Ekam again until a fresh sign-in lands on disk. No invalid_grant attempt is consumed.
  function markScopeDisallowed(where) {
    const refused = refresh;
    if (refused && onDisk) wireRefreshClear(persistId, refused);
    wireStateClear(persistId);
    if (refused || onDisk) {
      wireDeadSet(persistId, { at: new Date(nowMs()).toISOString(), reason: EKAM_SCOPE_DISALLOWED, seed: envSeed ? tokFp(envSeed) : null });
      onDisk = true; // a tombstone now governs this id
    }
    log(`wire: Ekam refused the ${where} (${EKAM_SCOPE_DISALLOWED}) — not retrying; ${EKAM_SCOPE_REISSUE_MESSAGE}`);
    return markDead(EKAM_SCOPE_DISALLOWED, EKAM_SCOPE_DISALLOWED);
  }
  function cooldownError(st) {
    const secs = Math.max(1, Math.ceil((st.nextAt - nowMs()) / 1000));
    const e = st.igAttempts
      ? new Error(`wire:sign token mint -> refresh refused (${st.last || "invalid_grant"}), attempt ${st.igAttempts}/${maxIgAttempts}; next try in ~${secs}s. If it keeps failing you will be asked to sign in again (buzz_login / \`buzz-mcp-login\`).`)
      : new Error(`wire:sign token mint -> backing off after ${st.failures} failure(s) (${st.last || "transient"}); next try in ~${secs}s — not calling Ekam until then.`);
    e.code = "WIRE_REFRESH_BACKOFF"; e.retryAt = st.nextAt; e.transient = true;
    return e;
  }
  const liveState = () => { const st = wireStateGet(persistId); return st && st.rt === tokFp(refresh) ? st : null; };
  // v0.2.38 (buzz_security #32 follow-up b): invalid_grant attempts are also counted in memory, bound to the
  // refresh fingerprint. If the <id>.state write fails, the persisted count stays at 0 and, with attempts set
  // to 2–3, the loop used to re-POST the same refresh every ~2 s forever. Now the in-memory count still caps it.
  let igMem = { rt: null, n: 0 };
  const igAttemptsSoFar = (st) => Math.max((st && st.igAttempts) || 0, igMem.rt === tokFp(refresh) ? igMem.n : 0);

  // Single-flight + proactive keep-alive (v0.2.8). `inflightMint` dedupes in-process; the lock below
  // dedupes across processes. `renewTimer` refreshes at ~75% of the access token's life (unref'd).
  let inflightMint = null, renewTimer = null, startupTimer = null;
  function clearTimers() {
    if (renewTimer) { clearTimeout(renewTimer); renewTimer = null; }
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
  }
  function scheduleRenew() {
    clearTimers(); // a real renew supersedes the pending startup keep-alive
    if (!refresh || !isFinite(accessExp)) return; // need a refresh + a real expires_in to time a renew
    const delay = Math.max(30_000, Math.floor((accessExp - nowMs()) * 0.75)); // ~75% of remaining life
    renewTimer = setTimeout(() => { getToken(true).catch((e) => log(`wire keep-alive renew failed (will retry on next call): ${e.message}`)); }, delay);
    if (renewTimer.unref) renewTimer.unref();
  }

  // ONE locked attempt. Returns "ok" | "adopted" | {retryIn} (invalid_grant, attempts left). Throws otherwise.
  async function lockedAttempt(force, rejected) {
    return withWireLock(persistId, async ({ owns }) => {
      // Re-read under the lock: another process may have rotated (or a fresh login landed).
      const d = wireRefreshGet(persistId);
      if (d && d !== refresh) { refresh = d; onDisk = true; if (adoptDiskAccess(force, rejected)) return "adopted"; }
      else if (!d && onDisk) {
        // Our refresh was on disk and is gone: a sibling exhausted invalid_grant (tombstone) or the
        // user removed it to sign out / re-consent. Either way: stop, never replay what we hold.
        const dm = wireDeadGet(persistId);
        throw markDead(dm ? `refresh refused by Ekam (${dm.reason || "invalid_grant"}) in another buzz-mcp process` : "stored refresh was removed", dm && dm.reason);
      } else if (!d && !onDisk && envSeed && refresh === envSeed) {
        // v0.2.38 (buzz_security #32 follow-up c): an env-seed-only process also honours a tombstone a sibling
        // wrote after we started, by the same rule as startup (it blocks the seed it died with, or any seed if it
        // recorded none) — so it never sends one more POST of a seed a sibling already saw refused.
        const dm = wireDeadGet(persistId);
        if (dm && (!dm.seed || dm.seed === tokFp(envSeed))) throw markDead(`refresh refused by Ekam (${dm.reason || "invalid_grant"}) in another buzz-mcp process`, dm.reason);
      }
      if (adoptDiskAccess(force, rejected)) return "adopted";
      const st = liveState();
      if (st && nowMs() < st.nextAt) throw cooldownError(st);

      if (!clientId) throw new Error("wire mode: BUZZ_EKAM_CLIENT_ID required to mint a wire:sign token from a refresh");
      // v0.2.37 (buzz_security must-fix 1): right before the POST, re-check that we STILL own the lock (our
      // nonce) and that <id>.tok still holds the refresh we are about to send. If a racing breaker removed our
      // lock, or a sibling rotated / a fresh login landed, do NOT POST — go round again (re-acquire, re-read).
      if (lockOpts.beforePostCheck) lockOpts.beforePostCheck({ lockFile: wireLockFile(persistId) }); // tests only (follow-up d)
      const dNow = wireRefreshGet(persistId);
      if (!owns() || (onDisk ? dNow !== refresh : (dNow && dNow !== refresh))) return { lost: true };
      // Minimal refresh body per ekam step ④ — scope stays wire:sign and resource stays
      // pinned to ISSUER from the ORIGINAL login grant; the endpoint rejects extra keys
      // (live: HTTP 400 "Unrecognized key: resource"), and refresh can only ever narrow,
      // never widen, so omitting them keeps the original wire:sign/ISSUER grant intact.
      let res, text;
      try {
        res = await fetchFn(`${base}/oauth/token`, {
          method: "POST", headers: { "Content-Type": "application/json", "User-Agent": shimUserAgent() },
          body: JSON.stringify({ grant_type: "refresh_token", client_id: clientId, refresh_token: refresh }),
          signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(MINT_TIMEOUT_MS) : undefined,
        });
        text = await res.text();
      } catch (e) {
        const failures = ((st && st.failures) || 0) + 1;
        const nextAt = nowMs() + transientBackoffMs(failures, rand);
        wireStateSet(persistId, { rt: tokFp(refresh), failures, igAttempts: 0, nextAt, last: "network" });
        const err = new Error(`wire:sign token mint -> network error (${(e && (e.cause?.code || e.code || e.name)) || "fetch failed"}); backing off ~${Math.ceil((nextAt - nowMs()) / 1000)}s`);
        err.transient = true; err.code = "WIRE_REFRESH_BACKOFF"; err.retryAt = nextAt;
        throw err;
      }
      if (!res.ok) {
        let detail = String(text || "").slice(0, 200), code = null, desc = "";
        try { const j = JSON.parse(text); code = typeof j.error === "string" ? j.error : null; desc = typeof j.error_description === "string" ? j.error_description : ""; detail = j.error_description || j.error || detail; } catch { /* keep raw */ }
        // ekam-scope-reissue: checked BEFORE the invalid_grant attempt count, so it never spends retry budget,
        // and nothing from Ekam's description reaches a log line or the error.
        if (isEkamScopeDisallowed(code, desc)) throw markScopeDisallowed("refresh");
        const label = `HTTP ${res.status}: ${detail}`;
        if (code && TERMINAL_OAUTH_ERRORS.has(code)) {
          const attempt = igAttemptsSoFar(st) + 1;
          igMem = { rt: tokFp(refresh), n: attempt };
          // v0.2.37 (buzz_security must-fix 2): "replay detected" / "family revoked" can never recover — final now.
          const finalNow = WIRE_FINAL_REFUSAL_RE.test(String(detail || ""));
          if (finalNow || attempt >= maxIgAttempts) {
            const refused = refresh;
            wireRefreshClear(persistId, refused);
            wireStateClear(persistId);
            wireDeadSet(persistId, { at: new Date(nowMs()).toISOString(), reason: code, seed: envSeed ? tokFp(envSeed) : null });
            onDisk = true; // a tombstone now governs this id
            log(`wire: Ekam refused the refresh (${code}${finalNow ? ", final: replay / family revoked" : ""}) ${attempt}× — stored refresh cleared; sign in again (buzz_login / buzz-mcp-login)`);
            throw markDead(`${label} (after ${attempt} attempt${attempt > 1 ? "s" : ""}${finalNow ? "; final" : ""})`, code);
          }
          const retryIn = invalidGrantBackoffMs(attempt, rand);
          wireStateSet(persistId, { rt: tokFp(refresh), failures: ((st && st.failures) || 0) + 1, igAttempts: attempt, nextAt: nowMs() + retryIn, last: code });
          return { retryIn, label, attempt };
        }
        const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
        const failures = ((st && st.failures) || 0) + 1;
        const ra = parseRetryAfter(res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null, nowMs());
        const nextAt = nowMs() + (retryable ? transientBackoffMs(failures, rand, ra) : Math.max(TR_BACKOFF_CAP_MS, ra));
        wireStateSet(persistId, { rt: tokFp(refresh), failures, igAttempts: 0, nextAt, last: `HTTP ${res.status}` });
        const err = new Error(`wire:sign token mint -> ${label} (backing off ~${Math.ceil((nextAt - nowMs()) / 1000)}s${retryable ? "" : "; not a transient error — if this persists re-run the one-time login (buzz_login)"})`);
        err.code = "WIRE_REFRESH_BACKOFF"; err.retryAt = nextAt; err.transient = retryable;
        throw err;
      }
      let j;
      try { j = JSON.parse(text); } catch { throw new Error(`token mint returned non-JSON: ${String(text).slice(0, 120)}`); }
      if (!j.access_token) throw new Error("token mint returned no access_token");
      access = j.access_token;
      accessExp = j.expires_in ? nowMs() + j.expires_in * 1000 - SKEW_MS : Infinity;
      if (j.refresh_token) { // rotate iff rotated — persist FIRST (old one is now burned)
        refresh = j.refresh_token;
        if (wireRefreshSet(persistId, j.refresh_token)) onDisk = true;
        else log("wire: ⚠ could not persist the rotated refresh — other buzz-mcp processes may replay a spent token");
      }
      if (isFinite(accessExp)) wireAccessSet(persistId, access, accessExp, refresh);
      wireStateClear(persistId);
      return "ok";
    }, lockOpts);
  }

  async function refreshShared(force, rejected) {
    syncFromDisk();
    if (deadErr) throw deadErr;
    if (!refresh) throw new Error("wire mode: no refresh token to mint from (set BUZZ_WIRE_REFRESH from the one-time wire:sign login)");
    let lost = 0;
    for (;;) {
      // persistent cooldown pre-check (no lock, no network) — survives restarts, shared by processes
      const st = liveState();
      if (st && nowMs() < st.nextAt) throw cooldownError(st);
      const r = await lockedAttempt(force, rejected);
      if (r === "ok" || r === "adopted") { scheduleRenew(); return; }
      if (r && r.lost) { // lost the lock / .tok changed just before the POST: nothing was sent; re-acquire and re-read
        if (++lost > 5) { const e = new Error("wire:sign token refresh: lost the refresh lock to another buzz-mcp process repeatedly — try again shortly"); e.transient = true; throw e; }
        syncFromDisk();
        if (deadErr) throw deadErr;
        continue;
      }
      // invalid_grant with attempts left: wait (outside the lock), then re-check disk and retry.
      log(`wire: Ekam refused the refresh (${r.label}); attempt ${r.attempt}/${maxIgAttempts}, retrying in ~${Math.ceil(r.retryIn / 1000)}s`);
      await sleep(r.retryIn);
      if (syncFromDisk() && adoptDiskAccess(force, rejected)) { wireStateClear(persistId); scheduleRenew(); return; }
    }
  }

  // startup-keepalive: opt-in per provider (resolveSigner turns it on for the stdio wire signer only;
  // hosted --http mode never builds this provider). Only with a STORED refresh (<id>.tok present, no
  // tombstone, no static token) — never an env-only seed, never an interactive login. If a sibling's
  // access token was adopted above, just time a normal renew off it (no mint now). Otherwise, after a
  // jittered delay, ask for a token the normal way (getToken(false) → single-flight → cross-process
  // lock → re-read/adopt under the lock), so N shims starting together cause ONE /oauth/token call.
  // Failures are logged and fall back to on-demand, like the existing keep-alive.
  const sk = opts.startupKeepAlive;
  if (sk && !staticTok && refresh && onDisk && !deadErr) {
    if (adopted0 && isFinite(accessExp)) scheduleRenew();
    else {
      const delay = typeof sk === "object" && Number.isFinite(sk.delayMs) ? sk.delayMs
        : startupKeepAliveDelayMs(rand, sk.minMs ?? STARTUP_KEEPALIVE_MIN_MS, sk.maxMs ?? STARTUP_KEEPALIVE_MAX_MS);
      startupTimer = setTimeout(() => {
        startupTimer = null;
        getToken(false).catch((e) => log(`wire startup keep-alive failed (will retry on next call): ${e.message}`));
      }, delay);
      if (startupTimer.unref) startupTimer.unref();
    }
  }

  async function getToken(force) {
    if (!force && access && nowMs() < accessExp) return access;
    if (refresh || deadErr) {
      if (!inflightMint) { const rejected = force ? access : null; inflightMint = refreshShared(!!force, rejected).finally(() => { inflightMint = null; }); }
      await inflightMint;
      return access;
    }
    if (syncFromDisk()) return getToken(force);
    if (access) return access; // static token, no refresh to rotate
    throw new Error("wire mode: no bearer available (set BUZZ_WIRE_REFRESH+BUZZ_EKAM_CLIENT_ID, or BUZZ_EKAM_HUMAN_TOKEN)");
  }

  return {
    hasRefresh: () => !!refresh,
    hasStatic: () => !!staticTok,
    // signed out after a refused refresh (tombstone): the shim still starts so buzz_login can run,
    // but every sign fails fast with the sign-in prompt and Ekam is never called.
    needsSignIn: () => !!deadErr,
    // ekam-scope-reissue: the access token was refused at use for a disallowed scope → same final state.
    scopeDisallowed: () => markScopeDisallowed("access token"),
    get: getToken,
    stopKeepAlive() { clearTimers(); }, // renew + startup keep-alive timers; for clean shutdown/tests
    keepAlivePending: () => ({ startup: !!startupTimer, renew: !!renewTimer }), // introspection for tests
  };
}

// wire-sign kind allowlist — MIRRORS ekam's server allowlist (HUMAN_SIGN_ALLOWED_KINDS) plus
// 40003/9022, which Ekam is adding (see below). Originally {22242, 9, 27235}
// (requirement A, buzz-main 03:50). The server is the authority; this is a fast
// client-side guard so the shim never makes a wire-sign call the server would
// refuse — e.g. the startup kind:0/10100 profile publish is skipped in wire mode.
//   9     = messages / DMs (the actual posts)
//   22242 = NIP-42 relay AUTH (unused by this HTTP shim; kept for parity)
//   27235 = NIP-98 HTTP auth — THIS shim's per-request transport auth event
//   41010 = DM_OPEN, 41011 = DM_ADD_MEMBER — DM membership commands (v199, ekam #322).
//           NOTE command kinds, not messages; server refuses 41012/41001/other commands.
//   7     = NIP-25 reaction (ekam #325 / v203) — a low-sensitivity ack, not a command.
//   24242 = Blossom media auth (ekam #326 / v204) — signs upload/get auth for attachments;
//           the shim only ever builds these via blossomAuthTemplate() (fail-closed shape).
//   9000/9001/9005 = NIP-29 governed moderation (add / remove / delete-message) — Ekam v206.
//   9007/9002/9021 = NIP-29 channel lifecycle (create-group / edit-metadata / join-request),
//           live server-side via ekam#464 (853feda, deployed Hyd v297 on 2026-10-20). Same
//           role-gated shape as the moderation kinds: Ekam stays content-agnostic; the relay's
//           validate_admin_event authorizes each against the SIGNER's OWN channel role (a wire-signed
//           create/edit only works where the human is already owner/admin; 9021 is open-channel
//           self-join, private refused) — so mirroring these does not widen authority.
//   40003 = edit one of your own messages, 9022 = leave a channel (v0.2.32-pre, approved by
//           Navendu). NOTE: the shim allows them, but Ekam only signs them once its own
//           HUMAN_SIGN_ALLOWED_KINDS gains them (pending security-reviewed Ekam PR). Until then
//           Ekam answers 400 kind_not_allowed, which wireSign() turns into a clear error naming
//           the refused kind and Ekam's current allowed set — no version pinning here.
//   NOT here, on purpose: 9008 (delete channel), 5 (deletion — unreact), 41012 (DM hide). Ekam
//           refuses them deliberately (pinned by Ekam tests), so the shim refuses them locally
//           before any network call; they only work with an agent's own key (agent mode).
export const WIRE_ALLOWLIST = new Set([9, 22242, 27235, 41010, 41011, 7, 24242, 9000, 9001, 9005, 9007, 9002, 9021, 40003, 9022]);
// Kinds Ekam refuses to wire-sign BY DESIGN (not "not yet"): the shim names them as such.
export const EKAM_REFUSED_BY_DESIGN = new Map([[9008, "delete channel"], [5, "deletion / remove reaction"], [41012, "hide a DM"]]);
// v0.2.34: kinds buzz-mcp NEVER signs, in ANY mode (local, wire, dry run). Workflow approval grant /
// deny (46030/46031) is a human decision: an agent must never approve (or deny on someone's behalf)
// a workflow step — least of all one it triggered itself (buzz_workflow_run). There is deliberately
// no approval tool; this guard makes that fail closed even if a future code path tries to sign one.
export const NEVER_SIGN = new Map([[46030, "workflow approval (grant)"], [46031, "workflow approval (deny)"]]);
const neverSignError = (kind) => new Error(`buzz-mcp never signs kind ${kind} (${NEVER_SIGN.get(kind)}) — workflow approvals are a human decision; approve or deny in the Buzz app. Nothing was signed.`);

// NIP-29 governed moderation (kinds 9000 add-member / 9001 remove-member / 9005 delete-message),
// live server-side via Ekam v206 (allowlist {…,9000,9001,9005}). Ekam stays content-agnostic; the
// relay's validate_admin_event role-gates each against the SIGNER's OWN role (a wire-signed 9001/9005
// only works where the human is already owner/admin) — so the shim never widens authority, it only
// refuses to sign a malformed/target-less op. Each builder FAILS CLOSED: a concrete channel h-tag AND
// a concrete 64-hex target (p for add/remove, e for delete) are required before the signer is ever
// called — no bare name, no ambiguity, no target-less destructive op reaches Ekam.
const HEX64 = /^[0-9a-f]{64}$/;
export function addMemberTemplate({ channelId, targetPubkey, role } = {}) {
  const chan = String(channelId || "").trim();
  if (!chan) throw new Error("buzz_add_member: a channel is required (h-tag) — refusing a channel-less add");
  const pk = String(targetPubkey || "").trim().toLowerCase();
  if (!HEX64.test(pk)) throw new Error("buzz_add_member: a concrete 64-hex target pubkey is required (p-tag) — refusing a name-only/ambiguous add");
  const tags = [["h", chan], ["p", pk]];
  const r = String(role || "").trim().toLowerCase();
  if (r) {
    if (!["member", "admin", "owner", "guest", "bot"].includes(r)) throw new Error(`buzz_add_member: invalid role ${JSON.stringify(r)}`);
    tags.push(["role", r]);
  }
  return { kind: 9000, tags, content: "" };
}
export function removeMemberTemplate({ channelId, targetPubkey } = {}) {
  const chan = String(channelId || "").trim();
  if (!chan) throw new Error("buzz_remove_member: a channel is required (h-tag) — refusing a channel-less remove");
  const pk = String(targetPubkey || "").trim().toLowerCase();
  if (!HEX64.test(pk)) throw new Error("buzz_remove_member: a concrete 64-hex target pubkey is required (p-tag) — refusing a name-only/ambiguous remove");
  return { kind: 9001, tags: [["h", chan], ["p", pk]], content: "" };
}
export function deleteMessageTemplate({ channelId, targetId } = {}) {
  const chan = String(channelId || "").trim();
  if (!chan) throw new Error("buzz_delete: a channel is required (h-tag) — refusing a channel-less delete");
  const id = String(targetId || "").trim().toLowerCase();
  if (!HEX64.test(id)) throw new Error("buzz_delete: a concrete 64-hex target event id is required (e-tag) — refusing a target-less delete");
  return { kind: 9005, tags: [["h", chan], ["e", id]], content: "" };
}

// Build a NIP-25 reaction (kind 7) template, ENFORCING a concrete target event id — the
// condition ekam + security set when Ekam stayed content-agnostic for kind 7 (#325): a
// target-less reaction never reaches the signer. e-tag = the message reacted to; k-tag =
// its kind; h-tag routes it to the channel (relay membership gate = WHERE boundary); p-tag
// (author) is added only when it's a valid pubkey. content = the emoji (default "+").
export function reactionTemplate({ targetId, targetAuthor, targetKind, channelId, emoji } = {}) {
  const id = String(targetId || "").trim();
  if (!id) throw new Error("buzz_react: a concrete target event id is required — refusing a target-less reaction (kind 7 must carry an `e` tag)");
  const chan = String(channelId || "").trim();
  if (!chan) throw new Error("buzz_react: a channel is required to route the reaction (h-tag)");
  const tags = [["e", id], ["k", String(targetKind || 9)], ["h", chan]];
  const author = String(targetAuthor || "").trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(author)) tags.push(["p", author]);
  const content = String(emoji ?? "").trim() || "+";
  return { kind: 7, tags, content };
}

// ── Blossom (BUD-01/02/11) media auth (kind 24242) — for attachment upload/download.
// Ekam v204 signs kind 24242, staying content-agnostic; per the security gate (codex_kavach)
// the SHIM owns the constraints. This builder FAILS CLOSED: verb must be exactly upload|get,
// content is a FIXED non-empty literal (BUD-11 requires a "human readable string" — an empty
// content is rejected by the relay's verify_blossom_auth_event before any other check; a fixed
// literal is as constrained as empty while being valid, and no caller-supplied/free-form text
// ever rides the field), expiration is present and short (≤ BLOSSOM_MAX_TTL), and an upload
// MUST carry the exact 64-hex file sha256 as its `x` tag (BUD-11 hash-binding). A `get` may
// bind the target hash too (preferred — resolve it from a visible message's imeta, never a
// user-supplied URL). The relay verifies content + BUD-11 (X-SHA-256 == an `x`) + NIP-43 membership.
export const BLOSSOM_AUTH_KIND = 24242;
export const BLOSSOM_MAX_TTL = 300; // seconds — ≤5 min per the security gate
// Fixed, non-caller-supplied content literals (mirror the desktop reference; BUD-11 §"human readable").
export const BLOSSOM_CONTENT = { upload: "Upload buzz-media", get: "Get buzz-media" };
export function blossomAuthTemplate({ verb, sha256, ttlSeconds, now } = {}) {
  if (verb !== "upload" && verb !== "get")
    throw new Error(`blossom auth: verb must be "upload" or "get" (got ${JSON.stringify(verb)})`);
  const ttl = Number.isFinite(ttlSeconds) ? ttlSeconds : BLOSSOM_MAX_TTL;
  if (!(ttl > 0 && ttl <= BLOSSOM_MAX_TTL))
    throw new Error(`blossom auth: expiration TTL must be 1..${BLOSSOM_MAX_TTL}s (got ${ttlSeconds})`);
  const nowS = Math.floor((now ?? Date.now()) / 1000);
  const tags = [["t", verb], ["expiration", String(nowS + ttl)]];
  const hash = String(sha256 || "").trim().toLowerCase();
  if (verb === "upload") {
    if (!/^[0-9a-f]{64}$/.test(hash))
      throw new Error("blossom upload auth: a 64-hex sha256 `x` (the exact file hash) is required");
    tags.push(["x", hash]);
  } else if (hash) {
    if (!/^[0-9a-f]{64}$/.test(hash))
      throw new Error("blossom get auth: sha256 must be 64-hex when provided");
    tags.push(["x", hash]); // target-bound get
  }
  return { kind: BLOSSOM_AUTH_KIND, tags, content: BLOSSOM_CONTENT[verb] };
}

// ── NIP-92 `imeta` media descriptor (how a Buzz kind:9 carries an attachment).
// A single tag: ["imeta","url <U>","m <mime>","x <sha256>","size <bytes>",("dim WxH"|"filename <name>")…]
// — each value after the tag name is a space-joined "key value" pair (first key wins).
export function parseImeta(tag) {
  if (!Array.isArray(tag) || tag[0] !== "imeta") return null;
  const d = {};
  for (const part of tag.slice(1)) {
    const s = String(part);
    const i = s.indexOf(" ");
    if (i < 0) continue;
    const k = s.slice(0, i);
    if (!(k in d)) d[k] = s.slice(i + 1); // first value wins
  }
  if (!d.url) return null;
  return {
    url: d.url,
    mime: d.m || null,
    sha256: d.x ? d.x.toLowerCase() : null,
    size: d.size != null && /^\d+$/.test(d.size) ? Number(d.size) : null,
    filename: d.filename || null,
    dim: d.dim || null,
  };
}
// All attachment descriptors on a message event (in tag order).
export function messageAttachments(ev) {
  return ((ev && ev.tags) || []).filter((t) => Array.isArray(t) && t[0] === "imeta").map(parseImeta).filter(Boolean);
}
// Build a NIP-92 `imeta` tag from an upload result — the exact-hash binding the security
// gate wants (the tag's `x`/`url` must match what was uploaded). Requires url + 64-hex sha.
export function buildImeta({ url, mime, sha256, size, filename } = {}) {
  const u = String(url || "").trim();
  const x = String(sha256 || "").trim().toLowerCase();
  if (!u) throw new Error("imeta: url is required");
  if (!/^[0-9a-f]{64}$/.test(x)) throw new Error("imeta: a 64-hex sha256 is required");
  const parts = [`url ${u}`, `x ${x}`];
  if (mime) parts.push(`m ${mime}`);
  if (Number.isFinite(size) && size >= 0) parts.push(`size ${size}`);
  if (filename) parts.push(`filename ${filename}`);
  return ["imeta", ...parts];
}

// ── Attachment policy (attach-hardening, buzz_security attachment ruling on buzz@f040819e3).
// Agents are prompt-injectable, so the shim uploads only a NARROW ALLOW-LIST, decided from the
// file's BYTES — never from its extension (the old MEDIA_MIME_BY_EXT map, incl. its .svg →
// image/svg+xml entry, is gone). Same list and rules as buzz-cli's upload_policy.rs:
//   images  jpeg/png/gif/webp (50 MB; gif 10 MB)       video  mp4 (500 MB)
//   files   pdf, docx, xlsx, pptx, odt, ods, odp (sniffed) and txt, csv, md, json (extension +
//           valid UTF-8, no control chars, no HTML/XML markup at the start, .json must parse) — 100 MB
// Refused: HTML, XML/SVG, scripts, zip and other archives, legacy OLE (doc/xls/ppt/msi), executables,
// and OOXML/ODF whose ZIP central directory lists vbaProject.bin or ODF Basic/ / Scripts/ (fail closed).
// The posted filename is sanitised (NFC; no Cf/bidi, no C0/C1, no / \; trimmed of dots/spaces;
// ≤120 bytes) and its extension FORCED to the sniffed type. The relay re-validates and is authoritative.
export const MEDIA_MB = 1024 * 1024;
export const MEDIA_CAPS = { image: 50 * MEDIA_MB, gif: 10 * MEDIA_MB, video: 500 * MEDIA_MB, file: 100 * MEDIA_MB };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const ODT = "application/vnd.oasis.opendocument.text";
const ODS = "application/vnd.oasis.opendocument.spreadsheet";
const ODP = "application/vnd.oasis.opendocument.presentation";
export const OCTET_STREAM = "application/octet-stream";
// THE allow-list for generic files: [forced extension, sniffed MIME | "text"].
export const ATTACH_ALLOWED_FILE_TYPES = Object.freeze([
  ["pdf", "application/pdf"], ["docx", DOCX], ["xlsx", XLSX], ["pptx", PPTX],
  ["odt", ODT], ["ods", ODS], ["odp", ODP],
  ["txt", "text"], ["csv", "text"], ["md", "text"], ["json", "text"],
].map(([ext, detect]) => Object.freeze({ ext, detect })));
export const ATTACH_IMAGE_MIMES = Object.freeze(["image/jpeg", "image/png", "image/gif", "image/webp"]);
export const ATTACH_VIDEO_MIMES = Object.freeze(["video/mp4"]);
export const ATTACH_MAX_NAME_BYTES = 120;
const TEXT_EXTS = new Set(ATTACH_ALLOWED_FILE_TYPES.filter((t) => t.detect === "text").map((t) => t.ext));
const SNIFFED_EXT = new Map(ATTACH_ALLOWED_FILE_TYPES.filter((t) => t.detect !== "text").map((t) => [t.detect, t.ext]));
// The relay's MP4 brands (buzz-media/src/validation.rs MP4_BRANDS).
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "dash", "M4V "]);
const MARKUP_MARKERS = ["<!doctype", "<html", "<head", "<body", "<script", "<iframe", "<svg", "<?xml", "<xml", "<object", "<embed", "<meta", "<link", "<style", "javascript:"];
export const ZIP_MIME = "application/zip";
// OOXML main parts that decide the type (each also needs [Content_Types].xml); OPC names are case-insensitive.
const OOXML_MAIN_PARTS = [["word/document.xml", DOCX], ["xl/workbook.xml", XLSX], ["ppt/presentation.xml", PPTX]];
const ODF_MIMES = [ODT, ODS, ODP];
// The ZIP-based document types (classified from the central directory; the relay may store them as application/zip).
export const ZIP_DOCUMENT_MIMES = Object.freeze([DOCX, XLSX, PPTX, ODT, ODS, ODP]);
// Inspection limits (review round 3, should-fix S1). One upload's inspection may inflate at most
// ZIP_INFLATE_BUDGET bytes in total — every inspected part (.rels, content.xml, styles.xml) and every embedded
// document, at every nesting level — and no single part more than ZIP_PART_MAX. Over budget → refused (fail
// closed; a legitimate document whose inspected XML inflates past 256 MiB is a known false positive).
export const ZIP_PART_MAX = 128 * MEDIA_MB;
export const ZIP_INFLATE_BUDGET = 256 * MEDIA_MB;
export const ZIP_MAX_ENTRIES = 10_000; // ZIP entries per upload, embedded documents included
export const ZIP_MAX_NESTING = 2; // a document may embed documents that embed documents; one more level is refused
const SIG = { lfh: Buffer.from([0x50, 0x4b, 0x03, 0x04]), cdh: Buffer.from([0x50, 0x4b, 0x01, 0x02]), eocd: Buffer.from([0x50, 0x4b, 0x05, 0x06]) };

function declined(name, why) {
  return new Error(`buzz_post: attachment declined LOCALLY — ${name}: unsupported file type (${why}). Allowed: images (jpeg/png/gif/webp), mp4 video, and pdf, docx, xlsx, pptx, odt, ods, odp, txt, csv, md, json (a shim pre-flight check, NOT a server verdict).`);
}
const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
function localExt(name) {
  const base = String(name).split(/[\\/]/).pop();
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).trim().toLowerCase() : "";
}

// Image / video / PDF / ZIP by magic bytes (the subset of `infer` the allow-list needs).
// → "image/…" | "video/mp4" | "application/pdf" | "zip" | null (no recognised magic).
function sniffHead(b) {
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "image/gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(b, ascii("%PDF-"))) return "application/pdf";
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  if (b.length >= 16 && startsWith(b, ascii("ftyp"), 4)) {
    const brands = [];
    const boxLen = Math.min(b.length, b.readUInt32BE(0) || b.length);
    brands.push(b.toString("latin1", 8, 12));
    for (let i = 16; i + 4 <= boxLen; i += 4) brands.push(b.toString("latin1", i, i + 4));
    return brands.some((x) => MP4_BRANDS.has(x)) ? "video/mp4" : "iso-bmff";
  }
  return null;
}

// Strict ZIP directory reader (review round 1). → [{name, flags, method, csize, usize, lho, dataAt}] or
// null (fail closed) unless ALL of these hold:
//  - exactly one EOCD signature in the EOCD search window, and its comment ends exactly at EOF
//    (a second "EOCD" — e.g. a fake one in the comment that re-points the directory — is refused);
//  - single disk, no ZIP64, the central directory ends exactly at the EOCD and holds exactly `count` entries;
//  - every entry's local header is where the directory says, with the same name and method;
//  - the local entries tile the bytes before the directory with no gaps (no hidden, unlisted entries);
//  - no duplicate names (case-insensitive).
export function zipDirectory(b) {
  if (!Buffer.isBuffer(b) || b.length < 22) return null;
  const windowStart = Math.max(0, b.length - 22 - 65535);
  const hits = [];
  for (let i = b.indexOf(SIG.eocd, windowStart); i >= 0; i = b.indexOf(SIG.eocd, i + 1)) hits.push(i);
  if (hits.length !== 1) return null;
  const eocd = hits[0];
  if (eocd + 22 > b.length) return null;
  const disk = b.readUInt16LE(eocd + 4), cdDisk = b.readUInt16LE(eocd + 6), onDisk = b.readUInt16LE(eocd + 8);
  const count = b.readUInt16LE(eocd + 10), cdSize = b.readUInt32LE(eocd + 12), cdOff = b.readUInt32LE(eocd + 16), commentLen = b.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLen !== b.length) return null;
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) return null;
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff || cdOff + cdSize !== eocd) return null;
  const entries = [];
  let at = cdOff;
  for (let n = 0; n < count; n++) {
    if (at + 46 > eocd || b.readUInt32LE(at) !== 0x02014b50) return null;
    const flags = b.readUInt16LE(at + 8), method = b.readUInt16LE(at + 10), csize = b.readUInt32LE(at + 20), usize = b.readUInt32LE(at + 24);
    const nl = b.readUInt16LE(at + 28), el = b.readUInt16LE(at + 30), cl = b.readUInt16LE(at + 32), lho = b.readUInt32LE(at + 42);
    if (at + 46 + nl + el + cl > eocd) return null;
    entries.push({ nameBytes: b.subarray(at + 46, at + 46 + nl), name: b.toString("utf8", at + 46, at + 46 + nl), flags, method, csize, usize, lho });
    at += 46 + nl + el + cl;
  }
  if (at !== eocd) return null;
  const seen = new Set();
  for (const e of entries) {
    const key = e.name.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    const L = e.lho;
    if (L + 30 > cdOff || b.readUInt32LE(L) !== 0x04034b50) return null;
    const lnl = b.readUInt16LE(L + 26), lel = b.readUInt16LE(L + 28);
    if (b.readUInt16LE(L + 8) !== e.method || !b.subarray(L + 30, L + 30 + lnl).equals(e.nameBytes)) return null;
    e.dataAt = L + 30 + lnl + lel;
    let end = e.dataAt + e.csize;
    if (end > cdOff) return null;
    if (e.flags & 8) end += end + 4 <= cdOff && b.readUInt32LE(end) === 0x08074b50 ? 16 : 12; // data descriptor
    if (end > cdOff) return null;
    e.end = end;
  }
  const order = [...entries].sort((x, y) => x.lho - y.lho);
  let pos = 0;
  for (const e of order) { if (e.lho !== pos) return null; pos = e.end; }
  if (pos !== cdOff) return null;
  for (const e of entries) { delete e.nameBytes; delete e.end; }
  return entries;
}
// Entry names from a ZIP central directory; null if missing/truncated/ZIP64/inconsistent (see zipDirectory).
export function zipCentralDirectoryNames(b) {
  const e = zipDirectory(b);
  return e ? e.map((x) => x.name) : null;
}
// Every name in ANY local or central header signature found anywhere in the bytes — a raw scan that does
// not trust the directory (backs up the directory walk the way the raw vbaProject search does).
function rawHeaderNames(b) {
  const out = [];
  for (const [sig, nlAt, nameAt] of [[SIG.lfh, 26, 30], [SIG.cdh, 28, 46]]) {
    for (let i = b.indexOf(sig); i >= 0; i = b.indexOf(sig, i + 1)) {
      if (i + nameAt > b.length) break;
      const nl = b.readUInt16LE(i + nlAt);
      if (nl && i + nameAt + nl <= b.length) out.push(b.toString("latin1", i + nameAt, i + nameAt + nl));
    }
  }
  return out;
}
// The (inflated) bytes of one entry, charged to the per-upload inflate budget. Throws a local refusal when
// the entry can't be read within min(ZIP_PART_MAX, what is left of ZIP_INFLATE_BUDGET) (fail closed).
function zipEntryData(ctx, b, e, what) {
  const raw = b.subarray(e.dataAt, e.dataAt + e.csize);
  const cap = Math.min(ZIP_PART_MAX, ctx.left);
  let out = null, tooBig = false;
  if (e.method === 0) { if (raw.length <= cap) out = raw; else tooBig = true; }
  else if (e.method === 8) {
    try { out = inflateRawSync(raw, { maxOutputLength: cap }); } catch (err) { tooBig = err?.code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError; }
  }
  if (!out) {
    if (tooBig && cap < ZIP_PART_MAX) throw declined(ctx.name, `document that inflates past the ${ZIP_INFLATE_BUDGET / MEDIA_MB} MiB inspection budget (${e.name})`);
    if (tooBig) throw declined(ctx.name, `document with a ${what} that inflates past the ${ZIP_PART_MAX / MEDIA_MB} MiB per-part cap (${e.name})`);
    throw declined(ctx.name, `document with an unreadable ${what} (${e.name})`);
  }
  ctx.left -= out.length;
  return out;
}

// Review round 3 (must-fix 1): an inspected XML part must be UTF-8 — no UTF-16/32 byte-order mark, no NUL
// byte, valid UTF-8, no `encoding=` other than UTF-8 in the XML declaration, and no <!ENTITY declarations.
// A UTF-16 part decoded as UTF-8 is garbage to the scans below, but Office/LibreOffice read it fine.
const XML_BAD_BOMS = [["UTF-32 BE", [0x00, 0x00, 0xfe, 0xff]], ["UTF-32 LE", [0xff, 0xfe, 0x00, 0x00]], ["UTF-16 BE", [0xfe, 0xff]], ["UTF-16 LE", [0xff, 0xfe]]];
function xmlPartText(ctx, data, part) {
  for (const [what, bom] of XML_BAD_BOMS) if (startsWith(data, bom)) throw declined(ctx.name, `document with a non-UTF-8 (${what}) XML part (${part})`);
  const body = startsWith(data, [0xef, 0xbb, 0xbf]) ? data.subarray(3) : data;
  if (body.includes(0)) throw declined(ctx.name, `document with a NUL byte in an XML part — UTF-16/32? (${part})`);
  let t;
  try { t = new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { throw declined(ctx.name, `document with an XML part that is not valid UTF-8 (${part})`); }
  const decl = t.match(/^\s*<\?xml\b([^]*?)\?>/i);
  const enc = decl && decl[1].match(/\bencoding\s*=\s*(["'])([^"']*)\1/i);
  if (decl && /\bencoding\b/i.test(decl[1]) && !(enc && /^\s*utf-?8\s*$/i.test(enc[2]))) throw declined(ctx.name, `document with an XML part declared in a non-UTF-8 encoding (${part})`);
  if (/<!ENTITY\b/i.test(t)) throw declined(ctx.name, `document with an XML entity declaration (${part})`);
  return t;
}
// XML numeric character references decoded so `&#69;xternal` can't hide `External` from the ODF scans.
const xmlText = (t) => t.replace(/&#x([0-9a-f]+);|&#([0-9]+);/gi, (_, h, d) => { try { return String.fromCodePoint(h ? parseInt(h, 16) : Number(d)); } catch { return ""; } });
const XML_NAMED = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
// One XML attribute value with its references decoded (numeric + the five predefined names); null for an
// undeclared entity (a fatal XML error — callers fail closed).
function xmlAttrValue(v) {
  let bad = false;
  const out = v.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][\w.-]*));/gi, (_, h, d, n) => {
    if (n) { const c = XML_NAMED[n]; if (c === undefined) bad = true; return c ?? ""; }
    try { return String.fromCodePoint(h ? parseInt(h, 16) : Number(d)); } catch { bad = true; return ""; }
  });
  if (bad || /&(?!(?:#x[0-9a-f]+|#[0-9]+|[a-z][\w.-]*);)/i.test(v)) return null; // bare '&' is malformed XML
  return out.replace(/[\t\n\r]/g, " "); // attribute-value normalisation
}
// Review round 3 (must-fix 2): the start tags of a .rels part, tokenised quote-aware (a `>` inside a quoted
// Target no longer ends the tag). Comments, CDATA and processing instructions are skipped; a DOCTYPE (OPC
// forbids DTDs), an unterminated construct or a malformed attribute fails closed. → [{ name, attrs: [[n, v]] }]
export function xmlStartTags(t) {
  const tags = [];
  const bad = (why) => { throw new Error(why); };
  let i = 0;
  const ws = (c) => c === " " || c === "\t" || c === "\n" || c === "\r";
  while ((i = t.indexOf("<", i)) >= 0) {
    if (t.startsWith("<!--", i)) { const j = t.indexOf("-->", i + 4); if (j < 0) bad("unterminated comment"); i = j + 3; continue; }
    if (t.startsWith("<![CDATA[", i)) { const j = t.indexOf("]]>", i + 9); if (j < 0) bad("unterminated CDATA"); i = j + 3; continue; }
    if (t.startsWith("<?", i)) { const j = t.indexOf("?>", i + 2); if (j < 0) bad("unterminated processing instruction"); i = j + 2; continue; }
    if (t.startsWith("<!", i)) bad("DOCTYPE or markup declaration");
    if (t.startsWith("</", i)) { const j = t.indexOf(">", i + 2); if (j < 0) bad("unterminated end tag"); i = j + 1; continue; }
    let j = i + 1;
    while (j < t.length && !ws(t[j]) && t[j] !== "/" && t[j] !== ">") j++;
    const name = t.slice(i + 1, j);
    if (!name || /["'<=]/.test(name)) bad("malformed tag name");
    const attrs = [];
    for (;;) {
      while (j < t.length && ws(t[j])) j++;
      if (j >= t.length) bad("unterminated start tag");
      if (t[j] === ">") { j++; break; }
      if (t[j] === "/") { if (t[j + 1] !== ">") bad("malformed empty-element tag"); j += 2; break; }
      const a0 = j;
      while (j < t.length && !ws(t[j]) && t[j] !== "=" && t[j] !== ">" && t[j] !== "/" && t[j] !== "<" && t[j] !== '"' && t[j] !== "'") j++;
      const an = t.slice(a0, j);
      if (!an) bad("malformed attribute");
      while (j < t.length && ws(t[j])) j++;
      if (t[j] !== "=") bad("attribute without a value");
      j++;
      while (j < t.length && ws(t[j])) j++;
      const q = t[j];
      if (q !== '"' && q !== "'") bad("unquoted attribute value");
      const end = t.indexOf(q, j + 1);
      if (end < 0) bad("unterminated attribute value");
      const raw = t.slice(j + 1, end);
      if (raw.includes("<")) bad("'<' in an attribute value");
      const v = xmlAttrValue(raw);
      if (v === null) bad("undeclared entity in an attribute value");
      attrs.push([an, v]);
      j = end + 1;
      if (j < t.length && !ws(t[j]) && t[j] !== ">" && t[j] !== "/") bad("attributes not separated by whitespace");
    }
    tags.push({ name, attrs });
    i = j;
  }
  return tags;
}
const localName = (n) => n.toLowerCase().split(":").pop();
// The refused kind of the first External relationship of an EXTERNAL_REL_TYPES type in a .rels text, or null.
// Every TargetMode / Type attribute counts (a duplicate is malformed XML; fail closed on any of them).
export function externalRelationship(t) {
  for (const tag of xmlStartTags(t)) {
    if (localName(tag.name) !== "relationship") continue;
    const vals = (n) => tag.attrs.filter(([a]) => localName(a) === n).map(([, v]) => v.trim());
    if (!vals("targetmode").some((m) => m.toLowerCase() === "external")) continue;
    for (const ty of vals("type")) { const m = ty.match(EXTERNAL_REL_TYPES); if (m) return m[1]; }
  }
  return null;
}
const EXTERNAL_REL_TYPES = /\/(attachedTemplate|oleObject|frame|subDocument|control|package)$/i;

// Executables / scripts carried inside a document container: by entry name (any path segment's extension)
// and by the entry's first (inflated) bytes — MZ (PE/DOS), ELF, Mach-O (32/64-bit either byte order, fat), "#!",
// and (round 3) an OLE compound file (legacy .doc/.xls/.ppt or an embedded OLE object).
export const CONTAINER_EXEC_EXTS = Object.freeze(["exe", "dll", "com", "scr", "bat", "cmd", "ps1", "vbs", "js", "jse", "wsf", "msi", "jar", "sh", "app", "dmg", "lnk", "hta", "cpl", "pif"]);
// Macro-enabled Office formats, refused as embedded parts (review round 3).
export const CONTAINER_MACRO_EXTS = Object.freeze(["docm", "dotm", "xlsm", "xltm", "xlam", "xlsb", "pptm", "potm", "ppsm", "ppam", "sldm"]);
// Embedded parts that are (or claim to be) ZIP packages — inspected recursively as OOXML/ODF.
const NESTED_ZIP_EXTS = ["docx", "dotx", "xlsx", "xltx", "pptx", "potx", "ppsx", "odt", "ods", "odp", "odg", "odf", "odc", "ott", "ots", "otp", "zip"];
const EXEC_MAGICS = [
  ["Windows executable (MZ)", [0x4d, 0x5a]],
  ["ELF executable", [0x7f, 0x45, 0x4c, 0x46]],
  ["Mach-O executable", [0xfe, 0xed, 0xfa, 0xce]], ["Mach-O executable", [0xce, 0xfa, 0xed, 0xfe]],
  ["Mach-O executable", [0xfe, 0xed, 0xfa, 0xcf]], ["Mach-O executable", [0xcf, 0xfa, 0xed, 0xfe]],
  ["Mach-O universal binary", [0xca, 0xfe, 0xba, 0xbe]], ["Mach-O universal binary", [0xbe, 0xba, 0xfe, 0xca]],
  ["script (#!)", [0x23, 0x21]],
  ["legacy OLE compound file / embedded OLE object", [0xd0, 0xcf, 0x11, 0xe0]],
];
function segExtIn(n, list) {
  for (const seg of n.toLowerCase().replace(/\\/g, "/").split("/")) {
    const i = seg.lastIndexOf(".");
    const ext = i >= 0 ? seg.slice(i + 1).trim() : "";
    if (ext && list.includes(ext)) return ext;
  }
  return null;
}

// Review round 3 (should-fix S1b): a streaming raw-DEFLATE decoder that stops after `want` output bytes, so
// reading an entry's magic costs a few hundred input bytes instead of inflating up to ZIP_PART_MAX. It reads
// at most HEAD_INPUT_MAX compressed bytes; → Buffer (shorter only when the stream itself ends) | null when
// the stream is malformed, truncated, or needs more input than that (callers fail closed).
const HEAD_INPUT_MAX = 64 * 1024;
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function huffman(lengths) {
  const count = new Array(16).fill(0);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  let left = 1;
  for (let len = 1; len < 16; len++) { left = (left << 1) - count[len]; if (left < 0) throw new Error("over-subscribed code"); }
  const offs = new Array(16).fill(0);
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + count[len];
  const symbol = new Array(lengths.length);
  lengths.forEach((l, s) => { if (l) symbol[offs[l]++] = s; });
  return { count, symbol };
}
const FIXED = (() => {
  const l = new Array(288);
  for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return { lit: huffman(l), dist: huffman(new Array(30).fill(5)) };
})();
export function inflateHead(src, want = 8) {
  const limit = Math.min(src.length, HEAD_INPUT_MAX);
  let pos = 0, bitbuf = 0, bitcnt = 0;
  const out = [];
  const bits = (n) => {
    while (bitcnt < n) { if (pos >= limit) throw new Error("out of input"); bitbuf |= src[pos++] << bitcnt; bitcnt += 8; }
    const v = bitbuf & ((1 << n) - 1);
    bitbuf >>>= n; bitcnt -= n;
    return v;
  };
  const decode = (h) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const c = h.count[len];
      if (code - c < first) return h.symbol[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    throw new Error("bad code");
  };
  try {
    let last = 0;
    while (!last && out.length < want) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitbuf = 0; bitcnt = 0;
        if (pos + 4 > limit) throw new Error("out of input");
        const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8);
        if ((len ^ 0xffff) !== nlen) throw new Error("bad stored block");
        pos += 4;
        for (let k = 0; k < len && out.length < want; k++) { if (pos >= limit) throw new Error("out of input"); out.push(src[pos++]); }
        continue;
      }
      let lit, dist;
      if (type === 1) ({ lit, dist } = FIXED);
      else if (type === 2) {
        const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
        if (nlen > 286 || ndist > 30) throw new Error("bad counts");
        const cl = new Array(19).fill(0);
        for (let k = 0; k < ncode; k++) cl[CLORDER[k]] = bits(3);
        const clh = huffman(cl);
        const lens = [];
        while (lens.length < nlen + ndist) {
          const sym = decode(clh);
          if (sym < 16) lens.push(sym);
          else {
            let rep, val = 0;
            if (sym === 16) { if (!lens.length) throw new Error("repeat with no length"); val = lens[lens.length - 1]; rep = 3 + bits(2); }
            else if (sym === 17) rep = 3 + bits(3);
            else rep = 11 + bits(7);
            if (lens.length + rep > nlen + ndist) throw new Error("too many lengths");
            for (let k = 0; k < rep; k++) lens.push(val);
          }
        }
        if (!lens[256]) throw new Error("no end-of-block code");
        lit = huffman(lens.slice(0, nlen)); dist = huffman(lens.slice(nlen));
      } else throw new Error("bad block type");
      for (;;) {
        const sym = decode(lit);
        if (sym < 256) { out.push(sym); if (out.length >= want) break; continue; }
        if (sym === 256) break;
        const li = sym - 257;
        if (li >= 29) throw new Error("bad length");
        const len = LBASE[li] + bits(LEXT[li]);
        const di = decode(dist);
        if (di >= 30) throw new Error("bad distance");
        const d = DBASE[di] + bits(DEXT[di]);
        if (d > out.length) throw new Error("distance too far");
        for (let k = 0; k < len && out.length < want; k++) out.push(out[out.length - d]);
        if (out.length >= want) break;
      }
    }
  } catch { return null; }
  return Buffer.from(out.slice(0, want));
}
// First bytes of an entry's content (up to 8), or null when they can't be read (fail closed).
function zipEntryHead(b, e) {
  const raw = b.subarray(e.dataAt, e.dataAt + e.csize);
  if (e.method === 0) return raw.subarray(0, 8);
  if (e.method !== 8) return null;
  return inflateHead(raw, 8);
}

// Active-content checks on a classified OOXML/ODF ZIP (ctx: { name, left, entries, depth }). Throws a local
// refusal on the first hit. Embedded ZIP packages are classified and checked the same way, recursively,
// up to ZIP_MAX_NESTING levels, all sharing one ZIP_INFLATE_BUDGET and one ZIP_MAX_ENTRIES count.
function checkZipActiveContent(b, entries, mime, ctx) {
  const name = ctx.name;
  ctx.entries += entries.length;
  if (ctx.entries > ZIP_MAX_ENTRIES) throw declined(name, `document with more than ${ZIP_MAX_ENTRIES} ZIP entries`);
  for (const n of [...entries.map((e) => e.name), ...rawHeaderNames(b)]) {
    const ext = segExtIn(n, CONTAINER_EXEC_EXTS);
    if (ext) throw declined(name, `document containing an executable or script (${n})`);
    const lower = n.toLowerCase().replace(/\\/g, "/");
    const base = lower.split("/").pop();
    if (base.startsWith("vbaproject")) throw declined(name, "Office file containing macros (vbaProject.bin)");
    if (segExtIn(n, CONTAINER_MACRO_EXTS)) throw declined(name, `Office file containing a macro-enabled document (${n})`);
    if (/(^|\/)(basic|scripts)\//.test(lower)) throw declined(name, `OpenDocument file containing macros (${n})`);
    if (/(^|\/)(macrosheets|dialogsheets)\//.test(lower)) throw declined(name, `Office file containing Excel 4.0 macro sheets (${n})`);
    if (/(^|\/)activex\//.test(lower)) throw declined(name, `Office file containing ActiveX controls (${n})`);
    if (base.startsWith("oleobject") || /(^|\/)embeddings\/[^/]*\.bin$/.test(lower)) throw declined(name, `Office file containing an embedded OLE object (${n})`);
  }
  if (b.toString("latin1").toLowerCase().includes("vbaproject")) throw declined(name, "Office file containing macros (vbaProject.bin)");
  const nested = [];
  for (const e of entries) {
    if (e.name.endsWith("/") && e.csize === 0) continue; // directory entry
    const head = zipEntryHead(b, e);
    if (!head) throw declined(name, `document with an unreadable entry (${e.name})`);
    for (const [what, sig] of EXEC_MAGICS) if (startsWith(head, sig)) throw declined(name, `document containing a ${what} (${e.name})`);
    const zipHead = startsWith(head, SIG.lfh) || startsWith(head, SIG.eocd);
    if (zipHead || segExtIn(e.name, NESTED_ZIP_EXTS)) nested.push(e);
  }
  for (const e of nested) {
    if (ctx.depth >= ZIP_MAX_NESTING) throw declined(name, `document with embedded documents nested more than ${ZIP_MAX_NESTING} deep (${e.name})`);
    const inner = zipEntryData(ctx, b, e, "embedded document");
    const child = { ...ctx, depth: ctx.depth + 1 };
    try { classifyZipIn(inner, child, `embedded ${e.name}`); } finally { ctx.left = child.left; ctx.entries = child.entries; }
  }
  if (ODF_MIMES.includes(mime)) {
    // Every content.xml / styles.xml, in any folder ("Object 1/content.xml" for embedded objects too).
    for (const e of entries) {
      const base = e.name.toLowerCase().replace(/\\/g, "/").split("/").pop();
      if (base !== "content.xml" && base !== "styles.xml") continue;
      const t = xmlText(xmlPartText(ctx, zipEntryData(ctx, b, e, "XML part"), e.name));
      if (/<[\w.-]*:?event-listeners?\b/i.test(t)) throw declined(name, `OpenDocument file with event listeners / macro bindings (${e.name})`);
      if (/vnd\.sun\.star\.script:|macro:\/\//i.test(t)) throw declined(name, `OpenDocument file referencing a macro (${e.name})`);
    }
    return;
  }
  for (const e of entries) {
    if (!e.name.toLowerCase().endsWith(".rels")) continue;
    const t = xmlPartText(ctx, zipEntryData(ctx, b, e, "relationships part"), e.name);
    let kind;
    try { kind = externalRelationship(t); } catch (err) { throw declined(name, `Office file with a malformed relationships part — ${err.message} (${e.name})`); }
    if (kind) throw declined(name, `Office file with an external ${kind} reference (${e.name})`);
  }
}

// The OOXML/ODF type of ZIP bytes b (strict directory + exactly one type), then the active-content checks.
function classifyZipIn(b, ctx, what = "") {
  const name = ctx.name, inner = what ? `${what}: ` : "";
  const entries = zipDirectory(b);
  if (!entries) throw declined(name, `${inner}ZIP with an unreadable or inconsistent directory`);
  const has = (want) => entries.some((e) => e.name.toLowerCase() === want.toLowerCase());
  const found = [];
  if (has("[Content_Types].xml")) for (const [part, mime] of OOXML_MAIN_PARTS) if (has(part)) found.push(mime);
  const mt = entries.find((e) => e.name === "mimetype");
  if (mt && mt.method === 0 && mt.csize <= 128) {
    const value = b.toString("latin1", mt.dataAt, mt.dataAt + mt.csize);
    if (ODF_MIMES.includes(value) && entries.some((e) => e.name === "content.xml") && entries.some((e) => e.name === "META-INF/manifest.xml")) found.push(value);
  }
  if (found.length === 0) throw declined(name, `${inner}zip archive — not a Word, Excel, PowerPoint or OpenDocument file`);
  if (found.length > 1) throw declined(name, `${inner}zip archive that claims more than one document type (${found.map((m) => SNIFFED_EXT.get(m)).join(", ")})`);
  checkZipActiveContent(b, entries, found[0], ctx);
  return found[0];
}

// OOXML/ODF type of a ZIP, decided from its central directory, or throws (plain/ambiguous zip, macros,
// active content, unreadable or inconsistent directory). Mirrors buzz-cli classify_zip_container:
//  - OOXML: [Content_Types].xml plus exactly one of word/document.xml, xl/workbook.xml, ppt/presentation.xml;
//  - ODF: a stored `mimetype` entry holding exactly the odt/ods/odp type, plus content.xml and META-INF/manifest.xml.
// Embedded OOXML/ODF packages must pass the same test (review round 3); ODF embedded objects are any of
// odt/ods/odp or chart/formula/drawing objects — nested, so classified loosely as "any ZIP document type".
export function classifyZip(b, name = "file.zip") {
  return classifyZipIn(b, { name, left: ZIP_INFLATE_BUDGET, entries: 0, depth: 0 });
}

// Review round 3 (S3): more element names (matched as `<name` not followed by a name character), schemes
// matched after HTML-entity decoding, and any `on…=` attribute inside a `<tag …>`.
const MARKUP_TAGS = ["form", "base", "input", "math", "frame", "frameset", "applet", "portal"];
const MARKUP_SCHEMES = ["javascript:", "vbscript:", "data:text/html", "data:image/svg", "data:application/xhtml"];
const HTML_NAMED = { colon: ":", tab: "\t", newline: "\n", sol: "/", lpar: "(", rpar: ")", period: ".", comma: ",", excl: "!", quest: "?", num: "#", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", equals: "=", semi: ";", bsol: "\\" };
// HTML character references decoded the way a browser would in an attribute: decimal/hex with or without
// the trailing ';', and the named references that matter for a scheme (unknown names are left as-is).
export function decodeHtmlEntities(t) {
  return t.replace(/&#x([0-9a-f]+);?|&#([0-9]+);?|&([a-z]+);?/gi, (m, h, d, n) => {
    if (n) return HTML_NAMED[n.toLowerCase()] ?? m;
    const cp = h ? parseInt(h, 16) : Number(d);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
  });
}
// The first `on<name>=` inside something tag-like, or null. A tag starts at `<name` followed by whitespace or
// '/' and ends at the first `>` outside a quoted attribute value (`<p title="a>b" onclick=x>` is one tag), or
// at the end of the text. The WHOLE tag is searched — quoted values included (fail closed). One linear pass:
// the scan resumes after each tag's end.
export function markupEventHandler(lower) {
  const n = lower.length;
  const start = /<[a-z][a-z0-9-]*[\s/]/y;
  const ws = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  for (let i = lower.indexOf("<"); i >= 0 && i < n; i = lower.indexOf("<", i)) {
    start.lastIndex = i;
    if (!start.test(lower)) { i++; continue; }
    let end = n;
    for (let j = start.lastIndex - 1; j < n; j++) {
      const c = lower[j];
      if (c === ">") { end = j; break; }
      if (c !== "=") continue;
      let k = j + 1;
      while (k < n && ws(lower[k])) k++;
      if (lower[k] === '"' || lower[k] === "'") { const q = lower.indexOf(lower[k], k + 1); j = q < 0 ? n : q; } else j = k - 1;
    }
    const h = /[\s/"'](on[a-z]+)\s*=/.exec(lower.slice(i, end));
    if (h) return h[1];
    i = end + 1;
  }
  return null;
}
// Plain-text check for txt/csv/md/json (no magic bytes to sniff). The WHOLE file is scanned for markup.
export function checkAttachmentText(b, ext, name = `file.${ext}`) {
  let body = startsWith(b, [0xef, 0xbb, 0xbf]) ? b.subarray(3) : b;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { throw declined(name, `.${ext} that is not valid UTF-8 text`); }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(text)) throw declined(name, `.${ext} containing control characters`);
  if (text.trimStart().startsWith("<")) throw declined(name, `.${ext} that starts with markup`);
  if (text.startsWith("#!")) throw declined(name, `.${ext} that is a script (#!)`);
  const lower = text.toLowerCase();
  const hit = MARKUP_MARKERS.find((m) => lower.includes(m)) || MARKUP_TAGS.find((t) => new RegExp(`<${t}(?![a-z0-9-])`).test(lower));
  if (hit) throw declined(name, `.${ext} containing HTML/XML markup (${hit.startsWith("<") || hit.includes(":") ? hit : `<${hit}`})`);
  const handler = markupEventHandler(lower);
  if (handler) throw declined(name, `.${ext} containing an HTML event-handler attribute (${handler}=)`);
  const decoded = decodeHtmlEntities(lower).replace(/[\t\n\r]/g, "").toLowerCase();
  const scheme = MARKUP_SCHEMES.find((m) => decoded.includes(m));
  if (scheme) throw declined(name, `.${ext} containing a script URL (${scheme}, after decoding HTML entities)`);
  if (ext === "json") { try { JSON.parse(text); } catch { throw declined(name, ".json that is not valid JSON"); } }
}

// Decide from the bytes whether `name` may be uploaded. `read(start, len)` returns a Buffer of the
// file (the caller reads from the already-checked fd). → { mime, kind } | throws a local refusal.
// The whole file is read only for ZIP-based Office files and text (both ≤100 MB, size-checked first).
export function classifyAttachment({ name, size, read }) {
  const display = String(name).split(/[\\/]/).pop();
  const head = read(0, Math.min(size, 4096));
  const sniffed = sniffHead(head);
  const capped = (mime, kind) => { mediaCapCheck(display, size, mime); return { mime, kind }; };
  if (sniffed && ATTACH_IMAGE_MIMES.includes(sniffed)) return capped(sniffed, mediaCapKind(sniffed));
  if (sniffed === "video/mp4") return capped(sniffed, "video");
  if (sniffed === "iso-bmff") throw declined(display, "ISO-BMFF media that is not mp4");
  if (sniffed === "application/pdf") return capped(sniffed, "file");
  if (size > MEDIA_CAPS.file) mediaCapCheck(display, size, OCTET_STREAM); // throws before a whole-file read
  if (sniffed === "zip") return capped(classifyZip(read(0, size), display), "file");
  const ext = localExt(display);
  if (!TEXT_EXTS.has(ext)) throw declined(display, "unrecognised content; plain text must be .txt, .csv, .md or .json");
  checkAttachmentText(read(0, size), ext, display);
  return capped(OCTET_STREAM, "file");
}

export function mediaCapKind(mime) { return mime === "image/gif" ? "gif" : mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : "file"; }
// Throws a DISTINGUISHABLE local-refusal error if `size` exceeds the per-type cap; else returns
// {mime,cap,kind}. `mime` is the SNIFFED type (classifyAttachment) — never derived from the extension.
export function mediaCapCheck(filename, size, mime = OCTET_STREAM) {
  const kind = mediaCapKind(mime);
  const cap = MEDIA_CAPS[kind];
  if (size > cap)
    throw new Error(`buzz_post: attachment declined LOCALLY — ${String(filename).split(/[\\/]/).pop()} is ${(size / MEDIA_MB).toFixed(1)} MB, over the ${(cap / MEDIA_MB) | 0} MB ${kind} cap (a shim pre-flight limit, NOT a server 413).`);
  return { mime, cap, kind };
}

// Clean a local path into the name other people see: basename, NFC, no Cf (incl. bidi U+202A–202E,
// U+2066–2069, U+200E/F, U+061C, zero-width, BOM), no C0/C1, no / or \, no line/paragraph separators
// (U+2028/2029) or invisible Hangul/Braille fillers (U+115F, U+1160, U+3164, U+FFA0, U+2800), trimmed of
// dots/spaces, and a reserved Windows device name (CON, PRN, AUX, NUL, COM0-9, LPT0-9, CONIN$, CONOUT$ —
// with or without an extension) prefixed with "_".
const INVISIBLE_FILLERS = /[\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]/gu;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)\s*(\.|$)/i;
const avoidReservedName = (n) => (WINDOWS_RESERVED.test(n) ? `_${n}` : n);
export function sanitizeAttachmentName(p) {
  const base = String(p ?? "").split(/[\\/]/).pop();
  const cleaned = base.normalize("NFC").replace(/[\p{Cc}\p{Cf}\\/]/gu, "").replace(INVISIBLE_FILLERS, "").replace(/^[\s.]+|[\s.]+$/gu, "");
  return cleaned ? avoidReservedName(cleaned) : "file";
}
// The extension a posted file gets, from the LOCAL classification (classifyAttachment) — never the
// relay's descriptor. Text (octet-stream) keeps its txt/csv/md/json extension; anything else throws
// (no ".txt" fallback).
export function attachmentExtFor(mime, localName = "") {
  if (SNIFFED_EXT.has(mime)) return SNIFFED_EXT.get(mime);
  const media = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "video/mp4": "mp4" }[mime];
  if (media) return media;
  const ext = localExt(sanitizeAttachmentName(localName));
  if (mime === OCTET_STREAM && TEXT_EXTS.has(ext)) return ext;
  throw new Error(`buzz_post: no display name for ${sanitizeAttachmentName(localName)} — type ${JSON.stringify(String(mime))} is not one the shim classified (refusing rather than guessing an extension).`);
}
// The posted filename: sanitised, extension forced to the locally classified type, ≤120 bytes.
export function attachmentDisplayName(p, mime) {
  const name = sanitizeAttachmentName(p);
  const i = name.lastIndexOf(".");
  const stem0 = i > 0 ? name.slice(0, i) : name;
  const ext = i > 0 ? name.slice(i + 1).toLowerCase() : "";
  let forced = attachmentExtFor(mime, name);
  if (mime === "image/jpeg" && (ext === "jpg" || ext === "jpeg")) forced = ext;
  let stem = stem0.replace(/^[\s.]+|[\s.]+$/gu, "") || "file";
  const budget = ATTACH_MAX_NAME_BYTES - forced.length - 2; // -1 for ".", -1 for a possible "_" prefix
  while (Buffer.byteLength(stem) > budget) stem = [...stem].slice(0, -1).join("");
  return avoidReservedName(`${stem.trimEnd() || "file"}.${forced}`);
}
// Accept the relay's upload descriptor only if the MIME it stored equals the shim's own classification,
// or is application/zip for a file the shim classified as OOXML/ODF (the relay sniffs only a 4 KiB
// prefix). Anything else (including a missing type) → throws; the caller posts nothing.
// Mirrors buzz-cli check_descriptor_mime.
export function checkDescriptorMime(stored, classified, name = "file") {
  const s = String(stored ?? "");
  if (s && (s === classified || (s === ZIP_MIME && ZIP_DOCUMENT_MIMES.includes(classified)))) return true;
  throw new Error(`buzz_post: upload of ${sanitizeAttachmentName(name)} refused — the relay stored it as ${JSON.stringify(s || "(no type)")} but the shim classified it as ${JSON.stringify(String(classified))}; not posting it (the uploaded blob is left unreferenced).`);
}
// Extensions the relay issues for /media/<sha>.<ext> (buzz-media validation.rs mime_to_ext +
// file_mime_to_ext, html excluded per the ruling, plus the "bin" fallback).
export const RELAY_MEDIA_EXTS = Object.freeze(["jpg", "png", "gif", "webp", "mp4", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "epub", "zip", "gz", "tar", "7z", "rar", "bz2", "xz", "zst", "mp3", "m4a", "flac", "wav", "ogg", "aac", "opus", "mov", "webm", "mkv", "json", "csv", "txt", "bin"]);
// Validate an attachment URL's last path segment before it is fetched: exactly "<64 lowercase hex>"
// optionally ".<ext>", the sha equal to the imeta x, no query/fragment-bearing or encoded tricks. In
// hosted mode the extension must also be in RELAY_MEDIA_EXTS. → "<sha>[.<ext>]" | throws.
export function parseMediaShaExt(url, sha256, { hosted = false } = {}) {
  let path;
  try { path = new URL(String(url)).pathname; } catch { throw new Error("attachment url is not a URL — refusing"); }
  const seg = path.split("/").pop();
  const m = /^([0-9a-f]{64})(?:\.([a-z0-9]{1,8}))?$/.exec(seg);
  if (!m) throw new Error("attachment url is not /media/<sha256>[.<ext>] — refusing");
  if (m[1] !== String(sha256 || "").toLowerCase()) throw new Error("attachment url sha256 ≠ imeta x — refusing");
  if (hosted && m[2] && !RELAY_MEDIA_EXTS.includes(m[2])) throw new Error(`attachment extension .${m[2]} is not one the relay issues — refusing`);
  return seg;
}
// Escape markdown link-label metacharacters \ [ ] ( ) < > so a name can't break out of its link.
export function escapeLinkLabel(s) { return String(s).replace(/[\\[\]()<>]/g, (c) => `\\${c}`); }
// The message-body line for an uploaded blob: images/video stay a bare URL (rendered from imeta);
// every other file is a named [filename](url) link.
export function attachmentContentLine({ url, mime, filename }) {
  const m = String(mime || "");
  if (m.startsWith("image/") || m.startsWith("video/")) return String(url);
  return `[${escapeLinkLabel(filename || "file")}](${url})`;
}

function normalizePubkey(v) {
  const s = (v || "").trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase();
  if (s.startsWith("npub")) {
    try { const d = nip19.decode(s); if (d.type === "npub") return d.data; } catch { /* fall through */ }
  }
  return null;
}

// v0.2.32-pre: Ekam's `400 kind_not_allowed` names the kinds it DOES sign in error_description
// (format not contractual). Pull them out defensively: an explicit array field if Ekam ever sends
// one, else the first {…} / […] / (…) group holding only integers, else the integers after the
// nearest "allow…" word that is followed by a list (up to the next . ; newline or "("). Only 0..65535 count (Nostr kinds). Anything else → null; never throws.
export function parseAllowedKinds(body) {
  try {
    const pick = (arr) => {
      const ks = [...new Set(arr.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 65535))].sort((a, b) => a - b);
      return ks.length ? ks : null;
    };
    if (body && typeof body === "object") {
      for (const f of ["allowed_kinds", "allowed"]) if (Array.isArray(body[f])) { const r = pick(body[f]); if (r) return r; }
    }
    const desc = typeof body === "string" ? body : (body && typeof body.error_description === "string" ? body.error_description : "");
    if (!desc) return null;
    const d = desc.slice(0, 4000);
    const ints = (t) => (t.match(/\d+/g) || []);
    for (const m of d.matchAll(/[{[(]([^{}[\]()]*)[}\])]/g)) {
      if (/^[\s\d,;|]+$/.test(m[1]) && ints(m[1]).length) return pick(ints(m[1]));
    }
    for (const at of [...d.matchAll(/allow\w*/gi)].reverse()) {
      const tail = d.slice(at.index + at[0].length).split(/[.;\n(]/, 1)[0];
      const r = /^[\s\w:=,|]*$/.test(tail) ? pick(ints(tail)) : null;
      if (r) return r;
    }
    return null;
  } catch { return null; }
}
// Printable, single-line, bounded echo of a server string (no control / bidi characters).
const echo = (t) => String(t).replace(/[\p{Cc}\p{Bidi_Control}\u200B-\u200F\u2028\u2029\uFEFF]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 160);
export function kindNotAllowedMessage(kind, body) {
  const allowed = parseAllowedKinds(body);
  const desc = body && typeof body === "object" ? body.error_description : body;
  const what = allowed ? `it currently allows {${allowed.join(", ")}}`
    : `it didn't say which kinds it allows${desc ? ` (Ekam said: "${echo(desc)}")` : ""}`;
  return `Ekam (your signing service) doesn't sign kind ${kind} yet; ${what}. Ask the Ekam owner to add it, or use an agent's own key. (wire-sign HTTP 400 kind_not_allowed)`;
}

// The SINGLE isolation boundary for the wire-sign wire format.
// CONTRACT CONFIRMED by ekam_agent (buzz-main 04:00, verified against ola-silicon/ekam#319):
//   Request : POST {base}/v1/me/wire-sign, `Authorization: Bearer <wire:sign-scoped token>`,
//             body {"event":{kind,tags,content}} — omit created_at (server-stamps,
//             anti-backdate), omit pubkey/id/sig (server fills from the escrowed key).
//   Response: 200 {"event": <fully-signed: kind,created_at,tags,content,pubkey,id,sig>,
//             "pubkey":"<hex>"} — nsec never appears.
//   Errors  : 401 unauthorized (revoked/expired/no token, agent token, or wrong aud),
//             403 forbidden (missing wire:sign scope / suspended human),
//             400 kind_not_allowed, 503 escrow/Vault unavailable — {error,error_description}.
//             (v0.2.32-pre) 400 kind_not_allowed → kindNotAllowedMessage(): refused kind + Ekam's allowed set.
// Guarded to fail LOUD on any mismatch, so a wrong/unsigned event never passes silently.
export async function wireSign(base, token, template, fetchFn = fetch, { hosted = false } = {}) {
  const res = await fetchFn(`${base}/v1/me/wire-sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": shimUserAgent({ hosted }) },
    // {event:{...}} envelope; kind/tags/content ONLY — server stamps created_at and
    // fills pubkey/id/sig from the escrowed wire key.
    body: JSON.stringify({ event: { kind: template.kind, tags: template.tags || [], content: template.content ?? "" } }),
  });
  const text = await res.text();
  if (!res.ok) {
    // surface ekam's typed failures cleanly, with a hint pointing at the WHO-gate
    // (#319): a wire:sign-scoped, ISSUER-audience token is required — a general
    // human token 403s/401s. The scoped-token mint is a loadkey_v2 Phase-2 concern.
    let detail = text.slice(0, 200), j = null;
    try { j = JSON.parse(text); detail = j.error_description || j.error || detail; } catch { /* keep raw */ }
    // ekam-scope-reissue: a token refused for a disallowed scope at use. Fixed message, no Ekam text echoed.
    if (j && typeof j === "object" && isEkamScopeDisallowed(typeof j.error === "string" ? j.error : null, typeof j.error_description === "string" ? j.error_description : "")) {
      const err = ekamScopeError(); err.status = res.status; err.ekamError = j.error;
      throw err;
    }
    if (res.status === 400 && j && typeof j === "object" && j.error === "kind_not_allowed") {
      const err = new Error(kindNotAllowedMessage(template.kind, j));
      err.code = "kind_not_allowed"; err.kind = template.kind; err.allowedKinds = parseAllowedKinds(j);
      throw err;
    }
    const hint = res.status === 403 ? " (token likely missing the wire:sign scope, or human suspended)"
               : res.status === 401 ? " (token revoked/expired, or wrong audience — must be minted resource=ISSUER)"
               : res.status === 503 ? " (escrow/Vault unavailable — transient)"
               : "";
    const err = new Error(`wire-sign kind ${template.kind} -> HTTP ${res.status}: ${detail}${hint}`);
    err.status = res.status; err.ekamError = j && typeof j === "object" && typeof j.error === "string" ? j.error : null; // v0.2.35: typed, for hosted mapping
    throw err;
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new Error(`wire-sign returned non-JSON (contract mismatch): ${text.slice(0, 160)}`); }
  const ev = parsed.event; // confirmed envelope: {event, pubkey}
  if (!ev || !ev.id || !ev.sig || !ev.pubkey)
    throw new Error(`wire-sign response missing event.id/sig/pubkey (contract mismatch): ${text.slice(0, 160)}`);
  if (ev.kind !== template.kind)
    throw new Error(`wire-sign kind mismatch: asked ${template.kind}, got ${ev.kind}`);
  return ev;
}

/**
 * Resolve the shim's signer. Wire mode iff BUZZ_WIRE_SIGN is truthy AND a human
 * token is present; otherwise the existing local key path (fully unchanged).
 * Returns { mode, pubkey, canSign(kind), async sign({kind,tags,content}) }.
 * `opts.env` / `opts.fetch` injectable for tests; other opts pass to resolveKey.
 */
export async function resolveSigner(opts = {}) {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetch ?? fetch;

  const wantWire = /^(1|true|yes|on)$/i.test((env.BUZZ_WIRE_SIGN || "").trim());

  if (wantWire) {
    const base = ekamBase(env);
    // Wire mode needs the USER's pubkey up front — the membership query (#p),
    // @-mention self p-tags, and whoami all need it BEFORE any event is signed.
    // It's captured automatically at login (persisted alongside the refresh), so a
    // non-dev user never handles a key; BUZZ_USER_PUBKEY is only an override. Fail
    // CLOSED if neither is present: never guess or mint an identity.
    const pubkey = normalizePubkey(env.BUZZ_USER_PUBKEY) || wirePubkeyGet(wirePersistId(env));
    if (!pubkey)
      throw new Error("buzz-mcp: wire mode has no user identity yet — run the one-time login (it captures your pubkey), or set BUZZ_USER_PUBKEY.");
    // stdio wire signer: keep the refresh family alive from process start (Ekam 7-day sliding idle limit).
    // BUZZ_WIRE_STARTUP_KEEPALIVE=0 turns it off; opts.wireTokenOpts is a test seam (timing/log only).
    const wto = opts.wireTokenOpts || {};
    const tokens = makeWireTokenProvider(env, fetchFn, { ...wto, startupKeepAlive: wireStartupKeepAliveEnabled(env) ? (wto.startupKeepAlive ?? true) : false });
    if (!tokens.hasRefresh() && !tokens.hasStatic() && !tokens.needsSignIn())
      throw new Error("buzz-mcp: wire mode needs BUZZ_WIRE_REFRESH (+BUZZ_EKAM_CLIENT_ID) from the one-time wire:sign login, or a static BUZZ_EKAM_HUMAN_TOKEN — refusing to start.");
    return {
      mode: "wire",
      pubkey,
      canSign: (kind) => WIRE_ALLOWLIST.has(kind) && !NEVER_SIGN.has(kind),
      wipe() { tokens.stopKeepAlive(); /* wire mode holds no key; stop the keep-alive timers on shutdown */ },
      keepAlivePending: () => tokens.keepAlivePending(), // introspection for tests
      // v0.2.33: no encrypt-to-self in wire mode — the user's key is escrowed at Ekam and Ekam offers
      // no NIP-44 endpoint, so NIP-44 features (read state, private saved items) are agent-mode only.
      selfCipher: null,
      // Expose a valid wire:sign access token for authed Ekam reads (e.g. the
      // email→pubkey directory resolve) — same WHO-gate as signing, no new credential.
      ekamToken: () => tokens.get(false),
      ekamBase: () => base,
      async sign(template) {
        if (NEVER_SIGN.has(template.kind)) throw neverSignError(template.kind);
        if (!WIRE_ALLOWLIST.has(template.kind))
          throw new Error(`wire mode refuses kind ${template.kind} (allowlist {${[...WIRE_ALLOWLIST].sort((a, b) => a - b).join(", ")}})`);
        const token = await tokens.get(false);
        try {
          return await wireSign(base, token, template, fetchFn);
        } catch (e) {
          // ekam-scope-reissue: final — no re-mint, and the provider stops calling Ekam.
          if (e && e.code === "EKAM_SCOPE_DISALLOWED") throw tokens.scopeDisallowed();
          // token expired mid-life → one forced re-mint + retry (only if we can refresh).
          if (/HTTP 401/.test(e.message) && tokens.hasRefresh()) {
            try { return await wireSign(base, await tokens.get(true), template, fetchFn); }
            catch (e2) { if (e2 && e2.code === "EKAM_SCOPE_DISALLOWED") throw tokens.scopeDisallowed(); throw e2; }
          }
          throw e;
        }
      },
    };
  }

  // local (default): resolve a key and sign in-process — existing behavior, intact.
  const sk = await resolveKey(opts);
  const pubkey = getPublicKey(sk);
  let wiped = false;
  // v0.2.33: NIP-44 v2 encrypt-to-SELF (conversation key = ECDH(own sk, own pk)), used for NIP-RS read
  // state (kind 30078) and private NIP-51 saved items. The secret key never leaves this closure; the
  // derived conversation key is computed lazily, held only here, and zeroed by wipe(). Only three
  // narrow operations are exposed: encrypt/decrypt to self, and derive(label) = HMAC-SHA256(convKey,
  // label) for stable per-identity identifiers (read-state slot / client_id) that reveal nothing.
  let convKey = null;
  const ck = () => {
    if (wiped) throw new Error("signer: key already wiped (shutting down)");
    if (!convKey) convKey = nip44ConvKey(sk, pubkey);
    return convKey;
  };
  const selfCipher = Object.freeze({
    encrypt: (plaintext) => nip44Encrypt(plaintext, ck()),
    decrypt: (payload) => nip44Decrypt(payload, ck()),
    derive: (label) => Buffer.from(hmac(sha256, ck(), new TextEncoder().encode(String(label)))).toString("hex"),
  });
  return {
    mode: "local",
    pubkey,
    canSign: (kind) => !NEVER_SIGN.has(kind),
    selfCipher,
    // v0.2.31 (item 8): zero the in-memory secret key on shutdown. After wipe() the signer refuses
    // rather than signing with an all-zero key. (Best effort: JS strings the key passed through as
    // hex cannot be wiped; the Uint8Array the signer holds can.)
    wipe() { wiped = true; sk.fill(0); if (convKey) convKey.fill(0); },
    async sign(template) {
      if (wiped) throw new Error("signer: key already wiped (shutting down)");
      if (NEVER_SIGN.has(template.kind)) throw neverSignError(template.kind);
      return finalizeEvent(
        { kind: template.kind, created_at: template.created_at ?? now(), tags: template.tags || [], content: template.content ?? "" },
        sk,
      );
    },
  };
}

// ---- v0.2.35 hosted (multi-user HTTP) wire signer ----
// The hosted connector holds NO key and NO refresh token on disk. Each session gets a signer whose
// wire:sign access token comes from `getToken(force)` — an RFC 8693 token exchange of the person's
// own validated Ekam access token (http-server.mjs / hosted-auth.mjs), cached in memory per user.
// Same allowlist + NEVER_SIGN as the stdio wire signer, plus an identity binding: every event Ekam
// returns MUST carry the pubkey this session was bound to, or it is refused (never relayed).
// The one message a hosted user sees when Ekam can't sign for them because their Buzz identity isn't
// provisioned yet (they've never opened the Buzz app / signed in there with Ekam).
// ASSUMPTION (unverified against live Ekam): that state surfaces as 403 from /v1/me/wire-sign, or as
// one of these error codes from wire-sign / the token exchange. Ekam to confirm the exact codes.
export const BUZZ_APP_SIGNIN_MESSAGE = "Open the Buzz app once and sign in with Ekam, then try again.";
export const BUZZ_APP_SIGNIN_RE = /Open the Buzz app once and sign in with Ekam/;
const BUZZ_APP_SIGNIN_CODES = new Set(["not_governed", "no_wire_key", "wire_key_not_found", "wire_key_missing", "not_provisioned", "human_not_found", "user_not_provisioned", "buzz_identity_missing"]);
export function isBuzzAppSigninError({ status, error } = {}) {
  if (error && BUZZ_APP_SIGNIN_CODES.has(String(error))) return true;
  return status === 403 && !error; // bare 403 from wire-sign after a successful wire:sign exchange
}
export function buzzAppSigninError(cause) {
  const e = new Error(BUZZ_APP_SIGNIN_MESSAGE);
  e.code = "buzz_app_signin_required"; e.cause = cause;
  return e;
}

// Hosted: never surface Ekam's raw response body (it could echo a token) — keep only HTTP status + a
// well-formed error code. Typed kind_not_allowed and the not-provisioned message pass through.
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
export function hostedWireError(e, kind) {
  if (!e || e.code === "kind_not_allowed" || e.code === "buzz_app_signin_required" || e.code === "EKAM_SCOPE_DISALLOWED" || e.status == null) return e;
  const code = typeof e.ekamError === "string" && SAFE_CODE.test(e.ekamError) ? ` ${e.ekamError}` : "";
  const err = new Error(`wire-sign${kind != null ? ` kind ${kind}` : ""} -> HTTP ${e.status}${code} — Ekam could not sign; try again`);
  err.status = e.status; err.ekamError = code ? e.ekamError : null;
  return err;
}

export function makeHostedWireSigner({ pubkey, getToken, base, fetch: fetchFn = fetch } = {}) {
  const pk = normalizePubkey(pubkey);
  if (!pk) throw new Error("hosted signer: a 64-hex user pubkey is required");
  if (typeof getToken !== "function") throw new Error("hosted signer: getToken(force) is required");
  if (!base) throw new Error("hosted signer: the Ekam base URL is required");
  return {
    mode: "wire",
    hosted: true,
    pubkey: pk,
    canSign: (kind) => WIRE_ALLOWLIST.has(kind) && !NEVER_SIGN.has(kind),
    wipe() { /* holds no key */ },
    selfCipher: null,
    ekamToken: () => getToken(false),
    ekamBase: () => base,
    async sign(template) {
      if (NEVER_SIGN.has(template.kind)) throw neverSignError(template.kind);
      if (!WIRE_ALLOWLIST.has(template.kind))
        throw new Error(`wire mode refuses kind ${template.kind} (allowlist {${[...WIRE_ALLOWLIST].sort((a, b) => a - b).join(", ")}})`);
      let ev;
      // 403 (bare / "forbidden") or a not-provisioned code → the one friendly message; anything else unchanged.
      const mapped = (e) => (e && isBuzzAppSigninError({ status: e.status, error: e.ekamError === "forbidden" ? null : e.ekamError }) ? buzzAppSigninError(e) : hostedWireError(e, template.kind));
      try { ev = await wireSign(base, await getToken(false), template, fetchFn, { hosted: true }); }
      catch (e) {
        if (e.status !== 401 || e.code === "EKAM_SCOPE_DISALLOWED") throw mapped(e);
        try { ev = await wireSign(base, await getToken(true), template, fetchFn, { hosted: true }); } // one forced re-exchange
        catch (e2) { throw mapped(e2); }
      }
      if (String(ev.pubkey).toLowerCase() !== pk)
        throw new Error("wire-sign returned an event for a different identity than this session — refused, nothing was sent");
      return ev;
    },
  };
}

// Learn the person's pubkey without ever fetching key material: sign a throwaway NIP-98 (27235)
// for a non-routable URL and read the pubkey off the signed event (same probe as wirelogin.mjs).
// The event is never sent anywhere.
export async function probeWirePubkey(base, token, fetchFn = fetch) {
  const ev = await wireSign(base, token, { kind: 27235, tags: [["u", `${base}/whoami`], ["method", "GET"], ["payload", ""]], content: "" }, fetchFn, { hosted: true });
  const pk = normalizePubkey(ev.pubkey);
  if (!pk) throw new Error("wire-sign probe returned no usable pubkey");
  return pk;
}
