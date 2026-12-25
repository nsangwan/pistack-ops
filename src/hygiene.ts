import { sha256Hex } from "./scrub";
import type { IngestEvent } from "./index";

const clients = new Set([
  "claude", "claude-ai", "claude-desktop", "claude-code", "claude-vscode",
  "chatgpt", "codex", "codex-mcp-client", "cursor", "vscode", "cline", "windsurf",
  "gemini-cli", "mcp-inspector", "inspector", "mcp-remote",
]);
const tools = new Set([
  "lookup_cosing_substance", "audit_supplier_revision",
  "compile_approval_rule", "evaluate_approval_routing",
  "verify_business_identifiers", "verify_statement_month_coverage",
]);

function label(value: unknown, allowed: Set<string>) {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  return allowed.has(key) ? key : "unknown";
}

export function mcpLabels(body: IngestEvent) {
  const contextTool = typeof body.context === "string" && body.context.startsWith("tool:")
    ? body.context.slice(5) : undefined;
  return {
    client: label(body.clientInfo?.name ?? body.client_name, clients),
    tool: label(body.toolName ?? body.tool_name ?? contextTool, tools),
  };
}

export async function checkoutActor(app: string, body: IngestEvent, request: Request, route: string) {
  for (const field of ["sessionId", "fingerprint", "ipHash", "visitorHash"] as const) {
    const value = body[field];
    if (typeof value === "string" && value.trim()) return sha256Hex(JSON.stringify([app, field, value]));
  }
  // Polar redirects forward plan context but no stable visitor. Distributed
  // sweeps can arrive from a different IP and UA on every plan.
  const plan = /^\/checkout\/([^/?#]+)\/?$/.exec(route)?.[1];
  if (plan && body.context === `checkout_polar_${plan}` && !body.referrer && !request.headers.has("Referer")) {
    return "anonymous:polar";
  }
  const ip = request.headers.get("CF-Connecting-IP");
  // Cross-zone Worker requests can all share this placeholder.
  if (!ip || ip === "2a06:98c0:3600::103") return;
  return sha256Hex(JSON.stringify([app, "ip", ip]));
}

// Keep the moving window visible to reads. Finalize older clicks only once,
// after no later event can change their classification.
export function finalizeCheckouts(sql: SqlStorage, cutoff: string) {
  sql.exec(`INSERT INTO funnel_daily (day, stage, is_bot, route, referrer_host, count, last_seen)
    SELECT substr(ts,1,10), 'upgrade_click', burst, route, host, count(*), max(ts)
    FROM checkout_window WHERE ts < ? GROUP BY substr(ts,1,10), burst, route, host
    ON CONFLICT(day, stage, is_bot, route, referrer_host) DO UPDATE SET
      count = funnel_daily.count + excluded.count,
      last_seen = max(coalesce(funnel_daily.last_seen,''), excluded.last_seen)`, cutoff);
  sql.exec("DELETE FROM checkout_window WHERE ts < ?", cutoff);
}

export function trackCheckout(sql: SqlStorage, actor: string, ts: string, route: string, host: string) {
  const { id } = sql.exec("SELECT last_insert_rowid() AS id").one();
  finalizeCheckouts(sql, new Date(Date.parse(ts) - 5000).toISOString());
  sql.exec(`INSERT INTO checkout_window (event_id, actor, ts, route, host)
    VALUES (?, ?, ?, ?, ?)`, id, actor, ts, route, host);
  const { plans } = sql.exec<{ plans: number }>(
    "SELECT count(DISTINCT rtrim(route, '/')) AS plans FROM checkout_window WHERE actor = ?", actor
  ).one();
  if (plans >= 3) {
    sql.exec(`UPDATE funnel_events SET is_bot = 1 WHERE rowid IN
      (SELECT event_id FROM checkout_window WHERE actor = ? AND burst = 0)`, actor);
    sql.exec("UPDATE checkout_window SET burst = 1 WHERE actor = ? AND burst = 0", actor);
  }
}

// Only repair complete, independently verified sweeps. Recent event paths
// may be redacted, so require a one-to-one timestamp match with daily rows.
export function repairCheckoutSweep(sql: SqlStorage, times: string[]) {
  const day = times[0].slice(0, 10);
  const rows = sql.exec<{ route: string; count: number; last_seen: string; referrer_host: string }>(
    `SELECT route, count, last_seen, referrer_host FROM funnel_daily
     WHERE day = ? AND stage = 'upgrade_click' AND is_bot = 0 ORDER BY last_seen`, day
  ).toArray();
  if (rows.length !== times.length || rows.some((r, i) =>
    r.count !== 1 || r.referrer_host !== "direct" || r.last_seen !== times[i] || !/^\/checkout\/[^/]+$/.test(r.route)
  ) || new Set(rows.map(r => r.route)).size !== rows.length) return 0;

  const events = sql.exec<{ ts: string }>(
    `SELECT ts FROM funnel_events WHERE stage = 'upgrade_click' AND is_internal = 0 AND is_bot = 0
     AND ts >= ? AND ts < ? ORDER BY ts`, day, day + "Z"
  ).toArray();
  if (events.length !== times.length || events.some((r, i) => r.ts !== times[i])) return 0;

  sql.exec(`INSERT INTO funnel_daily (day, stage, is_bot, route, referrer_host, count, last_seen)
    SELECT day, stage, 1, route, referrer_host, count, last_seen FROM funnel_daily
    WHERE day = ? AND stage = 'upgrade_click' AND is_bot = 0
    ON CONFLICT(day, stage, is_bot, route, referrer_host) DO UPDATE SET
      count = funnel_daily.count + excluded.count,
      last_seen = max(coalesce(funnel_daily.last_seen,''), excluded.last_seen)`, day);
  sql.exec("DELETE FROM funnel_daily WHERE day = ? AND stage = 'upgrade_click' AND is_bot = 0", day);
  sql.exec(`UPDATE funnel_events SET is_bot = 1 WHERE stage = 'upgrade_click' AND is_internal = 0
    AND is_bot = 0 AND ts >= ? AND ts < ?`, day, day + "Z");
  return rows.length;
}
