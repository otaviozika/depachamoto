// "Aviso para todos": o admin escreve uma mensagem que aparece em destaque
// para motoboys e admins ao abrir o app e chega como notificação nos
// celulares que ativaram notificações. Cada pessoa confirma com "Entendi".
//
// As funções recebem o banco (`db.query`) por parâmetro para serem testadas
// em PostgreSQL isolado, sem subir o servidor.

export const ANNOUNCEMENT_TITLE_MAX = 80;
export const ANNOUNCEMENT_MESSAGE_MAX = 500;
export const ANNOUNCEMENT_ACTIVE_DAYS = 7;
export const DEFAULT_ANNOUNCEMENT_TITLE = "Aviso para todos";
export const ANNOUNCEMENT_PUSH_TTL_SECONDS = 24 * 60 * 60;

// Quem recebe aviso: admin ativo ou motoboy ativo e aprovado.
const ELIGIBLE_USER_SQL = "u.active AND (u.role='admin' OR (u.role='courier' AND u.approval_status='APPROVED'))";
const ACTIVE_ANNOUNCEMENT_SQL = `a.ended_at IS NULL AND a.created_at > NOW() - INTERVAL '${ANNOUNCEMENT_ACTIVE_DAYS} days'`;

function inputError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function cleanText(value, { multiline }) {
  let text = String(value ?? "").replace(/\r\n?/g, "\n");
  // Remove caracteres de controle (mantém quebra de linha só na mensagem).
  text = multiline
    ? text.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "")
    : text.replace(/[\u0000-\u001F\u007F]/g, " ");
  text = text.split("\n").map(line => line.replace(/[ \t]+/g, " ").trim()).join("\n");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

export function normalizeAnnouncementInput(body = {}) {
  const title = cleanText(body.title, { multiline: false });
  const message = cleanText(body.message, { multiline: true });
  if (!message) throw inputError("Escreva a mensagem do aviso.");
  if (message.length > ANNOUNCEMENT_MESSAGE_MAX) {
    throw inputError(`A mensagem pode ter no máximo ${ANNOUNCEMENT_MESSAGE_MAX} caracteres.`);
  }
  if (title.length > ANNOUNCEMENT_TITLE_MAX) {
    throw inputError(`O título pode ter no máximo ${ANNOUNCEMENT_TITLE_MAX} caracteres.`);
  }
  return { title: title || DEFAULT_ANNOUNCEMENT_TITLE, message };
}

export function parseAnnouncementId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw inputError("Aviso inválido.");
  return id;
}

export async function createAnnouncement(db, { title, message, createdBy }) {
  const q = await db.query(
    `INSERT INTO announcements(title,message,created_by)
     VALUES($1,$2,$3)
     RETURNING id,title,message,created_by,created_at`,
    [title, message, createdBy]
  );
  return q.rows[0];
}

// Aviso mais recente ainda ativo que esta pessoa não confirmou.
// Quem enviou não vê o próprio aviso em destaque.
export async function currentAnnouncementForUser(db, userId) {
  const q = await db.query(
    `SELECT a.id,a.title,a.message,a.created_at,cu.name AS created_by_name
     FROM announcements a
     LEFT JOIN users cu ON cu.id=a.created_by
     WHERE ${ACTIVE_ANNOUNCEMENT_SQL}
       AND a.created_by IS DISTINCT FROM $1
       AND NOT EXISTS (
         SELECT 1 FROM announcement_reads r WHERE r.announcement_id=a.id AND r.user_id=$1
       )
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT 1`,
    [userId]
  );
  return q.rows[0] || null;
}

export async function markAnnouncementRead(db, announcementId, userId) {
  const exists = await db.query("SELECT 1 FROM announcements WHERE id=$1", [announcementId]);
  if (!exists.rows.length) return false;
  await db.query(
    `INSERT INTO announcement_reads(announcement_id,user_id) VALUES($1,$2)
     ON CONFLICT (announcement_id,user_id) DO NOTHING`,
    [announcementId, userId]
  );
  return true;
}

export async function endAnnouncement(db, announcementId) {
  const q = await db.query(
    "UPDATE announcements SET ended_at=NOW() WHERE id=$1 AND ended_at IS NULL RETURNING id",
    [announcementId]
  );
  return q.rows.length > 0;
}

