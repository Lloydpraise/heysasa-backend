# Daily health check

`GET /debug/api/health-report` gives one small answer to "what broke, and is the database under strain?".
A scheduled Claude session reads it once a day and reports back.

## What it holds

- **Issues**: every warn/error the backend, follow-up engine and analyser logged, grouped by kind
  (area + event + message shape), with a count, first/last seen, a sample, the businesses touched, whether it is
  new, and the count in the window before (to spot spikes).
- **Supabase load from this server**: requests per hour, peak requests/second, failed and slow calls, calls the
  circuit breaker blocked, and the busiest tables.
- **Database itself** (one RPC, `health_db_snapshot()`): size vs the plan limit, biggest tables and dead rows,
  connections, queries running over a minute, lock waits, cache hit rate, failing pg_cron jobs, cron history
  size, heaviest statements.
- **Live checks**: restarts and last deploy, follow-up engine, Evolution, OpenAI, follow-up queue (failed, and
  ready-to-send over an hour late), WhatsApp session statuses.
- **Server resources**: backend memory, load, free RAM and disk, worst point in the window.
- **Findings**: the above turned into a list of `critical` / `warn` / `info` lines and an overall status.

## Where it is stored

Not in Supabase. `src/services/healthDigest.js` listens to the same event stream as the debug console and keeps
counters in memory, saved every 5 minutes and on shutdown to `.runtime/health-digest.json` (git-ignored, about
100 KB at most). Seven days are kept. A report costs 4 small Supabase requests and writes nothing.

## Use

```
curl -H "x-health-token: $HEALTH_REPORT_TOKEN" "https://api.heysasa.co.ke/debug/api/health-report?format=md"
curl -H "x-health-token: $HEALTH_REPORT_TOKEN" "https://api.heysasa.co.ke/debug/api/health-report?hours=72"
```

`?hours=` 1 to 168 (default 24). `?format=md` for Markdown, JSON otherwise. `DEBUG_TOKEN` also works.

## Setup

1. Run `supabase/migrations/20261215000000_health_db_snapshot.sql` in the Supabase SQL editor (read-only
   function, service role only). Until then the report says the snapshot is not installed.
2. Add `HEALTH_REPORT_TOKEN=<long random string>` to the server's `.env` and restart. It opens only this report.
3. Give the same token to the daily Claude check as a network secret for `api.heysasa.co.ke`, header
   `x-health-token`.

Optional thresholds (env): `HEALTH_DB_LIMIT_MB` (500), `HEALTH_DB_CALLS_PER_DAY_WARN` (100000),
`HEALTH_DB_CALLS_PER_DAY_CRITICAL` (300000), `HEALTH_DB_PEAK_RPS_WARN` (15), `HEALTH_FAILED_QUEUE_WARN` (25),
`HEALTH_RESTARTS_WARN` (4).
