# HeySasa load tests (simulated, local only)

Runs the real engine and dashboard code against stand-ins, so you can push thousands of contacts through a campaign or
onboard dozens of businesses at once and watch what breaks. Nothing here talks to WhatsApp, OpenAI or the live
Supabase project: every script refuses a non-local address.

| Piece | What it is |
|---|---|
| `schema.sql` | The tables the follow-up path, campaign launch and WhatsApp intake use, written from the code. |
| `pgrest-emulator.js` | Stand-in for Supabase's REST API over local Postgres, with Supabase's limits: **1,000 rows max per read**, request URLs over **8,000 chars refused**, 8 s statement timeout for browser keys, optional `LATENCY_MS` per request. `GET /__stats` shows request counts, capped reads and refusals. |
| `mock-evolution.js` | Fake Evolution/Baileys. Accepts sends and number lookups, records every message, flags duplicates. Numbers ending in 0 are "not on WhatsApp". `FAIL_RATE=0.05` makes 5% of sends fail. |
| `followup-load.js` | Seeds N businesses x M contacts with a campaign, then runs the real campaign scheduler, scheduler worker and Baileys sender on a virtual clock (weeks in minutes). |
| `dashboard-load.js` | Uploads a list and launches a campaign with the real `heysasareact` service code. |
| `chat-burst-load.js` | Many customers writing at once: the real webhook intake and chat AI gates, with a stand-in brain (`--brain-ms`). Counts requests per message and brain calls per chat. Needs `schema-chat.sql` and the chat AI migrations applied. |
| `onboarding-load.js` | Real history sync into the local DB, and the real setup runner for N businesses connecting at once (the analyser itself is simulated: one run per slot, `--per-contact-ms` per contact). |

## Run

```bash
# once: Postgres 16 running locally, database "sim" (password "sim" for user postgres)
psql -h 127.0.0.1 -U postgres -d sim -f schema.sql
npm install                      # in this folder (pg only); the engine and backend use their own node_modules

node pgrest-emulator.js &        # :54321
node mock-evolution.js &         # :18080

node followup-load.js --businesses 1 --contacts 5000 --days 6 --cap 100 --kind manual
node followup-load.js --businesses 50 --contacts 2000 --days 2 --cap 100 --kind auto --steps 1
node --import ./lib/register-dashboard.js dashboard-load.js --sizes 900,1500,5000,20000
node onboarding-load.js --businesses 20 --contacts 2000 --spread-min 60 --history-land-min 10 --per-contact-ms 1500 --parallel-analyses 2
LATENCY_MS=30 node pgrest-emulator.js   # (separate DB/port) then: node onboarding-load.js --history-chats 300
```

Crash test: start `followup-load.js`, `kill -9` it mid-run a few times, then run it again with `--resume yes` and check
`whatsapp.duplicates` (must be 0). Fake OpenAI outage: `--ai-rewrite yes --openai-down-hours 3`.

Results land in `results/<label>.json`.

## Limits of the simulation

- Realtime is not emulated: the scripts call the scheduler and sender directly every few simulated minutes, which is
  what the engine's timers and realtime wake-ups do.
- The analyser (OpenAI) is not run. `--per-contact-ms` (default 1,500) is an estimate: read real numbers from
  `business_setup.timings` on live and pass them in.
- Supabase's real URL limit is not published; 8,000 is an assumption. The engine's own code notes a 900-lead `.in()`
  filter was already refused by the live gateway.
- The 1.5-4.5 s pause after each WhatsApp number lookup is skipped on the virtual clock.