export async function recordAnnouncementPush(db, announcementId, result) {
  await db.query(
    "UPDATE announcements SET push_sent=$2, push_failed=$3 WHERE id=$1",
    [announcementId, result.sent, result.failed]
  );
}

// Histórico para o admin: quem confirmou (sem contar quem enviou) e para quantas
// pessoas o aviso vale hoje (todas as contas ativas, menos quem enviou).
export async function listAnnouncements(db, { limit = 20 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const q = await db.query(
    `SELECT a.id,a.title,a.message,a.created_at,a.ended_at,a.push_sent,a.push_failed,
            cu.name AS created_by_name,
            (${ACTIVE_ANNOUNCEMENT_SQL}) AS active,
            COALESCE(r.read_count,0)::int AS read_count,
            COALESCE(r.read_names,'[]'::json) AS read_names,
            (SELECT COUNT(*) FROM users u WHERE ${ELIGIBLE_USER_SQL} AND u.id IS DISTINCT FROM a.created_by)::int AS recipients
     FROM announcements a
     LEFT JOIN users cu ON cu.id=a.created_by
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS read_count, json_agg(ru.name ORDER BY rr.read_at) AS read_names
       FROM announcement_reads rr
       JOIN users ru ON ru.id=rr.user_id
       WHERE rr.announcement_id=a.id AND rr.user_id IS DISTINCT FROM a.created_by
     ) r ON TRUE
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $1`,
    [safeLimit]
  );
  return q.rows;
}

// Celulares com notificação ativada, separados por perfil (só contas válidas).
export async function pushDeviceCounts(db) {
  const q = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE u.role='admin')::int AS admins,
       COUNT(*) FILTER (WHERE u.role='courier')::int AS couriers
     FROM push_subscriptions ps
     JOIN users u ON u.id=ps.user_id
     WHERE ${ELIGIBLE_USER_SQL}`
  );
  const row = q.rows[0] || {};
  return { admins: Number(row.admins || 0), couriers: Number(row.couriers || 0) };
}

// Assinaturas que podem receber push. `roles` limita o perfil (os alertas
// operacionais continuam só para admins); `excludeUserId` tira quem enviou.
// `onlyUserId` + `endpoint` servem para o teste: um único celular da própria conta.
export async function pushSubscriptionsFor(db, { roles, excludeUserId = null, onlyUserId = null, endpoint = null }) {
  const allowed = (roles || []).filter(role => role === "admin" || role === "courier");
  if (!allowed.length) return [];
  const q = await db.query(
    `SELECT ps.id,ps.endpoint,ps.p256dh,ps.auth
     FROM push_subscriptions ps
     JOIN users u ON u.id=ps.user_id
     WHERE ${ELIGIBLE_USER_SQL}
       AND u.role = ANY($1::text[])
       AND u.id IS DISTINCT FROM $2
       AND ($3::int IS NULL OR u.id = $3::int)
       AND ($4::text IS NULL OR ps.endpoint = $4::text)
     ORDER BY ps.id`,
    [allowed, excludeUserId, onlyUserId, endpoint]
  );
  return q.rows;
}

// Envia para cada aparelho; assinaturas que o navegador já descartou (404/410)
// são removidas. Nunca lança: devolve a contagem para o admin.
export async function sendWebPush({ webpush, db, subscriptions, payload, ttl = 120, urgency = "normal" }) {
  const body = JSON.stringify(payload);
  const result = { sent: 0, failed: 0, removed: 0 };
  await Promise.allSettled(subscriptions.map(async sub => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
        { TTL: ttl, urgency, timeout: 10000 }
      );
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await db.query("DELETE FROM push_subscriptions WHERE id=$1", [sub.id]).catch(() => {});
        result.removed += 1;
      }
    }
  }));
  return result;
}

export function announcementPushPayload(announcement) {
  return {
    kind: "announcement",
    id: announcement.id,
    title: announcement.title || DEFAULT_ANNOUNCEMENT_TITLE,
    message: announcement.message,
    tag: `despachefull-aviso-${announcement.id}`,
    url: "/"
  };
}

export function pushTestPayload() {
  return {
    kind: "test",
    title: "Teste de notificação",
    message: "Funcionou! Os avisos da loja vão chegar assim neste celular.",
    tag: "despachefull-teste",
    url: "/"
  };
}
