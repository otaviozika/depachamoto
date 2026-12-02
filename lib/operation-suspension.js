// Modo suspenso do DespacheFull, controlado SOMENTE pela variável de ambiente
// DESPACHEFULL_SUSPENSO no Render. Nenhum usuário do app (nem ADMIN) liga ou
// desliga isso pela tela.
//
// Suspenso = o app fica fechado para todos: ninguém faz login (motoboy ou admin),
// sessões abertas param de funcionar, o tempo real recusa conexões e o celular
// mostra só a tela com a mensagem. Nenhum dado é apagado; ao religar, tudo volta
// como estava.
//
// Continuam respondendo apenas o que não é o DespacheFull da loja ou é
// necessário para o serviço existir: teste de saúde do Render, configuração
// pública (é ela que mostra a tela de suspenso), relatório de CSP, página
// pública da Old Man e a fila da Tagme.
//
// Sem a variável (ou com "false"), o app funciona exatamente como antes.

export const SUSPENSION_ENV = "DESPACHEFULL_SUSPENSO";
export const SUSPENSION_MESSAGE_ENV = "DESPACHEFULL_SUSPENSO_MENSAGEM";
export const SUSPENSION_CODE = "DESPACHEFULL_SUSPENDED";

export const DEFAULT_SUSPENSION_MESSAGE = "O DespacheFull está suspenso no momento.";

const TRUE_VALUES = new Set(["1", "true", "sim", "s", "yes", "y", "on", "ligado", "suspenso"]);
const FALSE_VALUES = new Set(["", "0", "false", "nao", "não", "n", "no", "off", "desligado", "ativo"]);

// Únicas rotas da API que seguem abertas com o app suspenso.
export const OPEN_WHEN_SUSPENDED = Object.freeze([
  { method: "GET", path: "/api/live", reason: "teste de saúde do Render" },
  { method: "GET", path: "/api/health", reason: "teste de saúde" },
  { method: "GET", path: "/api/public/config", reason: "mostra a tela de suspenso" },
  { method: "POST", path: "/api/csp-report", reason: "relatório de segurança do navegador" },
  { method: "GET", path: "/api/public/oldman/queue", reason: "página pública da Old Man" },
  { method: "POST", path: "/api/integrations/tagme/webhook", reason: "fila da Tagme" },
]);

function normalizePath(path) {
  // Express ignora maiúsculas e a barra final por padrão; o filtro faz o mesmo.
  const p = String(path || "").toLowerCase();
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

const OPEN_KEYS = new Set(OPEN_WHEN_SUSPENDED.map(r => `${r.method} ${normalizePath(r.path)}`));

function cleanMessage(raw) {
  const text = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return text || DEFAULT_SUSPENSION_MESSAGE;
}

/** Lê o estado a partir do ambiente. Valor desconhecido = suspenso (falha segura) com aviso. */
export function readSuspension(env = process.env) {
  const raw = String(env[SUSPENSION_ENV] ?? "").trim().toLowerCase();
  let suspended;
  let invalid = false;
  if (TRUE_VALUES.has(raw)) suspended = true;
  else if (FALSE_VALUES.has(raw)) suspended = false;
  else {
    suspended = true;
    invalid = true;
  }
  return Object.freeze({
    suspended,
    invalid,
    rawValue: raw,
    message: suspended ? cleanMessage(env[SUSPENSION_MESSAGE_ENV]) : "",
  });
}

/** true quando a requisição fica aberta mesmo com o app suspenso. */
export function openWhenSuspended(method, path) {
  const m = String(method || "").toUpperCase();
  const p = normalizePath(path);
  if (!p.startsWith("/api/") && p !== "/api") return true; // páginas e arquivos: a tela de suspenso vem do próprio app
  const key = `${m === "HEAD" ? "GET" : m} ${p}`;
  return OPEN_KEYS.has(key);
}

export function suspendedBody(state) {
  return { error: state.message, code: SUSPENSION_CODE, suspended: true, server_now: new Date().toISOString() };
}

/** Middleware Express: responde 423 em toda a API do DespacheFull enquanto suspenso. */
export function createSuspensionMiddleware(state, { onBlocked } = {}) {
  return function operationSuspension(req, res, next) {
    if (!state.suspended || openWhenSuspended(req.method, req.path)) return next();
    try {
      onBlocked?.(req);
    } catch {
      // registro é best-effort; nunca impede a resposta
    }
    res.setHeader("Cache-Control", "no-store");
    return res.status(423).json(suspendedBody(state));
  };
}

/** Middleware do Socket.IO: recusa o tempo real enquanto suspenso. */
export function createSocketSuspensionGuard(state) {
  return function socketSuspension(socket, next) {
    if (!state.suspended) return next();
    const error = new Error(state.message);
    error.data = { code: SUSPENSION_CODE, message: state.message };
    return next(error);
  };
}

/** Estado exposto ao app (sem detalhes internos). */
export function publicSuspension(state) {
  return state.suspended ? { suspended: true, suspendedMessage: state.message } : { suspended: false, suspendedMessage: "" };
}

export function startupLogLine(state) {
  if (!state.suspended) return `${SUSPENSION_ENV}: desligado — DespacheFull operando normalmente.`;
  if (state.invalid) {
    return `${SUSPENSION_ENV}="${state.rawValue}" não reconhecido — por segurança o DespacheFull ficou SUSPENSO. Use true ou false.`;
  }
  return `${SUSPENSION_ENV}: ligado — DespacheFull SUSPENSO (login e app fechados para todos; dados preservados).`;
}
