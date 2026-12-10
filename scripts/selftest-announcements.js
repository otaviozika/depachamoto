// Aviso para todos + notificações para motoboys.
// - Regras do aviso em PostgreSQL isolado (PGlite) com o schema real do server.js.
// - Alertas operacionais continuam só para celulares de admin.
// - Rotas protegidas, fechadas com o app suspenso, e telas ligadas.
import fs from "node:fs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  ANNOUNCEMENT_MESSAGE_MAX,
  DEFAULT_ANNOUNCEMENT_TITLE,
  announcementPushPayload,
  createAnnouncement,
  currentAnnouncementForUser,
  endAnnouncement,
  listAnnouncements,
  markAnnouncementRead,
  normalizeAnnouncementInput,
  parseAnnouncementId,
  pushDeviceCounts,
  pushSubscriptionsFor,
  pushTestPayload,
  recordAnnouncementPush,
  sendWebPush
} from "../lib/announcements.js";
import { openWhenSuspended } from "../lib/operation-suspension.js";

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const sw = fs.readFileSync(new URL("../public/service-worker.js", import.meta.url), "utf8");

const pg = new PGlite();
await pg.exec(server.split("await pool.query(`")[1].split("`);")[0]);
const db = { query: (sql, args = []) => pg.query(sql, args) };

let count = 0;
async function test(name, fn) { await fn(); count += 1; console.log("PASS " + name); }

await pg.exec(`
  INSERT INTO users(id,name,username,password_hash,role,active,approval_status) VALUES
    (1,'Otávio','admin','x','admin',TRUE,'APPROVED'),
    (2,'Caixa','caixa','x','admin',TRUE,'APPROVED'),
    (3,'Renato','renato','x','courier',TRUE,'APPROVED'),
    (4,'Novo','novo','x','courier',TRUE,'PENDING'),
    (5,'Antigo','antigo','x','courier',FALSE,'APPROVED');
`);

await test("mensagem obrigatória, limites e título padrão", async () => {
  assert.throws(() => normalizeAnnouncementInput({ message: "   " }), err => err.status === 400);
  assert.throws(() => normalizeAnnouncementInput({ message: "x".repeat(ANNOUNCEMENT_MESSAGE_MAX + 1) }), err => err.status === 400);
  assert.throws(() => normalizeAnnouncementInput({ title: "t".repeat(81), message: "ok" }), err => err.status === 400);
  assert.deepEqual(normalizeAnnouncementInput({ message: "App de volta" }), { title: DEFAULT_ANNOUNCEMENT_TITLE, message: "App de volta" });
  const cleaned = normalizeAnnouncementInput({ title: " App\u0007 de  volta ", message: "Linha 1\r\n\n\n\nLinha\u0000 2  " });
  assert.equal(cleaned.title, "App de volta");
  assert.equal(cleaned.message, "Linha 1\n\nLinha 2");
  assert.equal(parseAnnouncementId("12"), 12);
  for (const bad of ["0", "-1", "abc", "1.5", ""]) assert.throws(() => parseAnnouncementId(bad), err => err.status === 400);
});

let first;
await test("aviso aparece para todos, menos para quem enviou, até confirmar", async () => {
  first = await createAnnouncement(db, { title: "App de volta", message: "Entrem em app.despachefull.com.br", createdBy: 1 });
  assert.equal(await currentAnnouncementForUser(db, 1), null);
  for (const userId of [2, 3]) {
    const current = await currentAnnouncementForUser(db, userId);
    assert.equal(Number(current.id), Number(first.id));
    assert.equal(current.created_by_name, "Otávio");
  }
  assert.equal(await markAnnouncementRead(db, first.id, 3), true);
  assert.equal(await markAnnouncementRead(db, first.id, 3), true, "confirmar duas vezes não quebra");
  assert.equal(await currentAnnouncementForUser(db, 3), null);
  assert.equal(Number((await currentAnnouncementForUser(db, 2)).id), Number(first.id));
  assert.equal(await markAnnouncementRead(db, 99999, 3), false);
});

