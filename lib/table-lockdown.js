// Tabela nova já nasce trancada para a API pública da Supabase.
//
// O app fala direto com o PostgreSQL como dono das tabelas; ninguém mais precisa
// delas. Ao iniciar, liga a Row Level Security (RLS) nas tabelas de public que
// ainda não têm e retira permissões dos papéis públicos. O dono não é filtrado pela
// RLS, então o app não muda. As tabelas atuais foram tratadas em
// db/migrations/step6_enable_rls_public_tables.sql: aqui, em geral, não há o que fazer.
//
// Em banco vazio, user_sessions só é criada no primeiro acesso e por isso é tratada na
// inicialização seguinte.
//
// É proteção extra: se falhar (tabela ocupada, por exemplo), o app sobe assim mesmo
// e tenta de novo na próxima inicialização.

const UNLOCKED_TABLES_SQL = `
  SELECT c.relname
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r','p')
    AND NOT c.relrowsecurity
    AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  ORDER BY c.relname`;

const quoteIdent = name => `"${String(name).replaceAll('"', '""')}"`;

export async function lockPublicTables(pool, { log = console.log, warn = console.warn } = {}) {
  const locked = [];
  const failed = [];
  let client;
  try {
    client = await pool.connect();
    const tables = (await client.query(UNLOCKED_TABLES_SQL)).rows.map(row => row.relname);
    if (!tables.length) return { locked, failed };
    const publicRoles = (await client.query(
      "SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') ORDER BY rolname"
    )).rows.map(row => quoteIdent(row.rolname));
    const grantees = ["PUBLIC", ...publicRoles].join(", ");

    // Uma transação curta por tabela: nunca segura duas tabelas ao mesmo tempo.
    for (const table of tables) {
      const target = `public.${quoteIdent(table)}`;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '500ms'");
        await client.query(`ALTER TABLE ${target} ENABLE ROW LEVEL SECURITY`);
        await client.query(`REVOKE ALL ON TABLE ${target} FROM ${grantees}`);
        await client.query("COMMIT");
        locked.push(table);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        failed.push(table);
        warn(`Proteção da tabela ${table} adiada para a próxima inicialização:`, err?.code || err?.message || err);
      }
    }
    if (locked.length) log(`Tabelas protegidas (RLS): ${locked.join(", ")}.`);
  } catch (err) {
    warn("Proteção das tabelas (RLS) não conferida:", err?.code || err?.message || err);
  } finally {
    client?.release();
  }
  return { locked, failed };
}
