// Limpeza automática do banco (etapa 2 das melhorias de dez/2026).
//
// Regras aprovadas pelo dono do app em 22/12/2026:
// 1. Eventos do iFood com mais de 30 dias são apagados.
// 2. Pedidos do iFood com mais de 60 dias ficam no banco, mas a cópia do
//    pedido perde a lista de itens, os descontos, as taxas e os dados do
//    cliente além do nome. Endereço, valores, pagamento e datas ficam.
// 3. Avisos do painel com mais de 30 dias são apagados.
//
// Tudo roda em lotes pequenos para não travar o banco durante o expediente.

export const DB_RETENTION_RULES = Object.freeze({
  ifoodEventsDays: 30,
  ifoodOrderSlimDays: 60,
  notificationsDays: 30
});

// Chaves tiradas da cópia do pedido do iFood depois do prazo.
export const IFOOD_ORDER_DROPPED_KEYS = Object.freeze(["items", "benefits", "additionalFees"]);

const DEFAULTS = Object.freeze({ batchSize: 2000, maxBatches: 100 });

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const SQL = {
  countEvents: `SELECT COUNT(*)::int AS n FROM ifood_events
    WHERE received_at < NOW() - make_interval(days => $1)`,
  deleteEvents: `DELETE FROM ifood_events WHERE event_id IN (
      SELECT event_id FROM ifood_events
      WHERE received_at < NOW() - make_interval(days => $1)
      LIMIT $2)`,

  // Pedido "ainda não enxugado": tem alguma das chaves tiradas ou um cliente
  // com mais do que o nome.
  slimCandidate: `order_created_at < NOW() - make_interval(days => $1)
      AND jsonb_typeof(payload) = 'object'
      AND (payload ?| ARRAY['items','benefits','additionalFees']
        OR (jsonb_typeof(payload->'customer') = 'object'
            AND (payload->'customer') - 'name' <> '{}'::jsonb)
        OR (payload ? 'customer' AND jsonb_typeof(payload->'customer') <> 'object'))`,

  countNotifications: `SELECT COUNT(*)::int AS n FROM notifications
    WHERE created_at < NOW() - make_interval(days => $1)`,
  deleteNotifications: `DELETE FROM notifications WHERE id IN (
      SELECT id FROM notifications
      WHERE created_at < NOW() - make_interval(days => $1)
      LIMIT $2)`
};

SQL.countOrders = `SELECT COUNT(*)::int AS n FROM ifood_orders WHERE ${SQL.slimCandidate}`;
SQL.slimOrders = `UPDATE ifood_orders SET payload =
      (payload - 'items' - 'benefits' - 'additionalFees' - 'customer')
      || CASE WHEN jsonb_typeof(payload->'customer'->'name') = 'string'
           THEN jsonb_build_object('customer', jsonb_build_object('name', payload->'customer'->'name'))
           ELSE '{}'::jsonb END
    WHERE order_id IN (
      SELECT order_id FROM ifood_orders WHERE ${SQL.slimCandidate} LIMIT $2)`;

async function rowCount(result) {
  return Number(result?.rowCount ?? result?.affectedRows ?? 0);
}

async function inBatches(db, sql, days, { batchSize, maxBatches }) {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const changed = await rowCount(await db.query(sql, [days, batchSize]));
    total += changed;
    if (changed < batchSize) break;
  }
  return total;
}

// Conta o que a limpeza mexeria agora, sem mudar nada.
export async function previewDbRetention(db, rules = DB_RETENTION_RULES) {
  const [events, orders, notifications] = await Promise.all([
    db.query(SQL.countEvents, [rules.ifoodEventsDays]),
    db.query(SQL.countOrders, [rules.ifoodOrderSlimDays]),
    db.query(SQL.countNotifications, [rules.notificationsDays])
  ]);
  return {
    ifood_events: Number(events.rows[0]?.n || 0),
    ifood_orders_slimmed: Number(orders.rows[0]?.n || 0),
    notifications: Number(notifications.rows[0]?.n || 0)
  };
}

export async function runDbRetention(db, options = {}) {
  const rules = { ...DB_RETENTION_RULES, ...(options.rules || {}) };
  const limits = {
    batchSize: positiveInt(options.batchSize, DEFAULTS.batchSize),
    maxBatches: positiveInt(options.maxBatches, DEFAULTS.maxBatches)
  };
  const startedAt = new Date();
  const result = {
    ifood_events: await inBatches(db, SQL.deleteEvents, rules.ifoodEventsDays, limits),
    ifood_orders_slimmed: await inBatches(db, SQL.slimOrders, rules.ifoodOrderSlimDays, limits),
    notifications: await inBatches(db, SQL.deleteNotifications, rules.notificationsDays, limits)
  };
  return { ...result, started_at: startedAt.toISOString(), finished_at: new Date().toISOString() };
}

// Horário de São Paulo, sem depender do fuso do servidor.
export function saoPauloClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

// A limpeza roda uma vez por dia, a partir das 4h30 de São Paulo (loja fechada).
export function retentionDue({ now = new Date(), lastRunDay = null, hour = 4, minute = 30 } = {}) {
  const clock = saoPauloClock(now);
  if (lastRunDay === clock.day) return false;
  if (clock.hour < hour || (clock.hour === hour && clock.minute < minute)) return false;
  // Depois das 11h a loja já pode estar aberta: espera o dia seguinte.
  return clock.hour < 11;
}

export function dbRetentionEnabled(env = process.env) {
  return String(env.DB_RETENTION_ENABLED ?? "true").trim().toLowerCase() !== "false";
}
