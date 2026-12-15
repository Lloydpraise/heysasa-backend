-- health_db_snapshot(): one cheap call that tells the daily health check whether the database is under strain.
--
-- Called once per health report (GET /debug/api/health-report), so about once a day: no polling, no new tables,
-- nothing written. Reads only Postgres' own statistics views. Only the backend's service role may run it.
--
-- Returns jsonb:
--   db_size_bytes, top_tables (size, live/dead rows, last vacuum), connections by state + max_connections,
--   long_running (active queries over 60 s), waiting_on_locks, cache_hit_pct, deadlocks, rollbacks,
--   cron_failures_24h and cron_history_rows (pg_cron), top_statements (pg_stat_statements, when installed).

create or replace function public.health_db_snapshot()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
    result jsonb;
    cron_failures jsonb := null;
    cron_rows bigint := null;
    statements jsonb := null;
    stmt_schema text;
begin
    select jsonb_build_object(
        'at', now(),
        'db_size_bytes', pg_database_size(current_database()),
        'top_tables', coalesce((
            select jsonb_agg(t order by t.total_bytes desc)
            from (
                select s.schemaname || '.' || s.relname as "table",
                       pg_total_relation_size(s.relid) as total_bytes,
                       s.n_live_tup as live_rows,
                       s.n_dead_tup as dead_rows,
                       greatest(s.last_autovacuum, s.last_vacuum) as last_vacuum
                from pg_stat_user_tables s
                order by pg_total_relation_size(s.relid) desc
                limit 12
            ) t
        ), '[]'::jsonb),
        'connections', coalesce((
            select jsonb_object_agg(coalesce(state, 'background'), n)
            from (select state, count(*) as n from pg_stat_activity where datname = current_database() group by state) c
        ), '{}'::jsonb),
        'max_connections', current_setting('max_connections')::int,
        'long_running', coalesce((
            select jsonb_agg(q)
            from (
                select pid,
                       usename as "user",
                       extract(epoch from now() - query_start)::int as seconds,
                       wait_event_type,
                       left(regexp_replace(query, '\s+', ' ', 'g'), 200) as query
                from pg_stat_activity
                where datname = current_database()
                  and state = 'active'
                  and pid <> pg_backend_pid()
                  and query_start < now() - interval '60 seconds'
                order by query_start
                limit 10
            ) q
        ), '[]'::jsonb),
        'waiting_on_locks', (select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'),
        'cache_hit_pct', (
            select round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2)
            from pg_stat_database where datname = current_database()
        ),
        'deadlocks', (select deadlocks from pg_stat_database where datname = current_database()),
        'rollbacks', (select xact_rollback from pg_stat_database where datname = current_database()),
        'stats_since', (select stats_reset from pg_stat_database where datname = current_database())
    ) into result;

    if to_regclass('cron.job_run_details') is not null then
        begin
            execute $q$
                select coalesce(jsonb_agg(f), '[]'::jsonb)
                from (
                    select d.jobid, j.jobname, count(*) as failures, max(d.start_time) as last_failure,
                           left(max(d.return_message), 200) as last_message
                    from cron.job_run_details d
                    left join cron.job j on j.jobid = d.jobid
                    where d.start_time > now() - interval '24 hours'
                      and d.status not in ('succeeded', 'running', 'starting')
                    group by d.jobid, j.jobname
                    order by count(*) desc
                    limit 10
                ) f
            $q$ into cron_failures;
            execute 'select count(*) from cron.job_run_details' into cron_rows;
        exception when others then
            cron_failures := jsonb_build_object('error', sqlerrm);
        end;
    end if;

    select n.nspname into stmt_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pg_stat_statements';
    if stmt_schema is not null then
        begin
            execute format($q$
                select coalesce(jsonb_agg(s), '[]'::jsonb)
                from (
                    select calls,
                           round(total_exec_time::numeric / 1000, 1) as total_seconds,
                           round(mean_exec_time::numeric, 1) as mean_ms,
                           rows,
                           left(regexp_replace(query, '\s+', ' ', 'g'), 160) as query
                    from %I.pg_stat_statements
                    where dbid = (select oid from pg_database where datname = current_database())
                    order by total_exec_time desc
                    limit 8
                ) s
            $q$, stmt_schema) into statements;
        exception when others then
            statements := jsonb_build_object('error', sqlerrm);
        end;
    end if;

    return result
        || jsonb_build_object('cron_failures_24h', cron_failures, 'cron_history_rows', cron_rows, 'top_statements', statements);
end;
$$;

revoke all on function public.health_db_snapshot() from public;
revoke all on function public.health_db_snapshot() from anon, authenticated;
grant execute on function public.health_db_snapshot() to service_role;