await test("aviso mais novo vem primeiro e o antigo continua até ser confirmado", async () => {
  const second = await createAnnouncement(db, { title: "Reunião", message: "Sexta às 17h", createdBy: 1 });
  assert.equal(Number((await currentAnnouncementForUser(db, 2)).id), Number(second.id));
  await markAnnouncementRead(db, second.id, 2);
  assert.equal(Number((await currentAnnouncementForUser(db, 2)).id), Number(first.id));
  await markAnnouncementRead(db, first.id, 2);
  assert.equal(await currentAnnouncementForUser(db, 2), null);
  assert.equal(Number((await currentAnnouncementForUser(db, 3)).id), Number(second.id));
});

await test("histórico do admin conta quem confirmou e para quantas pessoas vale", async () => {
  const rows = await listAnnouncements(db);
  const row = rows.find(r => Number(r.id) === Number(first.id));
  assert.equal(row.read_count, 2);
  assert.deepEqual(row.read_names, ["Renato", "Caixa"]);
  // Contas válidas menos quem enviou: Caixa (admin) e Renato (motoboy aprovado).
  assert.equal(row.recipients, 2);
  assert.equal(row.active, true);
  assert.equal(rows[0].title, "Reunião", "mais recente primeiro");
});

await test("encerrar tira o aviso de todo mundo", async () => {
  const third = await createAnnouncement(db, { title: "Teste", message: "Encerrar", createdBy: 2 });
  assert.equal(Number((await currentAnnouncementForUser(db, 1)).id), Number(third.id));
  assert.equal(await endAnnouncement(db, third.id), true);
  assert.equal(await endAnnouncement(db, third.id), false);
  assert.notEqual(Number((await currentAnnouncementForUser(db, 1))?.id), Number(third.id));
  const row = (await listAnnouncements(db)).find(r => Number(r.id) === Number(third.id));
  assert.equal(row.active, false);
});

await test("aviso com mais de 7 dias sai do destaque", async () => {
  await pg.exec("INSERT INTO announcements(title,message,created_by,created_at) VALUES('Velho','Antigo',1,NOW()-INTERVAL '8 days')");
  const current = await currentAnnouncementForUser(db, 3);
  assert.notEqual(current?.title, "Velho");
});

await test("alertas operacionais só para admin; aviso para todos, menos quem enviou e contas inválidas", async () => {
  await pg.exec(`
    INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth) VALUES
      (1,'https://push.example/admin-1','k','a'),
      (2,'https://push.example/admin-2','k','a'),
      (3,'https://push.example/courier-3','k','a'),
      (4,'https://push.example/pending-4','k','a'),
      (5,'https://push.example/inactive-5','k','a');
  `);
  const adminTargets = (await pushSubscriptionsFor(db, { roles: ["admin"] })).map(s => s.endpoint);
  assert.deepEqual(adminTargets, ["https://push.example/admin-1", "https://push.example/admin-2"]);
  const everyone = (await pushSubscriptionsFor(db, { roles: ["admin", "courier"], excludeUserId: 1 })).map(s => s.endpoint);
  assert.deepEqual(everyone, ["https://push.example/admin-2", "https://push.example/courier-3"]);
  assert.deepEqual(await pushSubscriptionsFor(db, { roles: ["kds"] }), []);
  assert.deepEqual(await pushDeviceCounts(db), { admins: 2, couriers: 1 });
});

