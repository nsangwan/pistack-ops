import { checkoutActor, finalizeCheckouts, isDiscovery, mcpLabels, qualifiesPaidCheckout, repairCheckoutSweep, trackCheckout } from "./hygiene";
import * as evals from "./evals";
import { DurableObject } from "cloudflare:workers";
import { classifyBot, isAutomatedPageview, isAutomatedUpgrade, normalizeAppSlug, scrubConversionRoute, scrubPii, scrubRoute, sha256Hex, timingSafeMatch } from "./scrub";

declare global {
  interface Env {
    OPS_ADMIN_TOKEN?: string;
    OPS_EVAL_INGEST_TOKEN?: string;
  }
}

export const KNOWN_APPS = [
  "clearinvoice-eu",
  "clearrecon",
  "agentready",
  "clearcbam",
  "cleardpp",
  "cleardora",
  "clearapprove-monday",
  "clearintake-monday",
  "clearcast-monday",
  "clearsync-importer",
  "clearsheet-mcp",
  "pistack-site",
  "clearpo",
  "clearlevel",
  "clearlease",
  "clearcatalog",
  "cleardeduct",
  "cleardeal",
  "clearcosing",
  "clearroof",
  "clearbid",
  "clearfiduciary",
  "cleardraw",
  "clearepr",
  "clearspa",
  "prop65-catalog-watch",
  "subguard-ca",
  "wageproof",
  "recallshield",
  "abatewatch",
  "demurrageguard",
  "tailradar",
  "practicepulse",
  "certvault",
  "tikappeal",
] as const;

export type IngestEvent = {
  app: string;
  idempotencyKey?: string;
  eventId?: string;
  sessionId?: string;
  fingerprint?: string;
  ipHash?: string;
  visitorHash?: string;
  clientInfo?: { name?: string };
  client_name?: string;
  toolName?: string;
  tool_name?: string;
  kind: "error" | "friction" | "funnel";
  route?: string;
  stage?: string;
  rule?: string;
  category?: string;
  errorName?: string;
  message?: string;
  stack?: string;
  context?: string;
  referrer?: string;
  isBot?: boolean;
  isInternal?: boolean;
};

type ErrorRow = {
  fingerprint: string;
  route: string;
  error_name: string;
  message: string;
  sample_stack: string;
  sample_context: string;
  status: string;
  count: number;
  first_seen: string;
  last_seen: string;
};

type FrictionRow = {
  rule_key: string;
  route: string;
  category: string;
  detail: string;
  count: number;
  last_context: string;
  last_seen: string;
};

type FunnelRow = {
  qualified_paid: number;
  last_seen: string | null;
  day: string;
  stage: string;
  is_bot: number;
  route: string;
  referrer_host: string;
  count: number;
};

const RUN_STAGES = new Set(["real_run", "sample_run", "mcp_call"]);

const CONVERSION_STAGES = new Set([
  "proof_click", "lead_intent", "upgrade_click",
  "own_data_success", "own_data_compile_success", "checkout_paid",
]);

// Public ingestion accepts arbitrary strings. Only publish known dimensions.
const PUBLIC_ROUTES = new Set([
  "/", "/setup", "/pricing", "/white-label", "/mcp", "/api/v1/map", "/api/v1/validate",
  "/api/v1/reconcile", "/api/v1/service-intake", "/services/billing-leakage-audit",
  "/services/excel-sales-dashboard", "/samples/freshbooks", "/api/compile", "/api/validate",
  "/api/verify", "/api/v1/audit", "/api/v1/check", "/api/v1/compile", "/api/v1/compile-pipeline",
  "/api/v1/extract-statement", "/api/v1/level", "/api/v1/run-pipeline", "/api/v1/sample", "/api/v1/verify",
]);
const PUBLIC_HOSTS = new Set([
  "direct", "pistacks.com", "preps.in", "google.com", "www.google.com", "www.bing.com",
  "duckduckgo.com", "github.com", "linkedin.com", "www.linkedin.com", "t.co", "x.com",
  "www.reddit.com", "news.ycombinator.com", "chatgpt.com", "mail.google.com",
  "hub.pistacks.com", "clearsheet.pistacks.com", "clearsync.pistacks.com",
  "prop65watch.pistacks.com", "subguard.pistacks.com",
  ...KNOWN_APPS.flatMap(app => [app, app.replace(/-monday$|-eu$/, "")])
    .flatMap(name => [name + ".pistacks.com", name + ".preps.in"]),
]);

