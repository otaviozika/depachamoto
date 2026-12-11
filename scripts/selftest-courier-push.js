// Notificações no celular do motoboy: só as urgentes.
// Ficam: 1 pedido cancelado na rota (iFood/Anota AI), 2 pedido colocado na
// rota pelo caixa, 3 pedido passado para ele ou tirado dele, 4 senha
// redefinida. ("Aviso para todos" é outro envio, em selftest-announcements.)
// Saem: pagamento, PIX, presença, expediente, saída registrada, liberado,
// entrega já feita lançada na conta e baixa pelo código do cliente.
import fs from "node:fs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  claimCourierPush,
  courierOnRouteForOrder,
  courierPushMessages as m,
  orderLabel
} from "../lib/courier-push.js";

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
let count = 0;
async function test(name, fn) { await fn(); count += 1; console.log("PASS " + name); }

await test("número do pedido no formato da loja", async () => {
  assert.equal(orderLabel("1234"), "#1234");
  assert.equal(orderLabel("#1234"), "#1234");
  assert.equal(orderLabel(" ##77 "), "#77");
  assert.equal(orderLabel(""), "o pedido");
});

await test("mensagens curtas, com etiqueta e sem dados do cliente", async () => {
  const all = [
    m.orderCancelled({ platform: "ifood", orderNumber: "#1234" }),
    m.orderCancelled({ platform: "anotaai", orderNumber: "88" }),
    m.orderAddedToRoute({ orderNumber: "#55" }),
    m.orderTransferredIn({ orderNumber: "#57" }),
    m.orderTransferredOut({ orderNumber: "#57", toName: "Renato" }),
    m.passwordReset()
  ];
  for (const n of all) {
    assert.ok(n.kind && n.title && n.message && n.tag && n.url === "/" && n.ttl > 0, JSON.stringify(n));
    assert.ok(n.title.length <= 40, n.title);
    assert.ok(n.message.length <= 160, n.message);
    assert.doesNotMatch(n.message, /undefined|null|NaN/);
  }
  assert.equal(all[0].message, "O pedido #1234 foi cancelado no iFood. Fale com o caixa antes de entregar.");
  assert.equal(all[1].message, "O pedido #88 foi cancelado no Anota AI. Fale com o caixa antes de entregar.");
  assert.equal(all[2].message, "O caixa colocou o pedido #55 na sua rota.");
  assert.equal(all[4].message, "O caixa passou o pedido #57 para Renato.");
  assert.equal(m.orderTransferredOut({ orderNumber: "#57" }).message, "O caixa passou o pedido #57 para outro motoboy.");
  // Mesmo pedido = mesma etiqueta: a notificação nova substitui a anterior.
  assert.equal(all[3].tag, all[4].tag);
  assert.equal(m.orderCancelled({ platform: "ifood", orderNumber: "#57" }).tag, all[3].tag);
});

await test("só os avisos urgentes existem", async () => {
  assert.deepEqual(Object.keys(m).sort(), ["orderAddedToRoute", "orderCancelled", "orderTransferredIn", "orderTransferredOut", "passwordReset"]);
});

const pg = new PGlite();
await pg.exec(server.split("await pool.query(`")[1].split("`);")[0]);
const db = { query: (sql, args = []) => pg.query(sql, args) };
await pg.exec(`
  INSERT INTO users(id,name,username,password_hash,role) VALUES (1,'Admin','admin','x','admin'),(2,'Gabriel','gabriel','x','courier'),(3,'Renato','renato','x','courier');
  INSERT INTO dispatches(id,dispatch_code,order_number,courier_id,status) VALUES (10,'D10','#1234',2,'ON_ROAD'),(11,'D11','#900',3,'RELEASED');
  INSERT INTO ifood_orders(order_id,display_id) VALUES ('if-1','1234'),('if-2','900');
  INSERT INTO ifood_dispatch_links(ifood_order_id,dispatch_id,local_order_number) VALUES ('if-1',10,'#1234'),('if-2',11,'#900');
`);

await test("cancelamento acha o motoboy só se ele ainda está na rua", async () => {
  assert.deepEqual(await courierOnRouteForOrder(db, { platform: "ifood", orderId: "if-1" }), { courier_id: 2, local_order_number: "#1234" });
  assert.equal(await courierOnRouteForOrder(db, { platform: "ifood", orderId: "if-2" }), null, "saída já encerrada");
  assert.equal(await courierOnRouteForOrder(db, { platform: "ifood", orderId: "nao-existe" }), null);
  assert.equal(await courierOnRouteForOrder(db, { platform: "kds", orderId: "if-1" }), null);
});

await test("mesmo cancelamento repetido gera um aviso só", async () => {
  assert.equal(await claimCourierPush(db, { uniqueKey: "cancel:ifood:if-1", courierId: 2, kind: "order_cancelled" }), true);
  assert.equal(await claimCourierPush(db, { uniqueKey: "cancel:ifood:if-1", courierId: 2, kind: "order_cancelled" }), false);
  assert.equal(await claimCourierPush(db, { uniqueKey: "cancel:anotaai:if-1", courierId: 2, kind: "order_cancelled" }), true);
});

