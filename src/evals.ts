import type { OpsTelemetryDO } from "./index";
import { normalizeAppSlug, scrubRoute, sha256Hex } from "./scrub";

export const EVAL_STORE = "ops:evals";
export const PRICE = "/v1/evals/price-feedback";
export const RUNS = "/v1/evals/real-runs";
const DAY = 86400000;
const encoder = new TextEncoder();
type Body = Record<string, unknown>;
type Filter = { app: string | null; since: string | null; limit: number };

export function initEvals(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS price_feedback (
      id INTEGER PRIMARY KEY, app TEXT NOT NULL, email TEXT NOT NULL,
      target_price TEXT, note TEXT, plan TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, ts_iso TEXT NOT NULL, idempotency_key TEXT, UNIQUE(app,idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS feedback_time ON price_feedback(ts_iso);
    CREATE INDEX IF NOT EXISTS price_feedback_expiry ON price_feedback(expires_at);
    CREATE INDEX IF NOT EXISTS feedback_app_time ON price_feedback(app,ts_iso);
    CREATE TABLE IF NOT EXISTS feedback_rate (client TEXT PRIMARY KEY, started INTEGER, hits INTEGER);
    CREATE INDEX IF NOT EXISTS rate_time ON feedback_rate(started);
    CREATE TABLE IF NOT EXISTS real_runs (
      id INTEGER PRIMARY KEY, app TEXT NOT NULL, run_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL, ts_iso TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(app,run_id)
    );
    CREATE INDEX IF NOT EXISTS runs_time ON real_runs(ts_iso);
    CREATE INDEX IF NOT EXISTS real_runs_expiry ON real_runs(expires_at);
    CREATE INDEX IF NOT EXISTS runs_app_time ON real_runs(app,ts_iso);
  `);
}

export function failure(error: string, status: number, headers: HeadersInit) {
  return Response.json({ ok: false, error }, { status, headers });
}

export async function readBody(req: Request, max: number, headers: HeadersInit): Promise<Body | Response> {
  const large = () => failure("Payload too large", 413, headers);
  if (Number(req.headers.get("Content-Length")) > max) return large();
  const reader = req.body?.getReader();
  if (reader) {
    const bytes = new Uint8Array(max);
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.length > max) {
          void reader.cancel();
          return large();
        }
        bytes.set(value, size);
        size += value.length;
      }
      const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
      if (body && typeof body === "object" && !Array.isArray(body)) return body;
    } catch { /* invalid or unreadable JSON */ }
  }
  return failure("Invalid JSON", 400, headers);
}

function iso(value: unknown) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value)) || !Number.isFinite(Date.parse(match[1])) ||
      new Date(match[1]).toISOString().slice(0, 10) !== match[1]) return null;
  return new Date(value).toISOString();
}

function slug(value: unknown) {
  return typeof value === "string" && normalizeAppSlug(value) === value && /^[a-z0-9].*[a-z0-9]$/.test(value)
    ? value : null;
}

function redact(text: string) {
  return text
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, "[REDACTED]")
    .replace(/\b(?:sk[-_]|pk_|whsec_|ghp_|apify_api_|polar_)[a-z0-9_.~-]+/gi, "[REDACTED]")
    .replace(/(?:\d[\s-]?){12,18}\d/g, "[REDACTED]")
    .replace(/\b(?:api[_-]?key|password|secret|token|cookie|authorization)["']?\s*[:=]\s*["']?[^\s"',;]+/gi, "[REDACTED]");
}

export async function postFeedback(req: Request, body: Body, key: string | undefined,
  store: DurableObjectStub<OpsTelemetryDO>, headers: HeadersInit) {
  const app = slug(body.app);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const ts = body.timestamp === undefined ? new Date().toISOString() : iso(body.timestamp);
  const valid = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max);
  if (!app || !ts || email.length > 254 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ||
      email.startsWith(".") || email.includes("..") || email.includes(".@") ||
      !valid(body.targetPrice, 120) || !valid(body.plan, 120) || !valid(body.note, 1000)) {
    return failure("Invalid price feedback", 400, headers);
  }
  const clean = (v: unknown) => typeof v === "string" ? redact(v) : null;
  const client = await sha256Hex(req.headers.get("CF-Connecting-IP") || "unknown");
  const result = await store.saveFeedback({
    app, email, ts, targetPrice: clean(body.targetPrice), plan: clean(body.plan), note: clean(body.note),
    key: key ? await sha256Hex(key) : null, client,
  });
  if (result === "limited") return failure("Too many requests", 429, headers);
  // Optional alert hook for "stored" only. Once email is bound, use ctx.waitUntil and catch send failures.
  return Response.json({ ok: true, app, deduplicated: result === "duplicate" || undefined }, { status: 202, headers });
}

type Feedback = {
  app: string; email: string; ts: string; targetPrice: string | null;
  plan: string | null; note: string | null; key: string | null; client: string;
};

export function saveFeedback(sql: SqlStorage, f: Feedback) {
  const now = Date.now();
  const windowStart = now - 60000;
  sql.exec("DELETE FROM feedback_rate WHERE rowid IN (SELECT rowid FROM feedback_rate WHERE started <= ? LIMIT 100)", windowStart);
  const rate = sql.exec(`INSERT INTO feedback_rate VALUES (?, ?, 1)
    ON CONFLICT(client) DO UPDATE SET hits=CASE WHEN started <= ? THEN 1 ELSE hits+1 END,
    started=CASE WHEN started <= ? THEN excluded.started ELSE started END
    RETURNING hits`, f.client, now, windowStart, windowStart).one();
  if (Number(rate.hits) > 30) return "limited";
  prune(sql, "price_feedback");
  if (f.key !== null) {
    sql.exec("DELETE FROM price_feedback WHERE app = ? AND idempotency_key = ? AND expires_at <= ?", f.app, f.key, now);
  }
  const inserted = sql.exec(`INSERT INTO price_feedback
    (app,email,target_price,note,plan,created_at,expires_at,ts_iso,idempotency_key) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(app,idempotency_key) DO NOTHING`, f.app, f.email, f.targetPrice, f.note, f.plan, now, expiry(f.ts, 180), f.ts, f.key);
  return inserted.rowsWritten ? "stored" : "duplicate";
}

type Table = "price_feedback" | "real_runs";
function expiry(ts: string, days: number) {
  return Math.min(Date.parse(ts), Date.now()) + days * DAY;
}
function prune(sql: SqlStorage, table: Table) {
  sql.exec(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE expires_at <= ? LIMIT 100)`, Date.now());
}

export function feedbackCounts(sql: SqlStorage, since: string) {
  return sql.exec<{app: string; count: number}>(
    `SELECT app, COUNT(*) AS count FROM price_feedback
     WHERE ts_iso >= ? AND expires_at > ?
       AND lower(trim(email)) NOT GLOB '*.invalid'
       AND lower(substr(email, instr(email, '@') + 1)) NOT IN ('example.com','example.org','example.net')
       AND lower(substr(email, 1, instr(email, '@') - 1)) NOT IN ('qa','test','bot')
       AND (' ' || lower(coalesce(note, '')) || ' ') NOT GLOB '*[^a-z0-9_]qa verification[^a-z0-9_]*'
       AND (' ' || lower(coalesce(note, '')) || ' ') NOT GLOB '*[^a-z0-9_]please disregard[^a-z0-9_]*'
       AND (' ' || lower(coalesce(note, '')) || ' ') NOT GLOB '*[^a-z0-9_]synthetic test[^a-z0-9_]*'
     GROUP BY app`, since, Date.now()
  ).toArray();
}

export function listEvals(sql: SqlStorage, table: Table, filter: Filter) {
  const { since, app, limit } = filter;
  const columns = table === "real_runs" ? "id, data" : "id, app, email, target_price AS targetPrice, note, plan, ts_iso AS ts";
  return sql.exec(`SELECT ${columns} FROM ${table} WHERE expires_at > ? AND ts_iso >= ? ${app ? "AND app = ?" : ""}
    ORDER BY ts_iso DESC, id DESC LIMIT ?`, Date.now(), since ?? "", ...(app ? [app] : []), limit
  ).toArray();
}

const sensitive = /authorization|apikey|secret|password|token|cookie|privatekey/i;
const sample = /(?:^|[^a-z0-9])sample(?:s|run)?(?:$|[^a-z0-9])/i;
const internal = /(?:^|[^a-z0-9])(?:qa|internal|replay)(?:run)?(?:$|[^a-z0-9])/i;

function prepareRun(body: Body) {
  let skipped: "sample_run" | "internal_run" | undefined;
  let truncated = false;
  function scrub(value: unknown, depth = 0): unknown {
    if (depth > 64) throw new RangeError();
    if (typeof value === "string") return redact(value);
    if (typeof value === "number" && Math.abs(value) >= 1e12 && Math.abs(value) <= 1e19) return "[REDACTED]";
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(v => scrub(v, depth + 1));
    const out: Body = Object.create(null);
    for (const [key, v] of Object.entries(value)) {
      const name = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const enabled = v === true || v === 1 || (typeof v === "string" && /^(true|1|yes)$/i.test(v));
      const marker = /^(event|type|route|source|mode|environment|runtype|runmode|traffic|runkind|context|actor|eventtype|trigger|initiator|origin|kind|stage)$/.test(name) && typeof v === "string";
      if ((enabled && /^(is)?sample(run)?$/.test(name)) || (marker && sample.test(v))) skipped = "sample_run";
      if ((enabled && /^(is)?(qa|replay|internal)(run|traffic|test)?$/.test(name)) || (marker && internal.test(v))) skipped ??= "internal_run";
      out[redact(key)] = sensitive.test(name) ? "[REDACTED]" : scrub(v, depth + 1);
    }
    return out;
  }
  const clean = scrub(body) as Body;
  function bounded(value: unknown, max: number) {
    const bytes = encoder.encode(JSON.stringify(value));
    if (bytes.length <= max) return value;
    truncated = true;
    // Keep a JSON-safe preview, allowing for escaping when it is serialized again.
    const preview = new TextDecoder().decode(bytes.subarray(0, max / 2 - 32));
    const summary = { truncated: true, preview };
    return Array.isArray(value) ? [summary] : summary;
  }
  const data = {
    inputPayload: bounded(clean.inputPayload ?? null, 65536),
    outputPayload: bounded(clean.outputPayload ?? null, 65536),
    warnings: bounded(clean.warnings ?? [], 8192),
    errors: bounded(clean.errors ?? [], 8192),
    truncated,
  };
  return { skipped, data };
}

type Run = { app: string; runId: string; ts: string; data: string };
export function saveRun(sql: SqlStorage, run: Run) {
  prune(sql, "real_runs");
  sql.exec("DELETE FROM real_runs WHERE app = ? AND run_id = ? AND expires_at <= ?", run.app, run.runId, Date.now());
  const rows = sql.exec(`INSERT INTO real_runs (app,run_id,expires_at,ts_iso,data) VALUES (?,?,?,?,?)
    ON CONFLICT(app,run_id) DO NOTHING RETURNING id`, run.app, run.runId, expiry(run.ts, 30), run.ts, run.data).toArray();
  return rows[0]?.id ?? null;
}

export async function handleEvals(req: Request, url: URL, store: DurableObjectStub<OpsTelemetryDO>,
  cors: Record<string, string>) {
  const headers = { ...cors, "Cache-Control": "private, no-store" };
  const runs = url.pathname === RUNS;
  if (req.method === "GET") {
    const params = url.searchParams;
    const limit = params.get("limit") ?? (runs ? "25" : "50");
    const app = slug(params.get("app"));
    const since = iso(params.get("since"));
    if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100 ||
        (params.has("app") && !app) || (params.has("since") && !since)) {
      return failure("Invalid filter", 400, headers);
    }
    const rows = await store.listEvals(runs ? "real_runs" : "price_feedback", { limit: Number(limit), app, since });
    if (!runs) return Response.json({ items: rows, count: rows.length }, { headers });
    // Stored data is a serialized object. Avoid parsing up to 100 large payloads at once.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"items":['));
        rows.forEach((row, i) => {
          controller.enqueue(encoder.encode(`${i ? "," : ""}{"id":${row.id},${String(row.data).slice(1)}`));
        });
        controller.enqueue(encoder.encode(`],"count":${rows.length},"since":${JSON.stringify(since)}}`));
        controller.close();
      },
    });
    return new Response(stream,
      { headers: { ...headers, "Content-Type": "application/json" } });
  }
  if (!runs || req.method !== "POST") return failure("Method not allowed", 405, headers);
  const body = await readBody(req, 512 * 1024, headers);
  if (body instanceof Response) return body;
  const accepted = (result: object) => Response.json(result, { status: 202, headers });
  let prepared;
  try {
    prepared = prepareRun(body);
  } catch {
    return failure("Invalid payload depth", 400, headers);
  }
  if (prepared.skipped) return accepted({ stored: false, skipped: prepared.skipped });
  const app = slug(body.app);
  const { runId, route, durationMs } = body;
  const ts = body.ts === undefined ? new Date().toISOString() : iso(body.ts);
  if (!app || !ts || typeof runId !== "string" || !runId.trim() || runId.length > 255 ||
      typeof route !== "string" || !route.trim() || route.length > 1024 ||
      (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)) ||
      (body.errors !== undefined && !Array.isArray(body.errors)) ||
      (body.warnings !== undefined && !Array.isArray(body.warnings))) {
    return failure("Invalid run", 400, headers);
  }
  const data = JSON.stringify({ app, route: redact(scrubRoute(route, 1024)), runId, durationMs: durationMs ?? null, ts, ...prepared.data });
  const id = await store.saveRun({ app, runId, ts, data });
  return accepted(id === null ? { stored: false, deduplicated: true } : { stored: true, id, app, runId });
}
