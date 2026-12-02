// Modo suspenso (DESPACHEFULL_SUSPENSO): leitura da variável, rotas bloqueadas,
// rotas que precisam continuar livres e ligação com server.js / index.html.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import express from "express";
import {
  BLOCKED_WHEN_SUSPENDED,
  DEFAULT_SUSPENSION_MESSAGE,
  SUSPENSION_CODE,
  blockedRouteFor,
  createSuspensionMiddleware,
  publicSuspension,
  readSuspension,
  startupLogLine,
} from "../lib/operation-suspension.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log("PASS " + name);
}

await test("sem variável o app funciona como antes", () => {
  const s = readSuspension({});
  assert.equal(s.suspended, false);
  assert.deepEqual(publicSuspension(s), { suspended: false, suspendedMessage: "" });
  assert.match(startupLogLine(s), /operando normalmente/);
});

await test("valores de ligado e desligado", () => {
  for (const v of ["true", "TRUE", " sim ", "1", "on", "s", "suspenso"]) assert.equal(readSuspension({ DESPACHEFULL_SUSPENSO: v }).suspended, true, v);
  for (const v of ["false", "FALSE", "nao", "não", "0", "", "  ", "off", "ativo"]) assert.equal(readSuspension({ DESPACHEFULL_SUSPENSO: v }).suspended, false, v);
});

await test("valor desconhecido fica suspenso e avisa no log", () => {
  const s = readSuspension({ DESPACHEFULL_SUSPENSO: "talvez" });
  assert.equal(s.suspended, true);
  assert.equal(s.invalid, true);
  assert.match(startupLogLine(s), /não reconhecido/);
});

await test("mensagem padrão, personalizada e saneada", () => {
  assert.equal(readSuspension({ DESPACHEFULL_SUSPENSO: "true" }).message, DEFAULT_SUSPENSION_MESSAGE);
  assert.equal(readSuspension({ DESPACHEFULL_SUSPENSO: "true", DESPACHEFULL_SUSPENSO_MENSAGEM: "  Fale com o Hernandes.  " }).message, "Fale com o Hernandes.");
  const long = readSuspension({ DESPACHEFULL_SUSPENSO: "true", DESPACHEFULL_SUSPENSO_MENSAGEM: "a\n\tb" + "x".repeat(500) }).message;
  assert.ok(long.length <= 240);
  assert.ok(!/[\n\t]/.test(long));
  assert.equal(readSuspension({ DESPACHEFULL_SUSPENSO: "false", DESPACHEFULL_SUSPENSO_MENSAGEM: "x" }).message, "");
});

const BLOCKED_SAMPLES = [
  ["POST", "/api/courier/depart"],
  ["POST", "/api/admin/dispatches/manual"],
  ["POST", "/api/courier/route/orders"],
  ["POST", "/api/admin/dispatches/link-external"],
  ["POST", "/api/courier/pre-departures"],
  ["POST", "/api/courier/pre-departures/12/orders"],
  ["POST", "/api/courier/pre-departures/12/orders/99/replace"],
  ["POST", "/api/courier/attendance/checkin"],
  ["POST", "/api/admin/attendance/checkin"],
  ["POST", "/api/courier/depart/"],
  ["POST", "/API/Courier/Depart"],
  ["POST", "/api/admin/Dispatches/MANUAL"],
];

// Tudo o que termina o que já saiu, consulta ou paga precisa continuar livre.
const ALLOWED_SAMPLES = [
  ["GET", "/api/courier/depart"],
  ["POST", "/api/courier/ifood/orders/abc/verify-delivery"],
  ["POST", "/api/courier/anotaai/orders/abc/confirm-delivery"],
  ["POST", "/api/courier/ifood/orders/abc/confirmation/help"],
  ["POST", "/api/courier/dispatches/5/incidents"],
  ["POST", "/api/courier/dispatches/5/release-request"],
  ["POST", "/api/courier/pre-departures/12/cancel"],
  ["POST", "/api/courier/pre-departures/12/orders/99/check"],
  ["DELETE", "/api/courier/pre-departures/12/orders/99"],
  ["POST", "/api/admin/pre-departures/12/cancel"],
  ["POST", "/api/admin/dispatches/5/release"],
  ["POST", "/api/admin/dispatch-orders/7/transfer"],
  ["POST", "/api/admin/delivery-incidents/3/decision"],
  ["POST", "/api/admin/attendance/4/checkout"],
  ["POST", "/api/admin/payments/close-day"],
  ["PUT", "/api/admin/payments/2026-12-01/4"],
  ["POST", "/api/admin/payments/drive/sync"],
  ["POST", "/api/admin/ifood/orders/abc/retry-dispatch"],
  ["POST", "/api/admin/anotaai/orders/abc/retry-dispatch"],
  ["POST", "/api/login"],
  ["POST", "/api/logout"],
  ["POST", "/api/presence"],
  ["POST", "/api/integrations/tagme/webhook"],
  ["POST", "/api/courier/departures"],
  ["POST", "/api/courier/depart-x"],
];

