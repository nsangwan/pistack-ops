# PiStack Ops (`ops.pistacks.com`)

Central PII-scrubbed telemetry, contextual user-friction, human-vs-bot funnel, and self-healing queue for all PiStack applications, backed by per-product sharded SQLite Durable Objects (`OpsTelemetryDO`).

## Retrying events

For retries on `POST /v1/event`, `/v1/ingest`, or `/v1/beacon`, send the same `Idempotency-Key` header for each delivery of one event. The JSON fields `idempotencyKey` and `eventId` are fallbacks in that order. Use 1–255 case-sensitive ASCII letters, digits or characters from `._~:+/=|-`. Invalid keys return 400.

Each app shares one key space across error, friction and funnel events. For 30 days from the first write, a repeated key returns 202 with `"deduplicated": true` and skips all event writes, even if the payload changes. The app stores only a key hash and timestamp and removes expired entries on keyed writes. Unkeyed deliveries count individually.

## Human funnel totals

In `GET /v1/digest`, `humanToolRuns` counts only `real_run` events. Samples (`sample_run`) and MCP calls (`mcp_call`) appear separately as `sampleRuns` and `mcpCalls`. Only explicit `own_data_success` events increment `ownDataSuccesses`. Apps that send only `real_run` still contribute runs, with no inferred successes.

## Internal traffic

On `POST /v1/ingest`, `POST /v1/event`, or `POST /v1/beacon`, use `?internal=1`, `X-PiStack-Internal: 1`, `X-PiStack-Internal: true`, or JSON `"isInternal": true`. Internal funnel hits appear only in each app's `internalHits` count in `/v1/digest`. The Worker accepts and discards internal errors and friction.

The beacon checks `navigator.webdriver === true`, the page query `?internal=1`, and local storage key `pistack_internal` set to `1` when it loads. For smoke browsers that hide WebDriver, set the query or storage flag before the script loads.

## Funnel cleanup

All `POST /v1/resolve` actions require `Authorization: Bearer <OPS_ADMIN_TOKEN>`. To delete a stage for one app before a UTC day, send a JSON body like this example.

```json
{"app":"agentready","clearFunnelStage":"checkout_paid","beforeDay":"2026-01-01"}
```

The cutoff day itself is preserved. Omitting `beforeDay` deletes **all dates** for that app and stage across human, bot and internal traffic. Verify the selected range contains only artifacts first. Older untagged test hits may share a daily row with real hits. The response reports `deletedRows` as the number of aggregate rows removed.

## Recent funnel

GET /v1/recent-funnel?days=2&limit=50&app=clearpo returns `{ sinceDay, events }` newest first, including bots and internal traffic. Omit app for all known apps. The defaults are two UTC calendar days including today (1–30) and 50 events overall (1–200). Each shard prunes events older than this 30-day window on its next funnel write.

Send the admin Bearer token. The internal header only classifies traffic.

Each event contains `ts` (UTC receipt time), `app`, `stage`, `route`, `referrer_host`, `country` (Cloudflare request country when available, otherwise null), `is_internal` and `is_bot`. For forwarded requests, country can describe the sender. Unknown routes, stages and hosts display as `[redacted]`. Missing referrers display as `direct`. Only known apps are queryable. Stage deletion also clears matching events.

Historical daily counts have no event records. Digest conversion and run routes report `lastSeen` as the latest recorded human timestamp across referrers in the window, or null for legacy counts without a timestamp.

## Price feedback and real runs

Send public feedback to `POST /v1/evals/price-feedback` or use `event` or `type` set to `price_feedback` on any ingestion route. Supply a lowercase app slug and an email. Optional fields are `targetPrice`, `plan`, `note` and ISO `timestamp`. The Worker accepts up to 16 KiB and 30 valid requests per client IP per minute. Feedback has its own per-app idempotency keys for the life of each entry. The digest includes `priceFeedbackCount` per app and overall.

Configure distinct Worker secrets and send them server-side as `Authorization: Bearer <token>`. Unset secrets grant no access. Keep values out of Git, Wrangler vars and browser code.

- `OPS_ADMIN_TOKEN` grants both eval GETs, the latest 50 `priceFeedback` entries in the digest, recent funnel reads, resolution and real-run writes. Public digests show feedback counts without contact details or notes.
- `OPS_EVAL_INGEST_TOKEN` grants only `POST /v1/evals/real-runs`.

Send `POST /v1/evals/real-runs` with `app`, `route`, `runId`, `inputPayload`, `outputPayload`, `warnings`, `errors`, `durationMs` and optional ISO `ts`. Mark samples with `isSample` and QA or replay traffic with `isInternal`. Check the 202 response's `stored` field for exclusions and per-app run ID duplicates. The request limit is 512 KiB. Scrubbed inputs and outputs over 64 KiB each and diagnostic arrays over 8 KiB each become previews with `truncated` set to true.

GET either eval route with optional `app`, inclusive ISO `since` and `limit` (1–100, default 50 for feedback or 25 for runs). The shared SQLite Durable Object returns newest entries first. Runs expire after 30 days and feedback after 180 days from event time or receipt, whichever comes first. Reads exclude expired rows and writes prune up to 100 expired rows from the corresponding table.