await test("teste de notificação vai só para o celular da própria conta", async () => {
  const own = await pushSubscriptionsFor(db, { roles: ["admin", "courier"], onlyUserId: 3, endpoint: "https://push.example/courier-3" });
  assert.deepEqual(own.map(s => s.endpoint), ["https://push.example/courier-3"]);
  // Celular de outra pessoa, mesmo sabendo o endereço: nada.
  assert.deepEqual(await pushSubscriptionsFor(db, { roles: ["admin", "courier"], onlyUserId: 3, endpoint: "https://push.example/admin-1" }), []);
  // Conta pendente ou desativada não testa.
  assert.deepEqual(await pushSubscriptionsFor(db, { roles: ["admin", "courier"], onlyUserId: 4, endpoint: "https://push.example/pending-4" }), []);
  assert.deepEqual(await pushSubscriptionsFor(db, { roles: ["admin", "courier"], onlyUserId: 5, endpoint: "https://push.example/inactive-5" }), []);
  const payload = pushTestPayload();
  assert.equal(payload.kind, "test");
  assert.equal(payload.tag, "despachefull-teste");
});

await test("envio de push conta entregues, falhas e remove celular descartado", async () => {
  const subs = await pushSubscriptionsFor(db, { roles: ["admin", "courier"] });
  const calls = [];
  const fakeWebpush = {
    async sendNotification(sub, body, options) {
      calls.push({ endpoint: sub.endpoint, body: JSON.parse(body), options });
      if (sub.endpoint.endsWith("admin-2")) { const err = new Error("gone"); err.statusCode = 410; throw err; }
      if (sub.endpoint.endsWith("courier-3")) { const err = new Error("boom"); err.statusCode = 500; throw err; }
    }
  };
  const payload = announcementPushPayload({ id: 7, title: "App de volta", message: "Entrem" });
  assert.equal(payload.tag, "despachefull-aviso-7");
  assert.equal(payload.kind, "announcement");
  const result = await sendWebPush({ webpush: fakeWebpush, db, subscriptions: subs, payload, ttl: 86400, urgency: "high" });
  assert.deepEqual(result, { sent: 1, failed: 2, removed: 1 });
  assert.ok(calls.every(c => c.options.TTL === 86400 && c.options.urgency === "high"));
  assert.ok(calls.every(c => c.body.message === "Entrem"));
  const left = (await db.query("SELECT endpoint FROM push_subscriptions ORDER BY id")).rows.map(r => r.endpoint);
  assert.ok(!left.includes("https://push.example/admin-2"));
  assert.ok(left.includes("https://push.example/courier-3"));
  await recordAnnouncementPush(db, first.id, result);
  const row = (await listAnnouncements(db)).find(r => Number(r.id) === Number(first.id));
  assert.equal(row.push_sent, 1);
  assert.equal(row.push_failed, 2);
});

function routeBlock(signature) {
  const start = server.indexOf(signature);
  assert.ok(start > -1, `rota ausente: ${signature}`);
  return server.slice(start, server.indexOf("\n}));", start));
}