function block(start, end) {
  const a = server.indexOf(start);
  assert.ok(a > -1, `trecho ausente: ${start}`);
  const b = server.indexOf(end, a);
  assert.ok(b > a, `fim ausente: ${end}`);
  return server.slice(a, b);
}

await test("os pontos do servidor que tocam no celular", async () => {
  // 1 — cancelamento iFood e Anota AI (com chave contra repetição)
  assert.match(block('if (event.orderId && dispatchLifecycle === "CANCELLED") {', "UPDATE ifood_dispatch_links"), /notifyCancelledOrderOnRoute\("ifood", event\.orderId\);/);
  assert.match(block("async function upsertAnotaAiOrder(", "\n}\n"), /\["CANCELLED", "DENIED"\][\s\S]*Number\(previous\.status_code\) !== Number\(normalized\.statusCode\)[\s\S]*notifyCancelledOrderOnRoute\("anotaai", normalized\.orderId\);/);
  assert.match(block("function notifyCancelledOrderOnRoute(", "\n}\n"), /uniqueKey: `cancel:\$\{platform\}:\$\{orderId\}`/);
  // 2 — caixa coloca pedido a entregar (nunca a entrega já feita, nunca quando o próprio motoboy adiciona)
  assert.match(block("async function addRouteOrder(", "\n}\n"), /if \(recovery && !completedAssignment\) notifyCourier\(courierId, courierPushMessages\.orderAddedToRoute\(\{ orderNumber: orders\[0\] \}\)\);/);
  // 3 — transferência
  const transfer = block('app.post("/api/admin/dispatch-orders/:orderItemId/transfer"', "\n}));");
  assert.match(transfer, /notifyCourier\(transfer\.to_courier_id, courierPushMessages\.orderTransferredIn/);
  assert.match(transfer, /notifyCourier\(transfer\.from_courier_id, courierPushMessages\.orderTransferredOut/);
  // 4 — senha redefinida
  assert.match(block('app.post("/api/admin/couriers/:id/reset-password"', "\n}));"), /notifyCourier\(q\.rows\[0\]\.id, courierPushMessages\.passwordReset\(\)\);/);
  // Só esses pontos chamam notifyCourier (1 no cancelamento + 4 acima).
  assert.equal(server.match(/notifyCourier\(/g).length, 6, "definição + 5 chamadas");
});

await test("o que não é urgente não toca no celular", async () => {
  for (const route of [
    'app.post("/api/admin/attendance/checkin"',
    'app.post("/api/admin/attendance/:courierId/checkout"',
    'app.post("/api/admin/dispatches/manual"',
    'app.post("/api/admin/dispatches/:id/release"',
    'app.put("/api/admin/payments/:date/:courierId"',
    'app.post("/api/admin/couriers/:id/pix/verify"'
  ]) {
    assert.doesNotMatch(block(route, "\n}));"), /notifyCourier\(/, route);
  }
});

await test("envio em segundo plano, só no celular do motoboy e parado com o app suspenso", async () => {
  const notify = block("function notifyCourier(", "\n}\n");
  assert.match(notify, /if \(OPERATION_SUSPENSION\.suspended\) return;/);
  assert.match(notify, /sendCourierPush\(id, message, uniqueKey\)\.catch\(/, "não usa await: nunca atrasa a ação do caixa");
  const send = block("async function sendCourierPush(", "\n}\n");
  assert.match(send, /pushSubscriptionsFor\(pool, \{ roles: \["courier"\], onlyUserId: courierId \}\)/);
  assert.match(server, /CREATE TABLE IF NOT EXISTS courier_push_log \(/);
  // Nenhuma rota do próprio motoboy dispara notificação para ele mesmo.
  for (const route of ['app.post("/api/courier/depart"', 'app.post("/api/courier/attendance/checkin"', 'app.put("/api/courier/pix"']) {
    assert.doesNotMatch(block(route, "\n}));"), /notifyCourier\(/, route);
  }
  // Baixa pelo código do cliente é ação do próprio motoboy: sem notificação.
  for (const route of ['app.post("/api/courier/ifood/orders/:orderId/verify-delivery"', 'app.post("/api/courier/anotaai/orders/:orderId/confirm-delivery"']) {
    assert.doesNotMatch(block(route, "\n}));"), /notifyCourier\(/, route);
  }
  assert.doesNotMatch(block("async function runIfoodDeliveryEffects(", "\n}\n"), /notifyCourier\(|notifyDeliveryConfirmed/);
  assert.doesNotMatch(server, /deliveryConfirmed|delivered:ifood:/);
});

console.log(JSON.stringify({ result: "PASS", tests: count }));
