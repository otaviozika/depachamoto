// Modo suspenso (DESPACHEFULL_SUSPENSO): app fechado para todos, só a tela com a
// mensagem. Testa a leitura da variável, o que fecha, o que fica aberto e a
// ligação com server.js / index.html.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import express from "express";
import {
  DEFAULT_SUSPENSION_MESSAGE,
  OPEN_WHEN_SUSPENDED,
  SUSPENSION_CODE,
  createSocketSuspensionGuard,
  createSuspensionMiddleware,
  openWhenSuspended,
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

// Tudo do DespacheFull fecha: login, sessão, motoboy, admin, recuperação de senha.
const CLOSED = [
  ["POST", "/api/login"],
  ["POST", "/api/LOGIN"],
  ["POST", "/api/login/"],
  ["POST", "/api/register"],
  ["GET", "/api/me"],
  ["POST", "/api/logout"],
  ["POST", "/api/presence"],
  ["POST", "/api/password-recovery/request"],
  ["POST", "/api/password-recovery/reset"],
  ["POST", "/api/courier/depart"],
  ["GET", "/api/courier/dispatches"],
  ["POST", "/api/courier/ifood/orders/abc/verify-delivery"],
  ["POST", "/api/courier/anotaai/orders/abc/confirm-delivery"],
  ["GET", "/api/admin/dashboard"],
  ["POST", "/api/admin/payments/close-day"],
  ["POST", "/api/admin/dispatches/manual"],
  ["PUT", "/api/admin/payments/rules"],
  ["DELETE", "/api/admin/couriers/3"],
  ["GET", "/api/admin/ifood/health"],
  ["POST", "/api/public/config"],
  ["POST", "/api/live"],
  ["GET", "/api/nao-existe"],
  ["GET", "/api"],
];

// Só o necessário para o serviço existir e o que não é o DespacheFull da loja.
const OPEN = [
  ["GET", "/api/live"],
  ["HEAD", "/api/live"],
  ["GET", "/api/health"],
  ["GET", "/api/public/config"],
  ["GET", "/api/Public/Config/"],
  ["POST", "/api/csp-report"],
  ["GET", "/api/public/oldman/queue"],
  ["POST", "/api/integrations/tagme/webhook"],
  ["GET", "/"],
  ["GET", "/index.html"],
  ["GET", "/oldman/"],
  ["GET", "/brand-wordmark-light.png"],
  ["GET", "/service-worker.js"],
  ["GET", "/socket.io/"],
];

await test("tudo do DespacheFull fica fechado", () => {
  for (const [m, p] of CLOSED) assert.equal(openWhenSuspended(m, p), false, `${m} ${p} deveria fechar`);
});

await test("saúde do Render, tela de suspenso, Old Man e Tagme continuam abertos", () => {
  for (const [m, p] of OPEN) assert.equal(openWhenSuspended(m, p), true, `${m} ${p} precisa ficar aberto`);
  assert.equal(OPEN_WHEN_SUSPENDED.length, 6, "lista aberta mudou: revise com cuidado");
});

async function withApp(state, fn) {
  const app = express();
  app.use(express.json());
  let blocked = 0;
  app.use(createSuspensionMiddleware(state, { onBlocked: () => blocked++ }));
  app.all(/.*/, (req, res) => res.json({ ok: true, path: req.path }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, () => blocked);
  } finally {
    await new Promise(r => server.close(r));
  }
}

const send = (base, m, p) =>
  fetch(base + p, { method: m, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(m) ? undefined : "{}" });

await test("ligado: API responde 423 com a mensagem; abertos seguem", async () => {
  const state = readSuspension({ DESPACHEFULL_SUSPENSO: "true", DESPACHEFULL_SUSPENSO_MENSAGEM: "Suspenso pelo administrador." });
  await withApp(state, async (base, blocked) => {
    for (const [m, p] of CLOSED) {
      const r = await send(base, m, p + "?x=1");
      assert.equal(r.status, 423, `${m} ${p}`);
      const d = await r.json();
      assert.equal(d.code, SUSPENSION_CODE);
      assert.equal(d.error, "Suspenso pelo administrador.");
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    assert.equal(blocked(), CLOSED.length);
    for (const [m, p] of OPEN) {
      const r = await send(base, m, p);
      assert.equal(r.status, 200, `${m} ${p}`);
    }
  });
});

await test("desligado: nenhuma rota é afetada", async () => {
  await withApp(readSuspension({}), async (base, blocked) => {
    for (const [m, p] of CLOSED) assert.equal((await send(base, m, p)).status, 200, `${m} ${p}`);
    assert.equal(blocked(), 0);
  });
});

await test("tempo real recusado só quando suspenso", () => {
  const on = createSocketSuspensionGuard(readSuspension({ DESPACHEFULL_SUSPENSO: "true", DESPACHEFULL_SUSPENSO_MENSAGEM: "Fechado." }));
  let err = "não chamou";
  on({}, e => { err = e; });
  assert.equal(err?.data?.code, SUSPENSION_CODE);
  assert.equal(err?.data?.message, "Fechado.");
  const off = createSocketSuspensionGuard(readSuspension({}));
  off({}, e => { err = e; });
  assert.equal(err, undefined);
});

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");

await test("server.js: bloqueio antes de qualquer rota, tempo real e notificações", () => {
  const mw = server.indexOf("app.use(createSuspensionMiddleware(OPERATION_SUSPENSION");
  assert.ok(mw > 0, "middleware precisa estar registrado");
  const firstRoute = server.search(/\napp\.(get|post|put|patch|delete)\(/);
  assert.ok(firstRoute > mw, "o middleware precisa vir antes da primeira rota");
  const guard = server.indexOf("io.use(createSocketSuspensionGuard(OPERATION_SUSPENSION))");
  assert.ok(guard > 0 && guard < server.indexOf("io.use(async (socket, next)"), "tempo real recusado antes da autenticação do socket");
  assert.match(server, /async function sendPushToAdmins\(notification\) \{\s*\/\/[^\n]*\n\s*if \(OPERATION_SUSPENSION\.suspended\) return;/, "sem notificação no celular do admin");
  assert.match(server, /\.\.\.publicSuspension\(OPERATION_SUSPENSION\)/, "config pública expõe o estado");
  for (const r of OPEN_WHEN_SUSPENDED) {
    const path = r.path === "/api/csp-report" ? "CSP_REPORT_PATH" : r.path;
    assert.ok(server.includes(path), `${r.path} não encontrada em server.js`);
  }
});

await test("tela de suspenso no app", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="suspensionScreen"/);
  assert.match(html, /body\.suspended-mode \.suspension-screen\{display:flex\}/);
  assert.match(html, /\.suspension-screen\{[^}]*position:fixed;inset:0;z-index:100000/, "tela cobre tudo, acima do carregamento");
  assert.match(html, /setSuspension\(d\.suspended===true,d\.suspendedMessage\)/);
  assert.match(html, /d\.code==='DESPACHEFULL_SUSPENDED'\)setSuspension\(true,d\.error\)/);
  assert.match(html, /err\?\.data\?\.code==='DESPACHEFULL_SUSPENDED'\)\{setSuspension\(true,err\.data\.message\)/);
  assert.match(html, /\$\('suspensionMessage'\)\.textContent=text/, "mensagem entra como texto, nunca como HTML");
  assert.doesNotMatch(html, /suspensionMessage'\)\.innerHTML/);
  assert.match(html, /if\(suspensionShown\)\{suspensionShown=false;location\.reload\(\);\}/, "volta sozinho quando o app é religado");
  assert.match(html, /err\.code==='DESPACHEFULL_SUSPENDED'\)break;/, "fila offline não descarta saída");
  assert.doesNotMatch(html, /suspensionBanner/, "faixa antiga removida");
});

console.log(JSON.stringify({ result: "PASS", feature: "operation_suspension", tests: passed }));
