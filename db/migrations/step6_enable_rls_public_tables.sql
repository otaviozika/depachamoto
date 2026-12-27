-- Segunda tranca nas tabelas do DespacheFull: Row Level Security (RLS) em todas
-- as tabelas do schema public.
--
-- Situação antes: a API pública da Supabase (papéis anon e authenticated) já não
-- tinha acesso ao schema nem às tabelas. Com a RLS, um acesso reaberto por engano
-- continua sem ler nem gravar nada.
--
-- O app não muda: ele conecta como dono das tabelas, e o dono não é filtrado pela
-- RLS (FORCE ROW LEVEL SECURITY fica desligado de propósito).
--
-- Só altera configuração das tabelas; nenhum dado é lido ou modificado. Pode ser
-- executada de novo sem efeito. Se uma tabela estiver ocupada, desiste em 0,5 s
-- sem aplicar nada, para não segurar o app: basta repetir.
--
-- Volta:
--   DO $$ DECLARE t text; BEGIN
--     FOR t IN SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
--       AND relkind IN ('r','p') AND relrowsecurity AND relname<>'dispatch_delivery_incidents'
--     LOOP EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t); END LOOP;
--   END $$;
--   (desligue também a chamada de lockPublicTables no server.js)
DO $rls$
DECLARE
  tabela text;
  papel text;
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);

  -- A conta de leitura do estudo de rotas (docs/ACESSO_READONLY_BENCHMARK_ORS.md)
  -- não é dona das tabelas. Estas políticas mantêm só o que ela já podia ler: as
  -- permissões por coluna continuam valendo. Some junto com a conta.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'despachefull_benchmark_ro') THEN
    FOREACH tabela IN ARRAY ARRAY[
      'dispatches','dispatch_orders','ifood_dispatch_links','ifood_orders','ifood_delivery_confirmations'
    ] LOOP
      IF to_regclass('public.' || tabela) IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = tabela AND policyname = 'benchmark_ro_leitura'
      ) THEN
        EXECUTE format(
          'CREATE POLICY benchmark_ro_leitura ON public.%I FOR SELECT TO despachefull_benchmark_ro USING (true)', tabela);
      END IF;
    END LOOP;
  END IF;

  FOR tabela IN
    SELECT c.relname
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r','p')
      AND NOT c.relrowsecurity
      AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tabela);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tabela);
    FOR papel IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tabela, papel);
    END LOOP;
  END LOOP;
END
$rls$;
