-- Undo for 20261118130000_cron_log_daily_cleanup.sql: removes the daily job and both functions.
-- Lines the job already deleted can't be brought back (they are only timer history).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'bsg-cron-log-cleanup') THEN
    PERFORM cron.unschedule('bsg-cron-log-cleanup');
  END IF;
END
$$;
DROP FUNCTION IF EXISTS public.bsg_purge_cron_run_log();
DROP FUNCTION IF EXISTS public.bsg_cron_log_cutoff(timestamptz);
