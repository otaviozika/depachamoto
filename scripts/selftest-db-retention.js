// Limpeza automática do banco: regras em PostgreSQL isolado (PGlite) com o
// schema real do server.js. Confere o que sai, o que fica e o horário.
import fs from "node:fs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  DB_RETENTION_RULES, dbRetentionEnabled, previewDbRetention, retentionDue, runDbRetention, saoPauloClock
} from "../lib/db-retention.js";

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
const pg = new PGlite();
await pg.exec(server.split("await pool.query(`")[1].split("`);")[0]);
const db = { query: (sql, args = []) => pg.query(sql, args) };

let count = 0;
async function test(name, fn) { await fn(); count += 1; console.log("PASS " + name); }

const fullOrder = (id, extra = {}) => JSON.stringify({
  id, displayId: id.slice(-4), orderType: "DELIVERY",
  items: [{ name: "Old Man Burger", quantity: 2 }],
  benefits: [{ value: 5 }], additionalFees: [{ type: "SMALL_ORDER_FEE", value: 2 }],
  customer: { id: "c1", name: "Maria Cliente", phone: { number: "0800" }, documentNumber: "123" },
  delivery: { deliveryAddress: { streetName: "Rua A", streetNumber: "10", coordinates: { latitude: -23.6, longitude: -46.5 } } },
  total: { orderAmount: 50 }, payments: { prepaid: 50 }, merchant: { id: "m1" },
  createdAt: "2026-01-01T12:00:00Z", ...extra
});

await pg.exec(`
  INSERT INTO ifood_events(event_id,order_id,code,full_code,payload,received_at) VALUES
    ('ev-velho','o-velho','CON','CONCLUDED','{}', NOW() - INTERVAL '31 days'),
    ('ev-limite','o-novo','CFM','CONFIRMED','{}', NOW() - INTERVAL '29 days'),
    ('ev-hoje','o-novo','PLC','PLACED','{}', NOW());
  INSERT INTO notifications(type,title,message,created_at,unique_key) VALUES
    ('IFOOD_DISPATCH_ACCEPTED','velho','x', NOW() - INTERVAL '45 days','n-velho'),
    ('TIME_CRITICAL','recente','x', NOW() - INTERVAL '2 days','n-recente');
`);
await db.query(`INSERT INTO ifood_orders(order_id,status,order_created_at,payload) VALUES
  ('o-velho','CONCLUDED', NOW() - INTERVAL '61 days', $1::jsonb),
  ('o-novo','CONCLUDED', NOW() - INTERVAL '10 days', $2::jsonb),
  ('o-texto','CONCLUDED', NOW() - INTERVAL '90 days', '"texto antigo"'::jsonb),
  ('o-sem-nome','CONCLUDED', NOW() - INTERVAL '70 days', $3::jsonb)`,
  [fullOrder("o-velho"), fullOrder("o-novo"), fullOrder("o-sem-nome", { customer: { phone: "1" } })]);

await test("regras aprovadas: 30, 60 e 30 dias", async () => {
  assert.deepEqual({ ...DB_RETENTION_RULES }, { ifoodEventsDays: 30, ifoodOrderSlimDays: 60, notificationsDays: 30 });
});

await test("prévia conta sem mudar nada", async () => {
  const preview = await previewDbRetention(db);
  assert.deepEqual(preview, { ifood_events: 1, ifood_orders_slimmed: 2, notifications: 1 });
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM ifood_events")).rows[0].n, 3);
});

let result;
await test("limpeza apaga e enxuga só o que passou do prazo", async () => {
  result = await runDbRetention(db, { batchSize: 1 });
  assert.equal(result.ifood_events, 1);
  assert.equal(result.ifood_orders_slimmed, 2);
  assert.equal(result.notifications, 1);
  const events = (await db.query("SELECT event_id FROM ifood_events ORDER BY event_id")).rows.map(r => r.event_id);
  assert.deepEqual(events, ["ev-hoje", "ev-limite"]);
  const notes = (await db.query("SELECT unique_key FROM notifications")).rows.map(r => r.unique_key);
  assert.deepEqual(notes, ["n-recente"]);
});

await test("pedido velho mantém endereço, valores, pagamento e nome do cliente", async () => {
  const p = (await db.query("SELECT payload FROM ifood_orders WHERE order_id='o-velho'")).rows[0].payload;
  for (const key of ["items", "benefits", "additionalFees"]) assert.equal(key in p, false, key);
  assert.deepEqual(p.customer, { name: "Maria Cliente" });
  assert.equal(p.delivery.deliveryAddress.streetName, "Rua A");
  assert.equal(p.delivery.deliveryAddress.coordinates.latitude, -23.6);
  assert.deepEqual(p.total, { orderAmount: 50 });
  assert.deepEqual(p.payments, { prepaid: 50 });
  assert.equal(p.displayId, "elho");
});

await test("cliente sem nome sai inteiro; pedido recente e cópia em texto ficam iguais", async () => {
  const semNome = (await db.query("SELECT payload FROM ifood_orders WHERE order_id='o-sem-nome'")).rows[0].payload;
  assert.equal("customer" in semNome, false);
  const novo = (await db.query("SELECT payload FROM ifood_orders WHERE order_id='o-novo'")).rows[0].payload;
  assert.equal(novo.items.length, 1);
  assert.equal(novo.customer.phone.number, "0800");
  const texto = (await db.query("SELECT payload FROM ifood_orders WHERE order_id='o-texto'")).rows[0].payload;
  assert.equal(texto, "texto antigo");
});

await test("rodar de novo não mexe em nada", async () => {
  const again = await runDbRetention(db);
  assert.deepEqual([again.ifood_events, again.ifood_orders_slimmed, again.notifications], [0, 0, 0]);
});

await test("horário: uma vez por dia, das 4h30 às 11h de São Paulo", async () => {
  const at = iso => new Date(iso);
  assert.equal(retentionDue({ now: at("2026-12-23T07:29:00Z") }), false); // 4h29
  assert.equal(retentionDue({ now: at("2026-12-23T07:30:00Z") }), true);  // 4h30
  assert.equal(retentionDue({ now: at("2026-12-23T07:30:00Z"), lastRunDay: "2026-12-23" }), false);
  assert.equal(retentionDue({ now: at("2026-12-23T14:00:00Z") }), false); // 11h
  assert.equal(saoPauloClock(at("2026-12-23T02:00:00Z")).day, "2026-12-22");
});

await test("chave para desligar no Render", async () => {
  assert.equal(dbRetentionEnabled({}), true);
  assert.equal(dbRetentionEnabled({ DB_RETENTION_ENABLED: "false" }), false);
  assert.equal(dbRetentionEnabled({ DB_RETENTION_ENABLED: "true" }), true);
});

await test("servidor liga a limpeza com trava e respeita o app suspenso", async () => {
  assert.match(server, /import \{ dbRetentionEnabled, retentionDue, runDbRetention, saoPauloClock \} from "\.\/lib\/db-retention\.js";/);
  assert.match(server, /pg_try_advisory_lock\(hashtext\('db_retention'\)\)/);
  assert.match(server, /OPERATION_SUSPENSION\.suspended \|\| !dbRetentionEnabled\(\)/);
  assert.match(server, /setSetting\("db_retention_last_day"/);
});

console.log(`OK ${count} testes da limpeza automática do banco`);
