// Modo suspenso do DespacheFull, controlado SOMENTE pela variável de ambiente
// DESPACHEFULL_SUSPENSO no Render. Nenhum usuário do app (nem ADMIN) liga ou
// desliga isso pela tela.
//
// Suspenso = nada novo começa (presença no turno, pré-saída, saída, pedido extra
// na rota). Tudo o que já saiu termina normalmente: confirmação de entrega,
// ocorrências, liberação pelo admin, transferências, histórico, pagamentos e
// fechamento do dia. Nenhum dado é apagado.
//
// Sem a variável (ou com "false"), o app funciona exatamente como antes.

export const SUSPENSION_ENV = "DESPACHEFULL_SUSPENSO";
export const SUSPENSION_MESSAGE_ENV = "DESPACHEFULL_SUSPENSO_MENSAGEM";
export const SUSPENSION_CODE = "DESPACHEFULL_SUSPENDED";

export const DEFAULT_SUSPENSION_MESSAGE =
  "O DespacheFull está suspenso: novas saídas estão desativadas. Entregas que já saíram podem ser confirmadas normalmente.";

const TRUE_VALUES = new Set(["1", "true", "sim", "s", "yes", "y", "on", "ligado", "suspenso"]);
const FALSE_VALUES = new Set(["", "0", "false", "nao", "não", "n", "no", "off", "desligado", "ativo"]);

// Rotas que iniciam trabalho novo. Só POST; nenhuma rota de leitura, confirmação,
// ocorrência, liberação, transferência ou pagamento entra aqui.
export const BLOCKED_WHEN_SUSPENDED = Object.freeze([
  { method: "POST", path: "/api/courier/depart", label: "saída do motoboy" },
  { method: "POST", path: "/api/admin/dispatches/manual", label: "saída manual do admin" },
  { method: "POST", path: "/api/courier/route/orders", label: "pedido extra na rota" },
  { method: "POST", path: "/api/admin/dispatches/link-external", label: "pedido extra na rota (admin)" },
  { method: "POST", path: "/api/courier/pre-departures", label: "nova pré-saída" },
  { method: "POST", path: "/api/courier/pre-departures/:id/orders", label: "pedido na pré-saída" },
  { method: "POST", path: "/api/courier/pre-departures/:id/orders/:orderId/replace", label: "troca de pedido na pré-saída" },
  { method: "POST", path: "/api/courier/attendance/checkin", label: "presença no turno" },
  { method: "POST", path: "/api/admin/attendance/checkin", label: "presença manual pelo admin" },
]);

function pathToRegex(path) {
  const body = path
    .split("/")
    .map(part => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  // Express ignora maiúsculas e a barra final por padrão; o filtro precisa fazer o mesmo.
  return new RegExp(`^${body}/?$`, "i");
}

const BLOCKED_MATCHERS = BLOCKED_WHEN_SUSPENDED.map(r => ({ ...r, regex: pathToRegex(r.path) }));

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

export function blockedRouteFor(method, path) {
  const m = String(method || "").toUpperCase();
  const p = String(path || "");
  return BLOCKED_MATCHERS.find(r => r.method === m && r.regex.test(p)) || null;
}

/** Middleware Express: responde 423 nas rotas de trabalho novo enquanto suspenso. */
export function createSuspensionMiddleware(state, { onBlocked } = {}) {
  return function operationSuspension(req, res, next) {
    if (!state.suspended) return next();
    const route = blockedRouteFor(req.method, req.path);
    if (!route) return next();
    try {
      onBlocked?.(req, route);
    } catch {
      // registro é best-effort; nunca impede a resposta
    }
    res.setHeader("Cache-Control", "no-store");
    return res.status(423).json({
      error: state.message,
      code: SUSPENSION_CODE,
      suspended: true,
      server_now: new Date().toISOString(),
    });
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
  return `${SUSPENSION_ENV}: ligado — DespacheFull SUSPENSO (novas saídas bloqueadas; entregas em rota, histórico e pagamentos seguem disponíveis).`;
}
