# PiStack Ops (`ops.pistacks.com`)

Central PII-scrubbed telemetry, contextual user-friction, human-vs-bot funnel, and self-healing queue for all PiStack applications, backed by per-product sharded SQLite Durable Objects (`OpsTelemetryDO`).

## Human funnel totals

In `GET /v1/digest`, `humanToolRuns` counts only `real_run` events. Samples (`sample_run`) and MCP calls (`mcp_call`) appear separately as `sampleRuns` and `mcpCalls`. Only explicit `own_data_success` events increment `ownDataSuccesses`. Apps that send only `real_run` still contribute runs, with no inferred successes.

## Internal traffic

On `POST /v1/ingest` or `POST /v1/beacon`, use `?internal=1`, `X-PiStack-Internal: 1`, `X-PiStack-Internal: true`, or JSON `"isInternal": true`. Internal funnel hits appear only in each app's `internalHits` count in `/v1/digest`. The Worker accepts and discards internal errors and friction.

The beacon checks `navigator.webdriver === true`, the page query `?internal=1`, and local storage key `pistack_internal` set to `1` when it loads. For smoke browsers that hide WebDriver, set the query or storage flag before the script loads.

## Funnel cleanup

All `POST /v1/resolve` actions require `Authorization: Bearer <OPS_ADMIN_TOKEN>`. To delete a stage for one app before a UTC day, send a JSON body like this example.

```json
{"app":"agentready","clearFunnelStage":"checkout_paid","beforeDay":"2026-01-01"}
```

The cutoff day itself is preserved. Omitting `beforeDay` deletes **all dates** for that app and stage across human, bot and internal traffic. Verify the selected range contains only artifacts first. Older untagged test hits may share a daily row with real hits. The response reports `deletedRows` as the number of aggregate rows removed.