await test("rotas exigem login; envio e histórico só para admin", async () => {
  assert.match(routeBlock('app.get("/api/announcements/current", auth,'), /currentAnnouncementForUser\(pool, req\.session\.user\.id\)/);
  assert.match(routeBlock('app.post("/api/announcements/:id/read", auth,'), /markAnnouncementRead\(pool, id, req\.session\.user\.id\)/);
  routeBlock('app.get("/api/admin/announcements", auth, adminOnly,');
  const send = routeBlock('app.post("/api/admin/announcements", auth, adminOnly, announcementLimiter,');
  assert.match(send, /emitRealtime\("announcement:changed", \{ all: true/);
  assert.match(send, /audit\(senderId, "ANNOUNCEMENT_SENT"/);
  assert.match(routeBlock('app.post("/api/admin/announcements/:id/end", auth, adminOnly,'), /audit\(req\.session\.user\.id, "ANNOUNCEMENT_ENDED"/);
  routeBlock('app.post("/api/push/configure", auth,');
  const pushTest = routeBlock('app.post("/api/push/test", auth, pushTestLimiter,');
  assert.match(pushTest, /onlyUserId: req\.session\.user\.id, endpoint/);
  assert.match(server.slice(server.indexOf("const pushTestLimiter")), /^const pushTestLimiter = rateLimit\(\{[\s\S]*?skipFailedRequests: true,/);
  routeBlock('app.post("/api/push/subscribe", auth,');
  assert.match(routeBlock('app.delete("/api/push/subscribe", auth,'), /WHERE endpoint=\$1 AND user_id=\$2/);
  assert.match(server, /const COURIER_SCOPED_REALTIME_EVENTS = new Set\(\[\n  "announcement:changed",/);
  const adminPush = server.slice(server.indexOf("async function sendPushToAdmins"), server.indexOf("async function sendAnnouncementPush"));
  assert.match(adminPush, /pushSubscriptionsFor\(pool, \{ roles: \["admin"\] \}\)/);
  assert.doesNotMatch(adminPush, /FROM push_subscriptions/);
  assert.equal((server.match(/webpush\.setVapidDetails\(vapidSubject\(config\.subject\),/g) || []).length, 4);
  assert.match(server.slice(server.indexOf("const announcementLimiter")), /^const announcementLimiter = rateLimit\(\{[\s\S]*?skipFailedRequests: true,/);
  assert.match(server, /CREATE TABLE IF NOT EXISTS announcements \(/);
  assert.match(server, /CREATE TABLE IF NOT EXISTS announcement_reads \(/);
});

await test("com o app suspenso, as rotas novas ficam fechadas", async () => {
  for (const [method, path] of [
    ["GET", "/api/announcements/current"], ["POST", "/api/announcements/1/read"],
    ["GET", "/api/admin/announcements"], ["POST", "/api/admin/announcements"],
    ["POST", "/api/push/configure"], ["POST", "/api/push/subscribe"], ["DELETE", "/api/push/subscribe"], ["POST", "/api/push/test"]
  ]) assert.equal(openWhenSuspended(method, path), false, `${method} ${path}`);
});

await test("telas: aba do admin, aviso em destaque, botão do motoboy e notificação", async () => {
  assert.match(html, /\['announcements','Aviso para todos'\]/);
  assert.match(html, /announcements:'system'/);
  assert.match(html, /else if\(page==='announcements'\)await loadAdminAnnouncements\(\);/);
  assert.match(html, /<section id="announcements" class="page">/);
  assert.match(html, /<div id="announcementModal" class="announcement-modal hidden" role="dialog" aria-modal="true"/);
  // Texto do aviso entra só como texto, nunca como HTML.
  assert.match(html, /\$\('announcementMessage'\)\.textContent=a\.message\|\|'';/);
  assert.match(html, /\$\('announcementTitle'\)\.textContent=/);
  assert.match(html, /escapeHtml\(a\.message\)/);
  assert.match(html, /socket\.on\('announcement:changed',/);
  assert.match(html, /onclick="closeCourierAccountMenu\(\);activateCourierPush\(\)">🔔 Ativar notificações/);
  assert.match(html, /<div id="courierPushCard" class="courier-push-card hidden"/);
  assert.match(html, /api\('\/api\/push\/subscribe',\{method:'POST'/);
  assert.match(html, /ANNOUNCEMENT_SENT:'Aviso para todos enviado'/);
  assert.match(html, /onclick="testPushOnThisDevice\(\)">🔔 Ativar e testar neste celular/);
  assert.match(html, /onclick="testPushOnThisDevice\(\)">Enviar teste para este aparelho/);
  assert.match(html, /api\('\/api\/push\/test',\{method:'POST',body:JSON\.stringify\(\{endpoint:sub\.endpoint\}\)\}\)/);
  assert.match(sw, /tag: data\.tag \|\| \(data\.id \? `despachefull-\$\{data\.id\}` : "despachefull-alert"\)/);
  // Perfis continuam só ADMIN e MOTOBOY; nada de KDS/telão novo.
  assert.doesNotMatch(html.slice(html.indexOf('<section id="announcements"'), html.indexOf('<section id="security"')), /kds|telão|wallboard/i);
});

console.log(JSON.stringify({ result: "PASS", tests: count }));
