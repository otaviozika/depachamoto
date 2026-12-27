// RLS em todas as tabelas: o app (dono) continua lendo e gravando; a API pública da
// Supabase não alcança nada, mesmo que alguém devolva as permissões por engano.
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { lockPublicTables } from "../lib/table-lockdown.js";

const migration = fs.readFileSync(new URL("../db/migrations/step6_enable_rls_public_tables.sql", import.meta.url), "utf8");
const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
let cases = 0;
const test = async (name, fn) => { await fn(); cases++; console.log(`ok - ${name}`); };

// Imita a Supabase: o app é dono das tabelas, mas não é superusuário.
async function database({ publicRoles = true, benchmark = false } = {}) {
  const db = new PGlite();
  await db.exec("CREATE ROLE app NOSUPERUSER; ALTER SCHEMA public OWNER TO app;");
  if (publicRoles) await db.exec("CREATE ROLE anon; CREATE ROLE authenticated;");
  if (benchmark) await db.exec("CREATE ROLE despachefull_benchmark_ro;");
  await db.exec(`
    SET ROLE app;
    CREATE TABLE users(id INTEGER PRIMARY KEY, pix_key TEXT);
    CREATE TABLE dispatches(id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), departed_at TIMESTAMPTZ, admin_reason TEXT);
    CREATE TABLE "Tabela ""estranha"""(id INTEGER);
    INSERT INTO users VALUES(1,'chave');
    INSERT INTO dispatches VALUES(1,1,NOW(),'motivo');`);
  if (publicRoles) await db.exec("GRANT USAGE ON SCHEMA public TO anon, authenticated; GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated;");
  if (benchmark) await db.exec("GRANT USAGE ON SCHEMA public TO despachefull_benchmark_ro; GRANT SELECT (id, departed_at) ON dispatches TO despachefull_benchmark_ro;");
  return db;
}
const poolFor = db => ({ connect: async () => ({ query: (sql, args) => db.query(sql, args), release() {} }) });
const unlocked = async db => (await db.query("SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND NOT relrowsecurity")).rows.map(r => r.relname);
const as = async (db, role, sql) => {
  await db.exec(`RESET ROLE; SET ROLE ${role};`);
  try { return (await db.query(sql)).rows; } finally { await db.exec("RESET ROLE; SET ROLE app;"); }
};
const quiet = { log() {}, warn() {} };

async function assertProtected(db) {
  assert.deepEqual(await unlocked(db), []);
  await assert.rejects(as(db, "anon", "SELECT * FROM users"), /permission denied/);
  await assert.rejects(as(db, "authenticated", "INSERT INTO users VALUES(9,'x')"), /permission denied/);
  // Permissão devolvida por engano: a RLS ainda segura.
  await db.exec("GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated;");
  assert.deepEqual(await as(db, "anon", "SELECT * FROM users"), []);
  await assert.rejects(as(db, "authenticated", "INSERT INTO users VALUES(9,'x')"), /row-level security/);
  assert.deepEqual(await as(db, "anon", "UPDATE users SET pix_key='outra' RETURNING id"), []);
  // O app, dono das tabelas, segue normal, inclusive com chave estrangeira.
  assert.equal((await db.query("SELECT pix_key FROM users WHERE id=1")).rows[0].pix_key, "chave");
  await db.query("INSERT INTO users VALUES(2,'nova')");
  await db.query("INSERT INTO dispatches VALUES(2,2,NOW(),NULL)");
  await assert.rejects(db.query("INSERT INTO dispatches VALUES(3,99,NOW(),NULL)"), /foreign key/);
  await db.query("DELETE FROM dispatches WHERE id=2");
}

await test("migração protege tudo, mantém o app e pode ser repetida", async () => {
  const db = await database();
  await db.exec(migration);
  await assertProtected(db);
  await db.exec(migration);
});

await test("migração mantém só o que a conta do estudo de rotas já lia", async () => {
  const db = await database({ benchmark: true });
  await db.exec(migration);
  await db.exec(migration);
  assert.equal((await as(db, "despachefull_benchmark_ro", "SELECT id,departed_at FROM dispatches")).length, 1);
  await assert.rejects(as(db, "despachefull_benchmark_ro", "SELECT admin_reason FROM dispatches"), /permission denied/);
  await assert.rejects(as(db, "despachefull_benchmark_ro", "SELECT pix_key FROM users"), /permission denied/);
});

await test("inicialização protege tabelas novas e depois não faz nada", async () => {
  const db = await database();
  const first = await lockPublicTables(poolFor(db), quiet);
  assert.deepEqual([...first.locked].sort(), ['Tabela "estranha"', "dispatches", "users"]);
  assert.deepEqual(first.failed, []);
  await assertProtected(db);
  assert.deepEqual(await lockPublicTables(poolFor(db), quiet), { locked: [], failed: [] });
  await db.exec("CREATE TABLE futura(id INTEGER); GRANT ALL ON futura TO anon;");
  assert.deepEqual((await lockPublicTables(poolFor(db), quiet)).locked, ["futura"]);
});

await test("funciona fora da Supabase, sem os papéis anon e authenticated", async () => {
  const db = await database({ publicRoles: false });
  assert.equal((await lockPublicTables(poolFor(db), quiet)).locked.length, 3);
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM users")).rows[0].n, 1);
});

await test("tabela ocupada ou banco indisponível não impede o app de subir", async () => {
  const statements = [], warnings = [];
  const busy = { async query(sql) {
    statements.push(sql);
    if (sql.includes("relrowsecurity")) return { rows: [{ relname: "ocupada" }, { relname: "livre" }] };
    if (sql.includes("pg_roles")) return { rows: [] };
    if (sql.includes('"ocupada" ENABLE')) throw Object.assign(new Error("lock"), { code: "55P03" });
    return { rows: [] };
  }, release() { statements.push("release"); } };
  const result = await lockPublicTables({ connect: async () => busy }, { log() {}, warn: (...args) => warnings.push(args.join(" ")) });
  assert.deepEqual(result, { locked: ["livre"], failed: ["ocupada"] });
  assert.ok(statements.includes("ROLLBACK") && statements.at(-1) === "release");
  assert.match(warnings[0], /ocupada.*55P03/);
  assert.deepEqual(await lockPublicTables({ connect: async () => { throw new Error("fora do ar"); } }, quiet), { locked: [], failed: [] });
});

await test("servidor chama a proteção depois de criar todas as tabelas e antes de atender", () => {
  const call = server.indexOf("await lockPublicTables(pool);");
  assert.ok(call > 0, "chamada ausente");
  assert.ok(call > server.lastIndexOf("CREATE TABLE IF NOT EXISTS"), "há tabela criada depois da proteção");
  assert.ok(call < server.indexOf("server.listen(port"), "precisa rodar antes de atender");
  assert.doesNotMatch(migration.replace(/^--.*$/gm, "") + fs.readFileSync(new URL("../lib/table-lockdown.js", import.meta.url), "utf8").replace(/^\/\/.*$/gm, ""),
    /FORCE ROW LEVEL SECURITY/, "FORCE bloquearia o próprio app");
});

console.log(JSON.stringify({ result: "PASS", feature: "table_lockdown", cases }));