type RecentRow = {
  ts: string;
  stage: string;
  route: string;
  referrer_host: string;
  country: string | null;
  is_internal: number;
  is_bot: number;
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type AppDigest = {
  priceFeedbackCount: number;
  app: string;
  openErrors: ErrorRow[];
  topFriction: FrictionRow[];
  humanFunnel: Record<string, number>;
  mcpToolCalls: number;
  mcpDiscoveryCalls: number;
  unverifiedCheckoutEvents: number;
  mcpSummary: Array<{ client: string; tool: string; count: number }>;
  directPageviews: { human: number; bot: number };
  botHits: number;
  internalHits: number;
  topReferrers: Array<{ host: string; count: number }>;
  topConversionRoutes: Array<{ stage: string; route: string; count: number; lastSeen: string | null }>;
  topRunRoutes: Array<{ stage: string; route: string; count: number; lastSeen: string | null }>;
  topPageRoutes: Array<{ route: string; count: number }>;
};

type StoredEvent = {
  actor?: string;
  qualifiedPaid?: boolean;
  mcp?: ReturnType<typeof mcpLabels>;
  kind: "error" | "friction" | "funnel";
  fingerprint?: string;
  route: string;
  stage?: string;
  rule?: string;
  category?: string;
  errorName?: string;
  message?: string;
  stack?: string;
  context?: string;
  referrerHost?: string;
  country?: string;
  isBot: boolean;
  isInternal: boolean;
};

export class OpsTelemetryDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS event_keys (
          key_hash TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS event_keys_created_at ON event_keys(created_at);
        CREATE TABLE IF NOT EXISTS error_groups (
          fingerprint TEXT PRIMARY KEY,
          route TEXT NOT NULL,
          error_name TEXT NOT NULL,
          message TEXT NOT NULL,
          sample_stack TEXT NOT NULL,
          sample_context TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          count INTEGER NOT NULL DEFAULT 1,
          first_seen TEXT NOT NULL,
          last_seen TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS friction_events (
          rule_key TEXT PRIMARY KEY,
          route TEXT NOT NULL,
          category TEXT NOT NULL,
          detail TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 1,
          last_context TEXT NOT NULL,
          last_seen TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS funnel_events (
          ts TEXT NOT NULL,
          stage TEXT NOT NULL,
          route TEXT NOT NULL,
          referrer_host TEXT NOT NULL,
          country TEXT,
          is_internal INTEGER NOT NULL,
          is_bot INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS funnel_events_ts ON funnel_events(ts);
        CREATE TABLE IF NOT EXISTS checkout_window (
          event_id INTEGER PRIMARY KEY, actor TEXT NOT NULL, ts TEXT NOT NULL,
          route TEXT NOT NULL, host TEXT NOT NULL, burst INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS mcp_daily (
          day TEXT NOT NULL, client TEXT NOT NULL, tool TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(day, client, tool)
        );
        CREATE TABLE IF NOT EXISTS funnel_daily (
          day TEXT NOT NULL,
          stage TEXT NOT NULL,
          is_bot INTEGER NOT NULL,
          route TEXT NOT NULL,
          referrer_host TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (day, stage, is_bot, route, referrer_host)
        );
      `);
      const sql = this.ctx.storage.sql;
      evals.initEvals(sql);
      const columns = sql.exec("PRAGMA table_info(funnel_daily)").toArray().map(col => col.name);
      if (!columns.includes("qualified_paid")) {
        sql.exec("ALTER TABLE funnel_daily ADD COLUMN qualified_paid INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.includes("last_seen")) {
        sql.exec("ALTER TABLE funnel_daily ADD COLUMN last_seen TEXT");
      }
    });
  }

  async saveFeedback(value: Parameters<typeof evals.saveFeedback>[1]) {
    return evals.saveFeedback(this.ctx.storage.sql, value);
  }

  async saveRun(value: Parameters<typeof evals.saveRun>[1]) {
    return evals.saveRun(this.ctx.storage.sql, value);
  }

  async feedbackCounts(since: string) {
    return evals.feedbackCounts(this.ctx.storage.sql, since);
  }

  async listEvals(table: Parameters<typeof evals.listEvals>[1], filter: Parameters<typeof evals.listEvals>[2]) {
    return evals.listEvals(this.ctx.storage.sql, table, filter);
  }

  async recordEvent(evt: StoredEvent, keyHash?: string): Promise<{ ok: true; deduplicated?: true }> {
    const now = new Date();

    // Each app owns one SQLite database. Roll back the claim if any event write fails.
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!keyHash) return this.#writeEvent(evt, now.toISOString());
      const cutoff = now.getTime() - 30 * 86400000;
      // Bound cleanup work even after a long idle period. Expired keys are reusable immediately.
      sql.exec(
        "DELETE FROM event_keys WHERE rowid IN (SELECT rowid FROM event_keys WHERE created_at <= ? LIMIT 100)",
        cutoff
      );
      const claim = sql.exec(
        `INSERT INTO event_keys (key_hash, created_at) VALUES (?, ?)
         ON CONFLICT(key_hash) DO UPDATE SET created_at = excluded.created_at
         WHERE event_keys.created_at <= ?`,
        keyHash, now.getTime(), cutoff
      );
      if (!claim.rowsWritten) return { ok: true, deduplicated: true } as const;
      return this.#writeEvent(evt, now.toISOString());
    });
    // Schedule cleanup even when this is the last click on an idle shard.
    if (evt.actor && !("deduplicated" in result)) await this.ctx.storage.setAlarm(now.getTime() + 5001);
    return result;
  }

  async alarm() {
    this.ctx.storage.transactionSync(() => {
      finalizeCheckouts(this.ctx.storage.sql, new Date(Date.now() - 5000).toISOString());
    });
  }

  #writeEvent(evt: StoredEvent, now: string): { ok: true } {
    const day = now.slice(0, 10);
    const route = scrubRoute(evt.route);

    if (evt.kind === "error") {
      const fp = evt.fingerprint || "err_unknown";
      this.ctx.storage.sql.exec(
        `INSERT INTO error_groups (fingerprint, route, error_name, message, sample_stack, sample_context, status, count, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
           count = error_groups.count + 1,
           status = 'open',
           last_seen = excluded.last_seen,
           sample_stack = CASE WHEN length(excluded.sample_stack) > 0 THEN excluded.sample_stack ELSE error_groups.sample_stack END,
           sample_context = CASE WHEN length(excluded.sample_context) > 0 THEN excluded.sample_context ELSE error_groups.sample_context END`,
        fp,
        route,
        evt.errorName || "Error",
        evt.message || "Unhandled error",
        evt.stack || "",
        evt.context || "",
        now,
        now
      );
      return { ok: true };
    }

    if (evt.kind === "friction") {
      const key = `${route}::${evt.rule || evt.category || "general"}`.slice(0, 140);
      this.ctx.storage.sql.exec(
        `INSERT INTO friction_events (rule_key, route, category, detail, count, last_context, last_seen)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(rule_key) DO UPDATE SET
           count = friction_events.count + 1,
           detail = excluded.detail,
           last_context = CASE WHEN length(excluded.last_context) > 0 THEN excluded.last_context ELSE friction_events.last_context END,
           last_seen = excluded.last_seen`,
        key,
        route,
        evt.category || "verifier_fail",
        evt.message || evt.rule || "User friction observed",
        evt.context || "",
        now
      );
      return { ok: true };
    }

    // Resolve matches the literal stage in both tables. Redact only on output.
    const paid = evt.stage === "checkout_paid" && evt.qualifiedPaid === true && !evt.isInternal && !evt.isBot;
    const stage = evt.stage === "checkout_paid" && !paid ? "checkout_test" : (evt.stage || "pageview").slice(0, 48);
    const refHost = (evt.referrerHost || "direct").slice(0, 80);
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO funnel_events (ts, stage, route, referrer_host, country, is_internal, is_bot)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      now, stage, PUBLIC_ROUTES.has(route) ? route : "[redacted]",
      PUBLIC_HOSTS.has(refHost) ? refHost : "[redacted]",
      evt.country && /^[A-Z]{2}$/.test(evt.country) ? evt.country : null,
      Number(evt.isInternal), Number(evt.isBot)
    );
    if (evt.actor) {
      trackCheckout(sql, evt.actor, now, route, refHost);
    } else {
      sql.exec(
        `INSERT INTO funnel_daily (day, stage, is_bot, route, referrer_host, count, last_seen, qualified_paid)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(day, stage, is_bot, route, referrer_host) DO UPDATE SET
           count = funnel_daily.count + 1, last_seen = excluded.last_seen,
           qualified_paid = funnel_daily.qualified_paid + excluded.qualified_paid`,
        day,
        stage,
        evt.isInternal ? 2 : evt.isBot ? 1 : 0,
        route,
        refHost,
        now, Number(paid)
      );
    }
    if (evt.mcp && !evt.isInternal && !evt.isBot) {
      sql.exec(`INSERT INTO mcp_daily (day, client, tool) VALUES (?, ?, ?)
        ON CONFLICT(day, client, tool) DO UPDATE SET count = count + 1`,
        day, evt.mcp.client, evt.mcp.tool);
    }
    sql.exec("DELETE FROM funnel_events WHERE ts < ?", new Date(Date.parse(now) - 29 * 86400000).toISOString().slice(0, 10));
    return { ok: true };
  }

  async resolveError(fingerprint: string): Promise<{ resolved: boolean }> {
    this.ctx.storage.sql.exec(
      `UPDATE error_groups SET status = 'resolved' WHERE fingerprint = ?`,
      fingerprint
    );
    return { resolved: true };
  }

  async resolveFriction(ruleKey: string): Promise<{ resolved: boolean }> {
    const sql = this.ctx.storage.sql;
    const legacy = /^legacy:(\d+):([a-f0-9]{24})$/.exec(ruleKey);
    if (legacy) {
      const [row] = sql.exec<{ rule_key: string }>("SELECT rule_key FROM friction_events WHERE rowid = ?", legacy[1]).toArray();
      if (!row || await sha256Hex(row.rule_key) !== legacy[2]) return { resolved: false };
      ruleKey = row.rule_key;
    }
    sql.exec("DELETE FROM friction_events WHERE rule_key = ?", ruleKey);
    return { resolved: true };
  }

  async repairSweep(times: string[]) {
    return this.ctx.storage.transactionSync(() => repairCheckoutSweep(this.ctx.storage.sql, times));
  }

  async clearFunnelStage(stage: string, beforeDay?: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    if (stage === "upgrade_click") finalizeCheckouts(sql, beforeDay ?? "9999");
    const result = beforeDay
      ? sql.exec("DELETE FROM funnel_daily WHERE stage = ? AND day < ?", stage, beforeDay)
      : sql.exec("DELETE FROM funnel_daily WHERE stage = ?", stage);
    const deleted = result.rowsWritten;
    if (beforeDay) sql.exec("DELETE FROM funnel_events WHERE stage = ? AND ts < ?", stage, beforeDay);
    else sql.exec("DELETE FROM funnel_events WHERE stage = ?", stage);
    if (stage === "mcp_call") sql.exec("DELETE FROM mcp_daily WHERE day < ?", beforeDay ?? "9999");
    return deleted;
  }

  async recentFunnel(sinceDay: string, limit: number) {
    return this.ctx.storage.sql.exec<RecentRow>(
      `SELECT ts, stage, route, referrer_host, country, is_internal, is_bot
       FROM funnel_events WHERE ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?`,
      sinceDay, limit
    ).toArray().map(row => ({
      ts: row.ts,
      stage: row.stage === "pageview" || row.stage === "checkout_test" || RUN_STAGES.has(row.stage) || CONVERSION_STAGES.has(row.stage)
        ? row.stage : "[redacted]",
      route: row.route,
      referrer_host: row.referrer_host,
      country: row.country,
      is_internal: Boolean(row.is_internal),
      is_bot: Boolean(row.is_bot),
    }));
  }

  async getDigest(app: string, sinceDay: string): Promise<AppDigest> {
    const openErrors = this.ctx.storage.sql
      .exec<ErrorRow>(
        `SELECT fingerprint, route, error_name, message, sample_stack, sample_context, status, count, first_seen, last_seen
         FROM error_groups WHERE status = 'open' ORDER BY count DESC, last_seen DESC LIMIT 15`
      )
      .toArray();

    for (const error of openErrors) error.route = scrubRoute(error.route);

    const topFriction = this.ctx.storage.sql
      .exec<FrictionRow & { rowid: number }>(
        `SELECT rowid, rule_key, route, category, detail, count, last_context, last_seen
         FROM friction_events ORDER BY count DESC, last_seen DESC LIMIT 15`
      )
      .toArray();

    // Legacy keys embed the raw route. Keep them individually resolvable without publishing it.
    const publicFriction = await Promise.all(topFriction.map(async ({ rowid, ...row }) => {
      const route = scrubRoute(row.route);
      const rule_key = route === row.route ? row.rule_key : `legacy:${rowid}:${await sha256Hex(row.rule_key)}`;
      return { ...row, route, rule_key };
    }));

    const funnelRows = this.ctx.storage.sql
      .exec<FunnelRow>(
        `SELECT day, stage, is_bot, route, referrer_host, count, last_seen, qualified_paid
         FROM funnel_daily WHERE day >= ?
         UNION ALL
         SELECT substr(ts,1,10), 'upgrade_click', burst, route, host, 1, ts, 0
         FROM checkout_window WHERE ts >= ?`,
        sinceDay, sinceDay
      )
      .toArray();

    const humanFunnel: Record<string, number> = {};
    const refCounts: Record<string, number> = {};
    const conversions = new Map<string, AppDigest["topConversionRoutes"][number]>();
    const runs = new Map<string, AppDigest["topRunRoutes"][number]>();
    const pageCounts = new Map<string, number>();
    const directPageviews = { human: 0, bot: 0 };
    let botHits = 0;
    let internalHits = 0;
    let unverifiedCheckoutEvents = 0;

    for (const r of funnelRows) {
      if (r.stage === "pageview" && r.referrer_host === "direct" && r.is_bot !== 2) {
        directPageviews[r.is_bot ? "bot" : "human"] += r.count;
      }
      if (r.is_bot === 2) {
        internalHits += r.count;
      } else if (r.is_bot === 1) {
        botHits += r.count;
      } else {
        if (r.stage === "checkout_test") {
          unverifiedCheckoutEvents += r.count;
          continue;
        }
        if (r.stage === "checkout_paid") {
          // Legacy and qualified deliveries can share a daily key.
          unverifiedCheckoutEvents += r.count - r.qualified_paid;
          if (!r.qualified_paid) continue;
          r.count = r.qualified_paid;
        }
        const stage = scrubPii(r.stage, 48);
        humanFunnel[stage] = (humanFunnel[stage] || 0) + r.count;
        if (r.referrer_host && r.referrer_host !== "direct") {
          refCounts[r.referrer_host] = (refCounts[r.referrer_host] || 0) + r.count;
        }
      }

      if (r.is_bot !== 0) continue;
      if (r.stage === "pageview") {
        const route = scrubRoute(r.route);
        pageCounts.set(route, (pageCounts.get(route) ?? 0) + r.count);
        continue;
      }

      const isRun = RUN_STAGES.has(r.stage);
      if (!isRun && !CONVERSION_STAGES.has(r.stage)) continue;
      const counts = isRun ? runs : conversions;
      const route = isRun ? scrubRoute(r.route) : scrubConversionRoute(r.route);
      const key = `${r.stage}\0${route}`;
      const entry = counts.get(key);
      if (entry) {
        entry.count += r.count;
        if (r.last_seen && r.last_seen > (entry.lastSeen ?? "")) entry.lastSeen = r.last_seen;
      } else {
        counts.set(key, { stage: r.stage, route, count: r.count, lastSeen: r.last_seen });
      }
    }

    const topReferrers = Object.entries(refCounts)
      .map(([host, count]) => ({ host, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const rankRoutes = (counts: Map<string, AppDigest["topRunRoutes"][number]>, limit: number) =>
      Array.from(counts.values())
        .sort((a, b) => b.count - a.count || compareText(a.stage, b.stage) || compareText(a.route, b.route))
        .slice(0, limit);

    const topPageRoutes = Array.from(pageCounts, ([route, count]) => ({ route, count }))
      .sort((a, b) => b.count - a.count || compareText(a.route, b.route))
      .slice(0, 10);

    const mcpSummary = this.ctx.storage.sql.exec<AppDigest["mcpSummary"][number]>(
      `SELECT client, tool, sum(count) AS count FROM mcp_daily WHERE day >= ?
       GROUP BY client, tool ORDER BY count DESC, client, tool`, sinceDay
    ).toArray();
    const legacy = (humanFunnel.mcp_call ?? 0) - mcpSummary.reduce((n, row) => n + row.count, 0);
    if (legacy > 0) {
      const unknown = mcpSummary.find(r => r.client === "unknown" && r.tool === "unknown");
      if (unknown) unknown.count += legacy;
      else mcpSummary.push({ client: "unknown", tool: "unknown", count: legacy });
    }
    const mcpToolCalls = mcpSummary.reduce((n, row) => n + (isDiscovery(row.tool) ? 0 : row.count), 0);
    return {
      mcpToolCalls, mcpDiscoveryCalls: (humanFunnel.mcp_call ?? 0) - mcpToolCalls,
      unverifiedCheckoutEvents, mcpSummary, directPageviews,
      app, priceFeedbackCount: 0, openErrors, topFriction: publicFriction, humanFunnel, botHits, internalHits, topReferrers,
      topConversionRoutes: rankRoutes(conversions, 12),
      topRunRoutes: rankRoutes(runs, 10),
      topPageRoutes,
    };
  }
}

function corsHeaders(origin: string | null, domains: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-PiStack-Internal, Idempotency-Key",
    Vary: "Origin",
  };
  if (origin && URL.canParse(origin)) {
    const url = new URL(origin);
    if (
      url.protocol === "https:" &&
      url.origin === origin &&
      domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    ) {
      headers["Access-Control-Allow-Origin"] = origin;
    }
  }
  return headers;
}

function extractReferrerHost(raw: string | undefined): string {
  if (!raw) return "direct";
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h || "direct";
  } catch {
    return "direct";
  }
}

function isLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "[::1]" ||
    h === "0.0.0.0" ||
    h.endsWith(".local") ||
    h.endsWith(".localhost")
  );
}

const BEACON_JS = `(() => {
  const script = document.currentScript || document.querySelector('script[data-app]');
  const app = (script && script.getAttribute('data-app')) || location.hostname.split('.')[0] || 'pistack-site';
  const endpoint = 'https://ops.pistacks.com/v1/beacon';
  let isInternal = navigator.webdriver === true || new URLSearchParams(location.search).get('internal') === '1' || /^(localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0)$|\\.local$|\\.localhost$/i.test(location.hostname || '');
  try {
    isInternal ||= localStorage.getItem('pistack_internal') === '1';
  } catch (_) {}
  function send(payload) {
    try {
      const body = JSON.stringify(Object.assign({ app, isInternal, route: location.pathname, referrer: document.referrer || '' }, payload));
      if (navigator.sendBeacon) {
        navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
      } else {
        fetch(endpoint, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true }).catch(() => {});
      }
    } catch (_) {}
  }
  send({ kind: 'funnel', stage: 'pageview' });
  window.addEventListener('error', (e) => {
    send({ kind: 'error', errorName: 'WindowError', message: String(e.message || 'Script error'), stack: String((e.error && e.error.stack) || e.filename || '') });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    send({ kind: 'error', errorName: 'UnhandledRejection', message: String((r && r.message) || r || 'Promise rejected'), stack: String((r && r.stack) || '') });
  });
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('a,button') : null;
    if (!el) return;
    const href = el.getAttribute('href') || '';
    const explicitStage = el.getAttribute('data-ops-stage') || '';
    const explicitContext = el.getAttribute('data-ops-context') || '';
    if (explicitStage === 'lead_intent' || el.hasAttribute('data-ops-lead')) {
      send({ kind: 'funnel', stage: 'lead_intent', context: (explicitContext || href).slice(0, 120) });
    } else if (explicitStage === 'proof_click' || el.hasAttribute('data-ops-proof')) {
      send({ kind: 'funnel', stage: 'proof_click', context: (explicitContext || href).slice(0, 120) });
    } else if (explicitStage === 'upgrade_click' || href.includes('buy.polar.sh') || el.hasAttribute('data-ops-upgrade')) {
      send({ kind: 'funnel', stage: 'upgrade_click', context: (explicitContext || href).slice(0, 120) });
    }
    if (el.hasAttribute('data-ops-report')) {
      const rule = el.getAttribute('data-ops-rule') || 'user_flagged_issue';
      const detail = el.getAttribute('data-ops-detail') || 'User flagged edge case for auto-fix';
      send({ kind: 'friction', category: 'user_report', rule, message: detail });
      el.textContent = 'Flagged for engineering auto-fix';
      el.setAttribute('disabled', 'true');
    }
  }, { passive: true });
  window.PiStackOps = {
    track: (stage, context) => send({ kind: 'funnel', stage, context }),
    friction: (rule, message, context) => send({ kind: 'friction', category: 'client_friction', rule, message, context }),
    error: (errorName, message, stack) => send({ kind: 'error', errorName, message, stack })
  };
})();
`;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function digestTotals(digests: AppDigest[]) {
  const count = (stage: string) => digests.reduce((sum, d) => sum + (d.humanFunnel[stage] || 0), 0);
  return {
    priceFeedbackCount: digests.reduce((sum, d) => sum + d.priceFeedbackCount, 0),
    openErrorGroups: digests.reduce((sum, d) => sum + d.openErrors.length, 0),
    humanPageviews: count("pageview"),
    humanToolRuns: count("real_run"),
    ownDataCompileSuccesses: count("own_data_compile_success"),
    sampleRuns: count("sample_run"),
    ownDataSuccesses: count("own_data_success"),
    mcpCalls: count("mcp_call"),
    mcpToolCalls: digests.reduce((sum, d) => sum + d.mcpToolCalls, 0),
    mcpDiscoveryCalls: digests.reduce((sum, d) => sum + d.mcpDiscoveryCalls, 0),
    unverifiedCheckoutEvents: digests.reduce((sum, d) => sum + d.unverifiedCheckoutEvents, 0),
    proofClicks: count("proof_click"),
    leadIntents: count("lead_intent"),
    upgradeClicks: count("upgrade_click"),
    paidCheckouts: count("checkout_paid"),
  };
}

function renderDashboardHtml(digests: AppDigest[], sinceDay: string): string {
  const totals = digestTotals(digests);
  const rows = digests
    .map(
      (d) => `<tr>
        <th scope="row">${esc(d.app)}</th>
        <td>${d.openErrors.length}</td>
        <td>${d.topFriction.reduce((s, f) => s + f.count, 0)}</td>
        <td>${d.humanFunnel.pageview || 0}</td>
        <td>${d.humanFunnel.real_run || 0}</td>
        <td>${d.humanFunnel.own_data_success || 0}</td>
        <td>${d.humanFunnel.own_data_compile_success || 0}</td>
        <td>${d.humanFunnel.sample_run || 0}</td>
        <td>${d.humanFunnel.mcp_call || 0}</td>
        <td>${d.humanFunnel.proof_click || 0}</td>
        <td>${d.humanFunnel.lead_intent || 0}</td>
        <td>${d.humanFunnel.upgrade_click || 0}</td>
        <td>${d.humanFunnel.checkout_paid || 0}</td>
        <td>${d.botHits}</td>
      </tr>`
    )
    .join("");

  const errorItems = digests
    .flatMap((d) => d.openErrors.map((e) => ({ app: d.app, ...e })))
    .map(
      (e) => `<tr>
        <td><code>${esc(e.app)}</code></td>
        <td><code>${esc(e.fingerprint)}</code></td>
        <td><code>${esc(e.route)}</code></td>
        <td><strong>${esc(e.error_name)}:</strong> ${esc(e.message)}</td>
        <td>${e.count}</td>
        <td>${esc(e.last_seen.slice(0, 19))}Z</td>
      </tr>`
    )
    .join("");

  const frictionItems = digests
    .flatMap((d) => d.topFriction.map((f) => ({ app: d.app, ...f })))
    .slice(0, 20)
    .map(
      (f) => `<tr>
        <td><code>${esc(f.app)}</code></td>
        <td><code>${esc(f.rule_key)}</code></td>
        <td>${esc(f.category)}</td>
        <td>${esc(f.detail)}</td>
        <td>${f.count}</td>
      </tr>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="canonical" href="https://ops.pistacks.com/dashboard">
  <title>PiStack Operations, Funnel &amp; Self-Healing Telemetry</title>
  <meta name="robots" content="noindex, nofollow">
  <style>
    :root { --bg: #FAF9F5; --card: #FFFFFF; --ink: #111318; --muted: #4A5262; --line: #D8D5C8; --sig: #FFD400; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); font-variant-numeric: tabular-nums; line-height: 1.5; }
    .wrap { max-width: 76rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; }
    h1 { font-size: 1.75rem; margin: 0 0 0.35rem; letter-spacing: -0.02em; }
    h2 { font-size: 1.2rem; margin: 2rem 0 0.65rem; }
    p.sub { color: var(--muted); margin: 0 0 1.5rem; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 0.9rem; margin-bottom: 1.5rem; }
    .kpi { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1rem 1.1rem; }
    .kpi strong { display: block; font-size: 1.65rem; }
    .kpi span { font-size: 0.86rem; color: var(--muted); }
    .tbl-wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.65rem 0.85rem; border-bottom: 1px solid var(--line); }
    thead th { background: #F2F0E8; font-weight: 700; }
    code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.84rem; }
  </style>
</head>
<body>
  <main class="wrap">
    <h1>PiStack Live Telemetry, Funnel &amp; Self-Healing Spine</h1>
    <p class="sub">Window since ${esc(sinceDay)} · PII-scrubbed sharded SQLite Durable Objects · JSON feed at <a href="/v1/digest"><code>/v1/digest</code></a></p>
    <div class="kpis">
      <div class="kpi"><strong>${totals.openErrorGroups}</strong><span>Open Error Groups</span></div>
      <div class="kpi"><strong>${totals.humanPageviews}</strong><span>Human Pageviews</span></div>
      <div class="kpi"><strong>${totals.humanToolRuns}</strong><span>Real Own-Data Runs</span></div>
      <div class="kpi"><strong>${totals.ownDataSuccesses}</strong><span>Own-Data Successes</span></div>
      <div class="kpi"><strong>${totals.ownDataCompileSuccesses}</strong><span>Compile Successes</span></div>
      <div class="kpi"><strong>${totals.sampleRuns}</strong><span>Sample Runs</span></div>
      <div class="kpi"><strong>${totals.mcpCalls}</strong><span>MCP Calls</span></div>
      <div class="kpi"><strong>${totals.proofClicks}</strong><span>Proof Clicks</span></div>
      <div class="kpi"><strong>${totals.leadIntents}</strong><span>Lead Intents</span></div>
      <div class="kpi"><strong>${totals.upgradeClicks}</strong><span>Upgrade CTA Clicks</span></div>
      <div class="kpi"><strong>${totals.paidCheckouts}</strong><span>Paid Checkouts</span></div>
    </div>

    <h2>Per-Product Funnel &amp; Health</h2>
    <div class="tbl-wrap">
      <table>
        <thead>
          <tr>
            <th>Product Shard</th>
            <th>Open Errors</th>
            <th>Friction Hits</th>
            <th>Human Views</th>
            <th>Real Own-Data Runs <code>(real_run)</code></th>
            <th>Own-Data Successes <code>(own_data_success)</code></th>
            <th>Compile Successes <code>(own_data_compile_success)</code></th>
            <th>Sample Runs <code>(sample_run)</code></th>
            <th>MCP Calls</th>
            <th>Proof Clicks <code>(proof_click)</code></th>
            <th>Lead Intents</th>
            <th>Upgrade Clicks</th>
            <th>Paid Checkouts</th>
            <th>Bot/Crawler Hits</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>

    <h2>Unresolved Runtime Errors (Self-Healing Queue)</h2>
    <div class="tbl-wrap">
      <table>
        <thead><tr><th>App</th><th>Fingerprint</th><th>Route</th><th>Error</th><th>Count</th><th>Last Seen</th></tr></thead>
        <tbody>${errorItems || '<tr><td colspan="6">Zero unresolved runtime errors across all shards.</td></tr>'}</tbody>
      </table>
    </div>

    <h2>Top Contextual User Friction &amp; Verifier Rejections</h2>
    <div class="tbl-wrap">
      <table>
        <thead><tr><th>App</th><th>Rule Key</th><th>Category</th><th>Detail</th><th>Count</th></tr></thead>
        <tbody>${frictionItems || '<tr><td colspan="5">No friction events recorded in this window.</td></tr>'}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}

function bearerToken(request: Request) {
  return /^Bearer +([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
}

function isAdmin(request: Request, env: Env) {
  return timingSafeMatch(bearerToken(request), env.OPS_ADMIN_TOKEN);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const head = request.method === "HEAD";
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env.ALLOWED_ORIGIN_DOMAINS);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/beacon.js") {
      return new Response(head ? null : BEACON_JS, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          ...cors,
        },
      });
    }

    const store = () => env.OPS_DO.getByName(evals.EVAL_STORE);
    const feedbackAlias = url.pathname === evals.PRICE;
    if (url.pathname === evals.RUNS || (feedbackAlias && request.method !== "POST")) {
      const canIngest = url.pathname === evals.RUNS && request.method === "POST";
      const [admin, ingest] = await Promise.all([
        isAdmin(request, env),
        canIngest && timingSafeMatch(bearerToken(request), env.OPS_EVAL_INGEST_TOKEN),
      ]);
      if (!admin && !ingest) return evals.failure("Unauthorized", 401, { ...cors, "Cache-Control": "private, no-store" });
      return evals.handleEvals(request, url, store(), cors);
    }

    if (request.method === "POST" && (feedbackAlias || ["/v1/ingest", "/v1/beacon", "/v1/event"].includes(url.pathname))) {
      const parsed = await evals.readBody(request, 16384, cors);
      if (parsed instanceof Response) return parsed;
      const body = parsed as IngestEvent;
      const key = request.headers.get("Idempotency-Key") ?? body.idempotencyKey ?? body.eventId;
      if (key != null && (typeof key !== "string" || !/^[A-Za-z0-9._~:+/=|-]{1,255}$/.test(key))) {
        return Response.json({ ok: false, error: "Invalid idempotency key" }, { status: 400, headers: cors });
      }

      if (feedbackAlias || parsed.event === "price_feedback" || parsed.type === "price_feedback") {
        return evals.postFeedback(request, parsed, key, store(), cors);
      }
      const app = typeof body.app === "string" && normalizeAppSlug(body.app);
      if (!app || !["error", "friction", "funnel"].includes(body.kind)) {
        return Response.json({ ok: false, error: "Invalid app or event kind" }, { status: 400, headers: cors });
      }

      const referrerHost = extractReferrerHost(body.referrer || request.headers.get("Referer") || undefined);
      const originHost = extractReferrerHost(origin || undefined);
      const internalHeader = request.headers.get("X-PiStack-Internal")?.toLowerCase();
      const isInternal =
        body.isInternal === true ||
        internalHeader === "1" ||
        internalHeader === "true" ||
        url.searchParams.has("internal", "1") ||
        isLocalHost(referrerHost) ||
        isLocalHost(originHost);
      if (isInternal && body.kind !== "funnel") {
        return Response.json({ ok: true, app }, { status: 202, headers: cors });
      }

      const conversion = body.kind === "funnel" && CONVERSION_STAGES.has(body.stage ?? "");
      const route = conversion ? scrubConversionRoute(body.route) : scrubRoute(body.route);
      const message = scrubPii(body.message, 400);
      const stack = scrubPii(body.stack, 900);
      const context = scrubPii(typeof body.context === "string" ? body.context : undefined, 500);
      const errorName = scrubPii(body.errorName, 80);
      const rule = scrubPii(body.rule, 80);
      const category = scrubPii(body.category, 60);
      const upgrade = body.kind === "funnel" && body.stage === "upgrade_click";
      const checkout = upgrade && /^\/checkout\/[^/]/.test(route);
      const ua = request.headers.get("User-Agent");
      const pageview = body.kind === "funnel" && (!body.stage || body.stage === "pageview");
      const isBot = (pageview && isAutomatedPageview(ua))
        || (upgrade && isAutomatedUpgrade(request.headers))
        || (typeof body.isBot === "boolean" ? body.isBot : classifyBot(ua));
      const fingerprint =
        body.kind === "error" ? await sha256Hex(`${app}::${route}::${errorName}::${message.slice(0, 120)}`) : undefined;

      const stub = env.OPS_DO.getByName(app);
      const result = await stub.recordEvent({
        kind: body.kind,
        actor: checkout && !isBot && !isInternal ? await checkoutActor(app, body, request, route) : undefined,
        mcp: body.kind === "funnel" && body.stage === "mcp_call" ? mcpLabels(body) : undefined,
        fingerprint,
        route,
        stage: body.stage,
        qualifiedPaid: body.kind === "funnel" && body.stage === "checkout_paid" && qualifiesPaidCheckout(parsed),
        rule,
        category,
        errorName,
        message,
        stack,
        context,
        referrerHost,
        country: typeof request.cf?.country === "string" ? request.cf.country : undefined,
        isBot,
        isInternal,
      }, key ? await sha256Hex(key) : undefined);

      return Response.json({ ...result, app, fingerprint: result.deduplicated ? undefined : fingerprint }, { status: 202, headers: cors });
    }

    if (url.pathname === "/v1/recent-funnel") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
      if (!(await isAdmin(request, env))) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const days = Number(url.searchParams.get("days") ?? 2);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const app = url.searchParams.get("app");
      const apps = KNOWN_APPS.filter(name => app === null || name === app);
      if (!apps.length || !Number.isInteger(days) || days < 1 || days > 30 ||
          !Number.isInteger(limit) || limit < 1 || limit > 200) {
        return Response.json({ error: "Expected a known app, days 1–30 and limit 1–200" }, { status: 400 });
      }
      const sinceDay = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
      const shards = await Promise.all(apps.map(async name => {
        const rows = await env.OPS_DO.getByName(name).recentFunnel(sinceDay, limit);
        return rows.map(row => ({ app: name, ...row }));
      }));
      const events = shards.flat().sort((a, b) => compareText(b.ts, a.ts)).slice(0, limit);
      return Response.json({ sinceDay, events }, { headers: { "Cache-Control": "private, no-store" } });
    }

    if (url.pathname === "/v1/resolve" && request.method === "POST") {
      if (!(await isAdmin(request, env))) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401, headers: cors });
      }
      const payload = await request.json<Record<string, unknown>>().catch(() => null);
      const { app: rawApp, fingerprint, ruleKey, clearFunnelStage, beforeDay } = payload ?? {};
      const app = typeof rawApp === "string" && normalizeAppSlug(rawApp);
      if (!app) {
        return Response.json({ ok: false, error: "Invalid app" }, { status: 400, headers: cors });
      }
      const stub = env.OPS_DO.getByName(app);
      const times = payload?.checkoutSweep;
      if (times !== undefined) {
        if (Object.keys(payload!).length !== 2 || !Array.isArray(times) || times.length < 3 || times.length > 50 ||
          times.some((ts, i) => typeof ts !== "string" || !Number.isFinite(Date.parse(ts)) ||
            new Date(ts).toISOString() !== ts || (i > 0 && ts <= times[i - 1])) ||
          Date.parse(times[times.length - 1]) - Date.parse(times[0]) > 5000 ||
          times[times.length - 1] >= new Date().toISOString().slice(0, 10)) {
          return Response.json({ ok: false, error: "Invalid checkout sweep" }, { status: 400, headers: cors });
        }
        const moved = await stub.repairSweep(times);
        return Response.json({ ok: moved > 0, moved }, { status: moved ? 200 : 409, headers: cors });
      }
      if (clearFunnelStage !== undefined) {
        if (
          typeof clearFunnelStage !== "string" || !clearFunnelStage.trim() || clearFunnelStage.length > 48 ||
          fingerprint !== undefined || ruleKey !== undefined
        ) {
          return Response.json({ ok: false, error: "Provide only a valid funnel stage" }, { status: 400, headers: cors });
        }
        if (beforeDay !== undefined && (
          typeof beforeDay !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(beforeDay) ||
          !Number.isFinite(Date.parse(beforeDay)) || new Date(beforeDay).toISOString().slice(0, 10) !== beforeDay
        )) {
          return Response.json({ ok: false, error: "Invalid beforeDay (YYYY-MM-DD)" }, { status: 400, headers: cors });
        }
        const deletedRows = await stub.clearFunnelStage(clearFunnelStage, beforeDay);
        return Response.json({ ok: true, resolved: true, deletedRows }, { headers: cors });
      }
      if (
        beforeDay !== undefined || (!fingerprint && !ruleKey) ||
        (fingerprint !== undefined && typeof fingerprint !== "string") ||
        (ruleKey !== undefined && typeof ruleKey !== "string")
      ) {
        return Response.json({ ok: false, error: "Provide fingerprint, ruleKey or clearFunnelStage" }, { status: 400, headers: cors });
      }
      if (fingerprint) await stub.resolveError(fingerprint);
      if (ruleKey) await stub.resolveFriction(ruleKey);
      return Response.json({ ok: true, resolved: true }, { headers: cors });
    }

    if (url.pathname === "/v1/digest" || url.pathname === "/" || url.pathname === "/dashboard") {
      const json = url.pathname === "/v1/digest";
      const headers: Record<string, string> = json
        ? { ...cors, "Content-Type": "application/json", "Cache-Control": "private, no-store" }
        : {
            "Content-Type": "text/html; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "SAMEORIGIN",
          };
      if (head) return new Response(null, { headers });

      const days = Math.min(Math.max(Number(url.searchParams.get("days") || "7"), 1), 30);
      const sinceDay = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
      const extraApp = normalizeAppSlug(url.searchParams.get("app"));
      const apps = Array.from(new Set([...KNOWN_APPS, ...(extraApp ? [extraApp] : [])]));

      const digests: AppDigest[] = await Promise.all(
        apps.map(async (app) => {
          const stub = env.OPS_DO.getByName(app);
          return stub.getDigest(app, sinceDay);
        })
      );

      if (json) {
        const counts = new Map((await store().feedbackCounts(sinceDay)).map(row => [row.app, row.count]));
        for (const digest of digests) {
          digest.priceFeedbackCount = counts.get(digest.app) ?? 0;
          counts.delete(digest.app);
        }
        // Include feedback-only slugs without letting public submissions trigger extra shard RPCs.
        for (const [app, priceFeedbackCount] of counts) {
          digests.push({ app, priceFeedbackCount, openErrors: [], topFriction: [], humanFunnel: {},
            mcpToolCalls: 0, mcpDiscoveryCalls: 0, unverifiedCheckoutEvents: 0,
            mcpSummary: [], directPageviews: { human: 0, bot: 0 }, botHits: 0, internalHits: 0, topReferrers: [], topConversionRoutes: [], topRunRoutes: [], topPageRoutes: [] });
        }
        const priceFeedback = await isAdmin(request, env)
          ? await store().listEvals("price_feedback", { app: null, since: sinceDay, limit: 50 })
          : undefined;
        return Response.json(
          {
            generatedAt: new Date().toISOString(),
            sinceDay,
            totals: digestTotals(digests),
            apps: digests,
            priceFeedback,
          },
          { headers }
        );
      }

      return new Response(renderDashboardHtml(digests, sinceDay), { headers });
    }

    if (url.pathname === "/health") {
      if (head) return new Response(null, { headers: { "Content-Type": "application/json" } });
      return Response.json({ ok: true, service: "pistack-ops", shards: KNOWN_APPS.length });
    }

    return Response.json({ ok: false, error: "Not found" }, { status: 404, headers: cors });
  },
} satisfies ExportedHandler<Env>;
