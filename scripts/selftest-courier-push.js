// Notificações no celular do motoboy (itens 1 a 8):
// 1 pedido cancelado na rota (iFood/Anota AI), 2 pedido colocado/lançado/
// passado pelo caixa, 3 saída registrada pelo caixa, 4 liberado, 5 presença e
// expediente, 6 pagamento e PIX, 7 senha redefinida.
import fs from "node:fs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  claimCourierPush,
  courierOnRouteForOrder,
  courierPushMessages as m,
  ifoodOrderNumberForPush,
  orderLabel,
  orderList,
  paymentPushFor
} from "../lib/courier-push.js";

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
let count = 0;
async function test(name, fn) { await fn(); count += 1; console.log("PASS " + name); }

await test("número do pedido e lista no formato da loja", async () => {
  assert.equal(orderLabel("1234"), "#1234");
  assert.equal(orderLabel("#1234"), "#1234");
  assert.equal(orderLabel(" ##77 "), "#77");
  assert.equal(orderList(["12"]), "#12");
  assert.equal(orderList(["12", "#15"]), "#12 e #15");
  assert.equal(orderList(["1", "2", "3"]), "#1, #2 e #3");
});

await test("mensagens curtas, com etiqueta e sem dados do cliente", async () => {
  const all = [
    m.orderCancelled({ platform: "ifood", orderNumber: "#1234" }),
    m.orderCancelled({ platform: "anotaai", orderNumber: "88" }),
    m.orderAddedToRoute({ orderNumber: "#55" }),
    m.completedOrderAssigned({ orderNumber: "#56" }),
    m.orderTransferredIn({ orderNumber: "#57" }),
    m.orderTransferredOut({ orderNumber: "#57", toName: "Renato" }),
    m.manualDeparture({ orderNumbers: ["#12", "#15"] }),
    m.released(),
    m.checkin({ shiftLabel: "Almoço" }),
    m.checkout({ shiftLabel: "Janta" }),
    m.paymentReviewed({ shiftLabel: "Almoço", date: "2026-12-10", amount: 78 }),
    m.paymentPaid({ shiftLabel: "Janta", date: "2026-12-10", amount: 1234.5, method: "PIX" }),
    m.pixVerified(),
    m.passwordReset(),
    m.deliveryConfirmed({ platform: "ifood", orderNumber: "#1234" })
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
  assert.equal(all[5].message, "O caixa passou o pedido #57 para Renato.");
  assert.equal(m.orderTransferredOut({ orderNumber: "#57" }).message, "O caixa passou o pedido #57 para outro motoboy.");
  assert.equal(all[6].message, "O caixa registrou uma saída no seu nome com os pedidos #12 e #15.");
  assert.equal(m.manualDeparture({ orderNumbers: ["#9"] }).message, "O caixa registrou uma saída no seu nome com o pedido #9.");
  assert.equal(all[8].message, "O caixa confirmou sua presença no turno de Almoço.");
  assert.equal(all[10].message, "Seu pagamento de Almoço 10/12 foi conferido: R$ 78,00.");
  assert.equal(all[11].message, "Seu pagamento de Janta 10/12 foi pago: R$ 1.234,50 (PIX).");
  assert.equal(all[14].title, "Pedido confirmado");
  assert.equal(all[14].message, "Código aceito: o pedido #1234 foi dado como entregue no iFood.");
  // Mesmo pedido = mesma etiqueta: a notificação nova substitui a anterior.
  assert.equal(all[4].tag, all[5].tag);
  assert.equal(m.orderCancelled({ platform: "ifood", orderNumber: "#57" }).tag, all[4].tag);
});

await test("pagamento só avisa na mudança para conferido ou pago", async () => {
  const base = { shiftLabel: "Almoço", date: "2026-12-10", amount: 50, method: "PIX" };
  assert.equal(paymentPushFor({ ...base, previousStatus: null, status: "OPEN" }), null);
  assert.equal(paymentPushFor({ ...base, previousStatus: "OPEN", status: "REVIEWED" }).kind, "payment_reviewed");
  assert.equal(paymentPushFor({ ...base, previousStatus: "REVIEWED", status: "PAID" }).kind, "payment_paid");
  assert.equal(paymentPushFor({ ...base, previousStatus: null, status: "PAID" }).kind, "payment_paid");
  assert.equal(paymentPushFor({ ...base, previousStatus: "PAID", status: "PAID" }), null, "salvar igual não avisa");
  assert.equal(paymentPushFor({ ...base, previousStatus: "PAID", status: "REVIEWED" }), null, "reabrir não avisa");
  assert.equal(paymentPushFor({ ...base, previousStatus: "REVIEWED", status: "OPEN" }), null);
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

await test("pedido confirmado: número da loja, um aviso só por pedido", async () => {
  assert.equal(await ifoodOrderNumberForPush(db, "if-1"), "#1234", "usa o número da saída");
  await pg.exec("INSERT INTO ifood_orders(order_id,display_id) VALUES ('if-3','7788')");
  assert.equal(await ifoodOrderNumberForPush(db, "if-3"), "7788", "sem saída vinculada usa o número do iFood");
  assert.equal(await ifoodOrderNumberForPush(db, "nao-existe"), null);
  assert.equal(await claimCourierPush(db, { uniqueKey: "delivered:ifood:if-1", courierId: 2, kind: "delivery_confirmed" }), true);
  assert.equal(await claimCourierPush(db, { uniqueKey: "delivered:ifood:if-1", courierId: 2, kind: "delivery_confirmed" }), false, "baixa reprocessada não repete");
});

function block(start, end) {
  const a = server.indexOf(start);
  assert.ok(a > -1, `trecho ausente: ${start}`);
  const b = server.indexOf(end, a);
  assert.ok(b > a, `fim ausente: ${end}`);
  return server.slice(a, b);
}

await test("os 8 pontos do servidor disparam a notificação certa", async () => {
  // 1 — cancelamento iFood e Anota AI (com chave contra repetição)
  assert.match(block('if (event.orderId && dispatchLifecycle === "CANCELLED") {', "UPDATE ifood_dispatch_links"), /notifyCancelledOrderOnRoute\("ifood", event\.orderId\);/);
  assert.match(block("async function upsertAnotaAiOrder(", "\n}\n"), /\["CANCELLED", "DENIED"\][\s\S]*Number\(previous\.status_code\) !== Number\(normalized\.statusCode\)[\s\S]*notifyCancelledOrderOnRoute\("anotaai", normalized\.orderId\);/);
  assert.match(block("function notifyCancelledOrderOnRoute(", "\n}\n"), /uniqueKey: `cancel:\$\{platform\}:\$\{orderId\}`/);
  // 2 — caixa coloca/lança pedido (nunca quando o próprio motoboy adiciona) e transferência
  assert.match(block("async function addRouteOrder(", "\n}\n"), /if \(recovery\) notifyCourier\(courierId, completedAssignment\s*\? courierPushMessages\.completedOrderAssigned\(\{ orderNumber: orders\[0\] \}\)\s*: courierPushMessages\.orderAddedToRoute\(\{ orderNumber: orders\[0\] \}\)\);/);
  const transfer = block('app.post("/api/admin/dispatch-orders/:orderItemId/transfer"', "\n}));");
  assert.match(transfer, /notifyCourier\(transfer\.to_courier_id, courierPushMessages\.orderTransferredIn/);
  assert.match(transfer, /notifyCourier\(transfer\.from_courier_id, courierPushMessages\.orderTransferredOut/);
  // 3 — saída manual (só a primeira vez, não na repetição idempotente)
  assert.match(block('app.post("/api/admin/dispatches/manual"', "\n}));"), /if \(!result\.duplicate\) \{[\s\S]*notifyCourier\(courierId, courierPushMessages\.manualDeparture\(\{ orderNumbers: orders \}\)\);\n  \}/);
  // 4 — liberado
  assert.match(block('app.post("/api/admin/dispatches/:id/release"', "\n}));"), /notifyCourier\(dispatch\.courier_id, courierPushMessages\.released\(\)\);/);
  // 5 — presença (só quando registrou agora) e expediente encerrado
  assert.match(block('app.post("/api/admin/attendance/checkin"', "\n}));"), /if \(inserted\.rowCount\) \{[\s\S]*notifyCourier\(courierId, courierPushMessages\.checkin\(\{ shiftLabel: shift\.shift_label \}\)\);\n  \}/);
  assert.match(block('app.post("/api/admin/attendance/:courierId/checkout"', "\n}));"), /notifyCourier\(courierId, courierPushMessages\.checkout\(\{ shiftLabel: attendanceView\.shift_label \}\)\);/);
  // 6 — pagamento e PIX (PIX só quando ainda não estava confirmado)
  assert.match(block('app.put("/api/admin/payments/:date/:courierId"', "\n}));"), /notifyCourier\(courierId,paymentPushFor\(\{previousStatus:existing\?\.status\|\|null,status,/);
  assert.match(block('app.post("/api/admin/couriers/:id/pix/verify"', "\n}));"), /if \(courier\.pix_status !== "VERIFIED"\) notifyCourier\(courier\.id, courierPushMessages\.pixVerified\(\)\);/);
  // 8 — código do cliente aceito e baixa de entregue (só depois que a baixa termina)
  const effects = block("async function runIfoodDeliveryEffects(", "\n}\n");
  assert.match(effects, /const done = await finishIfoodDeliveryEffects\(pool,row\);\n\s*if \(done\.rowCount\) notifyDeliveryConfirmed\(row\);/);
  const delivered = block("function notifyDeliveryConfirmed(", "\n}\n");
  assert.match(delivered, /if \(OPERATION_SUSPENSION\.suspended/);
  assert.match(delivered, /courierPushMessages\.deliveryConfirmed\(\{ platform: "ifood", orderNumber \}\)/);
  assert.match(delivered, /uniqueKey: `delivered:ifood:\$\{row\.ifood_order_id\}`/);
  // 7 — senha redefinida
  assert.match(block('app.post("/api/admin/couriers/:id/reset-password"', "\n}));"), /notifyCourier\(q\.rows\[0\]\.id, courierPushMessages\.passwordReset\(\)\);/);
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
});

console.log(JSON.stringify({ result: "PASS", tests: count }));
