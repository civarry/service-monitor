-- Move scheduled jobs off throttled GitHub Actions crons onto Supabase pg_cron
-- so delivery runs on exact wall-clock UTC+8 time.
--
-- Explicit timeout_milliseconds avoids pg_net's 5-second default timeout,
-- and x-region pins closure-alerts to Tokyo so Taiwan's NCDR feed responds.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare
  r record;
begin
  for r in
    select jobid
    from cron.job
    where jobname in ('daily-briefing', 'closure-alerts', 'embed-articles', 'daily-heartbeat', 'prune-cron-history')
  loop
    perform cron.unschedule(r.jobid);
  end loop;
end
$$;

-- 23:00 UTC = 07:00 AM Asia/Taipei & Asia/Manila
select cron.schedule(
  'daily-briefing',
  '0 23 * * *',
  $$
  select net.http_post(
    url := 'https://bxrpppfiplqddcuzmfnq.supabase.co/functions/v1/daily-briefing',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

-- Poll Taiwan NCDR work/school closure CAP feed every 15 minutes from Tokyo
select cron.schedule(
  'closure-alerts',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := 'https://bxrpppfiplqddcuzmfnq.supabase.co/functions/v1/closure-alerts',
    headers := '{"Content-Type": "application/json", "x-region": "ap-northeast-1"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- Keep pg_cron and pg_net history tables bounded on the free tier
select cron.schedule(
  'prune-cron-history',
  '17 19 * * *',
  $$
  delete from cron.job_run_details where end_time < now() - interval '7 days';
  $$
);
