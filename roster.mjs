// roster.mjs — v0.2.38: buzz_doctor's channel-roster verdict (#1397 follow-up). PURE logic (no I/O, no keys),
// unit-tested in v038.test.mjs; buzz-mcp.mjs runs the probe and feeds the result in here.
//
// Contract (ola-silicon/buzz #1685, dbre's #1397 read 2026-11-09): a membership lookup that FAILED is never an
// empty roster. On the relay, a failed lookup is a WS REQ answered with CLOSED "error: …" or an HTTP /query
// answered 500 {"error":"internal server error"}; only a 2xx with an empty event array is a real empty roster.
// And an empty roster while reads + auth work is never "healthy": it is its own ROSTER EMPTY verdict.

const errText = (e) => String((e && (e.code || e.message)) || e || "error").slice(0, 140);

/**
 * Classify the doctor's roster probe ({kinds:[39002], "#p":[me]} over /query).
 * @param {{status?: number, text?: string, error?: unknown}} r
 * @returns {{state: "failed", detail: string} | {state: "empty"} | {state: "ok", count: number}}
 */
export function classifyRosterRead(r = {}) {
  if (r.error) return { state: "failed", detail: `the roster read errored (${errText(r.error)})` };
  const status = Number(r.status);
  if (!Number.isInteger(status)) return { state: "failed", detail: "the roster read returned no HTTP status" };
  if (status < 200 || status > 299) return { state: "failed", detail: `the roster read got HTTP ${status} from /query${status >= 500 ? " (a relay-side lookup failure, not an empty roster)" : ""}` };
  let body;
  try { body = JSON.parse(String(r.text ?? "")); } catch { return { state: "failed", detail: "the roster read returned a body that isn't JSON" }; }
  if (!Array.isArray(body)) {
    const e = body && typeof body === "object" && typeof body.error === "string" ? `: ${body.error.slice(0, 80)}` : "";
    return { state: "failed", detail: `the roster read returned an error object, not an event list${e}` };
  }
  // Relay framing that leaked into the body (a NIP-01 CLOSED, or an "error:" notice) is a failed read, never "no rows".
  for (const x of body) {
    if (Array.isArray(x) && (x[0] === "CLOSED" || x[0] === "NOTICE") && /^\s*error:/i.test(String(x[x.length - 1] ?? "")))
      return { state: "failed", detail: `the relay closed the roster read with an error (${String(x[x.length - 1]).slice(0, 80)})` };
    if (Array.isArray(x) && x[0] === "CLOSED") return { state: "failed", detail: "the relay closed the roster read before answering" };
    if (typeof x === "string" && /^\s*error:/i.test(x)) return { state: "failed", detail: `the relay answered the roster read with an error (${x.slice(0, 80)})` };
  }
  const ids = new Set();
  for (const e of body) {
    if (!e || e.kind !== 39002 || !Array.isArray(e.tags)) continue;
    const d = e.tags.find((t) => Array.isArray(t) && t[0] === "d" && typeof t[1] === "string" && t[1] !== "");
    if (d) ids.add(d[1]);
  }
  return ids.size ? { state: "ok", count: ids.size } : { state: "empty" };
}

/** The doctor's `roster:` line for a classified probe (or null when it wasn't run). */
export function rosterLine(res, why = "not probed (reads/auth not confirmed)") {
  if (!res) return why;
  if (res.state === "ok") return `${res.count} channel membership(s) visible → roster OK`;
  if (res.state === "empty") return "0 channel memberships → ⚠ ROSTER EMPTY (the read worked and returned nothing)";
  return `⚠ roster read FAILED — ${res.detail}; this is not an empty roster`;
}
