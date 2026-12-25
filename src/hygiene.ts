import { sha256Hex } from "./scrub";
import type { IngestEvent } from "./index";

const clients = new Set([
  "claude", "claude-ai", "claude-desktop", "claude-code", "claude-vscode",
  "chatgpt", "codex", "codex-mcp-client", "cursor", "vscode", "cline", "windsurf",
  "gemini-cli", "mcp-inspector", "inspector", "mcp-remote",
]);
const tools = new Set([
  // Discovery and health methods emitted as toolName on mcp_call.
  "initialize", "tools/list", "resources/list", "prompts/list", "ping",

  "compile_verified_xlsx", "verify_spreadsheet_formulas", "verify_workbook_spec",
  "render_verified_svg_chart", "check_credit_balance",
  "lookup_cosing_substance", "audit_supplier_revision",
  "compile_approval_rule", "evaluate_approval_routing",
  "verify_business_identifiers", "verify_statement_month_coverage",
  "audit_csv_schema_drift", "normalize_supplier_catalog_csv",
  "audit_domain_agent_readiness", "compile_verified_llms_txt", "get_domain_overview",
  "list_openapi_operations", "search_domain_knowledge",
  "explain_schematron_error", "map_and_compile_einvoice", "validate_en16931_invoice",
  "compile_dora_xbrl_csv", "lookup_dora_template_schema", "validate_dora_roi", "validate_lei_checksum",
  "check_battery_passport_scope", "validate_gs1_digital_link", "verify_and_compile_battery_passport",
  "reconcile_vendor_statement", "summarize_discrepancies",
  "compile_monday_formula", "list_formula_templates",
  "audit_ca_subcontractor_roster", "check_ca_cslb_license",
  "lookup_cbam_cn_code_rules", "verify_and_compile_cbam_declaration",
  "classify_prop65_warning", "scan_storefront_prop65", "search_oag_prop65_notices",
  "calculate_dscr",
  "verify_batch", "workbench_tool", "draft_action_artifact", "export_csv",
  "verify_restaurant_invoices", "get_sample_audit", "draft_distributor_claim",
  "reconcile_shipment", "apply_po_override", "draft_supplier_credit_claim",
  "level_subcontractor_bids", "apply_bid_scope_override", "draft_subcontractor_rfi",
  "reconcile_lease_rent_roll", "apply_lease_audit_command",
  "inspect_catalog_skus", "compare_catalog_exports",
  "list_sample_estate", "check_redaction_leaks", "reconcile_estate_cash_ledger",
  "list_sample_draw", "reconcile_draw", "draft_clarification",
  "sample", "reconcile", "action", // ClearEPR
  "list_sample_spa", "reconcile_spa",
  "preflight_check",
  "check_manifest_rows", "lookup_recall_feed", "normalize_recall_text",
  "search_osha_inspections", "search_osha_citations", "get_contest_clock",
  "audit_dd_invoice", "check_fmc_scope", "validate_outbound_nvocc_invoice",
  "search_tail_transfers", "list_year_two_renewals", "list_47_40_expirations", "lookup_tail_record",
  "list_new_practices", "get_practice_brief", "list_deactivated_npis",
  "check_resale_reciprocity", "build_shopify_exemption_mutation", "list_certvault_plans",
  "triage_ahr_violation", "audit_consistency_redflags", "get_tsp_plans",
]);

function label(value: unknown, allowed: Set<string>) {
  const key = typeof value === "string" && value.length <= 64 ? value.trim().toLowerCase() : "";
  return allowed.has(key) ? key : "unknown";
}

function contextTool(context: unknown): unknown {
  if (typeof context !== "string" || context.length > 500) return;
  if (context.startsWith("tool:")) return context.slice(5);
  // AgentReady serializes { scope, tool } into the context string.
  if (context.trimStart().startsWith("{")) {
    try {
      return JSON.parse(context)?.tool;
    } catch {
      return;
    }
  }
  return context;
}

export function mcpLabels(body: IngestEvent) {
  return {
    client: label(body.clientInfo?.name ?? body.client_name, clients),
    tool: label(body.toolName ?? body.tool_name ?? contextTool(body.context), tools),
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
