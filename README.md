# service-monitor

Supabase backend and Telegram bot for [civarry.github.io](https://civarry.github.io): handles contact-form messages with AI-drafted replies, remote-controls portfolio content, and delivers two personal Taipei alerts (a compact 7:00 AM morning briefing and government work/school closure notices).

## What it does

- **Contact form pipeline** (`process-message`): the portfolio site writes new submissions to Supabase. A `pg_cron` job polls every 5 minutes (plus webhook support on `INSERT`), drafts a reply with Gemini (`gemini-helium`), and sends one Telegram message with clickable `/approve_<id>` and `/edit_<id>` actions.
- **Morning briefing** (`daily-briefing` + `embed-articles`): triggered daily at 7:00 AM Taipei/Manila (`23:00 UTC`) via Supabase `pg_cron`. Pulls Taipei weather from Open-Meteo and Taiwan/Philippines headlines from RSS feeds, embeds fresh articles sequentially via Gemini (`gemini-embedding-2`, 512-d), clusters multi-outlet stories, summarizes each section with `gemini-helium`, and sends a single compact Telegram text digest.
- **Closure alerts** (`closure-alerts`): triggered every 15 minutes via Supabase `pg_cron` with `x-region: ap-northeast-1` (Tokyo, required for Taiwan's NCDR network restriction). Checks the NCDR CAP feed for 停班停課 (work/school closure) notices in Taipei, New Taipei, and Taoyuan, translates new alerts with `gemini-helium`, and sends a Telegram alert once per notice.
- **Telegram bot commands** (`telegram-webhook`): `/drafts`, `/approve`, `/edit` for contact-form replies; `/add`, `/remove`, `/update`, `/list`, `/darkmode`, `/announce` for live portfolio settings; `/brief` (`/news`) and `/closures` for on-demand checks; `/audit`, `/nextproject` (powered by `gemini-helium`), and `/synccommands`.

## Scheduling

All recurring schedules live in Supabase `pg_cron` + `pg_net` ([20261230000000_pg_cron_schedules.sql](supabase/migrations/20261230000000_pg_cron_schedules.sql)) rather than GitHub Actions `schedule` crons so jobs fire on exact wall-clock time without multi-hour runner queue delays:

- `process-pending-messages`: every 5 minutes
- `closure-alerts`: every 15 minutes (`*/15 * * * *`, pinned to `ap-northeast-1`)
- `daily-briefing`: daily at `0 23 * * *` (`7:00 AM` UTC+8)
- `prune-cron-history`: daily cleanup keeping 7 days of `cron.job_run_details`

GitHub Actions workflows (`daily-briefing.yml`, `closure-alerts.yml`) are kept as manual `workflow_dispatch` triggers only, alongside `lint.yml` on push and PR.

## Stack

Supabase (Postgres, `pg_cron`, `pg_net`, Edge Functions in Deno/TypeScript), Telegram Bot API, Google Gemini API (`gemini-helium` and `gemini-embedding-2` via `GEMINI_API_KEY`), Open-Meteo (weather).

## Conventions

No em dashes anywhere in the repo, including prompts: an em dash in a prompt teaches the model to answer with one, and those answers go out as contact-form replies. `scripts/no-emdash.py` checks every tracked file and runs as the `Lint` workflow on push and PR.