await test("rotas de trabalho novo são reconhecidas", () => {
  for (const [m, p] of BLOCKED_SAMPLES) assert.ok(blockedRouteFor(m, p), `${m} ${p} deveria bloquear`);
});

await test("rotas de terminar, consultar e pagar continuam livres", () => {
  for (const [m, p] of ALLOWED_SAMPLES) assert.equal(blockedRouteFor(m, p), null, `${m} ${p} não pode bloquear`);
});

async function withApp(state, fn) {
  const app = express();
  app.use(express.json());
  const blocked = [];
  app.use(createSuspensionMiddleware(state, { onBlocked: (_req, r) => blocked.push(r.label) }));
  app.all(/.*/, (req, res) => res.json({ ok: true, path: req.path }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, blocked);
  } finally {
    await new Promise(r => server.close(r));
  }
}

await test("ligado: middleware responde 423 com mensagem e deixa o resto passar", async () => {
  const state = readSuspension({ DESPACHEFULL_SUSPENSO: "true", DESPACHEFULL_SUSPENSO_MENSAGEM: "Suspenso pelo administrador." });
  await withApp(state, async (base, blocked) => {
    for (const [m, p] of BLOCKED_SAMPLES) {
      const r = await fetch(base + p + "?x=1", { method: m, headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 423, `${m} ${p}`);
      const d = await r.json();
      assert.equal(d.code, SUSPENSION_CODE);
      assert.equal(d.error, "Suspenso pelo administrador.");
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    assert.equal(blocked.length, BLOCKED_SAMPLES.length);
    for (const [m, p] of ALLOWED_SAMPLES) {
      const r = await fetch(base + p, { method: m, headers: { "content-type": "application/json" }, body: m === "GET" ? undefined : "{}" });
      assert.equal(r.status, 200, `${m} ${p}`);
    }
  });
});

await test("desligado: nenhuma rota é afetada", async () => {
  await withApp(readSuspension({}), async (base, blocked) => {
    for (const [m, p] of BLOCKED_SAMPLES) {
      const r = await fetch(base + p, { method: m, headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 200, `${m} ${p}`);
    }
    assert.equal(blocked.length, 0);
  });
});

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");

await test("server.js registra o bloqueio antes de qualquer rota", () => {
  const mw = server.indexOf("app.use(createSuspensionMiddleware(OPERATION_SUSPENSION");
  assert.ok(mw > 0, "middleware precisa estar registrado");
  const firstRoute = server.search(/\napp\.(get|post|put|patch|delete)\(/);
  assert.ok(firstRoute > mw, "o middleware precisa vir antes da primeira rota");
  assert.ok(server.indexOf("app.use(sessionMiddleware)") < mw, "sessão precisa vir antes (registro do usuário)");
  assert.match(server, /\.\.\.publicSuspension\(OPERATION_SUSPENSION\)/, "config pública expõe o estado");
});

await test("toda rota bloqueada existe em server.js com o mesmo método", () => {
  for (const r of BLOCKED_WHEN_SUSPENDED) {
    const literal = new RegExp(`app\\.${r.method.toLowerCase()}\\(\\s*["'\`]${r.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`);
    assert.match(server, literal, `${r.method} ${r.path} não encontrada — rota renomeada? atualize lib/operation-suspension.js`);
  }
});

await test("tela mostra o aviso e preserva a fila offline", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="suspensionBanner"/);
  assert.match(html, /setSuspension\(d\.suspended===true,d\.suspendedMessage\)/);
  assert.match(html, /d\.code==='DESPACHEFULL_SUSPENDED'\)setSuspension\(true,d\.error\)/);
  assert.match(html, /err\.code==='DESPACHEFULL_SUSPENDED'\)break;/, "fila offline não pode descartar saída");
  assert.match(html, /banner\.textContent=/, "mensagem entra como texto, nunca como HTML");
  assert.doesNotMatch(html, /suspensionBanner['"]?\)\.innerHTML/);
});

console.log(JSON.stringify({ result: "PASS", feature: "operation_suspension", tests: passed }));
