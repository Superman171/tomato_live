-- Hosts such as Supabase can publish the public schema through their own web API.
-- Row level security with no policies closes that route: other roles see no rows.
-- The app connects as the owner of the tables, so its own queries are not affected.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
