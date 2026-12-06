-- Daily cleanup of the pg_cron run log (cron.job_run_details). 2026-11-18, approved by Hasan.
--
-- WHAT: keeps the last 3 IST days (today + the 2 days before) of timer run-log lines and deletes
-- everything older. Example: on 18 Nov (IST) it keeps 16, 17, 18 Nov and deletes lines before
-- 16 Nov 00:00 IST (= 2026-11-15 18:30:00+00).
-- WHY: the 4 game timers write ~34,500 log lines a day, nothing ever deleted them, and the table was
-- 78% of the database (133 MB). Nothing in the app, dashboard or any function reads this table.
-- TOUCHES: only cron.job_run_details. No game, bet, round, coin or account table.
-- NEW OBJECTS: public.bsg_cron_log_cutoff(timestamptz), public.bsg_purge_cron_run_log(), and one
-- timer job 'bsg-cron-log-cleanup' at 00:10 IST (= 18:40 UTC; pg_cron reads schedules in UTC).
-- The 4 existing game timers are not changed. Undo: scripts/cron_log_daily_cleanup_rollback.sql.

-- 1. Cutoff: midnight IST of "today minus 2 days". Asia/Kolkata is +05:30 all year (no DST).
CREATE OR REPLACE FUNCTION public.bsg_cron_log_cutoff(p_now timestamptz DEFAULT now())
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT (date_trunc('day', p_now AT TIME ZONE 'Asia/Kolkata') - interval '2 days') AT TIME ZONE 'Asia/Kolkata'
$$;

-- 2. The purge. Returns how many lines it deleted. Gives up (and deletes nothing) if the table is
--    locked for more than 3 s. Safety check: refuses if the cutoff is not at least 2 days in the past.
CREATE OR REPLACE FUNCTION public.bsg_purge_cron_run_log()
RETURNS bigint
LANGUAGE plpgsql
SET lock_timeout = '3s'
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_cutoff  timestamptz := public.bsg_cron_log_cutoff(now());
  v_deleted bigint;
BEGIN
  IF v_cutoff > now() - interval '2 days' THEN
    RAISE EXCEPTION 'bsg_purge_cron_run_log: cutoff % is less than 2 days old, refusing to delete', v_cutoff
      USING ERRCODE = 'P0150';
  END IF;
  DELETE FROM cron.job_run_details WHERE start_time < v_cutoff;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- 3. Nobody except the owner (postgres, which runs the timer) may call these. New public functions
--    get EXECUTE for anon/authenticated/service_role by default in this project, so take it away.
REVOKE ALL ON FUNCTION public.bsg_cron_log_cutoff(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bsg_purge_cron_run_log()         FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.bsg_purge_cron_run_log() IS
  'Deletes cron.job_run_details lines older than 2 days before today (IST). Called daily by cron job bsg-cron-log-cleanup. Returns the number deleted.';

-- 4. The daily timer job: 00:10 IST = 18:40 UTC. Created only if it does not exist yet.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'bsg-cron-log-cleanup') THEN
    PERFORM cron.schedule('bsg-cron-log-cleanup', '40 18 * * *', 'SELECT public.bsg_purge_cron_run_log()');
  END IF;
END
$$;
