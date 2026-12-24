CREATE OR REPLACE FUNCTION taskboard_notify_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('taskboard_changes', '');
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION taskboard_notify_run_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Lease renewal writes only heartbeat_at, expires_at and updated_at.
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - 'heartbeat_at' - 'expires_at' - 'updated_at')
       = (to_jsonb(OLD) - 'heartbeat_at' - 'expires_at' - 'updated_at')
  THEN
    RETURN NULL;
  END IF;
  PERFORM pg_notify('taskboard_changes', '');
  RETURN NULL;
END;
$$;--> statement-breakpoint
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN (
        'users',
        'sessions',
        'api_tokens',
        'work_receipts',
        'pr_merge_rule_receipts',
        'push_vapid_keys',
        'push_subscriptions',
        'push_events',
        'agent_runs'
      )
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS taskboard_change_hint ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER taskboard_change_hint AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION taskboard_notify_change()',
      t
    );
  END LOOP;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS taskboard_change_hint ON agent_runs;--> statement-breakpoint
CREATE TRIGGER taskboard_change_hint
AFTER INSERT OR UPDATE OR DELETE ON agent_runs
FOR EACH ROW EXECUTE FUNCTION taskboard_notify_run_change();
