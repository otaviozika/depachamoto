import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import session from "express-session";
import connectPg from "connect-pg-simple";
import bcrypt from "bcryptjs";
import pg from "pg";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { Server } from "socket.io";
import crypto from "crypto";
import { authorizedTagme, parseTagmeCount } from "./lib/tagme-queue.js";
import compression from "compression";
import webpush from "web-push";
import { getCurrentOperationalShift, getSPDateTime, normalizeShiftCode, operationalShiftAt, dispatchShiftAt, resolveDispatchShift, shiftLabel } from "./lib/operational-shift.js";
import { calculateShiftPayment, defaultShiftPaymentRule } from "./lib/payment-shifts.js";
import { normalizeAuditEntityId } from "./lib/audit-entity.js";
import { installPasswordRecovery } from "./lib/password-recovery.js";
import { buildDatabaseConfig, isTlsVerificationError, sessionTimeoutSql } from "./lib/db-config.js";
import { CSP_REPORT_PATH, createCspReportStore, helmetCspReportOnly, normalizeCspReports } from "./lib/csp.js";
import { csvCell } from "./lib/csv.js";
import { lockPublicTables } from "./lib/table-lockdown.js";
import { accountCacheTtlFromEnv, createAccountCache } from "./lib/session-account-cache.js";
import { createRequestTiming } from "./lib/request-timing.js";
import { createSocketSuspensionGuard, createSuspensionMiddleware, publicSuspension, readSuspension, startupLogLine } from "./lib/operation-suspension.js";
import { claimCourierPush, courierOnRouteForOrder, courierPushMessages } from "./lib/courier-push.js";
import { ANNOUNCEMENT_PUSH_TTL_SECONDS, announcementPushPayload, pushTestPayload, createAnnouncement, currentAnnouncementForUser, endAnnouncement, listAnnouncements, markAnnouncementRead, normalizeAnnouncementInput, parseAnnouncementId, pushDeviceCounts, pushSubscriptionsFor, recordAnnouncementPush, sendWebPush } from "./lib/announcements.js";
import { createAdaptiveRunner } from "./lib/adaptive-parallel.js";
import { createAnotaAiClient, normalizeAnotaAiOrder } from "./lib/anotaai.js";
import { createLongeService } from "./lib/longe-service.js";
import { createPreDepartureService } from "./lib/pre-departure-service.js";
import { createDeliveryIncidentService } from "./lib/delivery-incidents.js";
import { incidentEnabledForCourier, readIncidentPilotSettings, saveIncidentPilotSettings } from "./lib/delivery-incident-pilot.js";
import { longeUnitAmount } from "./lib/longe-zone.js";
import { googleSheetsConfig, googleSheetsCredentialsConfigured, paymentDaySheetTitle, syncPaymentDayToGoogleSheets, syncPaymentsToGoogleSheets, testGoogleSheetsConnection } from "./lib/google-sheets.js";
import { dbRetentionEnabled, retentionDue, runDbRetention, saoPauloClock } from "./lib/db-retention.js";

import {
  ifoodDeliveryConfirmationSchema, createIfoodDeliveryConfirmation, isIfoodDeliveryCodeVerifiedEvent,
  recordIfoodDeliveryCodeVerifiedEvent, claimIfoodDeliveryEffects, finishIfoodDeliveryEffects
} from "./lib/ifood-delivery-confirmation.js";

const { Pool } = pg;
const PgSession = connectPg(session);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VERSION = "3.7.0";
const APP_ENV = String(
  process.env.APP_ENV || (process.env.NODE_ENV === "production" ? "production" : "development")
).trim().toLowerCase();
const STAGING_SAFE_MODE =
  APP_ENV === "staging" ||
  ["1","true","yes","on"].includes(String(process.env.STAGING_SAFE_MODE || "").trim().toLowerCase());

function stagingSafetyError(target = "operação externa") {
  const err = new Error(`Homologação protegida: ${target} está bloqueada por STAGING_SAFE_MODE.`);
  err.status = 409;
  err.code = "STAGING_SAFE_MODE";
  return err;
}

function assertExternalMutationAllowed(target) {
  if (STAGING_SAFE_MODE) throw stagingSafetyError(target);
}

const sessionSecret = String(process.env.SESSION_SECRET || "").trim();
if (sessionSecret.length < 32) {
  console.error("SESSION_SECRET precisa ter pelo menos 32 caracteres.");
  process.exit(1);
}

let databaseConfig;
try {
  databaseConfig = buildDatabaseConfig(process.env);
} catch (err) {
  console.error("Configuração do banco inválida:", err.message);
  process.exit(1);
}
const databaseSessionSql = sessionTimeoutSql(databaseConfig);
const pool = new Pool({
  ...databaseConfig.poolConfig,
  // Executado e aguardado antes de cada conexão nova ser entregue.
  onConnect: async client => {
    // Uma conexão emprestada que o banco encerra (timeout, queda de rede) emite
    // "error"; sem ouvinte, isso derrubaria o processo inteiro. A consulta em
    // andamento falha normalmente e o pool descarta a conexão na devolução.
    client.on("error", err => {
      console.error("PostgreSQL connection error:", err?.code || "", err?.message || err);
    });
    // Limita consultas presas e transações esquecidas abertas, que seguram conexões e travas.
    // Falha aqui não é fatal: a conexão segue utilizável, só sem os limites.
    await client.query(databaseSessionSql).catch(err => {
      console.error("PostgreSQL session timeouts:", err?.message || err);
    });
  }
});

pool.on("error", err => {
  console.error("PostgreSQL pool error:", err);
});

// Medição por requisição (tempo total, consultas e tempo de banco). Só observa.
const requestTiming = createRequestTiming({ slowMs: Number(process.env.REQUEST_SLOW_MS || 1500) });
pool.on("connect", client => requestTiming.instrumentClient(client));
// Consultas independentes em paralelo só com folga no pool (ver lib/adaptive-parallel.js).
const adaptiveQueries = createAdaptiveRunner(pool);

if (databaseConfig.tlsMode === "unverified") {
  console.warn("PostgreSQL: TLS sem verificação de certificado. Defina DATABASE_SSL_VERIFY=true quando a cadeia for confiável.");
}
try {
  await pool.query("SELECT 1");
} catch (err) {
  if (isTlsVerificationError(err)) {
    console.error(`PostgreSQL: o certificado do banco não foi validado (${err.code}). A conexão foi recusada para evitar interceptação. ` +
      "Confira o host da DATABASE_URL. Em emergência, DATABASE_SSL_VERIFY=false restaura a conexão sem verificação.");
  } else {
    console.error("PostgreSQL: falha ao conectar:", err?.message || err);
  }
  process.exit(1);
}
console.log(`PostgreSQL conectado (TLS: ${databaseConfig.tlsMode}).`);

const app = express();
const server = http.createServer(app);
const io = new Server(server);

if (process.env.NODE_ENV === "production") app.set("trust proxy", 1);

app.use(requestTiming.middleware);

// CSP só em modo relatório: o navegador avisa o que seria bloqueado, sem bloquear nada.
app.use(helmet({ contentSecurityPolicy: helmetCspReportOnly() }));
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
});


const sessionMiddleware = session({
  store: new PgSession({
    pool,
    tableName: "user_sessions",
    createTableIfMissing: true,
    // O cookie vale 12 h a partir do login e não é reenviado depois (rolling
    // desligado). "Tocar" a sessão só regravava a validade no banco a cada
    // requisição, sem efeito para o usuário, e atrasava toda resposta em uma
    // ida ao banco. A validade da linha passa a ser a mesma do cookie.
    disableTouch: true
  }),
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 1000 * 60 * 60 * 12
  }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

app.use(requestTiming.resume);

// Conferência "a conta continua válida?" com cache curto (ver lib/session-account-cache.js).
let accountCacheTtlMs;
try {
  accountCacheTtlMs = accountCacheTtlFromEnv(process.env.ACCOUNT_CACHE_TTL_MS);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const sessionAccounts = createAccountCache({ ttlMs: accountCacheTtlMs });

// Qualquer alteração feita por um admin (desativar, aprovar, recusar, mudar papel,
// excluir…) invalida o cache antes e depois da requisição: vale na hora, inclusive
// para telas de admin criadas no futuro.
app.use((req, res, next) => {
  if (req.session?.user?.role === "admin" && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    sessionAccounts.invalidateAll();
    res.once("finish", () => sessionAccounts.invalidateAll());
    res.once("close", () => sessionAccounts.invalidateAll());
  }
  next();
});

app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Modo suspenso (DESPACHEFULL_SUSPENSO no Render): fecha o app para todos
// (login, sessão, API e tempo real). Fica antes de todas as rotas.
const OPERATION_SUSPENSION = readSuspension(process.env);
console.log(startupLogLine(OPERATION_SUSPENSION));
app.use(createSuspensionMiddleware(OPERATION_SUSPENSION));

const loginIpBurstLimiter = rateLimit({
  // Proteção contra flood: permite uma operação inteira entrar ao mesmo tempo.
  windowMs: Number(process.env.LOGIN_BURST_WINDOW_MS || 60 * 1000),
  limit: Number(process.env.LOGIN_BURST_LIMIT || 300),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: req => !!process.env.LOAD_TEST_KEY &&
    req.get("x-load-test-key") === process.env.LOAD_TEST_KEY,
  message: { error: "Muitos acessos simultâneos. Aguarde alguns segundos e tente novamente." }
});

const loginLimiter = rateLimit({
  // Falhas são controladas por conta + IP, não apenas pelo IP da hamburgueria.
  windowMs: Number(process.env.LOGIN_RATE_WINDOW_MS || 15 * 60 * 1000),
  limit: Number(process.env.LOGIN_RATE_LIMIT || 20),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: req => {
    const ip = ipKeyGenerator(req.ip);
    const username = String(req.body?.username || "").trim().toLowerCase().slice(0, 120);
    if (username) return `login:${username}:${ip}`;
    if (req.session?.user?.id) return `session:${req.session.user.id}:${ip}`;
    return `ip:${ip}`;
  },
  skip: req => !!process.env.LOAD_TEST_KEY &&
    req.get("x-load-test-key") === process.env.LOAD_TEST_KEY,
  message: { error: "Muitas tentativas de login para esta conta. Confira usuário e senha ou aguarde alguns minutos." }
});

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Muitos cadastros a partir deste acesso. Tente novamente mais tarde." }
});

const deliveryIncidentLimiter=rateLimit({
 windowMs:300000,limit:12,standardHeaders:"draft-8",legacyHeaders:false,
 keyGenerator:req=>"incident:"+String(req.session?.user?.id||"unknown"),
 message:{error:"Muitas tentativas. Aguarde ou chame o caixa.",code:"INCIDENT_RATE_LIMIT"}
});

const deliveryCodeLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: req => `${req.session?.user?.id || "anon"}:${String(req.params?.orderId || "")}`,
  message: {
    error: "Muitas tentativas de confirmação para este pedido. Aguarde alguns minutos e tente novamente.",
    code: "DELIVERY_CODE_RATE_LIMIT"
  }
});

await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','courier')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users
ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'APPROVED';

ALTER TABLE users
ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS nickname TEXT;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_key TEXT;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_type TEXT;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_holder_name TEXT;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_status TEXT NOT NULL DEFAULT 'NONE';

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_verified_at TIMESTAMPTZ;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS pix_updated_at TIMESTAMPTZ;

UPDATE users
SET pix_status='VERIFIED',
    pix_verified_at=COALESCE(pix_verified_at,NOW()),
    pix_updated_at=COALESCE(pix_updated_at,NOW())
WHERE role='courier'
  AND pix_key IS NOT NULL
  AND BTRIM(pix_key)<>''
  AND COALESCE(pix_status,'NONE')='NONE';

CREATE TABLE IF NOT EXISTS courier_pix_history (
  id BIGSERIAL PRIMARY KEY,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pix_key TEXT,
  pix_type TEXT,
  pix_holder_name TEXT,
  pix_status TEXT NOT NULL,
  source TEXT NOT NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verified_at TIMESTAMPTZ,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS courier_pix_history_courier_idx
ON courier_pix_history(courier_id,changed_at DESC);

CREATE TABLE IF NOT EXISTS dispatches (
  id BIGSERIAL PRIMARY KEY,
  dispatch_code TEXT UNIQUE NOT NULL,
  order_number TEXT NOT NULL,
  courier_id INTEGER NOT NULL REFERENCES users(id),
  departed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ,
  released_by INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'ON_ROAD' CHECK (status IN ('ON_ROAD','RELEASED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS registered_by INTEGER REFERENCES users(id);

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS registration_source TEXT NOT NULL DEFAULT 'COURIER';

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS admin_reason TEXT;

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS closed_reason TEXT;

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS client_token TEXT;

-- v2.7: ciclo operacional da rota e snapshots de SLA.
-- Mantemos status ON_ROAD/RELEASED para compatibilidade com todas as versões anteriores.
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS operational_stage TEXT NOT NULL DEFAULT 'EN_ROUTE';
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS returning_at TIMESTAMPTZ;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS returned_by INTEGER REFERENCES users(id);
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS return_source TEXT;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS return_reason TEXT;

-- v2.8: check-in obrigatório de chegada. A origem e o motivo da chegada
-- ficam separados do início do retorno para auditoria operacional.
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS arrival_source TEXT;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS arrival_reason TEXT;

ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS route_sla_minutes INTEGER;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS return_sla_minutes INTEGER;

-- Turno operacional persistido na saída. Essas colunas já existem em produção,
-- mas precisam fazer parte do bootstrap para bancos novos de homologação.
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS operational_date DATE;
ALTER TABLE dispatches
ADD COLUMN IF NOT EXISTS shift_code TEXT
CONSTRAINT dispatches_shift_code_check
CHECK (shift_code IS NULL OR shift_code IN ('LUNCH','DINNER'));

CREATE INDEX IF NOT EXISTS dispatches_operational_shift_idx
ON dispatches(operational_date,shift_code,courier_id);

-- Histórico antigo continua válido: saídas já liberadas são consideradas concluídas.
UPDATE dispatches
SET operational_stage='COMPLETED',
    returned_at=COALESCE(returned_at,released_at),
    return_source=COALESCE(return_source,'LEGACY')
WHERE status='RELEASED' AND operational_stage<>'COMPLETED';

CREATE INDEX IF NOT EXISTS dispatches_active_stage_idx
ON dispatches(operational_stage,departed_at DESC) WHERE status='ON_ROAD';

-- v2.8: se a base estiver consistente, reforça no próprio PostgreSQL que um
-- motoboy só pode ter uma saída ativa. Se houver legado inconsistente, o deploy
-- não falha: o advisory lock continua protegendo novas saídas até a correção.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND indexname='dispatches_one_active_per_courier_idx'
  ) AND NOT EXISTS (
    SELECT courier_id
    FROM dispatches
    WHERE status='ON_ROAD'
    GROUP BY courier_id
    HAVING COUNT(*)>1
  ) THEN
    CREATE UNIQUE INDEX dispatches_one_active_per_courier_idx
    ON dispatches(courier_id) WHERE status='ON_ROAD';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS dispatch_orders (
  id BIGSERIAL PRIMARY KEY,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  order_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(dispatch_id, order_number)
);

ALTER TABLE dispatch_orders
ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'manual';

DO $$ BEGIN
  ALTER TABLE dispatch_orders ADD CONSTRAINT dispatch_orders_platform_check
    CHECK (platform IN ('ifood','anotaai','manual'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS dispatch_orders_platform_idx
ON dispatch_orders(platform,order_number,dispatch_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id BIGINT,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  courier_id INTEGER REFERENCES users(id),
  dispatch_id BIGINT REFERENCES dispatches(id) ON DELETE CASCADE,
  unique_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS announcements (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  push_sent INTEGER,
  push_failed INTEGER
);

CREATE INDEX IF NOT EXISTS idx_announcements_created ON announcements(created_at DESC);

CREATE TABLE IF NOT EXISTS announcement_reads (
  announcement_id BIGINT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (announcement_id, user_id)
);

CREATE TABLE IF NOT EXISTS courier_push_log (
  unique_key TEXT PRIMARY KEY,
  courier_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_errors (
  id BIGSERIAL PRIMARY KEY,
  request_id TEXT,
  method TEXT,
  path TEXT,
  status_code INTEGER,
  message TEXT NOT NULL,
  stack_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS dispatches_client_token_unique_idx
ON dispatches(client_token) WHERE client_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS dispatches_courier_idx ON dispatches(courier_id);
CREATE INDEX IF NOT EXISTS dispatches_departed_idx ON dispatches(departed_at DESC);
CREATE INDEX IF NOT EXISTS dispatches_status_idx ON dispatches(status);
CREATE INDEX IF NOT EXISTS dispatches_active_courier_idx
ON dispatches(courier_id,departed_at DESC) WHERE status='ON_ROAD';
CREATE INDEX IF NOT EXISTS dispatch_orders_dispatch_idx ON dispatch_orders(dispatch_id);
CREATE INDEX IF NOT EXISTS dispatch_orders_number_idx ON dispatch_orders(order_number);
CREATE INDEX IF NOT EXISTS users_courier_status_idx
ON users(role,approval_status,active);
CREATE INDEX IF NOT EXISTS notifications_unread_idx
ON notifications(read_at,created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_dispatch_idx
ON notifications(dispatch_id);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx
ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS system_errors_created_idx
ON system_errors(created_at DESC);

CREATE TABLE IF NOT EXISTS user_presence (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT NOT NULL DEFAULT 'WEB'
);

CREATE INDEX IF NOT EXISTS user_presence_seen_idx
ON user_presence(last_seen_at DESC);

-- v3.0: presença diária. O registro é por motoboy e por data da operação
-- em São Paulo. Check-in via QR ou lançamento manual do Admin.
CREATE TABLE IF NOT EXISTS courier_attendance (
  id BIGSERIAL PRIMARY KEY,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attendance_date DATE NOT NULL,
  shift_code TEXT,
  checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checkin_method TEXT NOT NULL DEFAULT 'QR',
  checked_in_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  admin_reason TEXT,
  checked_out_at TIMESTAMPTZ,
  checked_out_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  checkout_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(courier_id,attendance_date)
);

ALTER TABLE courier_attendance
ADD COLUMN IF NOT EXISTS checked_out_at TIMESTAMPTZ;
ALTER TABLE courier_attendance
ADD COLUMN IF NOT EXISTS checked_out_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE courier_attendance
ADD COLUMN IF NOT EXISTS checkout_reason TEXT;

CREATE INDEX IF NOT EXISTS courier_attendance_date_idx
ON courier_attendance(attendance_date,checked_in_at);

CREATE INDEX IF NOT EXISTS courier_attendance_courier_idx
ON courier_attendance(courier_id,attendance_date DESC);

-- Backfill de compatibilidade: para dias anteriores à v3.0, quem teve saída
-- registrada naquele dia é marcado como presença inferida. Isso preserva o
-- histórico nos relatórios sem inventar um horário anterior à primeira saída.
INSERT INTO courier_attendance(
  courier_id,attendance_date,checked_in_at,checkin_method
)
SELECT
  d.courier_id,
  (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date,
  MIN(d.departed_at),
  'LEGACY_INFERRED'
FROM dispatches d
WHERE NOT EXISTS (
  SELECT 1 FROM app_settings s
  WHERE s.setting_key='attendance_legacy_backfill_v3'
)
GROUP BY d.courier_id,(d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
ON CONFLICT DO NOTHING;

INSERT INTO app_settings(setting_key,setting_value)
VALUES('attendance_legacy_backfill_v3','done')
ON CONFLICT(setting_key) DO NOTHING;

-- v3.7: presença por turno. Histórico anterior continua nullable; novos fluxos
-- usam courier_id + attendance_date + shift_code.
ALTER TABLE courier_attendance
ADD COLUMN IF NOT EXISTS shift_code TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='courier_attendance'::regclass
      AND conname='courier_attendance_shift_code_check'
  ) THEN
    ALTER TABLE courier_attendance
      ADD CONSTRAINT courier_attendance_shift_code_check
      CHECK (shift_code IS NULL OR shift_code IN ('LUNCH','DINNER'));
  END IF;
END $$;

-- Classifica somente registros a partir do cutover quando o horário é inequívoco.
UPDATE courier_attendance
SET shift_code = CASE
  WHEN EXTRACT(ISODOW FROM attendance_date) BETWEEN 1 AND 4
       AND (checked_in_at AT TIME ZONE 'America/Sao_Paulo')::time BETWEEN TIME '11:30' AND TIME '14:30'
    THEN 'LUNCH'
  WHEN EXTRACT(ISODOW FROM attendance_date) BETWEEN 1 AND 4
       AND (checked_in_at AT TIME ZONE 'America/Sao_Paulo')::time BETWEEN TIME '18:00' AND TIME '23:32'
    THEN 'DINNER'
  WHEN EXTRACT(ISODOW FROM attendance_date) IN (5,6)
       AND (checked_in_at AT TIME ZONE 'America/Sao_Paulo')::time BETWEEN TIME '11:00' AND TIME '15:00'
    THEN 'LUNCH'
  WHEN EXTRACT(ISODOW FROM attendance_date) IN (5,6)
       AND (checked_in_at AT TIME ZONE 'America/Sao_Paulo')::time BETWEEN TIME '18:00' AND TIME '23:30'
    THEN 'DINNER'
  WHEN EXTRACT(ISODOW FROM attendance_date)=7
       AND (checked_in_at AT TIME ZONE 'America/Sao_Paulo')::time BETWEEN TIME '18:00' AND TIME '23:30'
    THEN 'DINNER'
  ELSE NULL
END
WHERE shift_code IS NULL
  AND attendance_date >= DATE '2026-09-12';

ALTER TABLE courier_attendance
DROP CONSTRAINT IF EXISTS courier_attendance_courier_id_attendance_date_key;

CREATE UNIQUE INDEX IF NOT EXISTS courier_attendance_date_shift_unique_idx
ON courier_attendance(courier_id,attendance_date,shift_code)
WHERE shift_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS courier_attendance_shift_lookup_idx
ON courier_attendance(attendance_date,shift_code,courier_id);

INSERT INTO app_settings(setting_key,setting_value,updated_at)
VALUES('work_shift_cutover_date','2026-09-12',NOW())
ON CONFLICT(setting_key) DO UPDATE
SET setting_value=EXCLUDED.setting_value,updated_at=NOW();

CREATE TABLE IF NOT EXISTS active_order_locks (
  order_number TEXT PRIMARY KEY,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS active_order_locks_courier_idx
ON active_order_locks(courier_id);

CREATE TABLE IF NOT EXISTS operational_conflicts (
  id BIGSERIAL PRIMARY KEY,
  conflict_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  courier_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  order_numbers JSONB,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS operational_conflicts_created_idx
ON operational_conflicts(created_at DESC);

CREATE INDEX IF NOT EXISTS operational_conflicts_open_idx
ON operational_conflicts(resolved_at,created_at DESC);


CREATE TABLE IF NOT EXISTS payment_rate_rules (
  id BIGSERIAL PRIMARY KEY,
  effective_from DATE NOT NULL UNIQUE,
  per_delivery NUMERIC(12,2) NOT NULL CHECK (per_delivery >= 0),
  base_mon_thu NUMERIC(12,2) NOT NULL CHECK (base_mon_thu >= 0),
  base_fri_sun NUMERIC(12,2) NOT NULL CHECK (base_fri_sun >= 0),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS courier_payments (
  id BIGSERIAL PRIMARY KEY,
  payment_date DATE NOT NULL,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tip_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  adjustment_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  payment_method TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','REVIEWED','PAID')),
  notes TEXT,
  delivery_count_snapshot INTEGER,
  per_delivery_snapshot NUMERIC(12,2),
  base_snapshot NUMERIC(12,2),
  total_snapshot NUMERIC(12,2),
  pix_key_snapshot TEXT,
  pix_type_snapshot TEXT,
  pix_holder_name_snapshot TEXT,
  pix_status_snapshot TEXT,
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ,
  paid_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_date,courier_id)
);

ALTER TABLE courier_payments
ADD COLUMN IF NOT EXISTS pix_holder_name_snapshot TEXT;

ALTER TABLE courier_payments
ADD COLUMN IF NOT EXISTS pix_status_snapshot TEXT;

CREATE INDEX IF NOT EXISTS courier_payments_date_idx
ON courier_payments(payment_date DESC);

CREATE INDEX IF NOT EXISTS courier_payments_courier_idx
ON courier_payments(courier_id,payment_date DESC);

CREATE INDEX IF NOT EXISTS courier_payments_status_idx
ON courier_payments(status,payment_date DESC);

CREATE TABLE IF NOT EXISTS payment_sheet_books (
  month_key TEXT PRIMARY KEY,
  lunch_spreadsheet_id TEXT NOT NULL,
  dinner_spreadsheet_id TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_sheet_day_closures (
  payment_date DATE NOT NULL,
  shift_code TEXT NOT NULL CHECK (shift_code IN ('LUNCH','DINNER')),
  spreadsheet_id TEXT NOT NULL,
  tab_title TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  synced_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(payment_date,shift_code)
);

ALTER TABLE payment_sheet_day_closures ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'SYNCED';
ALTER TABLE payment_sheet_day_closures ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_sheet_day_closures ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE payment_sheet_day_closures ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
ALTER TABLE payment_sheet_day_closures ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ;
DO $closure$ BEGIN
  ALTER TABLE payment_sheet_day_closures ADD CONSTRAINT payment_sheet_day_closures_status_check
    CHECK (sync_status IN ('PENDING','SYNCING','SYNCED','FAILED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $closure$;

INSERT INTO payment_sheet_books(month_key,lunch_spreadsheet_id,dinner_spreadsheet_id)
VALUES('2026-09','1b-MsqWwWmuS9oLwoRW6cgWXPfOPb7ty5ibS3Kp803Bs','1NN44Veo0k1vrj58bYae6jAXvLr-3wGwhrYBLUtEXdzs')
ON CONFLICT(month_key) DO NOTHING;

INSERT INTO payment_sheet_books(month_key,lunch_spreadsheet_id,dinner_spreadsheet_id)
VALUES('2026-10','1XtovrJR7kZ5yqkZZp6ZDBGpDDQ65CViiKPrr8A1rQ18','1Bc4sNDXW7ahIWACIOOjDtW1uwjGx2IqaAl5NUOxjPb0')
ON CONFLICT(month_key) DO UPDATE SET
  lunch_spreadsheet_id=EXCLUDED.lunch_spreadsheet_id,
  dinner_spreadsheet_id=EXCLUDED.dinner_spreadsheet_id,
  updated_at=NOW();

-- v3.8: financeiro por motoboy + data + turno.
ALTER TABLE payment_rate_rules ADD COLUMN IF NOT EXISTS lunch_mon_thu NUMERIC(12,2);
ALTER TABLE payment_rate_rules ADD COLUMN IF NOT EXISTS lunch_fri_sun NUMERIC(12,2);
ALTER TABLE payment_rate_rules ADD COLUMN IF NOT EXISTS dinner_mon_thu NUMERIC(12,2);
ALTER TABLE payment_rate_rules ADD COLUMN IF NOT EXISTS dinner_fri_sun NUMERIC(12,2);
ALTER TABLE payment_rate_rules ADD COLUMN IF NOT EXISTS rain_bonus NUMERIC(12,2) NOT NULL DEFAULT 10;

ALTER TABLE courier_payments ADD COLUMN IF NOT EXISTS shift_code TEXT;
ALTER TABLE courier_payments ADD COLUMN IF NOT EXISTS rain BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE courier_payments ADD COLUMN IF NOT EXISTS rain_bonus_snapshot NUMERIC(12,2);
DO $$ BEGIN
  ALTER TABLE courier_payments ADD CONSTRAINT courier_payments_shift_code_check
    CHECK (shift_code IS NULL OR shift_code IN ('LUNCH','DINNER'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS courier_payments_shift_lookup_idx
ON courier_payments(payment_date,shift_code,courier_id);
CREATE UNIQUE INDEX IF NOT EXISTS courier_payments_date_shift_unique_idx
ON courier_payments(payment_date,courier_id,shift_code) WHERE shift_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS courier_payments_legacy_date_unique_idx
ON courier_payments(payment_date,courier_id) WHERE shift_code IS NULL;
ALTER TABLE courier_payments DROP CONSTRAINT IF EXISTS courier_payments_payment_date_courier_id_key;

INSERT INTO payment_rate_rules(
  effective_from,per_delivery,base_mon_thu,base_fri_sun,
  lunch_mon_thu,lunch_fri_sun,dinner_mon_thu,dinner_fri_sun,rain_bonus
)
VALUES('2000-01-01',6.00,60.00,75.00,45.00,55.00,60.00,75.00,10.00)
ON CONFLICT(effective_from) DO UPDATE SET
  lunch_mon_thu=COALESCE(payment_rate_rules.lunch_mon_thu,EXCLUDED.lunch_mon_thu),
  lunch_fri_sun=COALESCE(payment_rate_rules.lunch_fri_sun,EXCLUDED.lunch_fri_sun),
  dinner_mon_thu=COALESCE(payment_rate_rules.dinner_mon_thu,EXCLUDED.dinner_mon_thu),
  dinner_fri_sun=COALESCE(payment_rate_rules.dinner_fri_sun,EXCLUDED.dinner_fri_sun),
  rain_bonus=COALESCE(payment_rate_rules.rain_bonus,EXCLUDED.rain_bonus);

INSERT INTO payment_rate_rules(
  effective_from,per_delivery,base_mon_thu,base_fri_sun,
  lunch_mon_thu,lunch_fri_sun,dinner_mon_thu,dinner_fri_sun,rain_bonus
)
VALUES('2026-09-12',6.00,0.00,65.00,45.00,55.00,60.00,75.00,10.00)
ON CONFLICT(effective_from) DO UPDATE SET
  lunch_mon_thu=45.00,lunch_fri_sun=55.00,dinner_mon_thu=60.00,dinner_fri_sun=75.00,rain_bonus=10.00;

CREATE TABLE IF NOT EXISTS anotaai_pages (
  page_id TEXT PRIMARY KEY,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'LINK_PAGE',
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anotaai_orders (
  order_id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  display_id TEXT,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  status_code INTEGER,
  sales_channel TEXT,
  order_type TEXT,
  customer_name TEXT,
  remote_created_at TIMESTAMPTZ,
  remote_updated_at TIMESTAMPTZ,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS anotaai_orders_page_updated_idx
ON anotaai_orders(page_id,updated_at DESC);

CREATE INDEX IF NOT EXISTS anotaai_orders_status_idx
ON anotaai_orders(status,updated_at DESC);

CREATE TABLE IF NOT EXISTS anotaai_dispatch_links (
  anotaai_order_id TEXT PRIMARY KEY REFERENCES anotaai_orders(order_id) ON DELETE RESTRICT,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  local_order_number TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  anotaai_dispatch_status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_cycle INTEGER NOT NULL DEFAULT 1,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processing_started_at TIMESTAMPTZ,
  dispatched_at TIMESTAMPTZ,
  last_http_status INTEGER,
  last_error TEXT,
  last_response JSONB
);

ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS anotaai_dispatch_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS last_http_status INTEGER;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE anotaai_dispatch_links
ADD COLUMN IF NOT EXISTS last_response JSONB;

UPDATE anotaai_dispatch_links l
SET anotaai_dispatch_status='SENT',
    dispatched_at=COALESCE(l.dispatched_at,a.remote_updated_at,NOW()),
    next_attempt_at=NOW()
FROM anotaai_orders a
WHERE a.order_id=l.anotaai_order_id
  AND UPPER(COALESCE(a.status,''))='FINISHED'
  AND l.anotaai_dispatch_status<>'SENT';

CREATE INDEX IF NOT EXISTS anotaai_dispatch_links_dispatch_idx
ON anotaai_dispatch_links(dispatch_id);

CREATE INDEX IF NOT EXISTS anotaai_dispatch_links_status_idx
ON anotaai_dispatch_links(anotaai_dispatch_status,next_attempt_at);

-- v3.6.2: confirmação local de entrega para pedidos Anota AI.
-- Diferente do iFood, não existe código do cliente nesta etapa.
CREATE TABLE IF NOT EXISTS anotaai_delivery_confirmations (
  anotaai_order_id TEXT NOT NULL REFERENCES anotaai_orders(order_id) ON DELETE CASCADE,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(anotaai_order_id,dispatch_id)
);

CREATE INDEX IF NOT EXISTS anotaai_delivery_confirmations_courier_idx
ON anotaai_delivery_confirmations(courier_id,confirmed_at DESC);

CREATE TABLE IF NOT EXISTS anotaai_sync_state (
  page_id TEXT PRIMARY KEY,
  last_poll_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  last_order_count INTEGER NOT NULL DEFAULT 0,
  total_orders_received BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ifood_merchants (
  merchant_id TEXT PRIMARY KEY,
  name TEXT,
  corporate_name TEXT,
  payload JSONB,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ifood_events (
  event_id TEXT PRIMARY KEY,
  order_id TEXT,
  merchant_id TEXT,
  code TEXT,
  full_code TEXT,
  event_created_at TIMESTAMPTZ,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ifood_events_order_idx
ON ifood_events(order_id,event_created_at DESC);

CREATE INDEX IF NOT EXISTS ifood_events_received_idx
ON ifood_events(received_at DESC);

CREATE TABLE IF NOT EXISTS ifood_orders (
  order_id TEXT PRIMARY KEY,
  display_id TEXT,
  merchant_id TEXT,
  status TEXT,
  order_type TEXT,
  order_timing TEXT,
  category TEXT,
  sales_channel TEXT,
  delivered_by TEXT,
  is_test BOOLEAN,
  order_created_at TIMESTAMPTZ,
  preparation_start_at TIMESTAMPTZ,
  last_event_code TEXT,
  last_event_at TIMESTAMPTZ,
  payload JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE ifood_orders
ADD COLUMN IF NOT EXISTS order_timing TEXT;

ALTER TABLE ifood_orders
ADD COLUMN IF NOT EXISTS preparation_start_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS ifood_preparation_times (
  merchant_id TEXT PRIMARY KEY REFERENCES ifood_merchants(merchant_id) ON DELETE CASCADE,
  preparation_time_minutes INTEGER,
  source TEXT NOT NULL DEFAULT 'IFOOD_MY_PREPARATION_TIME',
  synced_at TIMESTAMPTZ,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ifood_preparation_times_updated_idx
ON ifood_preparation_times(updated_at DESC);

CREATE INDEX IF NOT EXISTS ifood_orders_display_idx
ON ifood_orders(display_id);

CREATE INDEX IF NOT EXISTS ifood_orders_updated_idx
ON ifood_orders(updated_at DESC);

CREATE TABLE IF NOT EXISTS ifood_dispatch_links (
  ifood_order_id TEXT PRIMARY KEY REFERENCES ifood_orders(order_id) ON DELETE RESTRICT,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  local_order_number TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ifood_dispatch_status TEXT NOT NULL DEFAULT 'NOT_SENT'
);

CREATE INDEX IF NOT EXISTS ifood_dispatch_links_dispatch_idx
ON ifood_dispatch_links(dispatch_id);

-- Preserve existing locks and history while scoping short numbers to order day + platform.
-- iFood and Anota AI may legitimately expose the same visible number.
DO $$
BEGIN
  ALTER TABLE active_order_locks ADD COLUMN IF NOT EXISTS order_date DATE;
  ALTER TABLE active_order_locks ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'manual';

  UPDATE active_order_locks a SET order_date=(COALESCE(
    (SELECT o.order_created_at FROM ifood_dispatch_links l
     JOIN ifood_orders o ON o.order_id=l.ifood_order_id
     WHERE l.dispatch_id=a.dispatch_id AND l.local_order_number=a.order_number),
    d.departed_at) AT TIME ZONE 'America/Sao_Paulo')::date
  FROM dispatches d WHERE d.id=a.dispatch_id AND a.order_date IS NULL;

  UPDATE active_order_locks a
  SET platform='ifood'
  FROM ifood_dispatch_links l
  WHERE l.dispatch_id=a.dispatch_id
    AND LOWER(l.local_order_number)=LOWER(a.order_number)
    AND a.platform='manual';

  UPDATE dispatch_orders o
  SET platform='ifood'
  FROM ifood_dispatch_links l
  WHERE l.dispatch_id=o.dispatch_id
    AND LOWER(l.local_order_number)=LOWER(o.order_number)
    AND o.platform='manual';

  ALTER TABLE active_order_locks ALTER COLUMN order_date SET NOT NULL;

  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conrelid='active_order_locks'::regclass
               AND conname='active_order_locks_pkey'
               AND array_length(conkey,1) IN (1,2)) THEN
    ALTER TABLE active_order_locks DROP CONSTRAINT active_order_locks_pkey;
    ALTER TABLE active_order_locks ADD PRIMARY KEY(order_number,order_date,platform);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS active_order_locks_platform_idx
ON active_order_locks(platform,order_number,order_date);

CREATE TABLE IF NOT EXISTS ifood_dispatch_jobs (
  ifood_order_id TEXT PRIMARY KEY
    REFERENCES ifood_dispatch_links(ifood_order_id) ON DELETE CASCADE,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  last_http_status INTEGER,
  last_error TEXT,
  last_response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ifood_dispatch_jobs_ready_idx
ON ifood_dispatch_jobs(status,next_attempt_at);

CREATE TABLE IF NOT EXISTS ifood_delivery_confirmations (
  ifood_order_id TEXT PRIMARY KEY REFERENCES ifood_orders(order_id) ON DELETE CASCADE,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  courier_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  processing_started_at TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  last_http_status INTEGER,
  last_error TEXT,
  last_response JSONB,
  verified_at TIMESTAMPTZ,
  concluded_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ifood_delivery_confirmations_courier_idx
ON ifood_delivery_confirmations(courier_id,updated_at DESC);

CREATE INDEX IF NOT EXISTS ifood_delivery_confirmations_status_idx
ON ifood_delivery_confirmations(status,updated_at DESC);

CREATE TABLE IF NOT EXISTS ifood_runtime_control (
  singleton SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton=1),
  dispatch_paused BOOLEAN NOT NULL DEFAULT FALSE,
  pause_reason TEXT,
  changed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO ifood_runtime_control(singleton,dispatch_paused)
VALUES(1,FALSE)
ON CONFLICT(singleton) DO NOTHING;

INSERT INTO ifood_dispatch_jobs(
  ifood_order_id,dispatch_id,status,next_attempt_at,accepted_at
)
SELECT
  l.ifood_order_id,
  l.dispatch_id,
  CASE
    WHEN UPPER(COALESCE(o.status,'')) IN ('DISPATCHED','CONCLUDED','DELIVERED')
      THEN 'SENT'
    ELSE 'PENDING'
  END,
  NOW(),
  CASE
    WHEN UPPER(COALESCE(o.status,'')) IN ('DISPATCHED','CONCLUDED','DELIVERED')
      THEN NOW()
    ELSE NULL
  END
FROM ifood_dispatch_links l
JOIN ifood_orders o ON o.order_id=l.ifood_order_id
WHERE UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
  AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.id=l.dispatch_id AND d.closed_reason='COMPLETED_ORDER_ASSIGNED')
ON CONFLICT(ifood_order_id) DO NOTHING;

UPDATE ifood_dispatch_links l
SET ifood_dispatch_status = CASE
  WHEN UPPER(COALESCE(o.status,''))='DISPATCHED' THEN 'DISPATCHED'
  WHEN UPPER(COALESCE(o.status,'')) IN ('CONCLUDED','DELIVERED') THEN 'CONCLUDED'
  WHEN j.status='SENT' THEN 'API_ACCEPTED'
  WHEN j.status IN ('PENDING','RETRY','PROCESSING') THEN 'PENDING'
  WHEN j.status='FAILED' THEN 'FAILED'
  ELSE l.ifood_dispatch_status
END
FROM ifood_orders o
LEFT JOIN ifood_dispatch_jobs j ON j.ifood_order_id=o.order_id
WHERE l.ifood_order_id=o.order_id;

CREATE TABLE IF NOT EXISTS ifood_sync_state (
  singleton SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton=1),
  last_poll_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  last_event_count INTEGER NOT NULL DEFAULT 0,
  total_events_received BIGINT NOT NULL DEFAULT 0
);

INSERT INTO ifood_sync_state(singleton)
VALUES(1)
ON CONFLICT(singleton) DO NOTHING;


-- v2.1.2: corrige registros em que evento não pertencente ao ciclo
-- principal foi salvo indevidamente como status.
-- Usa subquery correlacionada no SET (compatível com PostgreSQL em UPDATE).
UPDATE ifood_orders o
SET status = (
      SELECT e.full_code
      FROM ifood_events e
      WHERE e.order_id=o.order_id
        AND UPPER(COALESCE(e.full_code,'')) IN (
          'PLACED','CONFIRMED','PREPARATION_STARTED',
          'SEPARATION_STARTED','SEPARATION_ENDED','READY_TO_PICKUP',
          'DISPATCHED','CONCLUDED','CANCELLED','DELIVERED'
        )
      ORDER BY e.event_created_at DESC NULLS LAST,e.received_at DESC
      LIMIT 1
    ),
    updated_at = NOW()
WHERE (
    o.status IS NULL
    OR UPPER(o.status) NOT IN (
      'PLACED','CONFIRMED','PREPARATION_STARTED',
      'SEPARATION_STARTED','SEPARATION_ENDED','READY_TO_PICKUP',
      'DISPATCHED','CONCLUDED','CANCELLED','DELIVERED'
    )
  )
  AND EXISTS (
    SELECT 1
    FROM ifood_events e
    WHERE e.order_id=o.order_id
      AND UPPER(COALESCE(e.full_code,'')) IN (
        'PLACED','CONFIRMED','PREPARATION_STARTED',
        'SEPARATION_STARTED','SEPARATION_ENDED','READY_TO_PICKUP',
        'DISPATCHED','CONCLUDED','CANCELLED','DELIVERED'
      )
  );

-- Regra LONGE: zona de 6,7 km pela rota do Google, modo teste/ativo e
-- classificação por pedido. Vale só para saídas depois da publicação.
CREATE TABLE IF NOT EXISTS longe_zones (
  id BIGSERIAL PRIMARY KEY,
  radius_meters INTEGER NOT NULL CHECK (radius_meters > 0),
  store_address TEXT NOT NULL,
  store_latitude DOUBLE PRECISION NOT NULL,
  store_longitude DOUBLE PRECISION NOT NULL,
  polygon JSONB NOT NULL,
  method JSONB NOT NULL DEFAULT '{}'::jsonb,
  generated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- A zona é gerada uma única vez: o banco recusa uma segunda linha.
CREATE UNIQUE INDEX IF NOT EXISTS longe_zones_single_idx ON longe_zones((TRUE));

CREATE TABLE IF NOT EXISTS longe_mode_history (
  id BIGSERIAL PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('OFF','TEST','ACTIVE')),
  effective_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS longe_mode_history_effective_idx ON longe_mode_history(effective_at,id);

-- rule_mode é o modo em vigor no horário da saída: só ACTIVE altera o pagamento.
CREATE TABLE IF NOT EXISTS dispatch_order_longe (
  dispatch_order_id BIGINT PRIMARY KEY REFERENCES dispatch_orders(id) ON DELETE CASCADE,
  zone_id BIGINT REFERENCES longe_zones(id),
  rule_mode TEXT NOT NULL CHECK (rule_mode IN ('OFF','TEST','ACTIVE')),
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  auto_status TEXT NOT NULL CHECK (auto_status IN ('NORMAL','LONGE','NO_LOCATION')),
  manual_longe BOOLEAN,
  manual_reason TEXT,
  manual_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  manual_at TIMESTAMPTZ,
  longe BOOLEAN GENERATED ALWAYS AS (COALESCE(manual_longe, auto_status='LONGE')) STORED,
  classified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS dispatch_order_longe_mode_idx ON dispatch_order_longe(rule_mode,longe);

CREATE TABLE IF NOT EXISTS longe_route_cache (
  cell_key TEXT PRIMARY KEY,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  distance_meters INTEGER,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS longe_jobs (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('PREVIEW','ZONE')),
  status TEXT NOT NULL CHECK (status IN ('RUNNING','DONE','FAILED')),
  started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  error TEXT
);
CREATE INDEX IF NOT EXISTS longe_jobs_kind_idx ON longe_jobs(kind,id DESC);

ALTER TABLE courier_payments ADD COLUMN IF NOT EXISTS longe_count_snapshot INTEGER;
ALTER TABLE courier_payments ADD COLUMN IF NOT EXISTS longe_unit_snapshot NUMERIC(12,2);

-- Pré-saída: conferência das sacolas e sequência de entrega antes da saída definitiva.
-- Nada aqui cria saída, trava de pedido ativo, despacho no iFood ou vínculo no Anota AI.
CREATE TABLE IF NOT EXISTS pre_departures (
  id BIGSERIAL PRIMARY KEY,
  courier_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','AWAITING_CHECK','PARTIALLY_CHECKED','CHECKED','ROUTE_READY','DISPATCHED','BLOCKED','CANCELLED','EXPIRED')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  composition_version INTEGER NOT NULL DEFAULT 1 CHECK (composition_version >= 1),
  route_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (route_status IN ('PENDING','CALCULATING','READY','NEEDS_ADMIN','DISABLED','ADMIN')),
  route_version INTEGER NOT NULL DEFAULT 0,
  route_basis TEXT,
  route JSONB,
  route_error JSONB,
  route_calculated_at TIMESTAMPTZ,
  blocked_reason JSONB,
  ack_required BOOLEAN NOT NULL DEFAULT FALSE,
  admin_override JSONB,
  client_token TEXT NOT NULL UNIQUE,
  dispatch_id BIGINT REFERENCES dispatches(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  close_reason TEXT
);
-- Um motoboy tem no máximo uma pré-saída aberta.
CREATE UNIQUE INDEX IF NOT EXISTS pre_departures_open_courier_idx ON pre_departures(courier_id)
  WHERE status IN ('DRAFT','AWAITING_CHECK','PARTIALLY_CHECKED','CHECKED','ROUTE_READY','BLOCKED');
CREATE UNIQUE INDEX IF NOT EXISTS pre_departures_dispatch_idx ON pre_departures(dispatch_id) WHERE dispatch_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS pre_departure_orders (
  id BIGSERIAL PRIMARY KEY,
  pre_departure_id BIGINT NOT NULL REFERENCES pre_departures(id) ON DELETE CASCADE,
  position SMALLINT NOT NULL CHECK (position BETWEEN 1 AND 5),
  order_number TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('ifood','anotaai')),
  external_order_id TEXT NOT NULL,
  order_date DATE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  checked_at TIMESTAMPTZ,
  checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  checked_composition_version INTEGER,
  released_at TIMESTAMPTZ,
  release_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- No máximo 5 sacolas ativas (posições 1..5) e um pedido reservado em uma única pré-saída.
CREATE UNIQUE INDEX IF NOT EXISTS pre_departure_orders_slot_idx ON pre_departure_orders(pre_departure_id,position) WHERE active;
CREATE UNIQUE INDEX IF NOT EXISTS pre_departure_orders_reserved_idx ON pre_departure_orders(platform,external_order_id) WHERE active;
CREATE INDEX IF NOT EXISTS pre_departure_orders_pd_idx ON pre_departure_orders(pre_departure_id);

CREATE TABLE IF NOT EXISTS pre_departure_events (
  id BIGSERIAL PRIMARY KEY,
  pre_departure_id BIGINT REFERENCES pre_departures(id) ON DELETE CASCADE,
  dispatch_id BIGINT REFERENCES dispatches(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS pre_departure_events_pd_idx ON pre_departure_events(pre_departure_id,id);
CREATE INDEX IF NOT EXISTS pre_departure_events_dispatch_idx ON pre_departure_events(dispatch_id,id);

-- Sequência da saída definitiva (cópia da rota da pré-saída) e versões das alterações.
CREATE TABLE IF NOT EXISTS dispatch_routes (
  dispatch_id BIGINT PRIMARY KEY REFERENCES dispatches(id) ON DELETE CASCADE,
  pre_departure_id BIGINT UNIQUE REFERENCES pre_departures(id) ON DELETE SET NULL,
  route_version INTEGER NOT NULL DEFAULT 1,
  route_status TEXT NOT NULL CHECK (route_status IN ('READY','NEEDS_ADMIN','DISABLED','ADMIN')),
  route JSONB,
  ack_required BOOLEAN NOT NULL DEFAULT FALSE,
  acked_version INTEGER NOT NULL DEFAULT 1,
  acked_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS dispatch_route_stops (
  id BIGSERIAL PRIMARY KEY,
  dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  sequence SMALLINT NOT NULL CHECK (sequence BETWEEN 1 AND 5),
  order_number TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('ifood','anotaai')),
  external_order_id TEXT NOT NULL,
  checked_at TIMESTAMPTZ,
  checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  eta_minutes NUMERIC(8,2),
  address_version INTEGER NOT NULL DEFAULT 0,
  changed_in_version INTEGER,
  UNIQUE(dispatch_id,platform,external_order_id),
  CONSTRAINT dispatch_route_stops_sequence_key UNIQUE(dispatch_id,sequence) DEFERRABLE INITIALLY DEFERRED
);

-- Endereço operacional: o original da plataforma nunca é sobrescrito; cada correção é
-- uma nova versão. Duas correções simultâneas da mesma versão: o banco aceita só uma.
CREATE TABLE IF NOT EXISTS order_address_overrides (
  id BIGSERIAL PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('ifood','anotaai')),
  external_order_id TEXT NOT NULL,
  order_number TEXT,
  version INTEGER NOT NULL CHECK (version >= 1),
  street TEXT NOT NULL,
  number TEXT NOT NULL,
  complement TEXT,
  neighborhood TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT,
  postal_code TEXT,
  reference TEXT,
  formatted_address TEXT NOT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  location_source TEXT NOT NULL CHECK (location_source IN ('GOOGLE','ADMIN_PIN')),
  reason TEXT NOT NULL,
  stage TEXT NOT NULL,
  original_address JSONB NOT NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(platform,external_order_id,version)
);

-- Global ORS Matrix budget. No customer/order data or provider keys are stored.
-- An advisory transaction lock guarantees cross-instance reservations.
CREATE TABLE IF NOT EXISTS route_matrix_quota_ledger (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS route_matrix_quota_scope_time_idx
ON route_matrix_quota_ledger(scope,attempted_at DESC);

-- Problemas de entrega: nenhuma ocorrência representa entrega confirmada.
CREATE TABLE IF NOT EXISTS dispatch_delivery_incidents (
 id BIGSERIAL PRIMARY KEY,
 dispatch_id BIGINT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
 courier_id INTEGER NOT NULL REFERENCES users(id),
 platform TEXT NOT NULL CHECK(platform IN ('ifood','anotaai')),
 external_order_id TEXT NOT NULL,
 order_number TEXT NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN ('CLIENT_NOT_FOUND','CODE_UNAVAILABLE')),
 status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','CONTINUE_APPROVED','RESOLVED')),
 reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 approved_at TIMESTAMPTZ,
 approved_by INTEGER REFERENCES users(id),
 approval_reason TEXT,
 resolved_at TIMESTAMPTZ,
 resolution_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_incident_one_active_order_idx
 ON dispatch_delivery_incidents(dispatch_id,platform,external_order_id)
 WHERE status IN ('OPEN','CONTINUE_APPROVED');
CREATE INDEX IF NOT EXISTS delivery_incident_status_reported_idx
 ON dispatch_delivery_incidents(status,reported_at DESC);
-- Fail closed for Data API roles: internal operations use server-side PostgreSQL.
ALTER TABLE dispatch_delivery_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE dispatch_delivery_incidents FROM PUBLIC;
DO $incident_security$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
   REVOKE ALL ON TABLE dispatch_delivery_incidents FROM anon;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
   REVOKE ALL ON TABLE dispatch_delivery_incidents FROM authenticated;
 END IF;
END $incident_security$;

CREATE TABLE IF NOT EXISTS route_matrix_cache (
  from_key TEXT NOT NULL,
  to_key TEXT NOT NULL,
  duration_seconds DOUBLE PRECISION NOT NULL,
  distance_meters INTEGER,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(from_key,to_key)
);
CREATE TABLE IF NOT EXISTS route_geocode_cache (
  address_key TEXT PRIMARY KEY,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`);
await pool.query(ifoodDeliveryConfirmationSchema);

await pool.query(`
INSERT INTO dispatch_orders(dispatch_id, order_number, platform)
SELECT
  d.id,
  d.order_number,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM ifood_dispatch_links l
      WHERE l.dispatch_id=d.id AND LOWER(l.local_order_number)=LOWER(d.order_number)
    ) THEN 'ifood'
    WHEN EXISTS (
      SELECT 1 FROM anotaai_dispatch_links l
      WHERE l.dispatch_id=d.id AND LOWER(l.local_order_number)=LOWER(d.order_number)
    ) THEN 'anotaai'
    ELSE 'manual'
  END
FROM dispatches d
WHERE NOT EXISTS (SELECT 1 FROM dispatch_orders o WHERE o.dispatch_id=d.id)
ON CONFLICT DO NOTHING;

INSERT INTO app_settings(setting_key,setting_value) VALUES
  ('alert_attention_minutes','40'),
  ('alert_delayed_minutes','50'),
  ('alert_critical_minutes','60'),
  ('route_sla_1_minutes','25'),
  ('route_sla_2_minutes','30'),
  ('route_sla_3_minutes','35'),
  ('route_sla_4_minutes','40'),
  ('route_sla_5_minutes','45'),
  ('return_sla_minutes','15'),
  ('sla_critical_over_minutes','15'),
  ('public_registration_enabled','true'),
  ('notify_attention','true'),
  ('notify_delayed','true'),
  ('notify_critical','true'),
  ('notify_registration','true'),
  ('notification_sound','true'),
  ('vapid_public_key',''),
  ('vapid_private_key_enc',''),
  ('vapid_subject','')
ON CONFLICT (setting_key) DO NOTHING;
`);


await pool.query(`
INSERT INTO active_order_locks(order_number,dispatch_id,courier_id,order_date,platform)
SELECT
  o.order_number,
  d.id,
  d.courier_id,
  (
    COALESCE(
      CASE WHEN o.platform='ifood' THEN i.order_created_at END,
      CASE WHEN o.platform='anotaai' THEN COALESCE(a.remote_created_at,a.remote_updated_at) END,
      d.departed_at
    ) AT TIME ZONE 'America/Sao_Paulo'
  )::date,
  o.platform
FROM dispatch_orders o
JOIN dispatches d ON d.id=o.dispatch_id
LEFT JOIN ifood_dispatch_links l
  ON o.platform='ifood'
 AND l.dispatch_id=d.id
 AND LOWER(l.local_order_number)=LOWER(o.order_number)
LEFT JOIN ifood_orders i ON i.order_id=l.ifood_order_id
LEFT JOIN anotaai_dispatch_links al
  ON o.platform='anotaai'
 AND al.dispatch_id=d.id
 AND LOWER(al.local_order_number)=LOWER(o.order_number)
LEFT JOIN anotaai_orders a ON a.order_id=al.anotaai_order_id
WHERE d.status='ON_ROAD'
ON CONFLICT(order_number,order_date,platform) DO NOTHING;
`);

async function seedAdmin() {
  const username = (process.env.ADMIN_USERNAME || "admin").toLowerCase();
  const exists = await pool.query("SELECT id FROM users WHERE username=$1", [username]);
  if (!exists.rowCount) {
    const adminPassword = String(process.env.ADMIN_PASSWORD || "");
    if (adminPassword.length < 12) {
      throw new Error("ADMIN_PASSWORD precisa ter pelo menos 12 caracteres para criar o administrador inicial.");
    }
    await pool.query(
      `INSERT INTO users(name,username,password_hash,role,approval_status,active,must_change_password)
       VALUES($1,$2,$3,'admin','APPROVED',true,false)`,
      [
        process.env.ADMIN_NAME || "Administrador",
        username,
        await bcrypt.hash(adminPassword, 12)
      ]
    );
  } else {
    await pool.query(
      "UPDATE users SET approval_status='APPROVED',active=true WHERE username=$1 AND role='admin'",
      [username]
    );
  }
}
await seedAdmin();

app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "1h",
  setHeaders(res, filePath) {
    if (/\.(?:html|webmanifest)$/i.test(filePath) || /service-worker\.js$/i.test(filePath)) res.setHeader("Cache-Control", "no-cache");
    else if (/\.(?:png|jpe?g|webp|svg|ico)$/i.test(filePath)) res.setHeader("Cache-Control", "public, max-age=86400");
  }
}));

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function sessionAccountValid(sessionUser, account) {
  if (!account || !account.active) return false;
  if (!["admin", "courier"].includes(account.role) || account.role !== sessionUser?.role) return false;
  return account.role !== "courier" || account.approval_status === "APPROVED";
}

async function auth(req, res, next) {
  const sessionUser = req.session.user;
  if (!sessionUser) {
    return res.status(401).json({ error: "Não autenticado.", code: "SESSION_EXPIRED" });
  }

  // Contas excluídas, desativadas ou com papel alterado perdem acesso
  // imediatamente, inclusive quando já havia uma sessão aberta em outro aparelho.
  // Só contas válidas ficam no cache; alterações de admin o limpam na hora.
  let account = sessionAccounts.get(sessionUser.id);
  if (!account) {
    const generation = sessionAccounts.generation();
    account = (await pool.query(
      "SELECT role,active,approval_status FROM users WHERE id=$1",
      [sessionUser.id]
    )).rows[0];
    if (sessionAccountValid(sessionUser, account)) sessionAccounts.set(sessionUser.id, account, generation);
  }

  if (!sessionAccountValid(sessionUser, account)) {
    await new Promise(resolve => req.session.destroy(() => resolve()));
    return res.status(401).json({
      error: sessionUser.role === "courier" ? "Este acesso de motoboy não está mais ativo." : "Este acesso não está mais ativo.",
      code: "SESSION_EXPIRED"
    });
  }

  next();
}
function adminOnly(req, res, next) {
  if (req.session.user?.role !== "admin") return res.status(403).json({ error: "Acesso restrito ao administrador." });
  next();
}
function courierOnly(req, res, next) {
  if (req.session.user?.role !== "courier") return res.status(403).json({ error: "Acesso restrito ao motoboy." });
  next();
}
async function currentUser(userId) {
  const q = await pool.query(
    "SELECT id,name,username,role,active,approval_status,must_change_password,password_hash,nickname,pix_key,pix_type,pix_holder_name,pix_status,pix_verified_at,pix_verified_by,pix_updated_at FROM users WHERE id=$1",
    [userId]
  );
  return q.rows[0] || null;
}

const SOCKET_ROOMS = Object.freeze({
  admins: "role:admin",
  couriers: "role:courier",
  user: userId => `user:${Number(userId)}`
});

const ADMIN_ONLY_REALTIME_EVENTS = new Set([
  "anotaai:changed",
  "conflict:new",
  "conflict:changed",
  "notification:new",
  "notification:changed",
  "notification:settings-changed",
  "courier:changed",
  "settings:changed",
  "security:changed",
  "dashboard:changed"
]);

const COURIER_SCOPED_REALTIME_EVENTS = new Set([
  "announcement:changed",
  "dispatch:changed",
  "attendance:changed",
  "payment:changed",
  "pix:changed",
  "delivery:changed"
]);

function realtimeCourierIds(payload = {}) {
  const ids = [];
  const single = Number(payload?.courier_id);
  if (Number.isInteger(single) && single > 0) ids.push(single);
  if (Array.isArray(payload?.courier_ids)) {
    for (const value of payload.courier_ids) {
      const id = Number(value);
      if (Number.isInteger(id) && id > 0) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

function emitRealtime(event, payload = {}) {
  const body = payload ?? {};

  if (event === "server:time") {
    io.to(SOCKET_ROOMS.admins).emit(event, body);
    io.to(SOCKET_ROOMS.couriers).emit(event, body);
    return;
  }

  if (ADMIN_ONLY_REALTIME_EVENTS.has(event)) {
    io.to(SOCKET_ROOMS.admins).emit(event, body);
    return;
  }

  if (event === "ifood:changed") {
    io.to(SOCKET_ROOMS.admins).emit(event, body);
    if (body?.scope === "admin") return;

    const ids = realtimeCourierIds(body);
    if (ids.length) {
      for (const id of ids) io.to(SOCKET_ROOMS.user(id)).emit(event, body);
    } else {
      io.to(SOCKET_ROOMS.couriers).emit(event, body);
    }
    return;
  }

  if (COURIER_SCOPED_REALTIME_EVENTS.has(event)) {
    io.to(SOCKET_ROOMS.admins).emit(event, body);

    if (body?.all === true) {
      io.to(SOCKET_ROOMS.couriers).emit(event, body);
      return;
    }

    for (const id of realtimeCourierIds(body)) {
      io.to(SOCKET_ROOMS.user(id)).emit(event, body);
    }
    return;
  }

  // Fail closed: unknown operational events never go to couriers by default.
  io.to(SOCKET_ROOMS.admins).emit(event, body);
}

async function revokeUserSessions(userId) {
  await pool.query(
    "DELETE FROM user_sessions WHERE (sess::jsonb #>> '{user,id}')=$1",
    [String(userId)]
  );
}

// Ao trocar a própria senha, encerra os acessos abertos em outros aparelhos
// (sessões e sockets em tempo real), preservando somente a sessão atual.
async function revokeOtherUserSessions(userId, keepSessionId) {
  const keep = String(keepSessionId || "");
  const deleted = await pool.query(
    "DELETE FROM user_sessions WHERE (sess::jsonb #>> '{user,id}')=$1 AND sid<>$2",
    [String(userId), keep]
  );
  let disconnected = 0;
  const id = Number(userId);
  if (Number.isInteger(id) && id > 0) {
    const sockets = await io.in(SOCKET_ROOMS.user(id)).fetchSockets();
    for (const socket of sockets) {
      if (socket.data?.sessionId !== keep) {
        socket.disconnect(true);
        disconnected++;
      }
    }
  }
  return { sessions: deleted.rowCount || 0, sockets: disconnected };
}

async function disconnectUserSockets(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return 0;
  const sockets = await io.in(SOCKET_ROOMS.user(id)).fetchSockets();
  for (const socket of sockets) socket.disconnect(true);
  return sockets.length;
}

function disconnectSocketForUser(socketId, userId) {
  const id = String(socketId || "").trim();
  if (!id) return false;
  const socket = io.sockets.sockets.get(id);
  if (!socket || Number(socket.data?.user?.id) !== Number(userId)) return false;
  socket.disconnect(true);
  return true;
}

async function revokeUserAccess(userId) {
  await revokeUserSessions(userId);
  return disconnectUserSockets(userId);
}

async function audit(userId, action, entity, entityId, details = {}) {
  const normalized = normalizeAuditEntityId(entityId, details);
  await pool.query(
    "INSERT INTO audit_logs(user_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5)",
    [userId || null, action, entity, normalized.entity_id, JSON.stringify(normalized.details)]
  );
}

const anotaAiClient = createAnotaAiClient({
  clientId: process.env.ANOTAAI_CLIENT_ID,
  clientSecret: process.env.ANOTAAI_CLIENT_SECRET,
  userAgent: `DespacheFull/${VERSION} (${process.env.NODE_ENV === "production" ? "production" : "development"}; Node.js/${process.versions.node})`
});
let anotaAiSyncRunning = false;

function anotaAiConfigured() {
  return anotaAiClient.configured();
}

function anotaAiAutoEnabled() {
  if (STAGING_SAFE_MODE) return false;
  return String(process.env.ANOTAAI_ENABLED || "false").toLowerCase() === "true";
}

function anotaAiSafeError(error) {
  let safe = String(error?.message || error || "Erro desconhecido.");
  const sensitiveValues = [
    [String(process.env.ANOTAAI_CLIENT_SECRET || "").trim(), "[SECRET]"],
    [String(process.env.ANOTAAI_CLIENT_ID || "").trim(), "[CLIENT_ID]"]
  ];
  for (const [value, replacement] of sensitiveValues) {
    if (value) safe = safe.replaceAll(value, replacement);
  }
  return safe.slice(0, 600);
}

function anotaAiEnvironmentPageIds() {
  return [...new Set(
    String(process.env.ANOTAAI_PAGE_IDS || process.env.ANOTAAI_PAGE_ID || "")
      .split(",")
      .map(value => value.trim())
      .filter(Boolean)
  )];
}

async function getAnotaAiPageIds() {
  const stored = (await pool.query(`
    SELECT page_id FROM anotaai_pages WHERE active=TRUE ORDER BY linked_at
  `)).rows.map(row => String(row.page_id));
  return [...new Set([...anotaAiEnvironmentPageIds(), ...stored])];
}

function validAnotaAiDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

async function upsertAnotaAiOrder(pageId, normalized, previousOrder = undefined) {
  if (!normalized.orderId) return { inserted: false, changed: false };
  const previous = previousOrder === undefined ? (await pool.query(`
    SELECT status_code,remote_updated_at FROM anotaai_orders WHERE order_id=$1
  `, [normalized.orderId])).rows[0] : previousOrder;
  const remoteCreatedAt = validAnotaAiDate(normalized.remoteCreatedAt);
  const remoteUpdatedAt = validAnotaAiDate(normalized.remoteUpdatedAt);
  await pool.query(`
    INSERT INTO anotaai_orders(
      order_id,page_id,display_id,status,status_code,sales_channel,order_type,
      customer_name,remote_created_at,remote_updated_at,payload,updated_at
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,NOW())
    ON CONFLICT(order_id) DO UPDATE SET
      page_id=EXCLUDED.page_id,
      display_id=CASE
        WHEN EXCLUDED.display_id IS NULL
          OR EXCLUDED.display_id=''
          OR LOWER(EXCLUDED.display_id)=LOWER(EXCLUDED.order_id)
          OR EXCLUDED.display_id ~* '^[a-f0-9]{24}$'
        THEN anotaai_orders.display_id
        ELSE EXCLUDED.display_id
      END,
      status=EXCLUDED.status,
      status_code=EXCLUDED.status_code,
      sales_channel=CASE
        WHEN COALESCE(EXCLUDED.sales_channel,'')='' THEN anotaai_orders.sales_channel
        ELSE EXCLUDED.sales_channel
      END,
      order_type=CASE
        WHEN UPPER(COALESCE(EXCLUDED.order_type,'')) IN ('','UNKNOWN')
        THEN anotaai_orders.order_type
        ELSE EXCLUDED.order_type
      END,
      customer_name=COALESCE(NULLIF(EXCLUDED.customer_name,''),anotaai_orders.customer_name),
      remote_created_at=COALESCE(EXCLUDED.remote_created_at,anotaai_orders.remote_created_at),
      remote_updated_at=COALESCE(EXCLUDED.remote_updated_at,anotaai_orders.remote_updated_at),
      payload=CASE
        WHEN EXCLUDED.payload IS NULL OR EXCLUDED.payload='{}'::jsonb
        THEN anotaai_orders.payload
        -- Poll summaries omit deliveryAddress/items; retain the fetched details.
        ELSE COALESCE(anotaai_orders.payload,'{}'::jsonb) || EXCLUDED.payload
      END,
      updated_at=NOW()
  `, [
    normalized.orderId,
    pageId,
    normalized.displayId || normalized.orderId,
    normalized.status,
    normalized.statusCode,
    normalized.salesChannel || "anotaai",
    normalized.orderType || "UNKNOWN",
    normalized.customerName || null,
    remoteCreatedAt,
    remoteUpdatedAt,
    JSON.stringify(normalized.payload || {})
  ]);
  if (["CANCELLED", "DENIED"].includes(String(normalized.status || "").toUpperCase()) &&
      (!previous || Number(previous.status_code) !== Number(normalized.statusCode))) {
    notifyCancelledOrderOnRoute("anotaai", normalized.orderId);
  }
  return {
    inserted: !previous,
    changed: !previous || Number(previous.status_code) !== Number(normalized.statusCode) ||
      (remoteUpdatedAt && new Date(previous.remote_updated_at || 0).toISOString() !== remoteUpdatedAt)
  };
}

function extractAnotaAiOrderCandidate(body, expectedOrderId = null) {
  const expected = String(expectedOrderId || "").trim();
  const queue = [{ value: body, depth: 0 }];
  const seen = new Set();
  let best = null;
  let bestScore = -1;

  while (queue.length) {
    const { value, depth } = queue.shift();
    if (!value || depth > 5) continue;

    if (Array.isArray(value)) {
      for (const item of value.slice(0, 50)) queue.push({ value: item, depth: depth + 1 });
      continue;
    }
    if (typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);

    const objectId = String(value._id ?? value.id ?? "").trim();
    const humanReference = value.shortReference ?? value.short_reference ??
      value.displayId ?? value.display_id ?? value.orderNumber ?? value.order_number ??
      value.number ?? value.reference ?? null;
    let score = 0;
    if (expected && objectId === expected) score += 100;
    if (humanReference !== null && humanReference !== undefined && String(humanReference).trim()) {
      const humanText = String(humanReference).replace(/^#/,"").trim();
      score += /^[a-f0-9]{24}$/i.test(humanText) ? 5 : 220;
    }
    if (value.check !== undefined && value.check !== null) score += 10;
    if (value.createdAt || value.created_at) score += 5;
    if (value.merchant || value.customer || value.items) score += 3;

    if (score > bestScore) {
      best = value;
      bestScore = score;
    }

    for (const [key, child] of Object.entries(value)) {
      if (["items","products","cart"].includes(key) && depth >= 2) continue;
      if (child && (typeof child === "object")) queue.push({ value: child, depth: depth + 1 });
    }
  }

  return best && typeof best === "object" ? best : body;
}

function findNestedAnotaAiField(value, keys, depth = 0, seen = new Set()) {
  if (depth > 6 || !value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);

  if (!Array.isArray(value)) {
    for (const key of keys) {
      const candidate = value[key];
      if (candidate !== undefined && candidate !== null && String(candidate).trim()) return candidate;
    }
  }

  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    if (child && typeof child === "object") {
      const found = findNestedAnotaAiField(child, keys, depth + 1, seen);
      if (found !== null && found !== undefined && String(found).trim()) return found;
    }
  }
  return null;
}

function anotaAiHasHumanReference(displayId, orderId) {
  const display = String(displayId || "").replace(/^#/, "").trim();
  const id = String(orderId || "").trim();
  if (!display) return false;
  if (id && display.toLowerCase() === id.toLowerCase()) return false;
  // ObjectId técnico do Anota AI: não serve como número digitável do pedido.
  if (/^[a-f0-9]{24}$/i.test(display)) return false;
  return true;
}


async function syncAnotaAiPage(pageId) {
  await pool.query(`
    INSERT INTO anotaai_sync_state(page_id,last_poll_at)
    VALUES($1,NOW())
    ON CONFLICT(page_id) DO UPDATE SET last_poll_at=NOW()
  `, [pageId]);

  let currentPage = 1;
  let listed = 0;
  let inserted = 0;
  let changed = 0;
  const seen = new Set();

  try {
    while (currentPage <= 20) {
      const body = await anotaAiClient.listOrders(pageId, { currentPage });
      if (body?.success === false) throw new Error(String(body?.message || body?.err || "Falha ao listar pedidos Anota AI."));
      const info = body?.info && typeof body.info === "object" ? body.info : {};
      const docs = Array.isArray(info.docs) ? info.docs : [];
      const limit = Math.max(1, Number(info.limit || 100));
      const total = Math.max(docs.length, Number(info.count || docs.length));

      const summaries = docs.map(summary => ({ summary, order: normalizeAnotaAiOrder(summary) }));
      const orderIds = [...new Set(summaries.map(item => item.order.orderId).filter(id => id && !seen.has(id)))];
      // Return only the facts needed by polling, not every order's full payload.
      const stored = orderIds.length ? (await pool.query(`
        SELECT order_id,status_code,remote_updated_at,display_id,order_type,
          COALESCE(jsonb_typeof(payload->'items')='array',FALSE) AS has_items,
          CASE jsonb_typeof(payload)
            WHEN 'object' THEN (SELECT COUNT(*)>1 FROM jsonb_object_keys(payload))
            WHEN 'array' THEN jsonb_array_length(payload)>1
            -- JavaScript Object.keys(string) counts UTF-16 code units; a
            -- single non-BMP character also has two keys in the legacy check.
            WHEN 'string' THEN length(payload #>> '{}')>1 OR octet_length(payload #>> '{}')>3
            ELSE FALSE
          END AS has_detail_payload
        FROM anotaai_orders WHERE order_id=ANY($1::text[])
      `, [orderIds])).rows : [];
      const previousById = new Map(stored.map(row => [row.order_id, row]));

      for (const { summary, order: summaryOrder } of summaries) {
        if (!summaryOrder.orderId || seen.has(summaryOrder.orderId)) continue;
        seen.add(summaryOrder.orderId);
        listed += 1;

        const previous = previousById.get(summaryOrder.orderId);
        const summaryUpdated = validAnotaAiDate(summaryOrder.remoteUpdatedAt);
        const missingHumanReference = !previous ||
          !anotaAiHasHumanReference(previous.display_id, summaryOrder.orderId);
        // Repair active delivery payloads erased by older summary-only polls once.
        const missingDeliveryDetails = previous && previous.order_type === "DELIVERY" &&
          ["ANALYSIS","PRODUCTION","READY"].includes(summaryOrder.status) &&
          !previous.has_items;
        const shouldFetch = !previous || missingHumanReference ||
          missingDeliveryDetails ||
          Number(previous.status_code) !== Number(summaryOrder.statusCode) ||
          (summaryUpdated && validAnotaAiDate(previous.remote_updated_at) !== summaryUpdated) ||
          !previous.has_detail_payload;

        let normalized = summaryOrder;
        if (shouldFetch) {
          const detailsBody = await anotaAiClient.getOrder(pageId, summaryOrder.orderId);
          if (detailsBody?.success === false) throw new Error(String(detailsBody?.message || "Falha ao consultar pedido Anota AI."));
          const candidate = extractAnotaAiOrderCandidate(detailsBody, summaryOrder.orderId);
          normalized = normalizeAnotaAiOrder(candidate, summary);

          const nestedReference = findNestedAnotaAiField(detailsBody, [
            "shortReference","short_reference","displayId","display_id","orderNumber","order_number"
          ]);
          const nestedReferenceText = String(nestedReference || "").replace(/^#/,"").trim();
          if (nestedReferenceText &&
              nestedReferenceText.toLowerCase() !== String(summaryOrder.orderId).toLowerCase() &&
              !/^[a-f0-9]{24}$/i.test(nestedReferenceText)) {
            normalized.displayId = nestedReferenceText;
          }

          if (!normalized.orderType || String(normalized.orderType).toUpperCase() === "UNKNOWN") {
            const nestedOrderType = findNestedAnotaAiField(detailsBody, ["orderType","order_type"]);
            if (nestedOrderType) normalized.orderType = String(nestedOrderType).trim().toUpperCase();
          }
        }

        const result = await upsertAnotaAiOrder(pageId, normalized, previous || null);
        if (result.inserted) {
          inserted += 1;
          createNotification({
            type: "ANOTAAI_ORDER_RECEIVED",
            severity: "info",
            title: "Novo pedido Anota AI",
            message: `Pedido #${normalized.displayId || normalized.orderId} recebido.`,
            uniqueKey: `anotaai-order:${pageId}:${normalized.orderId}`
          }).catch(() => {});
        }
        if (result.changed) changed += 1;
      }

      if (!docs.length || docs.length < limit || currentPage * limit >= total) break;
      currentPage += 1;
    }

    await pool.query(`
      INSERT INTO anotaai_sync_state(
        page_id,last_poll_at,last_success_at,last_error,last_error_at,last_order_count,total_orders_received
      ) VALUES($1,NOW(),NOW(),NULL,NULL,$2,$3)
      ON CONFLICT(page_id) DO UPDATE SET
        last_poll_at=NOW(),last_success_at=NOW(),last_error=NULL,last_error_at=NULL,
        last_order_count=EXCLUDED.last_order_count,
        total_orders_received=anotaai_sync_state.total_orders_received+EXCLUDED.total_orders_received
    `, [pageId, listed, inserted]);
    return { pageId, listed, inserted, changed };
  } catch (error) {
    await pool.query(`
      INSERT INTO anotaai_sync_state(page_id,last_poll_at,last_error,last_error_at)
      VALUES($1,NOW(),$2,NOW())
      ON CONFLICT(page_id) DO UPDATE SET
        last_poll_at=NOW(),last_error=EXCLUDED.last_error,last_error_at=NOW()
    `, [pageId, anotaAiSafeError(error)]);
    throw error;
  }
}

async function syncAnotaAiOnce({ reason = "manual" } = {}) {
  if (STAGING_SAFE_MODE) {
    return { ok: true, skipped: true, reason: "STAGING_SAFE_MODE", pages: [], errors: [], listed: 0, inserted: 0, changed: 0 };
  }
  if (!anotaAiConfigured()) throw Object.assign(new Error("Credenciais do Anota AI não configuradas."), { status: 503 });
  if (anotaAiSyncRunning) return { ok: true, skipped: true, reason: "already_running" };
  const pageIds = await getAnotaAiPageIds();
  if (!pageIds.length) {
    throw Object.assign(new Error("Nenhuma loja Anota AI vinculada. Informe a Chave de integração na tela de Integrações."), { status: 409 });
  }

  anotaAiSyncRunning = true;
  try {
    const pages = [];
    const errors = [];
    for (const pageId of pageIds) {
      try { pages.push(await syncAnotaAiPage(pageId)); }
      catch (error) { errors.push({ pageId, error: anotaAiSafeError(error) }); }
    }
    if (!pages.length && errors.length) throw Object.assign(new Error(errors[0].error), { status: 502 });
    const result = {
      ok: errors.length === 0,
      reason,
      pages,
      errors,
      listed: pages.reduce((sum, item) => sum + item.listed, 0),
      inserted: pages.reduce((sum, item) => sum + item.inserted, 0),
      changed: pages.reduce((sum, item) => sum + item.changed, 0),
      server_now: new Date().toISOString()
    };
    emitRealtime("anotaai:changed", { reason, inserted: result.inserted, changed: result.changed });
    return result;
  } finally {
    anotaAiSyncRunning = false;
  }
}

let anotaAiDispatchWorkerRunning = false;
const ANOTAAI_DISPATCH_MAX_ATTEMPTS = 8;

function anotaAiDispatchBackoffSeconds(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(600, 10 * Math.pow(2, Math.min(6, n - 1)));
}

async function notifyAnotaAiDispatchDead({
  orderId,
  dispatchId,
  orderNumber,
  attempts,
  retryCycle,
  reason = "retry_limit_reached"
}) {
  const cycle = Math.max(1, Number(retryCycle) || 1);
  const count = Math.max(0, Number(attempts) || 0);

  await createNotification({
    type: "ANOTAAI_DISPATCH_FAILED",
    severity: "error",
    title: "Falha definitiva na atualização Anota AI",
    message: `#${orderNumber} após ${count} tentativas`,
    dispatchId,
    uniqueKey: `anotaai-dispatch-dead:${orderId}:cycle:${cycle}`
  }).catch(() => {});

  await auditBestEffort(null, "ANOTAAI_DISPATCH_DEAD", "dispatch", dispatchId, {
    anotaai_order_id: orderId,
    order_number: orderNumber,
    attempts: count,
    retry_cycle: cycle,
    reason
  });
}

async function markAnotaAiDispatchSent(job, responseBody = null, alreadyFinished = false) {
  const action = job.confirmed_at && job.dispatched_at ? "FINALIZE" : "READY";
  const finished = action === "FINALIZE" || alreadyFinished;
  // dispatched_at records the successful READY step. A local confirmation can
  // queue FINALIZE only after that step, including a confirmation received early.
  const applied = await pool.query(`
    WITH current_claim AS (
      SELECT anotaai_order_id FROM anotaai_dispatch_links
      WHERE anotaai_order_id=$1 AND anotaai_dispatch_status='PROCESSING'
        AND attempts=$7 AND retry_cycle=$8 AND processing_started_at=$9::timestamptz
      FOR UPDATE
    ), remote_update AS (
      UPDATE anotaai_orders
      SET status=CASE
            WHEN status IN ('FINISHED','CANCELLED','DENIED','CANCELLATION_REQUESTED') THEN status
            ELSE $3 END,
          status_code=CASE
            WHEN status IN ('FINISHED','CANCELLED','DENIED','CANCELLATION_REQUESTED') THEN status_code
            ELSE $4 END,
          updated_at=NOW()
      WHERE order_id IN (SELECT anotaai_order_id FROM current_claim)
      RETURNING status
    ), next_step AS (
      SELECT ($5::boolean AND r.status='READY' AND EXISTS (
        SELECT 1 FROM anotaai_delivery_confirmations c
        WHERE c.anotaai_order_id=$1 AND c.dispatch_id=$6
      )) AS finalize_pending
      FROM remote_update r
    )
    UPDATE anotaai_dispatch_links l
    SET anotaai_dispatch_status=CASE WHEN n.finalize_pending THEN 'PENDING' ELSE 'SENT' END,
        attempts=CASE WHEN n.finalize_pending THEN 0 ELSE l.attempts END,
        retry_cycle=CASE WHEN n.finalize_pending THEN l.retry_cycle+1 ELSE l.retry_cycle END,
        processing_started_at=NULL,
        dispatched_at=COALESCE(l.dispatched_at,NOW()),
        next_attempt_at=NOW(),
        last_http_status=200,
        last_error=NULL,
        last_response=$2::jsonb
    FROM next_step n
    WHERE l.anotaai_order_id=$1
  `, [job.order_id, JSON.stringify({ ...(responseBody || {}), despache_delivery_finalized: finished }), finished ? "FINISHED" : "READY",
    finished ? 3 : 2, action === "READY", job.dispatch_id,job.claimed_attempts,job.retry_cycle,job.claim_started_at]);
  if (!applied.rowCount) return;

  await auditBestEffort(null, "ANOTAAI_DISPATCH_SENT", "dispatch", job.dispatch_id, {
    anotaai_order_id: job.order_id,
    order_number: job.local_order_number,
    endpoint_action: action,
    already_finished: alreadyFinished
  });

  emitRealtime("anotaai:changed", {
    change: "ANOTAAI_DISPATCH_SENT",
    dispatch_id: job.dispatch_id,
    order_id: job.order_id
  });
}

async function queueAnotaAiDeliveryFinalization(orderId = null, dispatchId = null) {
  // Reuse the durable queue and the existing admin replay. Do not reset a job
  // already pending/processing/dead when the courier clicks twice.
  const q = await pool.query(`
    UPDATE anotaai_dispatch_links l
    SET anotaai_dispatch_status='PENDING',attempts=0,retry_cycle=retry_cycle+1,
        processing_started_at=NULL,next_attempt_at=NOW(),last_error=NULL,last_http_status=NULL
    FROM anotaai_orders a
    WHERE ($1::text IS NULL OR l.anotaai_order_id=$1) AND ($2::bigint IS NULL OR l.dispatch_id=$2)
      AND a.order_id=l.anotaai_order_id
      AND a.status NOT IN ('FINISHED','CANCELLED','DENIED','CANCELLATION_REQUESTED')
      AND l.anotaai_dispatch_status='SENT' AND l.dispatched_at IS NOT NULL
      AND COALESCE(l.last_response->>'despache_delivery_finalized','false') <> 'true'
      AND EXISTS (SELECT 1 FROM dispatches d WHERE d.id=l.dispatch_id AND d.departed_at >= NOW()-INTERVAL '48 hours')
      AND EXISTS (
        SELECT 1 FROM anotaai_delivery_confirmations c
        WHERE c.anotaai_order_id=l.anotaai_order_id AND c.dispatch_id=l.dispatch_id
      )
    RETURNING l.anotaai_order_id
  `, [orderId,dispatchId]);
  return q.rowCount > 0;
}

async function resetStaleAnotaAiDispatchJobs() {
  const q = await pool.query(`
    UPDATE anotaai_dispatch_links
    SET anotaai_dispatch_status=CASE
          WHEN attempts >= $1 THEN 'DEAD'
          ELSE 'FAILED'
        END,
        processing_started_at=NULL,
        next_attempt_at=NOW(),
        last_error=CASE
          WHEN attempts >= $1 THEN
            COALESCE(last_error,'Processamento anterior interrompido no limite de tentativas; retry automático bloqueado.')
          ELSE
            COALESCE(last_error,'Processamento anterior interrompido; nova tentativa liberada.')
        END
    WHERE anotaai_dispatch_status='PROCESSING'
      AND processing_started_at < NOW() - INTERVAL '3 minutes'
    RETURNING anotaai_order_id,dispatch_id,local_order_number,attempts,retry_cycle,anotaai_dispatch_status
  `, [ANOTAAI_DISPATCH_MAX_ATTEMPTS]);

  const terminal = q.rows.filter(row => row.anotaai_dispatch_status === "DEAD");

  for (const row of terminal) {
    await notifyAnotaAiDispatchDead({
      orderId: row.anotaai_order_id,
      dispatchId: row.dispatch_id,
      orderNumber: row.local_order_number,
      attempts: row.attempts,
      retryCycle: row.retry_cycle,
      reason: "stale_processing_retry_limit_reached"
    });
  }

  if (q.rowCount) {
    const retryable = q.rowCount - terminal.length;
    console.warn(
      `Anota AI: ${q.rowCount} despacho(s) PROCESSING obsoleto(s) recuperado(s); ${retryable} liberado(s) e ${terminal.length} terminalizado(s).`
    );
    emitRealtime("anotaai:changed", {
      change: "STALE_DISPATCH_RECOVERED",
      recovered: q.rowCount,
      retryable,
      terminal: terminal.length
    });
  }
  return q.rowCount;
}

async function runAnotaAiDispatchWorkerOnce() {
  if (STAGING_SAFE_MODE) return { skipped: true, reason: "STAGING_SAFE_MODE" };
  if (!anotaAiConfigured() || anotaAiDispatchWorkerRunning) return;
  anotaAiDispatchWorkerRunning = true;

  try {
    await resetStaleAnotaAiDispatchJobs();
    // Recover a crash between saving a local confirmation and enqueueing FINALIZE.
    await queueAnotaAiDeliveryFinalization();

    const jobs = (await pool.query(`
      SELECT
        l.anotaai_order_id AS order_id,
        l.dispatch_id,
        l.local_order_number,
        l.attempts,
        l.retry_cycle,
        a.page_id,
        a.status AS order_status,
        a.status_code,
        a.order_type,
        l.dispatched_at,
        c.confirmed_at,
        d.departed_at
      FROM anotaai_dispatch_links l
      JOIN anotaai_orders a ON a.order_id=l.anotaai_order_id
      JOIN dispatches d ON d.id=l.dispatch_id
      LEFT JOIN anotaai_delivery_confirmations c
        ON c.anotaai_order_id=l.anotaai_order_id AND c.dispatch_id=l.dispatch_id
      WHERE l.anotaai_dispatch_status IN ('PENDING','FAILED')
        AND l.attempts < $1
        AND l.next_attempt_at <= NOW()
        AND d.departed_at >= NOW()-INTERVAL '48 hours'
        AND UPPER(COALESCE(a.order_type,''))='DELIVERY'
        AND UPPER(COALESCE(a.status,'')) NOT IN ('CANCELLED','DENIED','CANCELLATION_REQUESTED')
      ORDER BY l.next_attempt_at,l.linked_at
      LIMIT 10
    `, [ANOTAAI_DISPATCH_MAX_ATTEMPTS])).rows;

    for (const job of jobs) {
      const claim = (await pool.query(`
        UPDATE anotaai_dispatch_links
        SET anotaai_dispatch_status='PROCESSING',
            attempts=attempts+1,
            processing_started_at=NOW(),
            last_error=NULL
        WHERE anotaai_order_id=$1
          AND anotaai_dispatch_status IN ('PENDING','FAILED')
          AND attempts < $2
        RETURNING attempts,retry_cycle,dispatched_at,processing_started_at::text AS claim_started_at,
          (SELECT c.confirmed_at FROM anotaai_delivery_confirmations c
           WHERE c.anotaai_order_id=$1 AND c.dispatch_id=anotaai_dispatch_links.dispatch_id) AS confirmed_at
      `, [job.order_id, ANOTAAI_DISPATCH_MAX_ATTEMPTS])).rows[0];

      if (!claim) continue;
      const attempts = Number(claim.attempts || 1);
      Object.assign(job,claim,{claimed_attempts:attempts});
      const action = job.confirmed_at && job.dispatched_at ? "FINALIZE" : "READY";

      try {
        if (String(job.order_status || "").toUpperCase() === "FINISHED" || Number(job.status_code) === 3) {
          await markAnotaAiDispatchSent(job, { already_finished: true }, true);
          continue;
        }
        if (action === "READY" && (String(job.order_status || "").toUpperCase() === "READY" || Number(job.status_code) === 2)) {
          await markAnotaAiDispatchSent(job, { already_ready: true });
          continue;
        }

        let body;
        if (action === "READY") {
          assertExternalMutationAllowed("saída para entrega de pedido no Anota AI");
          body = await anotaAiClient.readyOrder(job.page_id, job.order_id);
        } else {
          if (String(job.order_status || "").toUpperCase() !== "READY" && Number(job.status_code) !== 2) {
            const details = await anotaAiClient.getOrder(job.page_id,job.order_id);
            const normalized = normalizeAnotaAiOrder(extractAnotaAiOrderCandidate(details,job.order_id),{});
            if (normalized.status === "FINISHED") {
              await markAnotaAiDispatchSent(job,details,true);
              continue;
            }
            if (normalized.status !== "READY") throw new Error("A saída para entrega ainda não consta no Anota AI; finalização permanece pendente.");
          }
          assertExternalMutationAllowed("finalização de pedido no Anota AI");
          body = await anotaAiClient.finalizeOrder(job.page_id, job.order_id);
        }
        await markAnotaAiDispatchSent(job, body);

        setImmediate(() => {
          syncAnotaAiOnce({ reason: action === "READY" ? "dispatch_ready" : "delivery_finalize" }).catch(error => {
            console.error("Anota AI sync after status change:", anotaAiSafeError(error));
          });
        });
      } catch (error) {
        let remotelyFinished = false;
        let remotelyReady = false;
        let remoteBody = null;

        const httpStatus = Number(error?.statusCode || 0);
        if ([400,404,409,412].includes(httpStatus) || httpStatus >= 500 || !httpStatus) {
          try {
            remoteBody = await anotaAiClient.getOrder(job.page_id, job.order_id);
            const candidate = extractAnotaAiOrderCandidate(remoteBody, job.order_id);
            const normalized = normalizeAnotaAiOrder(candidate, {});
            remotelyFinished = Number(normalized.statusCode) === 3 ||
              String(normalized.status || "").toUpperCase() === "FINISHED";
            remotelyReady = Number(normalized.statusCode) === 2 ||
              String(normalized.status || "").toUpperCase() === "READY";
            if (normalized.orderId) await upsertAnotaAiOrder(job.page_id, normalized);
          } catch {}
        }

        if (remotelyFinished || (action === "READY" && remotelyReady)) {
          await markAnotaAiDispatchSent(job, remoteBody || {}, remotelyFinished);
          continue;
        }

        const backoff = anotaAiDispatchBackoffSeconds(attempts);
        const retryAllowed = attempts < ANOTAAI_DISPATCH_MAX_ATTEMPTS;
        const nextStatus = retryAllowed ? "FAILED" : "DEAD";
        const errorText = `${action}: ${anotaAiSafeError(error)}`;

        const failed = await pool.query(`
          UPDATE anotaai_dispatch_links
          SET anotaai_dispatch_status=$2,
              processing_started_at=NULL,
              next_attempt_at=CASE
                WHEN $2='FAILED' THEN NOW()+($3::text || ' seconds')::interval
                ELSE NOW()
              END,
              last_http_status=$4,
              last_error=$5
          WHERE anotaai_order_id=$1
            AND anotaai_dispatch_status='PROCESSING' AND attempts=$6 AND retry_cycle=$7
            AND processing_started_at=$8::timestamptz
        `, [
          job.order_id,
          nextStatus,
          String(backoff),
          Number(error?.statusCode || 0) || null,
          errorText,
          attempts,job.retry_cycle,job.claim_started_at
        ]);
        if (!failed.rowCount) continue;

        if (!retryAllowed) {
          await notifyAnotaAiDispatchDead({
            orderId: job.order_id,
            dispatchId: job.dispatch_id,
            orderNumber: job.local_order_number,
            attempts,
            retryCycle: job.retry_cycle,
            reason: "retry_limit_reached"
          });

          await auditBestEffort(null, "ANOTAAI_DISPATCH_DEAD_ERROR", "dispatch", job.dispatch_id, {
            anotaai_order_id: job.order_id,
            order_number: job.local_order_number,
            attempts,
            retry_cycle: Math.max(1, Number(job.retry_cycle) || 1),
            last_http_status: Number(error?.statusCode || 0) || null,
            error: errorText
          });
        }

        emitRealtime("anotaai:changed", {
          change: retryAllowed ? "ANOTAAI_DISPATCH_RETRY" : "ANOTAAI_DISPATCH_DEAD",
          dispatch_id: job.dispatch_id,
          order_id: job.order_id,
          attempts,
          next_attempt_seconds: retryAllowed ? backoff : null
        });

        console.error(
          `Anota AI ${action} #${job.local_order_number} tentativa ${attempts}/${ANOTAAI_DISPATCH_MAX_ATTEMPTS}:`,
          errorText
        );
      }
    }
  } finally {
    anotaAiDispatchWorkerRunning = false;
  }
}

const IFOOD_AUTH_URL = "https://merchant-api.ifood.com.br/authentication/v1.0/oauth/token";
const IFOOD_MERCHANT_BASE = "https://merchant-api.ifood.com.br/merchant/v1.0";
const IFOOD_EVENTS_BASE = "https://merchant-api.ifood.com.br/events/v1.0";
const IFOOD_ORDER_BASE = "https://merchant-api.ifood.com.br/order/v1.0";

let ifoodTokenCache = {
  accessToken: null,
  expiresAt: 0
};

let ifoodSyncRunning = false;
const configuredIfoodPreparationSyncIntervalMs = Number(
  process.env.IFOOD_PREPARATION_SYNC_INTERVAL_MS || 5 * 60 * 1000
);
const IFOOD_PREPARATION_SYNC_INTERVAL_MS = Number.isFinite(configuredIfoodPreparationSyncIntervalMs)
  ? Math.max(60 * 1000, configuredIfoodPreparationSyncIntervalMs)
  : 5 * 60 * 1000;
let ifoodPreparationSyncRunning = false;
let ifoodPreparationSyncLastStartedAt = 0;
let ifoodPreparationSyncLastResult = {
  configured: false,
  checked: 0,
  changed: 0,
  failed: 0,
  scheduled: false
};

function ifoodConfigured() {
  return Boolean(
    String(process.env.IFOOD_CLIENT_ID || "").trim() &&
    String(process.env.IFOOD_CLIENT_SECRET || "").trim()
  );
}

function ifoodAutoEnabled() {
  if (STAGING_SAFE_MODE) return false;
  return String(process.env.IFOOD_ENABLED || "false").toLowerCase() === "true";
}

function ifoodDispatchEnabled() {
  if (STAGING_SAFE_MODE) return false;
  return String(process.env.IFOOD_DISPATCH_ENABLED || "false").toLowerCase() === "true";
}

function ifoodEnvironment() {
  const value = String(process.env.IFOOD_ENVIRONMENT || "test").trim().toLowerCase();
  return value === "production" ? "production" : "test";
}

function ifoodCustomerId() {
  return String(process.env.IFOOD_CUSTOMER_ID || "").trim();
}

function ifoodPrimaryMerchantId() {
  return String(process.env.IFOOD_MERCHANT_ID || "").trim();
}

function ifoodPreparationTimeConfigured() {
  return Boolean(ifoodConfigured() && ifoodCustomerId());
}

function ifoodAllowedMerchantIds() {
  const primary = ifoodPrimaryMerchantId();

  // Quando IFOOD_MERCHANT_ID está definido, ele é a trava principal da instância.
  // Isso evita que uma allowlist antiga de sandbox libere outra loja por acidente.
  if (primary) return [primary];

  return [...new Set(
    String(process.env.IFOOD_ALLOWED_MERCHANT_IDS || "")
      .split(",")
      .map(x => x.trim())
      .filter(Boolean)
  )];
}

function ifoodMerchantAllowed(merchantId) {
  const id = String(merchantId || "").trim();
  const allowed = ifoodAllowedMerchantIds();

  // No ambiente de teste, lista vazia mantém compatibilidade com a loja sandbox.
  if (ifoodEnvironment() === "test" && allowed.length === 0) return true;

  // Em produção a allowlist é obrigatória.
  if (!id || allowed.length === 0) return false;
  return allowed.includes(id);
}

function ifoodProductionSafetyReady() {
  if (ifoodEnvironment() !== "production") return true;
  return ifoodAllowedMerchantIds().length > 0;
}

async function getIfoodRuntimeControl() {
  const row = (await pool.query(`
    SELECT
      c.dispatch_paused,c.pause_reason,c.changed_at,c.changed_by,
      u.name AS changed_by_name
    FROM ifood_runtime_control c
    LEFT JOIN users u ON u.id=c.changed_by
    WHERE c.singleton=1
  `)).rows[0];

  return row || {
    dispatch_paused: false,
    pause_reason: null,
    changed_at: null,
    changed_by: null,
    changed_by_name: null
  };
}

async function ifoodAutomaticDispatchAllowed() {
  if (!ifoodConfigured()) return { allowed: false, reason: "credentials_missing" };
  if (!ifoodDispatchEnabled()) return { allowed: false, reason: "env_flag_disabled" };
  if (!ifoodProductionSafetyReady()) return { allowed: false, reason: "production_allowlist_missing" };

  const control = await getIfoodRuntimeControl();
  if (control.dispatch_paused) {
    return { allowed: false, reason: "runtime_paused", control };
  }

  return { allowed: true, reason: "ok", control };
}

function ifoodSafeError(err) {
  const raw = String(err?.message || err || "Erro desconhecido.");
  return raw
    .replace(String(process.env.IFOOD_CLIENT_SECRET || ""), "[SECRET]")
    .replace(String(process.env.IFOOD_CLIENT_ID || ""), "[CLIENT_ID]")
    .replace(String(process.env.IFOOD_CUSTOMER_ID || ""), "[CUSTOMER_ID]")
    .slice(0, 600);
}

async function fetchIfood(url, options = {}, timeoutMs = 12000) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  let body = null;

  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!response.ok) {
    const err = new Error(`iFood HTTP ${response.status}`);
    err.statusCode = response.status;
    const requestId = response.headers.get("x-ifood-request-id") || response.headers.get("x-request-id");
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId || "")) err.ifoodRequestId = requestId;
    err.ifoodBody = typeof body === "string" ? body.slice(0, 300) : body;
    throw err;
  }

  return { response, body };
}

async function getIfoodAccessToken(force = false) {
  if (!ifoodConfigured()) {
    const err = new Error("Credenciais do iFood não configuradas no servidor.");
    err.status = 503;
    throw err;
  }

  const now = Date.now();
  if (
    !force &&
    ifoodTokenCache.accessToken &&
    ifoodTokenCache.expiresAt > now + 60_000
  ) {
    return ifoodTokenCache.accessToken;
  }

  const form = new URLSearchParams({
    grantType: "client_credentials",
    clientId: String(process.env.IFOOD_CLIENT_ID).trim(),
    clientSecret: String(process.env.IFOOD_CLIENT_SECRET).trim()
  });

  const { body } = await fetchIfood(IFOOD_AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });

  const token = body?.accessToken;
  const expiresIn = Number(body?.expiresIn || 21600);

  if (!token) {
    throw new Error("iFood autenticou sem retornar accessToken.");
  }

  ifoodTokenCache = {
    accessToken: token,
    expiresAt: now + Math.max(300, expiresIn) * 1000
  };

  return token;
}

async function ifoodApi(url, options = {}, { retryUnauthorized = true } = {}) {
  let token = await getIfoodAccessToken(false);

  try {
    return await fetchIfood(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {})
      }
    });
  } catch (err) {
    // Token expirado/revogado: uma única renovação e retry.
    if (err?.statusCode !== 401) throw err;

    if (!retryUnauthorized) {
      if (ifoodTokenCache.accessToken === token) ifoodTokenCache.expiresAt = 0;
      throw err;
    }
    token = await getIfoodAccessToken(true);
    return fetchIfood(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {})
      }
    });
  }
}


let ifoodDispatchWorkerRunning = false;
const IFOOD_DISPATCH_MAX_ATTEMPTS = 8;

function ifoodDispatchBackoffSeconds(attempts) {
  const schedule = [5, 15, 30, 60, 120, 300, 600, 900];
  return schedule[Math.min(Math.max(Number(attempts || 1) - 1, 0), schedule.length - 1)];
}

function ifoodDispatchRetryableError(err) {
  const status = Number(err?.statusCode || 0);
  if (!status) return true;
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function ifoodDispatchErrorText(err) {
  let text = ifoodSafeError(err);
  if (err?.ifoodBody) {
    try {
      const body = typeof err.ifoodBody === "string"
        ? err.ifoodBody
        : JSON.stringify(err.ifoodBody);
      text += ` | ${body}`;
    } catch {}
  }
  return text.slice(0, 900);
}

async function ensureIfoodDispatchJob(orderId) {
  await pool.query(`
    INSERT INTO ifood_dispatch_jobs(ifood_order_id,dispatch_id,status,next_attempt_at)
    SELECT l.ifood_order_id,l.dispatch_id,'PENDING',NOW()
    FROM ifood_dispatch_links l
    JOIN ifood_orders o ON o.order_id=l.ifood_order_id
    WHERE l.ifood_order_id=$1
      AND l.ifood_dispatch_status <> 'DISPATCHED'
      AND UPPER(COALESCE(o.order_type,''))='DELIVERY'
      AND UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
    ON CONFLICT(ifood_order_id) DO NOTHING
  `, [String(orderId)]);
}

async function resetStaleIfoodDispatchJobs() {
  const q = await pool.query(`
    UPDATE ifood_dispatch_jobs SET
      status=CASE
        WHEN attempts >= $1 THEN 'FAILED'
        ELSE 'RETRY'
      END,
      locked_at=NULL,
      next_attempt_at=NOW(),
      last_error=CASE
        WHEN attempts >= $1 THEN
          COALESCE(last_error,'Processamento anterior interrompido no limite de tentativas; retry automático bloqueado.')
        ELSE
          COALESCE(last_error,'Processamento anterior interrompido; nova tentativa liberada.')
      END,
      updated_at=NOW()
    WHERE status='PROCESSING'
      AND locked_at < NOW() - INTERVAL '3 minutes'
    RETURNING ifood_order_id,dispatch_id,attempts,status
  `, [IFOOD_DISPATCH_MAX_ATTEMPTS]);

  const terminal = q.rows.filter(row => row.status === "FAILED");

  if (terminal.length) {
    const terminalIds = terminal.map(row => String(row.ifood_order_id));

    await pool.query(`
      UPDATE ifood_dispatch_links
      SET ifood_dispatch_status='FAILED'
      WHERE ifood_order_id = ANY($1::text[])
    `, [terminalIds]);

    for (const row of terminal) {
      try {
        const current = await fetchIfoodOrderDetails(row.ifood_order_id);
        const lifecycle = normalizeIfoodLifecycleStatus(current?.status);
        if (["DISPATCHED","CONCLUDED","DELIVERED"].includes(lifecycle)) {
          await markIfoodDispatchDone(row.ifood_order_id, lifecycle);
          continue;
        }
      } catch {}

      await auditBestEffort(null, "IFOOD_DISPATCH_STALE_TERMINAL", "ifood_order", null, {
        ifood_order_id: row.ifood_order_id,
        dispatch_id: row.dispatch_id,
        attempts: Number(row.attempts || 0),
        reason: "stale_processing_retry_limit_reached"
      });
    }
  }

  if (q.rowCount) {
    const retryable = q.rowCount - terminal.length;
    console.warn(
      `iFood: ${q.rowCount} despacho(s) PROCESSING obsoleto(s) recuperado(s); ${retryable} liberado(s) e ${terminal.length} terminalizado(s).`
    );
    emitRealtime("ifood:changed", {
      change: "STALE_DISPATCH_RECOVERED",
      recovered: q.rowCount,
      retryable,
      terminal: terminal.length
    });
  }

  return q.rowCount;
}

async function claimIfoodDispatchJob(orderId = null) {
  const params = [];
  let specific = "";

  if (orderId) {
    params.push(String(orderId));
    specific = `AND j.ifood_order_id=$${params.length}`;
  }

  params.push(IFOOD_DISPATCH_MAX_ATTEMPTS);
  const maxAttemptsParam = orderId ? "$2" : "$1";

  const q = await pool.query(`
    WITH candidate AS (
      SELECT j.ifood_order_id
      FROM ifood_dispatch_jobs j
      JOIN ifood_orders o ON o.order_id=j.ifood_order_id
      WHERE j.status IN ('PENDING','RETRY')
        AND j.attempts < ${maxAttemptsParam}
        AND j.next_attempt_at<=NOW()
        AND UPPER(COALESCE(o.order_type,''))='DELIVERY'
        AND UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
        ${specific}
      ORDER BY j.next_attempt_at,j.created_at
      FOR UPDATE OF j SKIP LOCKED
      LIMIT 1
    )
    UPDATE ifood_dispatch_jobs j SET
      status='PROCESSING',
      attempts=j.attempts+1,
      locked_at=NOW(),
      updated_at=NOW()
    FROM candidate c
    WHERE j.ifood_order_id=c.ifood_order_id
    RETURNING j.*
  `, params);

  return q.rows[0] || null;
}

async function markIfoodDispatchDone(orderId, lifecycleStatus = null) {
  const linkStatus = lifecycleStatus === "DISPATCHED"
    ? "DISPATCHED"
    : ["CONCLUDED","DELIVERED"].includes(lifecycleStatus)
      ? "CONCLUDED"
      : "API_ACCEPTED";

  await pool.query(`
    UPDATE ifood_dispatch_jobs SET
      status='SENT',
      accepted_at=COALESCE(accepted_at,NOW()),
      locked_at=NULL,
      last_error=NULL,
      updated_at=NOW()
    WHERE ifood_order_id=$1
  `, [String(orderId)]);

  await pool.query(`
    UPDATE ifood_dispatch_links
    SET ifood_dispatch_status=$2
    WHERE ifood_order_id=$1
  `, [String(orderId), linkStatus]);

  return { ok: true, alreadyDone: true, orderId: String(orderId), lifecycleStatus, linkStatus };
}

async function failIfoodDispatchJob(orderId, reason, httpStatus = null) {
  await pool.query(`
    UPDATE ifood_dispatch_jobs SET
      status='FAILED',
      locked_at=NULL,
      last_http_status=$2,
      last_error=$3,
      updated_at=NOW()
    WHERE ifood_order_id=$1
  `, [String(orderId), httpStatus, String(reason).slice(0, 900)]);

  await pool.query(`
    UPDATE ifood_dispatch_links
    SET ifood_dispatch_status='FAILED'
    WHERE ifood_order_id=$1
  `, [String(orderId)]);

  emitRealtime("ifood:changed");
  return { ok: false, failed: true, orderId: String(orderId), error: String(reason) };
}

async function processClaimedIfoodDispatchJob(job, { manualTest = false } = {}) {
  if (!job) return { ok: true, skipped: true, reason: "no_job" };

  const data = (await pool.query(`
    SELECT
      j.ifood_order_id,j.dispatch_id,j.status,j.attempts,
      o.display_id,o.merchant_id,o.status AS order_status,o.order_type,o.delivered_by,o.is_test,
      l.local_order_number,l.ifood_dispatch_status,
      d.departed_at,d.courier_id,u.name AS courier_name
    FROM ifood_dispatch_jobs j
    JOIN ifood_orders o ON o.order_id=j.ifood_order_id
    JOIN ifood_dispatch_links l ON l.ifood_order_id=j.ifood_order_id
    JOIN dispatches d ON d.id=j.dispatch_id
    JOIN users u ON u.id=d.courier_id
    WHERE j.ifood_order_id=$1
    LIMIT 1
  `, [job.ifood_order_id])).rows[0];

  if (!data) {
    return failIfoodDispatchJob(job.ifood_order_id, "Vínculo iFood/local não encontrado.");
  }

  if (manualTest && data.is_test !== true) {
    await pool.query(`
      UPDATE ifood_dispatch_jobs SET status='PENDING',locked_at=NULL,updated_at=NOW()
      WHERE ifood_order_id=$1 AND status='PROCESSING'
    `, [job.ifood_order_id]);

    const err = new Error("Despacho controlado permitido somente para pedido de teste.");
    err.status = 403;
    throw err;
  }

  if (String(data.order_type || "").toUpperCase() !== "DELIVERY") {
    return failIfoodDispatchJob(job.ifood_order_id, "Pedido iFood não é DELIVERY.", 422);
  }

  if (String(data.delivered_by || "").toUpperCase() !== "MERCHANT") {
    return failIfoodDispatchJob(job.ifood_order_id, "Pedido não é de entrega própria (MERCHANT).", 422);
  }

  if (!ifoodMerchantAllowed(data.merchant_id)) {
    return failIfoodDispatchJob(
      job.ifood_order_id,
      "Loja iFood bloqueada pela proteção IFOOD_ALLOWED_MERCHANT_IDS.",
      403
    );
  }

  const lifecycle = canonicalIfoodOrderStatus(data.order_status);

  if (["DISPATCHED","CONCLUDED","DELIVERED"].includes(lifecycle)) {
    return markIfoodDispatchDone(job.ifood_order_id, lifecycle);
  }

  if (lifecycle === "CANCELLED") {
    return failIfoodDispatchJob(job.ifood_order_id, "Pedido cancelado no iFood antes do despacho.", 409);
  }

  if (![
    "CONFIRMED","READY_TO_PICKUP","PREPARATION_STARTED",
    "SEPARATION_STARTED","SEPARATION_ENDED"
  ].includes(lifecycle)) {
    return failIfoodDispatchJob(
      job.ifood_order_id,
      `Status ${lifecycle} não permite despacho de entrega própria neste momento.`,
      409
    );
  }

  try {
    assertExternalMutationAllowed("despacho de pedido no iFood");
    const { response, body } = await ifoodApi(
      `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(job.ifood_order_id)}/dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveredBy: "MERCHANT" })
      }
    );

    await pool.query(`
      UPDATE ifood_dispatch_jobs SET
        status='SENT',
        locked_at=NULL,
        accepted_at=NOW(),
        last_http_status=$2,
        last_error=NULL,
        last_response=$3,
        updated_at=NOW()
      WHERE ifood_order_id=$1
    `, [
      job.ifood_order_id,
      response.status,
      JSON.stringify(body || { status: "ACCEPTED" })
    ]);

    await pool.query(`
      UPDATE ifood_dispatch_links
      SET ifood_dispatch_status='API_ACCEPTED'
      WHERE ifood_order_id=$1
    `, [job.ifood_order_id]);

    await createNotification({
      type: "IFOOD_DISPATCH_ACCEPTED",
      severity: "info",
      title: "iFood recebeu o despacho",
      message: `#${data.display_id || data.local_order_number} • ${data.courier_name}`,
      dispatchId: data.dispatch_id,
      uniqueKey: `ifood-dispatch-accepted:${job.ifood_order_id}`
    }).catch(() => {});

    emitRealtime("ifood:changed", { courier_id: data.courier_id });

    return {
      ok: true,
      accepted: true,
      orderId: job.ifood_order_id,
      displayId: data.display_id,
      httpStatus: response.status
    };
  } catch (err) {
    const attempts = Number(job.attempts || 1);

    if (Number(err?.statusCode || 0) === 409) {
      try {
        const current = await fetchIfoodOrderDetails(job.ifood_order_id);
        const currentStatus = normalizeIfoodLifecycleStatus(current?.status);
        if (["DISPATCHED","CONCLUDED","DELIVERED"].includes(currentStatus)) {
          return markIfoodDispatchDone(job.ifood_order_id, currentStatus);
        }
      } catch {}
    }

    if (ifoodDispatchRetryableError(err) && attempts < IFOOD_DISPATCH_MAX_ATTEMPTS) {
      const backoff = ifoodDispatchBackoffSeconds(attempts);
      const errorText = ifoodDispatchErrorText(err);

      await pool.query(`
        UPDATE ifood_dispatch_jobs SET
          status='RETRY',
          locked_at=NULL,
          next_attempt_at=NOW()+($2::int * INTERVAL '1 second'),
          last_http_status=$3,
          last_error=$4,
          updated_at=NOW()
        WHERE ifood_order_id=$1
      `, [job.ifood_order_id, backoff, err?.statusCode || null, errorText]);

      await pool.query(`
        UPDATE ifood_dispatch_links
        SET ifood_dispatch_status='RETRY'
        WHERE ifood_order_id=$1
      `, [job.ifood_order_id]);

      emitRealtime("ifood:changed", { courier_id: data.courier_id });

      return {
        ok: false,
        retry: true,
        orderId: job.ifood_order_id,
        attempts,
        retryInSeconds: backoff,
        error: errorText
      };
    }

    return failIfoodDispatchJob(
      job.ifood_order_id,
      ifoodDispatchErrorText(err),
      err?.statusCode || null
    );
  }
}

async function processIfoodDispatchByOrder(orderId, options = {}) {
  const id = String(orderId);
  await ensureIfoodDispatchJob(id);

  const existing = (await pool.query(`
    SELECT j.status,j.accepted_at,o.status AS order_status
    FROM ifood_dispatch_jobs j
    JOIN ifood_orders o ON o.order_id=j.ifood_order_id
    WHERE j.ifood_order_id=$1
  `, [id])).rows[0];

  if (!existing) {
    const err = new Error("Pedido não possui vínculo de saída local.");
    err.status = 409;
    throw err;
  }

  const lifecycle = canonicalIfoodOrderStatus(existing.order_status);
  if (existing.status === "SENT" || ["DISPATCHED","CONCLUDED","DELIVERED"].includes(lifecycle)) {
    return markIfoodDispatchDone(id, lifecycle);
  }

  if (existing.status === "PROCESSING") {
    return { ok: true, skipped: true, reason: "already_processing" };
  }

  if (existing.status === "FAILED") {
    await pool.query(`
      UPDATE ifood_dispatch_jobs SET
        status='RETRY',locked_at=NULL,next_attempt_at=NOW(),updated_at=NOW()
      WHERE ifood_order_id=$1
    `, [id]);
  }

  const job = await claimIfoodDispatchJob(id);
  if (!job) return { ok: true, skipped: true, reason: "job_not_available" };

  return processClaimedIfoodDispatchJob(job, options);
}

async function runIfoodDispatchWorkerOnce() {
  if (STAGING_SAFE_MODE) return { skipped: true, reason: "STAGING_SAFE_MODE" };
  if (ifoodDispatchWorkerRunning) return;

  const gate = await ifoodAutomaticDispatchAllowed();
  if (!gate.allowed) return;

  ifoodDispatchWorkerRunning = true;
  try {
    await resetStaleIfoodDispatchJobs();

    for (let i = 0; i < 5; i++) {
      const job = await claimIfoodDispatchJob();
      if (!job) break;

      await processClaimedIfoodDispatchJob(job).catch(err => {
        console.error("iFood dispatch worker:", ifoodDispatchErrorText(err));
      });
    }
  } finally {
    ifoodDispatchWorkerRunning = false;
  }
}


async function fetchIfoodMerchantOperationalData(merchantId) {
  const id = String(merchantId || "").trim();
  if (!id) return null;

  const [detailsResult, statusResult] = await Promise.allSettled([
    ifoodApi(`${IFOOD_MERCHANT_BASE}/merchants/${encodeURIComponent(id)}`),
    ifoodApi(`${IFOOD_MERCHANT_BASE}/merchants/${encodeURIComponent(id)}/status`)
  ]);

  return {
    merchantId: id,
    allowed: ifoodMerchantAllowed(id),
    details:
      detailsResult.status === "fulfilled"
        ? detailsResult.value.body
        : null,
    status:
      statusResult.status === "fulfilled"
        ? statusResult.value.body
        : null,
    detailsError:
      detailsResult.status === "rejected"
        ? ifoodSafeError(detailsResult.reason)
        : null,
    statusError:
      statusResult.status === "rejected"
        ? ifoodSafeError(statusResult.reason)
        : null
  };
}

async function upsertConfiguredIfoodMerchant(merchantId, {
  name = null,
  corporateName = null,
  payload = null
} = {}) {
  const id = String(merchantId || "").trim();
  if (!id) return null;

  await pool.query(`
    INSERT INTO ifood_merchants(merchant_id,name,corporate_name,payload,last_seen_at)
    VALUES($1,$2,$3,$4,NOW())
    ON CONFLICT(merchant_id) DO UPDATE SET
      name=COALESCE(EXCLUDED.name,ifood_merchants.name),
      corporate_name=COALESCE(EXCLUDED.corporate_name,ifood_merchants.corporate_name),
      payload=COALESCE(EXCLUDED.payload,ifood_merchants.payload),
      last_seen_at=NOW()
  `, [
    id,
    name,
    corporateName,
    payload ? JSON.stringify(payload) : null
  ]);

  return (await pool.query(`
    SELECT merchant_id AS id,name,corporate_name AS "corporateName",last_seen_at
    FROM ifood_merchants
    WHERE merchant_id=$1
  `, [id])).rows[0] || {
    id,
    name: null,
    corporateName: null
  };
}

async function fetchAndStoreIfoodMerchants() {
  const { body } = await ifoodApi(`${IFOOD_MERCHANT_BASE}/merchants?page=1&size=100`);
  const merchants = Array.isArray(body) ? body : (body?.merchants || body?.content || []);

  for (const merchant of merchants) {
    if (!merchant?.id) continue;

    await upsertConfiguredIfoodMerchant(merchant.id, {
      name: merchant.name || null,
      corporateName: merchant.corporateName || null,
      payload: merchant
    });
  }

  return merchants
    .filter(x => x?.id)
    .map(x => ({
      id: String(x.id),
      name: x.name || "Loja iFood",
      corporateName: x.corporateName || null,
      source: "merchant_api"
    }));
}

async function resolveIfoodMerchantsForSync() {
  const configuredMerchantId = ifoodPrimaryMerchantId();

  // Produção por merchant_id: Order + Events não dependem do módulo Merchant.
  // Quando este ID está definido, o polling fica travado explicitamente nessa loja.
  if (configuredMerchantId) {
    const known = await upsertConfiguredIfoodMerchant(configuredMerchantId);

    return [{
      id: configuredMerchantId,
      name: known?.name || "Merchant configurado",
      corporateName: known?.corporateName || null,
      source: "environment"
    }];
  }

  // Compatibilidade com sandbox/contas que possuem acesso ao módulo Merchant.
  return fetchAndStoreIfoodMerchants();
}

function normalizeIfoodPreparationMinutes(body) {
  const raw =
    body?.preparationTime ??
    body?.preparation_time ??
    body?.minutes ??
    (typeof body === "number" ? body : null);

  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 240) {
    throw new Error("iFood retornou um tempo de preparo inválido.");
  }
  return Math.round(minutes);
}

async function syncIfoodPreparationTimes(merchantIds = []) {
  const unique = [...new Set(merchantIds.map(String).filter(Boolean))];

  if (!unique.length) {
    return { configured: ifoodPreparationTimeConfigured(), checked: 0, changed: 0, failed: 0 };
  }

  if (!ifoodPreparationTimeConfigured()) {
    return {
      configured: false,
      checked: 0,
      changed: 0,
      failed: 0,
      skipped: true,
      reason: "IFOOD_CUSTOMER_ID_MISSING"
    };
  }

  const customerId = ifoodCustomerId();
  let checked = 0;
  let changed = 0;
  let failed = 0;

  for (const merchantId of unique) {
    const previous = (await pool.query(`
      SELECT preparation_time_minutes
      FROM ifood_preparation_times
      WHERE merchant_id=$1
    `, [merchantId])).rows[0];

    try {
      const { body } = await ifoodApi(
        `${IFOOD_MERCHANT_BASE}/merchants/${encodeURIComponent(merchantId)}/myPreparationTime`,
        {
          headers: {
            "X-iFood-Customer-ID": customerId,
            "Content-Type": "application/json"
          }
        }
      );

      const minutes = normalizeIfoodPreparationMinutes(body);
      checked++;

      if (Number(previous?.preparation_time_minutes || 0) !== minutes) {
        changed++;
      }

      await pool.query(`
        INSERT INTO ifood_preparation_times(
          merchant_id,preparation_time_minutes,source,synced_at,last_error,last_error_at,updated_at
        )
        VALUES($1,$2,'IFOOD_MY_PREPARATION_TIME',NOW(),NULL,NULL,NOW())
        ON CONFLICT(merchant_id) DO UPDATE SET
          preparation_time_minutes=EXCLUDED.preparation_time_minutes,
          source='IFOOD_MY_PREPARATION_TIME',
          synced_at=NOW(),
          last_error=NULL,
          last_error_at=NULL,
          updated_at=NOW()
      `, [merchantId, minutes]);
    } catch (err) {
      failed++;
      await pool.query(`
        INSERT INTO ifood_preparation_times(
          merchant_id,preparation_time_minutes,source,synced_at,last_error,last_error_at,updated_at
        )
        VALUES($1,NULL,'IFOOD_MY_PREPARATION_TIME',NULL,$2,NOW(),NOW())
        ON CONFLICT(merchant_id) DO UPDATE SET
          last_error=$2,
          last_error_at=NOW(),
          updated_at=NOW()
      `, [merchantId, ifoodSafeError(err)]).catch(() => {});

      console.error(`iFood preparation time ${merchantId}:`, ifoodSafeError(err));
    }
  }

  return {
    configured: true,
    checked,
    changed,
    failed
  };
}

function queueIfoodPreparationTimeSync(merchantIds = [], reason = "scheduled") {
  if (!ifoodPreparationTimeConfigured()) {
    ifoodPreparationSyncLastResult = {
      configured: false,
      checked: 0,
      changed: 0,
      failed: 0,
      scheduled: false,
      skipped: true,
      reason: "IFOOD_CUSTOMER_ID_MISSING"
    };
    return ifoodPreparationSyncLastResult;
  }

  const now = Date.now();
  if (ifoodPreparationSyncRunning || now - ifoodPreparationSyncLastStartedAt < IFOOD_PREPARATION_SYNC_INTERVAL_MS) {
    return {
      ...ifoodPreparationSyncLastResult,
      scheduled: false,
      skipped: true,
      reason: ifoodPreparationSyncRunning ? "already_running" : "not_due"
    };
  }

  ifoodPreparationSyncRunning = true;
  ifoodPreparationSyncLastStartedAt = now;
  const uniqueMerchantIds = [...new Set(merchantIds.map(String).filter(Boolean))];

  setImmediate(async () => {
    try {
      const result = await syncIfoodPreparationTimes(uniqueMerchantIds);
      ifoodPreparationSyncLastResult = {
        ...result,
        scheduled: false,
        reason,
        completed_at: new Date().toISOString()
      };
      if (Number(result.changed || 0) > 0) {
        emitRealtime("ifood:changed", { scope: "admin", reason: "preparation_time" });
      }
    } catch (err) {
      ifoodPreparationSyncLastResult = {
        ...ifoodPreparationSyncLastResult,
        scheduled: false,
        failed: Number(ifoodPreparationSyncLastResult.failed || 0) + 1,
        reason,
        error: ifoodSafeError(err)
      };
      console.error("iFood preparation time background sync:", ifoodSafeError(err));
    } finally {
      ifoodPreparationSyncRunning = false;
    }
  });

  return {
    ...ifoodPreparationSyncLastResult,
    configured: true,
    scheduled: true,
    skipped: false,
    reason
  };
}

function normalizeIfoodEvents(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.events)) return body.events;
  return [];
}


const IFOOD_ORDER_STATUS_VALUES = new Set([
  "PLACED",
  "CONFIRMED",
  "PREPARATION_STARTED",
  "SEPARATION_STARTED",
  "SEPARATION_ENDED",
  "READY_TO_PICKUP",
  "DISPATCHED",
  "CONCLUDED",
  "CANCELLED",
  "DELIVERED"
]);

const IFOOD_ORDER_STATUS_SHORT_CODES = {
  PLC: "PLACED",
  CFM: "CONFIRMED",
  SPS: "SEPARATION_STARTED",
  SPE: "SEPARATION_ENDED",
  RTP: "READY_TO_PICKUP",
  DSP: "DISPATCHED",
  CON: "CONCLUDED",
  CAN: "CANCELLED"
};

function normalizeIfoodLifecycleStatus(value) {
  const s = String(value || "").trim().toUpperCase();
  if (!s) return null;
  if (IFOOD_ORDER_STATUS_VALUES.has(s)) return s;
  if (IFOOD_ORDER_STATUS_SHORT_CODES[s]) return IFOOD_ORDER_STATUS_SHORT_CODES[s];
  return null;
}

function ifoodLifecycleStatusFromEvent(event) {
  return (
    normalizeIfoodLifecycleStatus(event?.fullCode) ||
    normalizeIfoodLifecycleStatus(event?.code)
  );
}

async function upsertIfoodOrderFromDetails(order, fallback = {}) {
  if (!order?.id && !fallback.orderId) return false;

  const orderId = String(order?.id || fallback.orderId);
  const merchantId = order?.merchant?.id || fallback.merchantId || null;
  const lastEventCode = fallback.fullCode || fallback.code || null;
  const lastEventAt = fallback.createdAt || null;
  const lifecycleStatus =
    normalizeIfoodLifecycleStatus(order?.status) ||
    ifoodLifecycleStatusFromEvent(fallback);

  if (merchantId) {
    await upsertConfiguredIfoodMerchant(merchantId, {
      name: order?.merchant?.name || null,
      corporateName: order?.merchant?.corporateName || null,
      payload: order?.merchant || null
    }).catch(() => {});
  }

  await pool.query(`
    INSERT INTO ifood_orders(
      order_id,display_id,merchant_id,status,order_type,order_timing,category,sales_channel,
      delivered_by,is_test,order_created_at,preparation_start_at,last_event_code,last_event_at,payload,updated_at
    )
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
    ON CONFLICT(order_id) DO UPDATE SET
      display_id=COALESCE(EXCLUDED.display_id,ifood_orders.display_id),
      merchant_id=COALESCE(EXCLUDED.merchant_id,ifood_orders.merchant_id),
      status=COALESCE(EXCLUDED.status,ifood_orders.status),
      order_type=COALESCE(EXCLUDED.order_type,ifood_orders.order_type),
      order_timing=COALESCE(EXCLUDED.order_timing,ifood_orders.order_timing),
      category=COALESCE(EXCLUDED.category,ifood_orders.category),
      sales_channel=COALESCE(EXCLUDED.sales_channel,ifood_orders.sales_channel),
      delivered_by=COALESCE(EXCLUDED.delivered_by,ifood_orders.delivered_by),
      is_test=COALESCE(EXCLUDED.is_test,ifood_orders.is_test),
      order_created_at=COALESCE(EXCLUDED.order_created_at,ifood_orders.order_created_at),
      preparation_start_at=COALESCE(EXCLUDED.preparation_start_at,ifood_orders.preparation_start_at),
      last_event_code=COALESCE(EXCLUDED.last_event_code,ifood_orders.last_event_code),
      last_event_at=COALESCE(EXCLUDED.last_event_at,ifood_orders.last_event_at),
      payload=COALESCE(EXCLUDED.payload,ifood_orders.payload),
      updated_at=NOW()
  `, [
    orderId,
    order?.displayId || null,
    merchantId ? String(merchantId) : null,
    lifecycleStatus,
    order?.orderType || null,
    order?.orderTiming || null,
    order?.category || null,
    order?.salesChannel || null,
    order?.delivery?.deliveredBy || null,
    typeof order?.isTest === "boolean" ? order.isTest : null,
    order?.createdAt || null,
    order?.preparationStartDateTime || null,
    lastEventCode,
    lastEventAt,
    JSON.stringify(order || {})
  ]);

  return true;
}

async function storeIfoodEvent(event) {
  if (!event?.id) return { stored: false, duplicate: false };

  const result = await pool.query(`
    INSERT INTO ifood_events(
      event_id,order_id,merchant_id,code,full_code,event_created_at,payload
    )
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(event_id) DO NOTHING
    RETURNING event_id
  `, [
    String(event.id),
    event.orderId ? String(event.orderId) : null,
    event.merchantId ? String(event.merchantId) : null,
    event.code || null,
    event.fullCode || null,
    event.createdAt || null,
    JSON.stringify(event)
  ]);

  return {
    stored: result.rowCount === 1,
    duplicate: result.rowCount === 0
  };
}


function canonicalIfoodOrderStatus(value) {
  return normalizeIfoodLifecycleStatus(value) || "UNKNOWN";
}

function ifoodOrderIsTerminal(status) {
  return ["CANCELLED", "CONCLUDED", "DISPATCHED", "DELIVERED"]
    .includes(canonicalIfoodOrderStatus(status));
}

function ifoodOrderCanBeSelected(status) {
  return [
    "CONFIRMED",
    "READY_TO_PICKUP",
    "PREPARATION_STARTED",
    "SEPARATION_STARTED",
    "SEPARATION_ENDED"
  ].includes(canonicalIfoodOrderStatus(status));
}

function plainLocalOrderNumber(value) {
  return String(value || "").trim().replace(/^#/, "").toLowerCase();
}

async function refreshIfoodOrderClassificationForDeparture(row) {
  const orderType = String(row?.order_type || "").trim().toUpperCase();
  const deliveredBy = String(row?.delivered_by || "").trim().toUpperCase();
  const needsRefresh = orderType !== "DELIVERY" ||
    !["MERCHANT","IFOOD"].includes(deliveredBy);

  if (!needsRefresh || !row?.order_id || !ifoodConfigured()) return row;

  try {
    const details = await fetchIfoodOrderDetails(row.order_id);
    await upsertIfoodOrderFromDetails(details, {
      orderId: row.order_id,
      merchantId: row.merchant_id || null
    });

    const refreshed = (await pool.query(`
      SELECT
        o.order_id,o.display_id,o.merchant_id,o.status,o.order_type,o.category,
        o.sales_channel,o.delivered_by,o.is_test,o.order_created_at,
        o.last_event_code,o.last_event_at,
        l.dispatch_id AS linked_dispatch_id,
        d.status AS linked_dispatch_status,
        u.name AS linked_courier_name
      FROM ifood_orders o
      LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
      LEFT JOIN dispatches d ON d.id=l.dispatch_id
      LEFT JOIN users u ON u.id=d.courier_id
      WHERE o.order_id=$1
      LIMIT 1
    `, [String(row.order_id)])).rows[0];

    return refreshed || row;
  } catch (err) {
    console.error(`iFood classification refresh failed [${row.order_id}]:`, ifoodSafeError(err));
    return row;
  }
}

function orderDateSP(value = new Date()) {
  if (value == null || value === '') return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

async function inspectIfoodOrdersForDeparture(orders, { recovery = false, allowCompleted = false, orderId = null, referenceAt = new Date() } = {}) {
  const requested = [...new Set(
    orders.map(plainLocalOrderNumber).filter(Boolean)
  )];

  if (!requested.length) return { accepted: [], blocked: [], matched: [] };

  const rows = (await pool.query(`
    SELECT
      o.order_id,o.display_id,o.merchant_id,o.status,o.order_type,o.category,
      o.sales_channel,o.delivered_by,o.is_test,o.order_created_at,
      o.last_event_code,o.last_event_at,
      l.dispatch_id AS linked_dispatch_id,
      d.status AS linked_dispatch_status,
      u.name AS linked_courier_name
    FROM ifood_orders o
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE LOWER(COALESCE(o.display_id,'')) = ANY($1::text[])
      AND ($2::text IS NULL OR o.order_id=$2)
    ORDER BY COALESCE(o.last_event_at,o.updated_at) DESC
  `, [requested, orderId])).rows;

  const grouped = new Map();
  for (const row of rows) {
    const key = plainLocalOrderNumber(row.display_id);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }

  const accepted = [];
  const blocked = [];
  const matched = [];

  for (const localOrder of orders) {
    const key = plainLocalOrderNumber(localOrder);
    const candidates = grouped.get(key) || [];

    // Não encontrado no iFood = pedido manual. Mantém compatibilidade com outros canais.
    if (!candidates.length) continue;

    const configuredMerchantId = String(process.env.IFOOD_MERCHANT_ID || "")
      .trim()
      .toLowerCase();

    let scopedCandidates = candidates;
    if (configuredMerchantId) {
      scopedCandidates = candidates.filter(x =>
        String(x.merchant_id || "").trim().toLowerCase() === configuredMerchantId
      );

      if (!scopedCandidates.length) {
        blocked.push({
          order_number: localOrder,
          code: "IFOOD_MERCHANT_MISMATCH",
          message: "Esse número foi encontrado no iFood, mas pertence a outra loja. Atualize e tente novamente."
        });
        continue;
      }
    }

    // Creation day is stable: late lifecycle events must never revive an old number.
    const day = orderDateSP(referenceAt);
    const selectionPool = scopedCandidates.filter(x =>
      x.order_created_at && orderDateSP(x.order_created_at) === day
    );
    if (!selectionPool.length) {
      blocked.push({
        order_number: localOrder,
        code: "IFOOD_ORDER_DAY_NOT_FOUND",
        message: "Nenhum pedido iFood com esse número foi encontrado para a data da saída. Atualize e confira a data e o número."
      });
      continue;
    }

    const recoverable = allowCompleted ? ["DISPATCHED","CONCLUDED","DELIVERED"] : ["DISPATCHED"];
    const current = selectionPool.filter(x =>
      (recovery ? recoverable.includes(canonicalIfoodOrderStatus(x.status || x.last_event_code)) : !ifoodOrderIsTerminal(x.status || x.last_event_code))
    );

    if (current.length > 1 || (!current.length && selectionPool.length > 1)) {
      blocked.push({
        order_number: localOrder,
        code: "IFOOD_ORDER_AMBIGUOUS",
        message: "Há mais de um pedido iFood com esse número nesta loja e data. Procure o administrador."
      });
      continue;
    }

    let row = current[0] || selectionPool[0];
    // Always consult iFood details before selecting; lifecycle comes from polling when absent.
    const details = await fetchIfoodOrderDetails(row.order_id);
    if (String(details?.id || '') !== String(row.order_id) ||
        String(details?.merchant?.id || '').toLowerCase() !== String(row.merchant_id || '').toLowerCase()) {
      throw Object.assign(new Error("Não foi possível confirmar o pedido e a loja no iFood."), { status: 409 });
    }
    await upsertIfoodOrderFromDetails(details, { orderId: row.order_id, merchantId: row.merchant_id });
    row = { ...row, ...(await pool.query('SELECT * FROM ifood_orders WHERE order_id=$1', [row.order_id])).rows[0],
      order_type: details.orderType, delivered_by: details.delivery?.deliveredBy };
    if (orderDateSP(row.order_created_at) !== day) {
      throw Object.assign(new Error("A data do pedido mudou no iFood. Atualize e valide novamente."), { status: 409 });
    }
    const status = canonicalIfoodOrderStatus(row.status);

    matched.push({
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      delivered_by: row.delivered_by,
      status,
      is_test: row.is_test
    });

    const orderType = String(row.order_type || "").trim().toUpperCase();
    if (orderType === "TAKEOUT") {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_TAKEOUT",
        message: "Esse pedido é retirada e não pode ser despachado por motoboy."
      });
      continue;
    }

    if (orderType !== "DELIVERY") {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_ORDER_TYPE_UNKNOWN",
        message: "Não foi possível identificar o tipo deste pedido no iFood. Atualize e tente novamente."
      });
      continue;
    }

    if (String(row.delivered_by || "").toUpperCase() === "IFOOD") {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_PARTNER_DELIVERY",
        message: "Esse pedido usa entrega parceira iFood e não pode sair com motoboy da loja."
      });
      continue;
    }

    if (String(row.delivered_by || "").toUpperCase() !== "MERCHANT") {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_DELIVERY_MODE_UNKNOWN",
        message: "O tipo de entrega desse pedido iFood ainda não está identificado."
      });
      continue;
    }

    if (recovery ? !recoverable.includes(status) : ifoodOrderIsTerminal(status)) {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_ORDER_CLOSED",
        message: `Esse pedido iFood já está ${status.toLowerCase()}.`
      });
      continue;
    }

    if (!recovery && !ifoodOrderCanBeSelected(status)) {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_ORDER_NOT_READY",
        message: status === "PLACED"
          ? "Esse pedido iFood ainda não foi confirmado."
          : "Esse pedido iFood ainda não está disponível para despacho."
      });
      continue;
    }

    if (row.linked_dispatch_id) {
      blocked.push({
        order_number: localOrder,
        order_id: row.order_id,
        code: "IFOOD_ORDER_ALREADY_LINKED",
        message: row.linked_courier_name
          ? `Esse pedido iFood já foi vinculado a uma saída de ${row.linked_courier_name}.`
          : "Esse pedido iFood já foi vinculado a uma saída."
      });
      continue;
    }

    accepted.push({
      order_date: orderDateSP(row.order_created_at),
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      status,
      delivered_by: row.delivered_by
    });
  }

  return { accepted, blocked, matched };
}

async function getAvailableIfoodOrders(search = "", limit = 30) {
  const q = String(search || "").trim().replace(/^#/, "").slice(0, 50);
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 30, 1), 100);

  const rows = (await pool.query(`
    SELECT
      o.order_id,o.display_id,o.merchant_id,o.status,o.order_type,o.category,
      o.sales_channel,o.delivered_by,o.is_test,o.order_created_at,
      o.last_event_code,o.last_event_at,o.updated_at
    FROM ifood_orders o
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN active_order_locks a
      ON LOWER(a.order_number)=LOWER('#' || COALESCE(o.display_id,''))
      AND a.order_date=(o.order_created_at AT TIME ZONE 'America/Sao_Paulo')::date
    WHERE UPPER(COALESCE(o.order_type,''))='DELIVERY'
      AND UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
      AND l.ifood_order_id IS NULL
      AND a.order_number IS NULL
      AND (o.order_created_at AT TIME ZONE 'America/Sao_Paulo')::date =
          (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      AND ($3='' OR LOWER(o.merchant_id)=$3)
      AND (
        UPPER(COALESCE(o.status,''))='CONFIRMED'
        OR UPPER(COALESCE(o.status,''))='READY_TO_PICKUP'
        OR UPPER(COALESCE(o.status,''))='PREPARATION_STARTED'
        OR UPPER(COALESCE(o.status,'')) IN ('SEPARATION_STARTED','SEPARATION_ENDED')
      )
      AND ($1='' OR COALESCE(o.display_id,'') ILIKE '%' || $1 || '%')
    ORDER BY
      CASE
        WHEN UPPER(COALESCE(o.status,''))='READY_TO_PICKUP' THEN 0
        ELSE 1
      END,
      COALESCE(o.order_created_at,o.last_event_at,o.updated_at) ASC
    LIMIT $2
  `, [q, safeLimit, String(process.env.IFOOD_MERCHANT_ID || "").trim().toLowerCase()])).rows;

  return rows.map(row => ({
    orderId: row.order_id,
    displayId: row.display_id,
    status: canonicalIfoodOrderStatus(row.status),
    deliveredBy: row.delivered_by,
    isTest: row.is_test,
    orderCreatedAt: row.order_created_at,
    lastEventAt: row.last_event_at,
    salesChannel: row.sales_channel || "IFOOD"
  }));
}

async function ifoodOrderAlreadyStored(orderId) {
  if (!orderId) return false;
  const q = await pool.query("SELECT 1 FROM ifood_orders WHERE order_id=$1", [String(orderId)]);
  return q.rowCount > 0;
}

async function fetchIfoodOrderDetails(orderId) {
  const { body } = await ifoodApi(`${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}`);
  return body;
}

function parseJsonPayload(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch (_) {
    return null;
  }
}

function firstText(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function deliveryAddressText(...values) {
  for (const value of values) {
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) continue;
    const text = String(value).trim().replace(/\s+/g, " ");
    if (text) return text;
  }
  return "";
}

function ifoodDeliveryAddress(order) {
  const delivery = order.delivery || {};
  return [delivery.deliveryAddress, delivery.address, order.deliveryAddress,
    order.delivery_address, order.address, order.customer?.address].find(value =>
      value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) || {};
}

function deliveryAddressFields(address) {
  const text = deliveryAddressText;
  const postal = text(address.postalCode, address.postal_code, address.zipCode, address.zip_code, address.zipcode, address.cep);
  const digits = postal.replace(/\D/g, "");
  const postalCode = digits.length === 8 && digits !== "00000000"
    ? digits.slice(0,5) + "-" + digits.slice(5) : "";
  const country = text(address.country, address.countryCode);
  return {
    street: text(address.streetName, address.street_name, address.street, address.route, address.address, address.logradouro),
    number: text(address.streetNumber, address.street_number, address.number, address.numero),
    complement: text(address.complement, address.complemento),
    neighborhood: text(address.neighborhood, address.district, address.bairro),
    city: text(address.city, address.locality, address.cidade),
    state: text(address.state, address.stateCode, address.region, address.uf),
    postalCode,
    country: /^(br|bra|brazil|brasil)$/i.test(country) ? "Brasil" : country
  };
}

function deliveryCoordinateNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(",", ".");
  return /^[+-]?\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
}

function deliveryCoordinatePair(coordinates) {
  if (!coordinates || typeof coordinates !== "object" || Array.isArray(coordinates)) return null;
  const point = coordinates.type === "Point" && Array.isArray(coordinates.coordinates)
    ? coordinates.coordinates : null;
  const latitude = deliveryCoordinateNumber(point ? point[1] :
    (coordinates.latitude ?? coordinates.lat));
  const longitude = deliveryCoordinateNumber(point ? point[0] :
    (coordinates.longitude ?? coordinates.lng ?? coordinates.lon ?? coordinates.long));
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) return null;
  return { latitude, longitude };
}

function buildDeliveryDestination(order) {
  const address = ifoodDeliveryAddress(order);
  const delivery = order.delivery || {};
  const fields = deliveryAddressFields(address);
  // Read an entire pair from the same object; never combine unrelated pins.
  const coordinates = [address.coordinates, address.coordinate, address.geolocation,
    address.location, address, delivery.coordinates, delivery.coordinate,
    delivery.geolocation, delivery.location].map(deliveryCoordinatePair).find(Boolean);
  const formatted = deliveryAddressText(address.formattedAddress, address.formatted,
    address.fullAddress, address.description, delivery.formattedAddress, delivery.deliveryAddressText,
    typeof delivery.deliveryAddress === "string" ? delivery.deliveryAddress : "",
    typeof delivery.address === "string" ? delivery.address : "",
    typeof order.deliveryAddress === "string" ? order.deliveryAddress : "",
    typeof order.delivery_address === "string" ? order.delivery_address : "",
    typeof order.address === "string" ? order.address : "");
  const streetLine = fields.street && (fields.number || !formatted)
    ? [fields.street, fields.number].filter(Boolean).join(", ") : formatted;
  const locality = [fields.neighborhood, fields.city, fields.state].filter(Boolean).join(" - ");
  // Only a street/formatted address is searchable; a city/CEP alone is not a destination.
  const country = fields.country || (fields.city && fields.state ? "Brasil" : "");
  const addressText = streetLine
    ? [streetLine, locality, fields.postalCode, country].filter(Boolean).join(", ") : "";
  const complete = Boolean(fields.street && fields.number && fields.city);
  // An unverified platform pin can be on a different house. Honor the numbered address.
  if (addressText && (complete || !coordinates)) return {
    latitude: coordinates?.latitude ?? null,
    longitude: coordinates?.longitude ?? null,
    address: addressText,
    address_complete: complete,
    source: "address"
  };
  if (coordinates) return {
    ...coordinates,
    address: addressText || null,
    address_complete: complete,
    source: "coordinates"
  };
  return null;
}

function buildOrderCustomerName(payload) {
  const order = parseJsonPayload(payload);
  if (!order) return "";
  const customer = order.customer && typeof order.customer === "object" ? order.customer : {};
  for (const value of [customer.name, customer.fullName, customer.full_name,
    order.customerName, order.customer_name]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const first = typeof customer.firstName === "string" ? customer.firstName.trim() : "";
  const last = typeof customer.lastName === "string" ? customer.lastName.trim() : "";
  return [first,last].filter(Boolean).join(" ");
}

// Endereço completo para o card do motoboy: rua, número, complemento, bairro,
// cidade, UF e CEP, iguais para iFood e Anota AI.
function buildDeliveryCardAddress(payload) {
  const order = parseJsonPayload(payload);
  if (!order) return null;
  const { street, number, complement, neighborhood, city, state, postalCode } = deliveryAddressFields(ifoodDeliveryAddress(order));
  if (!street && !number && !neighborhood) return null;
  return { street, number, complement, neighborhood, city, state, postal_code: postalCode };
}

function buildIfoodDeliveryAddressParts(payload) {
  return buildDeliveryCardAddress(payload);
}

function buildAnotaAiDeliveryCardAddress(payload) {
  return buildDeliveryCardAddress(payload);
}

function buildAnotaAiDeliveryDestination(payload) {
  const order = parseJsonPayload(payload);
  return order ? buildDeliveryDestination(order) : null;
}
function buildIfoodDeliveryDetails(payload) {
  const order = parseJsonPayload(payload);
  if (!order) return null;
  const address = ifoodDeliveryAddress(order);
  // Only delivery instructions: item observations belong to the kitchen.
  const text = value => typeof value === "string" ? value.trim() : "";
  const details = {
    complement: text(address.complement) || null,
    reference: text(address.reference) || null,
    observations: text(order.delivery?.observations) || null
  };
  return Object.values(details).some(Boolean) ? details : null;
}

function normalizePaymentMethodLabel(method, brand = "") {
  const key = String(method || "").trim().toUpperCase();
  const brandText = String(brand || "").trim().toUpperCase();
  const labels = {
    CASH: "Dinheiro",
    CREDIT: "Crédito",
    DEBIT: "Débito",
    PIX: "Pix",
    MEAL_VOUCHER: "Vale-refeição",
    FOOD_VOUCHER: "Vale-refeição",
    DIGITAL_WALLET: "Carteira digital"
  };
  const base = labels[key] || key.replaceAll("_"," ") || "Pagamento";
  return brandText && !["PIX","CASH"].includes(key)
    ? `${base} · ${brandText.replaceAll("_"," ")}`
    : base;
}

function buildIfoodPaymentInfo(payload) {
  const order = parseJsonPayload(payload);
  if (!order) return null;
  const payments = order.payments && typeof order.payments === "object" ? order.payments : {};
  const methods = Array.isArray(payments.methods) ? payments.methods : [];
  const pending = Number(payments.pending);
  const pendingAmount = Number.isFinite(pending)
    ? Math.max(0,pending)
    : methods.filter(m => m?.prepaid === false || String(m?.type||"").toUpperCase()==="OFFLINE")
        .reduce((sum,m) => sum + (Number(m?.value)||0),0);
  if (!(pendingAmount > 0)) return { collect_on_delivery:false, amount:0, method:null };

  const offline = methods.find(m =>
    m?.prepaid === false ||
    String(m?.type||"").toUpperCase()==="OFFLINE"
  ) || methods[0] || {};
  return {
    collect_on_delivery:true,
    amount:pendingAmount,
    method:normalizePaymentMethodLabel(
      offline.method,
      offline.card?.brand || offline.wallet?.name || ""
    )
  };
}

function findNestedPaymentValue(value, keys, depth = 0, seen = new Set()) {
  if (depth > 7 || !value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  if (!Array.isArray(value)) {
    for (const key of keys) {
      const candidate=value[key];
      if (candidate !== undefined && candidate !== null && String(candidate).trim()!=="") return candidate;
    }
  }
  for (const child of (Array.isArray(value)?value:Object.values(value))) {
    if (child && typeof child === "object") {
      const found=findNestedPaymentValue(child,keys,depth+1,seen);
      if (found !== null && found !== undefined) return found;
    }
  }
  return null;
}

function buildAnotaAiPaymentInfo(payload) {
  const order = parseJsonPayload(payload);
  if (!order) return null;

  const explicitPending=findNestedPaymentValue(order,[
    "pending","pendingValue","pending_value","amountToCollect","amount_to_collect",
    "valueToCollect","value_to_collect","remainingValue","remaining_value"
  ]);
  const explicitPaid=findNestedPaymentValue(order,[
    "paid","isPaid","is_paid","paymentPaid","payment_paid","prepaid"
  ]);
  const method=findNestedPaymentValue(order,[
    "paymentMethod","payment_method","paymentType","payment_type","method","payment"
  ]);
  const total=findNestedPaymentValue(order,[
    "total","totalValue","total_value","orderAmount","order_amount","value"
  ]);

  let amount=Number(explicitPending);
  if (!Number.isFinite(amount) || amount < 0) amount=0;

  const paidText=String(explicitPaid ?? "").trim().toLowerCase();
  const explicitlyPaid=explicitPaid===true || ["true","1","yes","sim","paid","pago"].includes(paidText);
  const methodText=String(method || "").trim();
  const offlineHint=/dinheiro|cash|pix|credito|crédito|debito|débito|voucher|vale|cart[aã]o/i.test(methodText);

  if (!(amount > 0) && !explicitlyPaid && offlineHint) {
    const totalNumber=Number(total);
    if (Number.isFinite(totalNumber) && totalNumber > 0) amount=totalNumber;
  }

  return {
    collect_on_delivery:amount > 0,
    amount:amount > 0 ? amount : 0,
    method:methodText ? normalizePaymentMethodLabel(methodText) : null
  };
}

function buildIfoodDeliveryDestination(payload) {
  const order = parseJsonPayload(payload);
  return order ? buildDeliveryDestination(order) : null;
}

function normalizeDeliveryCode(value) {
  return String(value || "").trim().replace(/\s+/g, "");
}

function deliveryConfirmationLabel(status, orderStatus) {
  const orderLifecycle = canonicalIfoodOrderStatus(orderStatus);
  if (["CONCLUDED","DELIVERED"].includes(orderLifecycle)) return "CONCLUDED";

  const value = String(status || "").trim().toUpperCase();
  if (["VERIFIED","PROCESSING","RECONCILING","FAILED","PENDING","CONCLUDED"].includes(value)) return value;
  return "PENDING";
}

function courierDeliveryUiState(row) {
  const orderStatus = canonicalIfoodOrderStatus(row.order_status);
  const confirmationStatus = deliveryConfirmationLabel(row.confirmation_status, row.order_status);
  const rejected = row.confirmation_last_error === "IFOOD_VERIFY_REJECTED";
  const dispatchStatus = String(row.ifood_dispatch_status || "").trim().toUpperCase();

  if (["CONCLUDED","DELIVERED"].includes(orderStatus) || confirmationStatus === "CONCLUDED") {
    return {
      state: "CONCLUDED",
      label: "Entrega concluída",
      can_confirm: false,
      message: "Entrega concluída no iFood."
    };
  }

  if (orderStatus === "CANCELLED") {
    return {
      state: "CANCELLED",
      label: "Cancelado",
      can_confirm: false,
      message: "Pedido cancelado no iFood."
    };
  }

  if (confirmationStatus === "VERIFIED") {
    return {
      state: "VERIFIED",
      label: "Código validado",
      can_confirm: false,
      message: "Código aceito pelo iFood. Aguardando o evento final de conclusão."
    };
  }

  if (["PROCESSING","RECONCILING"].includes(confirmationStatus)) {
    return {
      state: confirmationStatus,
      label: "Aguardando confirmação do iFood",
      can_confirm: false,
      message: "O status será atualizado quando o iFood responder."
    };
  }

  if (dispatchStatus === "FAILED") {
    return {
      state: "DISPATCH_FAILED",
      label: "Despacho com erro",
      can_confirm: false,
      message: "O despacho desse pedido ainda está com erro no iFood."
    };
  }

  if (
    ["API_ACCEPTED","DISPATCHED"].includes(dispatchStatus) ||
    orderStatus === "DISPATCHED"
  ) {
    return {
      state: confirmationStatus === "FAILED" ? "FAILED" : "WAITING_CODE",
      label: rejected ? "Solicitação recusada pelo iFood" : confirmationStatus === "FAILED" ? "Código não validado" : "Aguardando código",
      can_confirm: true,
      message: rejected ? "Confira o código e tente novamente. Se continuar, avise o caixa." : confirmationStatus === "FAILED"
        ? "Confira o código com o cliente e tente novamente."
        : "Ao chegar ao cliente, peça o código/localizador para confirmar a entrega."
    };
  }

  return {
    state: "WAITING_DISPATCH",
    label: "Aguardando iFood",
    can_confirm: false,
    message: "Aguarde o iFood receber o despacho antes de confirmar a entrega."
  };
}

async function getCourierIfoodDeliveries(courierId) {
  const rows = (await pool.query(`
    SELECT
      o.order_id,o.display_id,o.status AS order_status,o.order_type,o.delivered_by,
      o.merchant_id,o.last_event_code,o.last_event_at,
      CASE WHEN jsonb_typeof(o.payload)='object' THEN jsonb_build_object(
        'customer',o.payload->'customer',
        'customerName',o.payload->'customerName','customer_name',o.payload->'customer_name',
        'delivery',o.payload->'delivery','payments',o.payload->'payments',
        'deliveryAddress',o.payload->'deliveryAddress',
        'delivery_address',o.payload->'delivery_address','address',o.payload->'address'
      ) ELSE o.payload END AS payload,
      l.dispatch_id,l.local_order_number,l.ifood_dispatch_status,
      d.departed_at,d.status AS dispatch_status,
      c.status AS confirmation_status,c.attempts AS confirmation_attempts,
      c.last_error AS confirmation_last_error,c.verified_at,c.concluded_at,c.updated_at AS confirmation_updated_at
    FROM ifood_dispatch_links l
    JOIN ifood_orders o ON o.order_id=l.ifood_order_id
    JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN ifood_delivery_confirmations c ON c.ifood_order_id=o.order_id
    WHERE d.courier_id=$1
      AND d.departed_at >= NOW()-INTERVAL '48 hours'
      AND UPPER(COALESCE(o.order_type,''))='DELIVERY'
      AND UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
    ORDER BY
      CASE WHEN d.status='ON_ROAD' THEN 0 ELSE 1 END,
      d.departed_at DESC,
      o.display_id
  `, [courierId])).rows;

  const current = [];
  const pending = [];
  const completed = [];

  for (const row of rows) {
    const ui = courierDeliveryUiState(row);
    const item = {
      order_id: row.order_id,
      display_id: row.display_id || String(row.local_order_number || "").replace(/^#/, ""),
      local_order_number: row.local_order_number,
      order_status: canonicalIfoodOrderStatus(row.order_status),
      dispatch_status: row.dispatch_status,
      ifood_dispatch_status: row.ifood_dispatch_status,
      departed_at: row.departed_at,
      confirmation_status: deliveryConfirmationLabel(row.confirmation_status, row.order_status),
      verified_at: row.verified_at,
      concluded_at: row.concluded_at,
      last_error: row.confirmation_last_error,
      customer_name: buildOrderCustomerName(row.payload),
      address_parts: buildIfoodDeliveryAddressParts(row.payload),
      navigation: buildIfoodDeliveryDestination(row.payload),
      delivery_details: buildIfoodDeliveryDetails(row.payload),
      payment: buildIfoodPaymentInfo(row.payload),
      ...ui
    };

    if (row.dispatch_status === "ON_ROAD") {
      current.push(item);
      continue;
    }

    if (
      !["CONCLUDED","CANCELLED"].includes(item.state) &&
      item.confirmation_status !== "VERIFIED"
    ) {
      pending.push(item);
    } else {
      completed.push(item);
    }
  }

  return { current, pending, completed };
}

async function getCourierAnotaAiDeliveries(courierId) {
  const rows = (await pool.query(`
    SELECT
      a.order_id,a.display_id,a.status AS order_status,a.status_code,a.customer_name,a.payload,
      l.dispatch_id,l.local_order_number,
      d.departed_at,d.status AS dispatch_status,
      c.confirmed_at
    FROM anotaai_dispatch_links l
    JOIN anotaai_orders a ON a.order_id=l.anotaai_order_id
    JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN anotaai_delivery_confirmations c
      ON c.anotaai_order_id=a.order_id AND c.dispatch_id=d.id
    WHERE d.courier_id=$1
      AND d.departed_at >= NOW()-INTERVAL '48 hours'
    ORDER BY
      CASE WHEN d.status='ON_ROAD' THEN 0 ELSE 1 END,
      d.departed_at DESC,
      a.display_id
  `, [courierId])).rows;

  const current = [];
  const pending = [];
  const completed = [];

  for (const row of rows) {
    const remoteStatus = String(row.order_status || "UNKNOWN").toUpperCase();
    const cancelled = ["CANCELLED","DENIED","CANCELLATION_REQUESTED"].includes(remoteStatus);
    const remoteFinished = remoteStatus === "FINISHED";
    const confirmed = Boolean(row.confirmed_at) || remoteFinished;
    const item = {
      platform: "anotaai",
      address_parts: buildAnotaAiDeliveryCardAddress(row.payload),
      navigation: buildAnotaAiDeliveryDestination(row.payload),
      order_id: row.order_id,
      display_id: row.display_id || String(row.local_order_number || "").replace(/^#/, ""),
      local_order_number: row.local_order_number,
      order_status: remoteStatus,
      dispatch_status: row.dispatch_status,
      departed_at: row.departed_at,
      customer_name: firstText(row.customer_name,buildOrderCustomerName(row.payload)),
      confirmation_status: confirmed ? "CONCLUDED" : "PENDING",
      concluded_at: row.confirmed_at,
      state: confirmed ? "CONCLUDED" : (cancelled ? "CANCELLED" : "WAITING_CONFIRMATION"),
      label: confirmed ? "Entrega confirmada" : (cancelled ? "Cancelado" : "Em rota"),
      can_confirm: !confirmed && !cancelled,
      message: confirmed
        ? (row.confirmed_at ? "Entrega confirmada no DespacheFull." : "Entrega já finalizada no Anota AI.")
        : (cancelled
          ? "Pedido cancelado no Anota AI."
          : "Ao entregar ao cliente, toque em Confirmar entrega. Não é necessário código."),
      delivery_details: buildAnotaAiDeliveryCardAddress(row.payload)?.complement ?
        { complement: buildAnotaAiDeliveryCardAddress(row.payload).complement } : null,
      payment: buildAnotaAiPaymentInfo(row.payload)
    };

    if (confirmed) completed.push(item);
    else if (row.dispatch_status === "ON_ROAD") current.push(item);
    else pending.push(item);
  }

  return { current, pending, completed };
}

async function acknowledgeIfoodEvents(eventIds) {
  const unique = [...new Set(eventIds.filter(Boolean).map(String))];
  if (!unique.length) return 0;

  const payload = unique.map(id => ({ id }));
  await ifoodApi(`${IFOOD_EVENTS_BASE}/events/acknowledgment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  await pool.query(`
    UPDATE ifood_events
    SET acknowledged_at=COALESCE(acknowledged_at,NOW())
    WHERE event_id=ANY($1::text[])
  `, [unique]);

  return unique.length;
}

async function setIfoodSyncSuccess(eventCount, pollingStartedAt) {
  const count = Math.max(0, Number.parseInt(eventCount, 10) || 0);

  await pool.query(`
    UPDATE ifood_sync_state SET
      last_poll_at=NOW(),
      last_success_at=NOW(),
      last_successful_poll_started_at=$2,
      last_error=NULL,
      last_error_at=NULL,
      last_event_count=$1::integer,
      total_events_received=total_events_received + ($1::integer)::bigint
    WHERE singleton=1
  `, [count,pollingStartedAt]);
}

async function setIfoodSyncError(err) {
  await pool.query(`
    UPDATE ifood_sync_state SET
      last_poll_at=NOW(),
      last_error=$1,
      last_error_at=NOW()
    WHERE singleton=1
  `, [ifoodSafeError(err)]).catch(() => {});
}

async function syncIfoodOnce({ reason = "manual" } = {}) {
  if (STAGING_SAFE_MODE) {
    return { ok: true, skipped: true, reason: "STAGING_SAFE_MODE", events: 0, ordersUpdated: 0, acknowledged: 0 };
  }
  if (ifoodSyncRunning) {
    return {
      ok: true,
      skipped: true,
      reason: "already_running",
      events: 0,
      ordersUpdated: 0,
      acknowledged: 0
    };
  }

  ifoodSyncRunning = true;

  try {
    const merchants = await resolveIfoodMerchantsForSync();
    const merchantIds = merchants
      .map(x => String(x.id || "").trim())
      .filter(Boolean);

    if (!merchantIds.length) {
      throw new Error(
        "Nenhuma loja iFood definida. Configure IFOOD_MERCHANT_ID em produção ou habilite acesso ao módulo Merchant."
      );
    }

    const url = new URL(`${IFOOD_EVENTS_BASE}/events:polling`);
    url.searchParams.set("categories", "FOOD");
    // PDV/Food: NÃO usar excludeHeartbeat. O heartbeat do polling é usado pelo iFood
    // para validar a presença/conectividade do aplicativo na homologação e operação.
    // excludeHeartbeat=true é reservado a integrações da categoria Logística.

    const pollingStartedAt = new Date().toISOString();
    const { response, body } = await ifoodApi(url.toString(), {
      headers: {
        "x-polling-merchants": merchantIds.join(",")
      }
    });

    const events = response.status === 204 ? [] : normalizeIfoodEvents(body);
    events.sort((a, b) => Date.parse(a?.createdAt || 0) - Date.parse(b?.createdAt || 0));

    const ackIds = [];
    let ordersUpdated = 0;
    let newEvents = 0;
    const detailsFetched = new Set();
    const changedOrderIds = new Set();

    for (const event of events) {
      if (!event?.id) continue;

      const stored = await storeIfoodEvent(event);
      if (stored.stored) newEvents++;

      let safeToAck = true;

      if (event.orderId) {
        const orderId = String(event.orderId);
        changedOrderIds.add(orderId);
        const already = await ifoodOrderAlreadyStored(orderId);

        // Os detalhes completos só são necessários quando o pedido ainda não existe
        // localmente. Eventos de status de pedidos conhecidos são aplicados direto,
        // evitando uma chamada extra ao iFood em cada mudança de etapa.
        if (!already && !detailsFetched.has(orderId)) {
          try {
            const order = await fetchIfoodOrderDetails(orderId);
            await upsertIfoodOrderFromDetails(order, event);
            detailsFetched.add(orderId);
            ordersUpdated++;
          } catch (err) {
            // Mantém o evento sem ACK para tentar novamente em polling futuro.
            safeToAck = false;
            console.error(`iFood order details ${orderId}:`, ifoodSafeError(err));
          }
        } else if (already) {
          // O último evento é sempre registrado, mas somente eventos ORDER_STATUS
          // podem alterar o status principal do pedido.
          const lifecycleStatus = ifoodLifecycleStatusFromEvent(event);
          const eventCode = event.fullCode || event.code || null;

          await pool.query(`
            UPDATE ifood_orders SET
              status=CASE
                WHEN status IN ('CONCLUDED','DELIVERED','CANCELLED')
                  AND $2 NOT IN ('CONCLUDED','DELIVERED','CANCELLED') THEN status
                ELSE COALESCE($2,status)
              END,
              last_event_code=COALESCE($3,last_event_code),
              last_event_at=COALESCE($4,last_event_at),
              updated_at=NOW()
            WHERE order_id=$1
          `, [
            orderId,
            lifecycleStatus,
            eventCode,
            event.createdAt || null
          ]);
        }
      }

      if (event.orderId && isIfoodDeliveryCodeVerifiedEvent(event) && (!event.merchantId || ifoodMerchantAllowed(event.merchantId))) {
        const evidence = await recordIfoodDeliveryCodeVerifiedEvent(pool,String(event.orderId),event.createdAt);
        if (evidence.rowCount) {
          emitRealtime("delivery:changed", {
            courier_id:evidence.rows[0].courier_id,order_id:String(event.orderId),confirmation_verified:true
          });
          scheduleIfoodDeliveryEffects();
        }
      }

      const dispatchLifecycle = ifoodLifecycleStatusFromEvent(event);

      if (event.orderId && dispatchLifecycle === "DISPATCHED") {
        await pool.query(`
          UPDATE ifood_dispatch_links
          SET ifood_dispatch_status='DISPATCHED'
          WHERE ifood_order_id=$1
        `, [String(event.orderId)]);

        await pool.query(`
          UPDATE ifood_dispatch_jobs
          SET status='SENT',
              accepted_at=COALESCE(accepted_at,NOW()),
              locked_at=NULL,
              last_error=NULL,
              updated_at=NOW()
          WHERE ifood_order_id=$1
        `, [String(event.orderId)]);
      }

      if (event.orderId && ["CONCLUDED","DELIVERED"].includes(dispatchLifecycle)) {
        await pool.query(`
          UPDATE ifood_dispatch_links
          SET ifood_dispatch_status='CONCLUDED'
          WHERE ifood_order_id=$1
        `, [String(event.orderId)]);

        await pool.query(`
          UPDATE ifood_delivery_confirmations
          SET status='CONCLUDED',
              concluded_at=COALESCE(concluded_at,NOW()),
              processing_started_at=NULL,
              last_error=NULL,
              updated_at=NOW()
          WHERE ifood_order_id=$1
        `, [String(event.orderId)]);

        const linkedDispatch = (await pool.query(
          "SELECT dispatch_id FROM ifood_dispatch_links WHERE ifood_order_id=$1",
          [String(event.orderId)]
        )).rows[0];
        if (linkedDispatch?.dispatch_id) {
          await maybeAutoMarkDispatchReturning(linkedDispatch.dispatch_id, { source: "AUTO_IFOOD_CONCLUDED" });
        }
      }

      if (event.orderId && dispatchLifecycle === "CANCELLED") {
        notifyCancelledOrderOnRoute("ifood", event.orderId);
        await pool.query(`
          UPDATE ifood_dispatch_jobs
          SET status='FAILED',
              locked_at=NULL,
              last_error=COALESCE(last_error,'Pedido cancelado no iFood.'),
              updated_at=NOW()
          WHERE ifood_order_id=$1
            AND status IN ('PENDING','RETRY','PROCESSING')
        `, [String(event.orderId)]);

        await pool.query(`
          UPDATE ifood_dispatch_links
          SET ifood_dispatch_status='FAILED'
          WHERE ifood_order_id=$1
            AND ifood_dispatch_status IN ('NOT_SENT','PENDING','RETRY')
        `, [String(event.orderId)]);

        await pool.query(`
          UPDATE ifood_delivery_confirmations
          SET status='FAILED',
              processing_started_at=NULL,
              last_error='Pedido cancelado no iFood.',
              updated_at=NOW()
          WHERE ifood_order_id=$1
            AND status NOT IN ('VERIFIED','CONCLUDED')
        `, [String(event.orderId)]);
      }

      if (safeToAck) ackIds.push(String(event.id));
    }

    const acknowledged = await acknowledgeIfoodEvents(ackIds);
    await setIfoodSyncSuccess(events.length,pollingStartedAt);

    let affectedCourierIds = [];
    if (changedOrderIds.size) {
      affectedCourierIds = (await pool.query(`
        SELECT DISTINCT d.courier_id
        FROM ifood_dispatch_links l
        JOIN dispatches d ON d.id=l.dispatch_id
        WHERE l.ifood_order_id=ANY($1::text[])
      `, [[...changedOrderIds]])).rows
        .map(row => Number(row.courier_id))
        .filter(Number.isInteger);
    }

    if (events.length > 0) {
      emitRealtime("ifood:changed", {
        reason: "events_processed",
        event_count: events.length,
        courier_ids: affectedCourierIds
      });
    }

    // O tempo de preparo continua sincronizado, mas fora do caminho crítico dos
    // eventos. Assim uma consulta auxiliar lenta nunca atrasa uma baixa de pedido.
    const preparationTimes = queueIfoodPreparationTimeSync(merchantIds, reason);

    return {
      ok: true,
      reason,
      merchants: merchants.length,
      events: events.length,
      newEvents,
      ordersUpdated,
      acknowledged,
      affectedCourierIds,
      realtimeEmitted: events.length > 0,
      preparationTimes
    };
  } catch (err) {
    await setIfoodSyncError(err);
    throw err;
  } finally {
    ifoodSyncRunning = false;
  }
}

async function auditBestEffort(userId, action, entity, entityId, details = {}) {
  try {
    await audit(userId, action, entity, entityId, details);
    return true;
  } catch (err) {
    // A operação principal já pode ter sido COMMITada. Não transformar uma
    // saída válida em HTTP 500 apenas porque o log de auditoria ficou sem conexão.
    console.error(`Audit best-effort failed [${action}]:`, err?.message || err);
    return false;
  }
}
function requestMeta(req) {
  return {
    ip: req.ip || null,
    user_agent: String(req.get("user-agent") || "").slice(0, 250)
  };
}
function normalizeOrders(body) {
  const raw = Array.isArray(body.order_numbers)
    ? body.order_numbers
    : body.order_number != null ? [body.order_number] : [];

  const orders = [];
  const seen = new Set();

  for (const item of raw) {
    let order = String(item ?? "").trim();
    if (!order) continue;
    if (order.length > 50) throw Object.assign(new Error("Número de pedido muito longo."), { status: 400 });
    if (!order.startsWith("#")) order = "#" + order;
    const key = order.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      orders.push(order);
    }
  }

  if (!orders.length) throw Object.assign(new Error("Informe pelo menos um número de pedido."), { status: 400 });
  if (orders.length > 5) throw Object.assign(new Error("É permitido registrar no máximo 5 pedidos por saída."), { status: 400 });
  return orders;
}
const orderArraySql = alias => `
COALESCE(
  (SELECT json_agg(o.order_number ORDER BY o.id) FROM dispatch_orders o WHERE o.dispatch_id=${alias}.id),
  json_build_array(${alias}.order_number)
) AS order_numbers
`;
async function getSetting(key, fallback) {
  const q = await pool.query("SELECT setting_value FROM app_settings WHERE setting_key=$1", [key]);
  return q.rows[0]?.setting_value ?? fallback;
}
async function setSetting(key, value) {
  await pool.query(`
    INSERT INTO app_settings(setting_key,setting_value,updated_at)
    VALUES($1,$2,NOW())
    ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()
  `, [key, String(value)]);
}

function secretCipherKey() {
  return crypto.createHash("sha256")
    .update(sessionSecret)
    .digest();
}

function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64url"), tag.toString("base64url"), encrypted.toString("base64url")].join(".");
}

function decryptSecret(value) {
  const [ivB64, tagB64, dataB64] = String(value || "").split(".");
  if (!ivB64 || !tagB64 || !dataB64) return "";
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    secretCipherKey(),
    Buffer.from(ivB64, "base64url")
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

async function getVapidConfig() {
  const publicKey = await getSetting("vapid_public_key", "");
  const encryptedPrivate = await getSetting("vapid_private_key_enc", "");
  const subject = await getSetting("vapid_subject", "");
  if (!publicKey || !encryptedPrivate || !subject) return null;
  try {
    return { publicKey, privateKey: decryptSecret(encryptedPrivate), subject };
  } catch {
    return null;
  }
}

async function ensureVapidConfig(subject) {
  let config = await getVapidConfig();
  if (config) return config;

  const keys = webpush.generateVAPIDKeys();
  await setSetting("vapid_public_key", keys.publicKey);
  await setSetting("vapid_private_key_enc", encryptSecret(keys.privateKey));
  await setSetting("vapid_subject", subject);
  config = { publicKey: keys.publicKey, privateKey: keys.privateKey, subject };
  return config;
}

// O serviço de push só aceita contato https: ou mailto:. Endereço salvo como
// http (ambiente local ou antigo) vira https para não derrubar o envio.
function vapidSubject(subject) {
  const value = String(subject || "");
  return /^(https:|mailto:)/i.test(value) ? value : value.replace(/^http:/i, "https:");
}

async function sendPushToAdmins(notification) {
  // App suspenso: nenhum aviso chega ao celular do admin.
  if (OPERATION_SUSPENSION.suspended) return;
  const config = await getVapidConfig();
  if (!config) return;

  webpush.setVapidDetails(vapidSubject(config.subject), config.publicKey, config.privateKey);

  // Alertas operacionais vão só para celulares de admin; motoboys com
  // notificação ativada recebem apenas o "Aviso para todos".
  const subs = await pushSubscriptionsFor(pool, { roles: ["admin"] });
  if (!subs.length) return;

  await sendWebPush({
    webpush,
    db: pool,
    subscriptions: subs,
    payload: {
      id: notification.id,
      title: notification.title,
      message: notification.message,
      severity: notification.severity,
      type: notification.type
    },
    ttl: 120
  });
}

// Push do "Aviso para todos": admins e motoboys, menos quem enviou.
async function sendAnnouncementPush(announcement, senderId) {
  const config = await getVapidConfig();
  if (!config) return { sent: 0, failed: 0, removed: 0, devices: 0 };
  webpush.setVapidDetails(vapidSubject(config.subject), config.publicKey, config.privateKey);
  const subs = await pushSubscriptionsFor(pool, { roles: ["admin", "courier"], excludeUserId: senderId });
  const result = await sendWebPush({
    webpush,
    db: pool,
    subscriptions: subs,
    payload: announcementPushPayload(announcement),
    ttl: ANNOUNCEMENT_PUSH_TTL_SECONDS,
    urgency: "high"
  });
  return { ...result, devices: subs.length };
}

// Notificação no celular do motoboy (só nos aparelhos dele) quando o caixa ou a
// plataforma muda algo que é dele. Roda em segundo plano: nunca atrasa nem
// derruba a ação de quem disparou.
function notifyCourier(courierId, message, { uniqueKey = null } = {}) {
  if (OPERATION_SUSPENSION.suspended) return;
  const id = Number(courierId);
  if (!Number.isInteger(id) || id < 1 || !message) return;
  sendCourierPush(id, message, uniqueKey).catch(err =>
    console.error("Notificação do motoboy falhou:", err.message)
  );
}

async function sendCourierPush(courierId, message, uniqueKey) {
  if (uniqueKey && !(await claimCourierPush(pool, { uniqueKey, courierId, kind: message.kind }))) return;
  const config = await getVapidConfig();
  if (!config) return;
  const subs = await pushSubscriptionsFor(pool, { roles: ["courier"], onlyUserId: courierId });
  if (!subs.length) return;
  webpush.setVapidDetails(vapidSubject(config.subject), config.publicKey, config.privateKey);
  const { ttl, ...payload } = message;
  await sendWebPush({ webpush, db: pool, subscriptions: subs, payload, ttl, urgency: "high" });
}

// Pedido cancelado na plataforma com o motoboy ainda na rua. O mesmo
// cancelamento pode chegar mais de uma vez: a chave garante um aviso só.
function notifyCancelledOrderOnRoute(platform, orderId) {
  if (OPERATION_SUSPENSION.suspended || !orderId) return;
  courierOnRouteForOrder(pool, { platform, orderId })
    .then(row => {
      if (!row) return;
      notifyCourier(row.courier_id,
        courierPushMessages.orderCancelled({ platform, orderNumber: row.local_order_number }),
        { uniqueKey: `cancel:${platform}:${orderId}` });
    })
    .catch(err => console.error("Aviso de cancelamento ao motoboy falhou:", err.message));
}

function normalizeQueuedDepartureTime(value) {
  const parsed = Date.parse(String(value || ""));
  if (!Number.isFinite(parsed)) return null;
  const now = Date.now();
  if (parsed < now - (2 * 60 * 60 * 1000)) return null;
  if (parsed > now + (2 * 60 * 1000)) return null;
  return new Date(parsed).toISOString();
}

async function recordSystemError(req, statusCode, err) {
  try {
    await pool.query(`
      INSERT INTO system_errors(request_id,method,path,status_code,message,stack_preview)
      VALUES($1,$2,$3,$4,$5,$6)
    `, [
      req?.requestId || null,
      req?.method || null,
      String(req?.originalUrl || req?.url || "").slice(0, 500),
      statusCode || 500,
      String(err?.message || "Erro interno").slice(0, 1000),
      String(err?.stack || "").slice(0, 3000)
    ]);
  } catch {}
}



const PRESENCE_WRITE_INTERVAL_MS = Math.max(15000, Number(process.env.PRESENCE_WRITE_INTERVAL_MS || 45000));
const recentPresenceWrites = new Map();
async function touchPresence(userId, source = "WEB") {
  if (!userId) return;
  const key = String(userId);
  const now = Date.now();
  const recent = recentPresenceWrites.get(key);
  if (recent && recent.source === source && now - recent.at < PRESENCE_WRITE_INTERVAL_MS) return;
  const marker = { source, at: now };
  recentPresenceWrites.set(key, marker);
  try {
    await pool.query(`
      INSERT INTO user_presence(user_id,last_seen_at,source)
      VALUES($1,NOW(),$2)
      ON CONFLICT(user_id) DO UPDATE SET
        last_seen_at=NOW(),
        source=EXCLUDED.source
    `, [userId, source]);
  } catch (err) {
    if (recentPresenceWrites.get(key) === marker) recentPresenceWrites.delete(key);
    throw err;
  }
}

async function logOperationalConflict({
  type,
  severity = "warning",
  actorUserId = null,
  courierId = null,
  orders = [],
  details = {}
}) {
  try {
    const q = await pool.query(`
      INSERT INTO operational_conflicts(
        conflict_type,severity,actor_user_id,courier_id,order_numbers,details
      )
      VALUES($1,$2,$3,$4,$5,$6)
      RETURNING id,conflict_type,severity,created_at
    `, [
      type,
      severity,
      actorUserId,
      courierId,
      JSON.stringify(orders),
      JSON.stringify(details)
    ]);
    emitRealtime("conflict:new", q.rows[0]);
    return q.rows[0];
  } catch {
    return null;
  }
}

function normalizeOrderPlatform(value) {
  const platform = String(value || "").trim().toLowerCase();
  return ["ifood","anotaai"].includes(platform) ? platform : null;
}

function requestedPlatformMap(body, orders) {
  const map = new Map();
  const rows = Array.isArray(body?.platform_selections) ? body.platform_selections : [];
  for (const row of rows) {
    const number = plainLocalOrderNumber(row?.order_number);
    const platform = normalizeOrderPlatform(row?.platform);
    if (number && platform) map.set(number, platform);
  }
  for (const order of orders) {
    const key = plainLocalOrderNumber(order);
    const direct = normalizeOrderPlatform(body?.order_platforms?.[key] || body?.order_platforms?.[order]);
    if (direct) map.set(key, direct);
  }
  return map;
}

async function inspectAnotaAiOrdersForDeparture(orders) {
  const requested = [...new Set(orders.map(plainLocalOrderNumber).filter(Boolean))];
  if (!requested.length) return { accepted: [], blocked: [], matched: [] };

  const rows = (await pool.query(`
    SELECT
      a.order_id,a.page_id,a.display_id,a.status,a.status_code,a.sales_channel,a.order_type,
      a.customer_name,a.remote_created_at,a.remote_updated_at,a.updated_at,
      l.dispatch_id AS linked_dispatch_id,
      d.status AS linked_dispatch_status,
      u.name AS linked_courier_name
    FROM anotaai_orders a
    LEFT JOIN anotaai_dispatch_links l ON l.anotaai_order_id=a.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE LOWER(REGEXP_REPLACE(COALESCE(a.display_id,''), '^#', '')) = ANY($1::text[])
    ORDER BY COALESCE(a.remote_updated_at,a.remote_created_at,a.updated_at) DESC
  `, [requested])).rows;

  const grouped = new Map();
  for (const row of rows) {
    const key = plainLocalOrderNumber(row.display_id);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }

  const accepted = [];
  const blocked = [];
  const matched = [];

  for (const localOrder of orders) {
    const key = plainLocalOrderNumber(localOrder);
    const candidates = grouped.get(key) || [];
    if (!candidates.length) continue;

    if (candidates.length > 1) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        code: "ANOTAAI_ORDER_AMBIGUOUS",
        message: "Há mais de um pedido Anota AI com esse número. Procure o administrador."
      });
      matched.push(...candidates.map(row => ({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        display_id: row.display_id,
        status: String(row.status || "UNKNOWN").toUpperCase()
      })));
      continue;
    }

    const row = candidates[0];
    const status = String(row.status || "UNKNOWN").trim().toUpperCase();
    const orderType = String(row.order_type || "").trim().toUpperCase();
    matched.push({
      platform: "anotaai",
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      status,
      order_type: orderType
    });

    if (orderType && orderType !== "DELIVERY") {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: orderType === "TAKE" ? "ANOTAAI_TAKEOUT" : "ANOTAAI_NOT_DELIVERY",
        message: orderType === "TAKE"
          ? "Esse pedido Anota AI é retirada no local e não pode ser despachado por motoboy."
          : "Esse pedido Anota AI não é uma entrega e não pode ser despachado por motoboy."
      });
      continue;
    }

    if (row.linked_dispatch_id) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_ALREADY_LINKED",
        message: row.linked_courier_name
          ? `Esse pedido Anota AI já foi vinculado a uma saída de ${row.linked_courier_name}.`
          : "Esse pedido Anota AI já foi vinculado a uma saída."
      });
      continue;
    }

    if (["CANCELLED","DENIED","CANCELLATION_REQUESTED","FINISHED"].includes(status)) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_CLOSED",
        message: `Esse pedido Anota AI não está disponível para despacho (${status}).`
      });
      continue;
    }

    if (!["PRODUCTION","READY"].includes(status)) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_NOT_READY",
        message: "Esse pedido Anota AI ainda não está disponível para o motoboy."
      });
      continue;
    }

    accepted.push({
      platform: "anotaai",
      order_date: orderDateSP(row.remote_created_at || row.remote_updated_at || new Date()),
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      status
    });
  }

  return { accepted, blocked, matched };
}

async function inspectAnotaAiOrdersForAdminAllocation(orders, { orderId = null, referenceAt = new Date() } = {}) {
  const requested = [...new Set(orders.map(plainLocalOrderNumber).filter(Boolean))];
  if (!requested.length) return { accepted: [], blocked: [], matched: [] };

  const rows = (await pool.query(`
    SELECT
      a.order_id,a.page_id,a.display_id,a.status,a.status_code,a.sales_channel,a.order_type,
      a.customer_name,a.remote_created_at,a.remote_updated_at,a.updated_at,
      l.dispatch_id AS linked_dispatch_id,
      d.status AS linked_dispatch_status,
      u.name AS linked_courier_name
    FROM anotaai_orders a
    LEFT JOIN anotaai_dispatch_links l ON l.anotaai_order_id=a.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE LOWER(REGEXP_REPLACE(COALESCE(a.display_id,''), '^#', '')) = ANY($1::text[])
      AND ($2::text IS NULL OR a.order_id=$2)
    ORDER BY COALESCE(a.remote_updated_at,a.remote_created_at,a.updated_at) DESC
  `, [requested, orderId])).rows;

  const grouped = new Map();
  for (const row of rows) {
    const key = plainLocalOrderNumber(row.display_id);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }

  const accepted = [];
  const blocked = [];
  const matched = [];

  for (const localOrder of orders) {
    const key = plainLocalOrderNumber(localOrder);
    const candidates = grouped.get(key) || [];
    if (!candidates.length) continue;

    if (candidates.length > 1) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        code: "ANOTAAI_ORDER_AMBIGUOUS",
        message: "Há mais de um pedido Anota AI com esse número. Selecione o pedido pela tela do Anota AI."
      });
      matched.push(...candidates.map(row => ({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        display_id: row.display_id,
        status: String(row.status || "UNKNOWN").toUpperCase()
      })));
      continue;
    }

    const row = candidates[0];
    const status = String(row.status || "UNKNOWN").trim().toUpperCase();
    const orderType = String(row.order_type || "").trim().toUpperCase();
    matched.push({
      platform: "anotaai",
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      status,
      order_type: orderType
    });

    if (orderType !== "DELIVERY") {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: orderType === "TAKE" ? "ANOTAAI_TAKEOUT" : "ANOTAAI_NOT_DELIVERY",
        message: orderType === "TAKE"
          ? "Esse pedido Anota AI é retirada no local e não pode ser alocado para motoboy."
          : "Esse pedido Anota AI não é uma entrega e não pode ser alocado para motoboy."
      });
      continue;
    }

    if (row.linked_dispatch_id) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_ALREADY_LINKED",
        message: row.linked_courier_name
          ? `Esse pedido Anota AI já está alocado para ${row.linked_courier_name}.`
          : "Esse pedido Anota AI já possui motoboy."
      });
      continue;
    }

    if (["CANCELLED","DENIED","CANCELLATION_REQUESTED"].includes(status)) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_CLOSED",
        message: `Esse pedido Anota AI não pode ser alocado (${status}).`
      });
      continue;
    }

    if (!["PRODUCTION","READY","FINISHED"].includes(status)) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_ORDER_NOT_AVAILABLE",
        message: "Esse pedido Anota AI ainda não está disponível para alocação."
      });
      continue;
    }

    const createdAt = validAnotaAiDate(row.remote_created_at);
    const referenceMs = Date.parse(referenceAt);
    if (createdAt && Number.isFinite(referenceMs) && referenceMs < Date.parse(createdAt)) {
      blocked.push({
        platform: "anotaai",
        order_number: localOrder,
        order_id: row.order_id,
        code: "ANOTAAI_DEPARTURE_BEFORE_ORDER",
        message: "O horário informado é anterior à criação do pedido Anota AI."
      });
      continue;
    }

    accepted.push({
      platform: "anotaai",
      order_date: orderDateSP(row.remote_created_at || row.remote_updated_at || referenceAt),
      order_number: localOrder,
      order_id: row.order_id,
      display_id: row.display_id,
      status,
      order_type: orderType
    });
  }

  return { accepted, blocked, matched };
}

async function inspectOrders(orders, ifoodLinks = [], anotaAiLinks = []) {
  if (!orders.length) return { active: [], recent: [] };

  const platforms = orders.map(order => {
    if (ifoodLinks.some(x => plainLocalOrderNumber(x.order_number) === plainLocalOrderNumber(order))) return "ifood";
    if (anotaAiLinks.some(x => plainLocalOrderNumber(x.order_number) === plainLocalOrderNumber(order))) return "anotaai";
    return "manual";
  });
  const dates = orders.map((order, index) => {
    const source = platforms[index] === "ifood"
      ? ifoodLinks.find(x => plainLocalOrderNumber(x.order_number) === plainLocalOrderNumber(order))
      : platforms[index] === "anotaai"
        ? anotaAiLinks.find(x => plainLocalOrderNumber(x.order_number) === plainLocalOrderNumber(order))
        : null;
    return source?.order_date || orderDateSP();
  });

  const active = (await pool.query(`
    SELECT l.order_number,l.platform,l.dispatch_id,l.courier_id,
           u.name AS courier_name,d.departed_at
    FROM active_order_locks l
    JOIN users u ON u.id=l.courier_id
    JOIN dispatches d ON d.id=l.dispatch_id
    JOIN unnest($1::text[],$2::date[],$3::text[]) AS requested(number,day,platform)
      ON requested.number=l.order_number
     AND requested.day=l.order_date
     AND requested.platform=l.platform
    ORDER BY l.order_number
  `, [orders, dates, platforms])).rows;

  const recent = (await pool.query(`
    SELECT DISTINCT ON (o.order_number,o.platform)
      o.order_number,o.platform,d.id AS dispatch_id,d.courier_id,
      u.name AS courier_name,d.departed_at,d.status
    FROM dispatch_orders o
    JOIN dispatches d ON d.id=o.dispatch_id
    JOIN users u ON u.id=d.courier_id
    LEFT JOIN ifood_dispatch_links il
      ON il.dispatch_id=d.id AND il.local_order_number=o.order_number AND o.platform='ifood'
    LEFT JOIN ifood_orders i ON i.order_id=il.ifood_order_id
    LEFT JOIN anotaai_dispatch_links al
      ON al.dispatch_id=d.id AND al.local_order_number=o.order_number AND o.platform='anotaai'
    LEFT JOIN anotaai_orders a ON a.order_id=al.anotaai_order_id
    JOIN unnest($1::text[],$2::date[],$3::text[]) AS requested(number,day,platform)
      ON requested.number=o.order_number
     AND requested.platform=o.platform
     AND requested.day=(
       COALESCE(
         CASE WHEN o.platform='ifood' THEN i.order_created_at END,
         CASE WHEN o.platform='anotaai' THEN COALESCE(a.remote_created_at,a.remote_updated_at) END,
         d.departed_at
       ) AT TIME ZONE 'America/Sao_Paulo'
     )::date
    ORDER BY o.order_number,o.platform,d.departed_at DESC,d.id DESC
  `, [orders, dates, platforms])).rows.filter(r =>
    !active.some(a => a.order_number === r.order_number && a.platform === r.platform)
  );

  return { active, recent };
}

function recentWarningPayload(rows) {
  return rows.map(r => ({
    order_number: r.order_number,
    courier_name: r.courier_name,
    departed_at: r.departed_at,
    status: r.status
  }));
}
async function notificationEnabled(key, fallback = "true") {
  return (await getSetting(key, fallback)) === "true";
}

async function createNotification({
  type,
  severity = "info",
  title,
  message,
  courierId = null,
  dispatchId = null,
  uniqueKey = null,
  push = true
}) {
  if (type === "TIME_ATTENTION" && !(await notificationEnabled("notify_attention"))) return null;
  if (type === "TIME_DELAYED" && !(await notificationEnabled("notify_delayed"))) return null;
  if (type === "TIME_CRITICAL" && !(await notificationEnabled("notify_critical"))) return null;
  if (type === "REGISTRATION_PENDING" && !(await notificationEnabled("notify_registration"))) return null;

  const q = await pool.query(`
    INSERT INTO notifications(type,severity,title,message,courier_id,dispatch_id,unique_key)
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(unique_key) DO NOTHING
    RETURNING id,type,severity,title,message,courier_id,dispatch_id,created_at,read_at
  `, [type,severity,title,message,courierId,dispatchId,uniqueKey]);

  const notification = q.rows[0] || null;
  if (notification) {
    emitRealtime("notification:new", notification);
    if (push) sendPushToAdmins(notification).catch(err => {
      console.error("Web Push error:", err?.message || err);
    });
  }
  return notification;
}

async function createDispatchTransaction({
  actorUserId,
  courierId,
  orders,
  source,
  adminReason = null,
  clientToken = null,
  departedAt = null,
  ifoodLinks = [],
  anotaAiLinks = [],
  append = false,
  recovery = false,
  preDepartureId = null,
  preDepartureCompositionVersion = undefined,
  enforcePreDeparture = false
}) {
  const operationalSla = await getOperationalSlaSettings();
  const routeSlaMinutes = operationalRouteSlaMinutes(orders.length, operationalSla);
  const returnSlaMinutes = operationalSla.returnMinutes;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (clientToken) {
      const existing = await client.query(`
        SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,d.registration_source,
               ${orderArraySql("d")}
        FROM dispatches d
        WHERE d.client_token=$1
        LIMIT 1
      `, [clientToken]);
      if (existing.rowCount) {
        await client.query("ROLLBACK");
        return { dispatch: existing.rows[0], closedPrevious: null, duplicate: true };
      }
    }

    // v2.8: uma nova saída NUNCA encerra a anterior automaticamente.
    // O advisory lock serializa saídas do mesmo motoboy inclusive entre
    // múltiplas instâncias do Render, evitando duas saídas simultâneas.
    await client.query("SELECT pg_advisory_xact_lock($1::int)", [courierId]);

    if (enforcePreDeparture && !preDepartureId) {
      await preDepartureService.lockSettingsForDeparture(client);
      if ((await preDepartureService.readCourierSettings(courierId, client)).pre_departure) {
        throw directDepartureRequiresCheck();
      }
    }

    const activeDispatch = await client.query(`
      SELECT id,dispatch_code,departed_at,operational_date,shift_code,operational_stage,returning_at
      FROM dispatches
      WHERE courier_id=$1 AND status='ON_ROAD'
      ORDER BY departed_at DESC,id DESC
      LIMIT 1
      FOR UPDATE
    `, [courierId]);

    if (activeDispatch.rowCount && !append && !recovery) {
      const err = new Error("Você possui entregas pendentes. Confirme todas as entregas ou solicite liberação ao administrador para iniciar uma nova saída.");
      err.code = "PENDING_DELIVERIES_BLOCK_NEW_DEPARTURE";
      err.status = 409;
      err.active = activeDispatch.rows[0];
      throw err;
    }

    if (append && !activeDispatch.rowCount) throw Object.assign(new Error("Não há rota ativa. Atualize a tela."), { status: 409 });
    const existingRoute = (append || recovery) ? activeDispatch.rows[0] : null;
    if (existingRoute && operationalStage(existingRoute.operational_stage) === 'RETURNING') {
      throw Object.assign(new Error("A rota está retornando. Não é possível adicionar pedidos."), { status: 409 });
    }
    if (existingRoute) {
      const count = Number((await client.query('SELECT COUNT(*)::int AS count FROM dispatch_orders WHERE dispatch_id=$1', [existingRoute.id])).rows[0].count);
      if (count + orders.length > 5) throw Object.assign(new Error("A rota pode conter no máximo 5 pedidos."), { status: 409 });
    }
    const orderDates = new Map();
    const orderPlatforms = new Map();
    for (const order of orders) {
      const key = plainLocalOrderNumber(order);
      const platform = ifoodLinks.some(x => plainLocalOrderNumber(x.order_number) === key)
        ? "ifood"
        : anotaAiLinks.some(x => plainLocalOrderNumber(x.order_number) === key)
          ? "anotaai"
          : "manual";
      orderPlatforms.set(key, platform);
    }

    // Lock external IDs in a stable order and recheck lifecycle after waiting for the route lock.
    for (const link of [...ifoodLinks].sort((a,b)=>a.order_id.localeCompare(b.order_id))) {
      const current = (await client.query('SELECT * FROM ifood_orders WHERE order_id=$1 FOR UPDATE', [link.order_id])).rows[0];
      if (!current || !orderDateSP(current.order_created_at) ||
          (link.order_date && link.order_date !== orderDateSP(current.order_created_at)) ||
          current.order_type !== 'DELIVERY' || current.delivered_by !== 'MERCHANT' ||
          (recovery ? canonicalIfoodOrderStatus(current.status) !== 'DISPATCHED' : !ifoodOrderCanBeSelected(current.status))) {
        throw Object.assign(new Error("O pedido mudou no iFood. Atualize e valide novamente."), { status: 409 });
      }
      orderDates.set(plainLocalOrderNumber(link.order_number), orderDateSP(current.order_created_at));
    }

    for (const link of [...anotaAiLinks].sort((a,b)=>a.order_id.localeCompare(b.order_id))) {
      const current = (await client.query(
        'SELECT * FROM anotaai_orders WHERE order_id=$1 FOR UPDATE',
        [link.order_id]
      )).rows[0];
      const status = String(current?.status || "UNKNOWN").trim().toUpperCase();
      const alreadyLinked = current
        ? (await client.query(
            'SELECT 1 FROM anotaai_dispatch_links WHERE anotaai_order_id=$1',
            [link.order_id]
          )).rowCount > 0
        : false;

      if (!current ||
          plainLocalOrderNumber(current.display_id) !== plainLocalOrderNumber(link.order_number) ||
          !["PRODUCTION","READY"].includes(status) ||
          alreadyLinked) {
        const err = new Error(
          alreadyLinked
            ? `Pedido Anota AI ${link.order_number} já foi vinculado a outra saída.`
            : "O pedido mudou no Anota AI. Atualize e valide novamente."
        );
        err.code = alreadyLinked ? "ANOTAAI_ORDER_ALREADY_LINKED" : "ANOTAAI_ORDER_CHANGED";
        err.status = 409;
        throw err;
      }

      orderDates.set(
        plainLocalOrderNumber(link.order_number),
        link.order_date || orderDateSP(current.remote_created_at || current.remote_updated_at || new Date())
      );
    }

    // Pré-saída: pedido reservado na conferência de outro motoboy não sai em outra saída.
    for (const link of [...ifoodLinks.map(x => ({ ...x, platform: "ifood" })), ...anotaAiLinks.map(x => ({ ...x, platform: "anotaai" }))]) {
      const reserved = (await client.query(`
        SELECT o.pre_departure_id,u.name AS courier_name
        FROM pre_departure_orders o
        JOIN pre_departures p ON p.id=o.pre_departure_id
        LEFT JOIN users u ON u.id=p.courier_id
        WHERE o.platform=$1 AND o.external_order_id=$2 AND o.active AND o.pre_departure_id <> COALESCE($3::bigint,0)
      `, [link.platform, link.order_id, preDepartureId])).rows[0];
      if (reserved) {
        throw Object.assign(new Error(`Pedido ${link.order_number} está reservado na conferência de sacolas de ${reserved.courier_name || "outro motoboy"}.`), { status: 409, code: "ORDER_RESERVED" });
      }
    }

    const effectiveDeparture = existingRoute?.departed_at || departedAt || new Date().toISOString();
    if (append || recovery) {
      const routeShift=resolveDispatchShift({
        departedAt: effectiveDeparture,
        existingOperationalDate: existingRoute?.operational_date || null,
        existingShiftCode: existingRoute?.shift_code || null,
        recovery
      });
      const payment=(await client.query(`SELECT status FROM courier_payments WHERE courier_id=$1 AND payment_date=$2::date AND shift_code=$3 FOR UPDATE`,[courierId,routeShift.operational_date,routeShift.shift_code])).rows[0];
      if(payment&&payment.status!=='OPEN')throw Object.assign(new Error(`O pagamento de ${routeShift.shift_label} já foi revisado ou pago. Reabra este turno no Financeiro antes de vincular o pedido.`),{status:409});
    }
    const closedPrevious = null;

    // 64 bits de entropia evitam colisões entre saídas simultâneas no mesmo milissegundo.
    // O antigo sufixo aleatório de 4 caracteres (36^4 combinações) podia colidir.
    const code = "DSP-" + Date.now().toString(36).toUpperCase() + "-" +
      crypto.randomBytes(8).toString("hex").toUpperCase();

    const result = existingRoute ? { rows: [existingRoute] } : await client.query(`
      INSERT INTO dispatches(
        dispatch_code,order_number,courier_id,
        registered_by,registration_source,admin_reason,client_token,departed_at,
        operational_stage,route_sla_minutes,return_sla_minutes
      )
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,'EN_ROUTE',$9,$10)
      RETURNING id,dispatch_code,order_number,departed_at,status,operational_stage,
                route_sla_minutes,return_sla_minutes,
                registered_by,registration_source,admin_reason
    `, [
      code,
      orders[0],
      courierId,
      actorUserId,
      source,
      adminReason || null,
      clientToken || null,
      effectiveDeparture,
      routeSlaMinutes,
      returnSlaMinutes
    ]);

    const dispatch = result.rows[0];

    for (const order of orders) {
      const key = plainLocalOrderNumber(order);
      const platform = orderPlatforms.get(key) || "manual";
      await client.query(
        "INSERT INTO dispatch_orders(dispatch_id,order_number,platform) VALUES($1,$2,$3)",
        [dispatch.id, order, platform]
      );
      await client.query(
        "INSERT INTO active_order_locks(order_number,dispatch_id,courier_id,order_date,platform) VALUES($1,$2,$3,$4::date,$5)",
        [order, dispatch.id, courierId, orderDates.get(key) || orderDateSP(effectiveDeparture), platform]
      );
    }

    for (const link of ifoodLinks) {
      const linked = await client.query(`
        INSERT INTO ifood_dispatch_links(
          ifood_order_id,dispatch_id,local_order_number,ifood_dispatch_status
        )
        VALUES($1,$2,$3,$4)
        ON CONFLICT(ifood_order_id) DO NOTHING
        RETURNING ifood_order_id
      `, [link.order_id, dispatch.id, link.order_number, recovery ? "DISPATCHED" : "NOT_SENT"]);

      if (!linked.rowCount) {
        const err = new Error(`Pedido iFood ${link.order_number} já foi vinculado a outra saída.`);
        err.code = "IFOOD_ORDER_ALREADY_LINKED";
        err.status = 409;
        throw err;
      }

      if (!recovery) await client.query(`
        INSERT INTO ifood_dispatch_jobs(
          ifood_order_id,dispatch_id,status,next_attempt_at
        )
        VALUES($1,$2,'PENDING',NOW())
        ON CONFLICT(ifood_order_id) DO NOTHING
      `, [link.order_id, dispatch.id]);
    }

    for (const link of anotaAiLinks) {
      const linked = await client.query(`
        INSERT INTO anotaai_dispatch_links(
          anotaai_order_id,dispatch_id,local_order_number
        )
        VALUES($1,$2,$3)
        ON CONFLICT(anotaai_order_id) DO NOTHING
        RETURNING anotaai_order_id
      `, [link.order_id, dispatch.id, link.order_number]);

      if (!linked.rowCount) {
        const err = new Error(`Pedido Anota AI ${link.order_number} já foi vinculado a outra saída.`);
        err.code = "ANOTAAI_ORDER_ALREADY_LINKED";
        err.status = 409;
        throw err;
      }
    }

    if (existingRoute) {
      await client.query('UPDATE dispatches SET route_sla_minutes=$2 WHERE id=$1', [dispatch.id,
        operationalRouteSlaMinutes(Number((await client.query('SELECT COUNT(*)::int AS count FROM dispatch_orders WHERE dispatch_id=$1', [dispatch.id])).rows[0].count), operationalSla)]);
    }
    if (append || recovery) await client.query(
      'INSERT INTO audit_logs(user_id,action,entity,entity_id,details) VALUES($1,$2,$3,$4,$5::jsonb)',
      [actorUserId, recovery ? 'EXTERNAL_DISPATCH_LINKED' : 'ROUTE_ORDER_ADDED', 'dispatch', dispatch.id,
        JSON.stringify({ courier_id: courierId, order_numbers: orders, ifood_order_ids: ifoodLinks.map(x=>x.order_id),
          anotaai_order_ids: anotaAiLinks.map(x=>x.order_id),
          reason: adminReason, recovered_departure: recovery && !existingRoute,
          departure_time_source: recovery && !existingRoute ? 'ADMIN_REPORTED' : 'EXISTING_ROUTE', departed_at: effectiveDeparture,
          external_dispatch: recovery })]);
    if (preDepartureId) {
      await preDepartureService.bindDispatch(client, {
        preDepartureId,
        courierId,
        compositionVersion: preDepartureCompositionVersion,
        dispatchId: dispatch.id,
        links: [...ifoodLinks.map(x => ({ platform: "ifood", external_order_id: x.order_id })), ...anotaAiLinks.map(x => ({ platform: "anotaai", external_order_id: x.order_id }))]
      });
    }
    dispatch.order_numbers = (await client.query('SELECT order_number FROM dispatch_orders WHERE dispatch_id=$1 ORDER BY id', [dispatch.id])).rows.map(x=>x.order_number);
    await client.query("COMMIT");

    return { dispatch, closedPrevious, duplicate: false };
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}

    // Recuperação idempotente SOMENTE quando a colisão é do client_token.
    // Importante: usa o mesmo client já reservado. Em v1.7.1, usar pool.query()
    // aqui podia esgotar o pool quando muitas requisições colidiam ao mesmo tempo.
    if (
      e.code === "23505" &&
      clientToken &&
      String(e.constraint || "") === "dispatches_client_token_unique_idx"
    ) {
      const existing = await client.query(`
        SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,d.registration_source,
               ${orderArraySql("d")}
        FROM dispatches d
        WHERE d.client_token=$1
        LIMIT 1
      `, [clientToken]);
      if (existing.rowCount) {
        return { dispatch: existing.rows[0], closedPrevious: null, duplicate: true };
      }
    }

    // Colisões de active_order_locks seguem para a rota, que responde 409.
    throw e;
  } finally {
    client.release();
  }
}

async function checkTimeNotifications() {
  try {
    const sla = await getOperationalSlaSettings();
    const rows = (await pool.query(`
      SELECT d.id,d.departed_at,d.returning_at,d.operational_stage,
             d.route_sla_minutes,d.return_sla_minutes,
             u.id AS courier_id,u.name AS courier_name,
             ${orderArraySql("d")}
      FROM dispatches d
      JOIN users u ON u.id=d.courier_id
      WHERE d.status='ON_ROAD'
    `)).rows;

    const progressMap = await getDispatchProgressMap(rows.map(r => r.id));
    const enriched = decorateOperationalDispatches(rows, progressMap, sla);

    for (const row of enriched) {
      if (row.sla_state === "NORMAL") continue;

      const config = {
        ATTENTION: { type: "TIME_ATTENTION", severity: "warning", label: "Atenção operacional" },
        DELAYED: { type: "TIME_DELAYED", severity: "delayed", label: "Meta de tempo excedida" },
        CRITICAL: { type: "TIME_CRITICAL", severity: "critical", label: "Tempo crítico" }
      }[row.sla_state];
      if (!config) continue;

      const stageLabel = row.operational_stage === "RETURNING" ? "retornando" : "em rota";
      const orders = Array.isArray(row.order_numbers) ? row.order_numbers.join(", ") : row.order_number;
      await createNotification({
        type: config.type,
        severity: config.severity,
        title: `${config.label} • ${row.courier_name}`,
        message: `${row.courier_name} está ${stageLabel} há ${row.stage_elapsed_minutes} min (meta ${row.sla_minutes} min). ${orders}`,
        courierId: row.courier_id,
        dispatchId: row.id,
        uniqueKey: `time:${row.id}:${row.operational_stage}:${row.sla_state.toLowerCase()}`
      });
    }
  } catch (e) {
    console.error("Falha ao verificar alertas de tempo:", e.message);
  }
}

async function getAlertSettings() {
  const q = await pool.query(`
    SELECT setting_key,setting_value FROM app_settings
    WHERE setting_key IN ('alert_attention_minutes','alert_delayed_minutes','alert_critical_minutes')
  `);
  const obj = Object.fromEntries(q.rows.map(r => [r.setting_key, Number(r.setting_value)]));
  return {
    attention: obj.alert_attention_minutes || 40,
    delayed: obj.alert_delayed_minutes || 50,
    critical: obj.alert_critical_minutes || 60
  };
}

async function getOperationalSlaSettings() {
  const keys = [
    'route_sla_1_minutes','route_sla_2_minutes','route_sla_3_minutes',
    'route_sla_4_minutes','route_sla_5_minutes','return_sla_minutes','sla_critical_over_minutes'
  ];
  const q = await pool.query(
    `SELECT setting_key,setting_value FROM app_settings WHERE setting_key = ANY($1::text[])`,
    [keys]
  );
  const obj = Object.fromEntries(q.rows.map(r => [r.setting_key, Number(r.setting_value)]));
  return {
    route: {
      1: obj.route_sla_1_minutes || 25,
      2: obj.route_sla_2_minutes || 30,
      3: obj.route_sla_3_minutes || 35,
      4: obj.route_sla_4_minutes || 40,
      5: obj.route_sla_5_minutes || 45
    },
    returnMinutes: obj.return_sla_minutes || 15,
    criticalOverMinutes: obj.sla_critical_over_minutes || 15
  };
}

function operationalRouteSlaMinutes(orderCount, sla) {
  const count = Math.max(1, Math.min(5, Number(orderCount) || 1));
  return Number(sla?.route?.[count] || sla?.route?.[String(count)] || 25);
}

function operationalStage(value, status = "ON_ROAD") {
  if (String(status || "").toUpperCase() === "RELEASED") return "COMPLETED";
  return String(value || "EN_ROUTE").toUpperCase() === "RETURNING" ? "RETURNING" : "EN_ROUTE";
}

function operationalTiming(row, progress, sla, nowMs = Date.now()) {
  const stage = operationalStage(row.operational_stage, row.status);
  const totalOrders = Math.max(1, Number(progress?.total_orders || 0) || (Array.isArray(row.order_numbers) ? row.order_numbers.length : 1));
  const routeTarget = Number(row.route_sla_minutes) || operationalRouteSlaMinutes(totalOrders, sla);
  const returnTarget = Number(row.return_sla_minutes) || Number(sla.returnMinutes || 15);
  const baseIso = stage === "RETURNING" ? (row.returning_at || row.departed_at) : row.departed_at;
  const baseMs = Date.parse(baseIso || new Date(nowMs).toISOString());
  const departedMs = Date.parse(row.departed_at || new Date(nowMs).toISOString());
  const stageElapsed = Math.max(0, Math.floor((nowMs - baseMs) / 60000));
  const totalElapsed = Math.max(0, Math.floor((nowMs - departedMs) / 60000));
  const target = stage === "RETURNING" ? returnTarget : routeTarget;
  const attentionAt = Math.max(1, Math.ceil(target * 0.8));
  const criticalAt = target + Number(sla.criticalOverMinutes || 15);
  let state = "NORMAL";
  if (stageElapsed >= criticalAt) state = "CRITICAL";
  else if (stageElapsed > target) state = "DELAYED";
  else if (stageElapsed >= attentionAt) state = "ATTENTION";
  return {
    operational_stage: stage,
    stage_elapsed_minutes: stageElapsed,
    total_elapsed_minutes: totalElapsed,
    sla_minutes: target,
    sla_attention_at: attentionAt,
    sla_critical_at: criticalAt,
    sla_state: state
  };
}

async function getDispatchProgressMap(dispatchIds, client = pool) {
  const ids = [...new Set((dispatchIds || []).map(Number).filter(Number.isFinite))];
  const map = new Map();
  if (!ids.length) return map;

  const rows = (await client.query(`
    SELECT d.id AS dispatch_id,
      COUNT(DISTINCT o.id)::int AS total_orders,
      COUNT(DISTINCT o.id) FILTER (
        WHERE (
          o.platform='ifood'
          AND il.ifood_order_id IS NOT NULL
          AND UPPER(COALESCE(io.order_type,''))='DELIVERY'
          AND UPPER(COALESCE(io.delivered_by,''))='MERCHANT'
        ) OR (
          o.platform='anotaai'
          AND al.anotaai_order_id IS NOT NULL
        )
      )::int AS trackable_orders,
      COUNT(DISTINCT o.id) FILTER (
        WHERE (
          o.platform='ifood'
          AND il.ifood_order_id IS NOT NULL
          AND UPPER(COALESCE(io.order_type,''))='DELIVERY'
          AND UPPER(COALESCE(io.delivered_by,''))='MERCHANT'
          AND UPPER(COALESCE(io.status,''))<>'CANCELLED'
          AND (
            UPPER(COALESCE(io.status,'')) IN ('CONCLUDED','DELIVERED')
            OR UPPER(COALESCE(idc.status,'')) IN ('VERIFIED','CONCLUDED')
          )
        ) OR (
          o.platform='anotaai'
          AND al.anotaai_order_id IS NOT NULL
          AND UPPER(COALESCE(ao.status,'')) NOT IN ('CANCELLED','DENIED','CANCELLATION_REQUESTED')
          AND (
            adc.confirmed_at IS NOT NULL
            OR UPPER(COALESCE(ao.status,''))='FINISHED'
          )
        )
      )::int AS delivered_orders,
      COUNT(DISTINCT o.id) FILTER (
        WHERE (
          o.platform='ifood'
          AND il.ifood_order_id IS NOT NULL
          AND UPPER(COALESCE(io.order_type,''))='DELIVERY'
          AND UPPER(COALESCE(io.delivered_by,''))='MERCHANT'
          AND (
            UPPER(COALESCE(io.status,'')) IN ('CONCLUDED','DELIVERED','CANCELLED')
            OR UPPER(COALESCE(idc.status,'')) IN ('VERIFIED','CONCLUDED')
          )
        ) OR (
          o.platform='anotaai'
          AND al.anotaai_order_id IS NOT NULL
          AND (
            adc.confirmed_at IS NOT NULL
            OR UPPER(COALESCE(ao.status,'')) IN ('FINISHED','CANCELLED','DENIED','CANCELLATION_REQUESTED')
          )
        )
      )::int AS resolved_orders
    FROM dispatches d
    LEFT JOIN dispatch_orders o ON o.dispatch_id=d.id
    LEFT JOIN ifood_dispatch_links il
      ON o.platform='ifood'
     AND il.dispatch_id=d.id
     AND LOWER(il.local_order_number)=LOWER(o.order_number)
    LEFT JOIN ifood_orders io ON io.order_id=il.ifood_order_id
    LEFT JOIN ifood_delivery_confirmations idc ON idc.ifood_order_id=il.ifood_order_id
    LEFT JOIN anotaai_dispatch_links al
      ON o.platform='anotaai'
     AND al.dispatch_id=d.id
     AND LOWER(al.local_order_number)=LOWER(o.order_number)
    LEFT JOIN anotaai_orders ao ON ao.order_id=al.anotaai_order_id
    LEFT JOIN anotaai_delivery_confirmations adc
      ON adc.anotaai_order_id=al.anotaai_order_id
     AND adc.dispatch_id=d.id
    WHERE d.id = ANY($1::bigint[])
    GROUP BY d.id
  `, [ids])).rows;

  for (const r of rows) {
    const progress = {
      total_orders: Number(r.total_orders || 0),
      trackable_orders: Number(r.trackable_orders || 0),
      delivered_orders: Number(r.delivered_orders || 0),
      resolved_orders: Number(r.resolved_orders || 0)
    };
    progress.all_orders_trackable = progress.total_orders > 0 && progress.trackable_orders === progress.total_orders;
    progress.all_orders_resolved = progress.all_orders_trackable && progress.resolved_orders >= progress.total_orders;
    map.set(Number(r.dispatch_id), progress);
  }
  return map;
}

function decorateOperationalDispatches(rows, progressMap, sla, nowMs = Date.now()) {
  return (rows || []).map(row => {
    const progress = progressMap.get(Number(row.id)) || {
      total_orders: Array.isArray(row.order_numbers) ? row.order_numbers.length : 1,
      trackable_orders: 0,
      delivered_orders: 0,
      resolved_orders: 0,
      all_orders_trackable: false,
      all_orders_resolved: false
    };
    return { ...row, ...progress, ...operationalTiming(row, progress, sla, nowMs) };
  });
}

async function markDispatchReturning(dispatchId, { actorUserId = null, source = "MANUAL", reason = null } = {}) {
  const client = await pool.connect();
  let q;
  try {
    await client.query('BEGIN');
    // The same row is locked when appending: a completed-order event must not
    // switch the route to RETURNING after a new pending order was attached.
    await client.query('SELECT id FROM dispatches WHERE id=$1 FOR UPDATE', [dispatchId]);
    if (source.startsWith('AUTO_') || source === 'COURIER_MANUAL') {
      const progress = (await getDispatchProgressMap([dispatchId], client)).get(Number(dispatchId));
      const blocked = source.startsWith('AUTO_') ? !progress?.all_orders_resolved
        : !progress || progress.resolved_orders < progress.trackable_orders;
      if (blocked) {
        await client.query('ROLLBACK');
        if (source === 'COURIER_MANUAL') throw Object.assign(new Error('Confirme as entregas pendentes antes de iniciar o retorno.'), { status: 409 });
        return null;
      }
    }
    q = await client.query(`
    UPDATE dispatches
    SET operational_stage='RETURNING',
        returning_at=COALESCE(returning_at,NOW()),
        return_source=COALESCE(return_source,$2),
        return_reason=COALESCE(return_reason,$3)
    WHERE id=$1 AND status='ON_ROAD' AND COALESCE(operational_stage,'EN_ROUTE')<>'RETURNING'
    RETURNING *
  `, [dispatchId, source, reason]);
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally { client.release(); }

  if (!q.rowCount) return null;
  if (actorUserId) {
    await auditBestEffort(actorUserId, "DISPATCH_RETURN_STARTED", "dispatch", dispatchId, { source, reason });
  }
  emitRealtime("dispatch:changed", { courier_id: q.rows[0].courier_id, dispatch_id: q.rows[0].id, change: "RETURNING" });
  return q.rows[0];
}

async function maybeAutoMarkDispatchReturning(dispatchId, { actorUserId = null, source = "AUTO_IFOOD" } = {}) {
  const progressMap = await getDispatchProgressMap([dispatchId]);
  const progress = progressMap.get(Number(dispatchId));
  if (!progress?.all_orders_resolved) return null;
  const prior = (await pool.query(
    "SELECT status,return_source FROM dispatches WHERE id=$1",
    [dispatchId]
  )).rows[0];
  if (prior?.status === "RELEASED" && prior.return_source === "ADMIN_PENDING_DELIVERIES_OVERRIDE") {
    // A delayed confirmation must clear the locks retained by the override.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM dispatches WHERE id=$1 FOR UPDATE", [dispatchId]);
      const fresh = (await getDispatchProgressMap([dispatchId], client)).get(Number(dispatchId));
      if (fresh?.all_orders_resolved) {
        await client.query("DELETE FROM active_order_locks WHERE dispatch_id=$1", [dispatchId]);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally { client.release(); }
    return null;
  }
  return completeDispatchReturn({
    dispatchId,
    actorUserId,
    source: "AUTO_ALL_DELIVERIES_RESOLVED",
    reason: "ALL_TRACKABLE_ORDERS_RESOLVED"
  });
}

async function completeDispatchReturn({ dispatchId, courierId = null, actorUserId, source = "COURIER_ARRIVAL", reason = "ARRIVED_AT_STORE" }) {
  const client = await pool.connect();
  let transactionCommitted = false;
  let connectionReleased = false;
  try {
    await client.query("BEGIN");
    const params = [dispatchId];
    let courierClause = "";
    if (courierId) {
      params.push(courierId);
      courierClause = ` AND courier_id=$${params.length}`;
    }
    const active = await client.query(`
      SELECT * FROM dispatches
      WHERE id=$1 AND status='ON_ROAD'${courierClause}
      FOR UPDATE
    `, params);
    if (!active.rowCount) {
      await client.query("ROLLBACK");
      return null;
    }

    const administrativeOverride = source === "ADMIN_PENDING_DELIVERIES_OVERRIDE";
    const progress = (await getDispatchProgressMap([dispatchId], client)).get(Number(dispatchId));
    // Recheck under the dispatch row lock: another request may have appended a
    // pending order after the initial confirmation event.
    if (!administrativeOverride && !progress?.all_orders_resolved) {
      await client.query("ROLLBACK");
      return null;
    }
    const q = await client.query(`
      UPDATE dispatches
      SET status='RELEASED',
          operational_stage=$5,
          returned_at=CASE WHEN $6::boolean THEN NULL ELSE NOW() END,
          returned_by=CASE WHEN $6::boolean THEN NULL ELSE $2::integer END,
          released_at=NOW(),
          released_by=$2,
          return_source=$3,
          return_reason=$4,
          arrival_source=CASE WHEN $6::boolean THEN NULL ELSE $3 END,
          arrival_reason=CASE WHEN $6::boolean THEN NULL ELSE $4 END,
          closed_reason=$4
      WHERE id=$1 AND status='ON_ROAD'
      RETURNING *
    `, [dispatchId, actorUserId, source, reason,
        "COMPLETED", administrativeOverride]);
    // Preserve order locks when the admin releases an unresolved delivery.
    // An administrative exception must not make that order dispatchable again.
    if (!administrativeOverride) {
      await client.query("DELETE FROM active_order_locks WHERE dispatch_id=$1", [dispatchId]);
    }
    await client.query("COMMIT");
    transactionCommitted = true;
    // Audit logs use pool.query: NEVER retain a pool client while requesting another.
    // Under 30-40 concurrent releases this exhausted DB_POOL_MAX and timed out.
    client.release();
    connectionReleased = true;
    await auditBestEffort(actorUserId, source === "ADMIN_PENDING_DELIVERIES_OVERRIDE" ? "DISPATCH_RELEASED_WITH_PENDING_ORDERS" : "DISPATCH_AUTO_COMPLETED", "dispatch", dispatchId, { source, reason });
    emitRealtime("dispatch:changed", { courier_id: q.rows[0]?.courier_id, dispatch_id: q.rows[0]?.id, change: source === "ADMIN_PENDING_DELIVERIES_OVERRIDE" ? "ADMIN_RELEASED_WITH_PENDING" : "COMPLETED" });
    return q.rows[0] || null;
  } catch (e) {
    if (!transactionCommitted) await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    if (!connectionReleased) client.release();
  }
}

async function getSPDate() {
  const q = await pool.query("SELECT to_char(NOW() AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD') AS d");
  return q.rows[0].d;
}

const ATTENDANCE_QR_TTL_MS = Math.max(
  45000,
  Math.min(5 * 60 * 1000, Number(process.env.ATTENDANCE_QR_TTL_MS || 90000))
);

function attendanceQrSecret() {
  return String(process.env.ATTENDANCE_QR_SECRET || sessionSecret);
}

const WORK_SHIFT_CUTOVER_DATE = "2026-09-12";

function createAttendanceQrToken(attendanceDate, shiftCode) {
  const normalizedShift = normalizeShiftCode(shiftCode);
  if (!normalizedShift) {
    const err = new Error("Turno inválido para gerar o QR de presença.");
    err.status = 400;
    err.code = "ATTENDANCE_SHIFT_INVALID";
    throw err;
  }

  const now = Date.now();
  const payload = {
    v: 2,
    p: "courier_attendance",
    d: attendanceDate,
    s: normalizedShift,
    iat: now,
    exp: now + ATTENDANCE_QR_TTL_MS,
    n: crypto.randomUUID()
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", attendanceQrSecret())
    .update(body)
    .digest("base64url");
  return { token: `${body}.${signature}`, payload };
}

async function verifyAttendanceQrToken(token) {
  const value = String(token || "").trim();
  const [body, signature, extra] = value.split(".");
  if (!body || !signature || extra) {
    const err = new Error("QR de presença inválido.");
    err.status = 400;
    err.code = "ATTENDANCE_QR_INVALID";
    throw err;
  }

  const expected = crypto
    .createHmac("sha256", attendanceQrSecret())
    .update(body)
    .digest("base64url");

  const givenBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (givenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(givenBuf, expectedBuf)) {
    const err = new Error("QR de presença inválido.");
    err.status = 400;
    err.code = "ATTENDANCE_QR_INVALID";
    throw err;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    const err = new Error("QR de presença inválido.");
    err.status = 400;
    err.code = "ATTENDANCE_QR_INVALID";
    throw err;
  }

  const payloadShift = normalizeShiftCode(payload?.s);
  if (payload?.v !== 2 || payload?.p !== "courier_attendance" || !validDate(payload?.d) || !payloadShift) {
    const err = new Error("QR de presença inválido.");
    err.status = 400;
    err.code = "ATTENDANCE_QR_INVALID";
    throw err;
  }

  if (!Number.isFinite(Number(payload.exp)) || Date.now() > Number(payload.exp)) {
    const err = new Error("Este QR de presença expirou. Escaneie o QR atual exibido na loja.");
    err.status = 410;
    err.code = "ATTENDANCE_QR_EXPIRED";
    throw err;
  }

  const today = await getSPDate();
  if (payload.d !== today) {
    const err = new Error("Este QR pertence a outro dia de operação.");
    err.status = 409;
    err.code = "ATTENDANCE_QR_WRONG_DAY";
    throw err;
  }

  const currentShift = getCurrentOperationalShift();
  if (!currentShift || currentShift.operational_date !== payload.d || currentShift.shift_code !== payloadShift) {
    const err = new Error("Este QR pertence a outro turno. Escaneie o QR do turno atual.");
    err.status = 409;
    err.code = "ATTENDANCE_QR_WRONG_SHIFT";
    throw err;
  }

  payload.s = payloadShift;
  return payload;
}

function resolveAttendanceViewShift(attendanceDate, requestedShift = null, now = new Date()) {
  const requestedText = String(requestedShift || "").trim();
  const requested = normalizeShiftCode(requestedText);
  if (requestedText && !requested) {
    const err = new Error("Turno inválido.");
    err.status = 400;
    err.code = "ATTENDANCE_SHIFT_INVALID";
    throw err;
  }

  if (!requested && attendanceDate < WORK_SHIFT_CUTOVER_DATE) {
    return { operational_date: attendanceDate, shift_code: null, shift_label: "Legado", legacy: true };
  }

  if (requested) {
    return {
      operational_date: attendanceDate,
      shift_code: requested,
      shift_label: shiftLabel(requested),
      legacy: false
    };
  }

  const sp = getSPDateTime(now);
  if (attendanceDate === sp.date) {
    const active = getCurrentOperationalShift(now);
    if (active) return { ...active, legacy: false };

    const [hour, minute] = sp.time.split(":").map(Number);
    const minutes = hour * 60 + minute;
    const fallbackCode = sp.weekday === 7
      ? "DINNER"
      : minutes < 18 * 60 ? "LUNCH" : "DINNER";

    return {
      operational_date: attendanceDate,
      shift_code: fallbackCode,
      shift_label: shiftLabel(fallbackCode),
      legacy: false
    };
  }

  return {
    operational_date: attendanceDate,
    shift_code: "DINNER",
    shift_label: shiftLabel("DINNER"),
    legacy: false
  };
}

async function getCourierAttendance(courierId, attendanceDate = null, shiftCode = null) {
  const date = attendanceDate || await getSPDate();
  const view = resolveAttendanceViewShift(date, shiftCode);

  if (!view.shift_code) {
    return (await pool.query(`
      SELECT a.id,a.courier_id,a.attendance_date,a.shift_code,a.checked_in_at,a.checkin_method,
             a.checked_in_by,a.admin_reason,a.checked_out_at,a.checked_out_by,a.checkout_reason
      FROM courier_attendance a
      WHERE a.courier_id=$1 AND a.attendance_date=$2::date AND a.shift_code IS NULL
      ORDER BY a.checked_in_at DESC,a.id DESC
      LIMIT 1
    `, [courierId, date])).rows[0] || null;
  }

  return (await pool.query(`
    SELECT a.id,a.courier_id,a.attendance_date,a.shift_code,a.checked_in_at,a.checkin_method,
           a.checked_in_by,a.admin_reason,a.checked_out_at,a.checked_out_by,a.checkout_reason
    FROM courier_attendance a
    WHERE a.courier_id=$1 AND a.attendance_date=$2::date AND a.shift_code=$3
    LIMIT 1
  `, [courierId, date, view.shift_code])).rows[0] || null;
}

async function requireCourierAttendance(courierId, at = new Date()) {
  const shift = getCurrentOperationalShift(at);
  if (!shift) {
    const err = new Error("A hamburgueria está entre turnos. Novas saídas ficam bloqueadas até o próximo turno.");
    err.status = 409;
    err.code = "OUTSIDE_OPERATIONAL_SHIFT";
    throw err;
  }

  const attendance = await getCourierAttendance(courierId, shift.operational_date, shift.shift_code);
  if (!attendance) {
    const err = new Error(`Confirme sua presença no turno de ${shift.shift_label} antes de registrar uma saída.`);
    err.status = 403;
    err.code = "ATTENDANCE_REQUIRED";
    err.attendance_date = shift.operational_date;
    err.shift_code = shift.shift_code;
    throw err;
  }
  if (attendance.checked_out_at) {
    const err = new Error(`Seu expediente de ${shift.shift_label} foi encerrado pelo Admin. Novas saídas estão bloqueadas neste turno.`);
    err.status = 403;
    err.code = "SHIFT_ENDED";
    err.attendance_date = shift.operational_date;
    err.shift_code = shift.shift_code;
    err.checked_out_at = attendance.checked_out_at;
    throw err;
  }
  return attendance;
}

function validDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
}

function validMonth(v) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v || ""));
}

function extractGoogleSpreadsheetId(value) {
  const raw=String(value||'').trim();
  const fromUrl=raw.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)?.[1];
  const id=fromUrl||(/^[a-zA-Z0-9_-]{20,}$/.test(raw)?raw:'');
  if(!id)throw Object.assign(new Error('Informe um link válido do Google Planilhas.'),{status:400,code:'PAYMENT_SHEET_URL_INVALID'});
  return id;
}

function googleSpreadsheetUrl(id) {
  return id?`https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`:null;
}

function paymentMonthRange(month, today) {
  if (!validMonth(month)) throw Object.assign(new Error("Mês inválido. Use AAAA-MM."), { status:400, code:"PAYMENT_MONTH_INVALID" });
  const start=`${month}-01`;
  if (start > `${today.slice(0,7)}-01`) throw Object.assign(new Error("Selecione o mês atual ou um mês anterior."), { status:400, code:"PAYMENT_MONTH_FUTURE" });
  const end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
  return {start,end,through:end<today?end:today};
}

function parseMoneyValue(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return Number(fallback);
  const normalized = String(value).trim().replace(",", ".");
  const n = Number(normalized);
  if (!Number.isFinite(n)) return Number(fallback);
  return Math.round(n * 100) / 100;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function paymentStatusLabel(status) {
  return status === "PAID" ? "PAGO" : status === "REVIEWED" ? "CONFERIDO" : "EM ABERTO";
}

const PIX_TYPES = new Set(["CPF","Celular","E-mail","Chave aleatória"]);

// Nomes de pessoas aparecem no painel administrativo. Além do escape feito na
// interface, o servidor recusa caracteres de marcação e de controle como
// segunda camada de defesa contra XSS armazenado. Apóstrofo continua permitido
// (ex.: D'Ávila).
function personNameError(name, missingMessage) {
  if (name.length < 3) return missingMessage;
  if (name.length > 80) return "O nome deve ter no máximo 80 caracteres.";
  if (/[<>\u0000-\u001F\u007F]/.test(name)) return "O nome contém caracteres não permitidos.";
  return null;
}

function normalizePixInput(body = {}) {
  const key = String(body.pix_key || "").trim().slice(0, 220);
  const type = String(body.pix_type || "").trim().slice(0, 40);
  const holder = String(body.pix_holder_name || "").trim().slice(0, 160);

  const hasAny = !!(key || type || holder);
  if (!hasAny) return { pix_key: null, pix_type: null, pix_holder_name: null, empty: true };

  if (!key || !type || !holder) {
    throw Object.assign(new Error("Informe titular, tipo de chave e chave PIX."), { status: 400 });
  }
  if (!PIX_TYPES.has(type)) {
    throw Object.assign(new Error("Tipo de chave PIX inválido."), { status: 400 });
  }
  if (holder.length < 3) {
    throw Object.assign(new Error("Informe o nome do titular do PIX."), { status: 400 });
  }
  if (key.length < 3) {
    throw Object.assign(new Error("Informe uma chave PIX válida."), { status: 400 });
  }

  return { pix_key: key, pix_type: type, pix_holder_name: holder, empty: false };
}

function normalizedPixStatus(value, hasKey = false) {
  const status = String(value || "").trim().toUpperCase();
  if (["NONE","PENDING","VERIFIED"].includes(status)) return status;
  return hasKey ? "VERIFIED" : "NONE";
}

function pixStatusLabel(status) {
  return status === "VERIFIED" ? "VERIFICADO" : status === "PENDING" ? "AGUARDANDO CONFIRMAÇÃO" : "NÃO CADASTRADO";
}

async function savePixHistory({
  courierId,
  pixKey = null,
  pixType = null,
  holderName = null,
  status = "NONE",
  source,
  changedBy = null,
  verifiedAt = null,
  verifiedBy = null
}) {
  await pool.query(`
    INSERT INTO courier_pix_history(
      courier_id,pix_key,pix_type,pix_holder_name,pix_status,source,
      changed_by,verified_at,verified_by
    )
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
  `, [courierId,pixKey,pixType,holderName,status,source,changedBy,verifiedAt,verifiedBy]);
}

function isFriSun(date) {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 5 || d === 6 || d === 0;
}

function paymentShiftForRequest(date, requestedShift = null) {
  if (date < WORK_SHIFT_CUTOVER_DATE) return null;
  const raw = String(requestedShift || '').trim();
  if (!raw) return null;
  const shift = normalizeShiftCode(raw);
  if (!shift) throw Object.assign(new Error('Turno de pagamento inválido.'), { status:400, code:'PAYMENT_SHIFT_INVALID' });
  if (shift === 'LUNCH' && new Date(`${date}T12:00:00Z`).getUTCDay() === 0) {
    throw Object.assign(new Error('Domingo não possui turno de almoço.'), { status:400, code:'PAYMENT_SHIFT_NOT_AVAILABLE' });
  }
  return shift;
}

async function getPaymentRateRule(date) {
  const q = await pool.query(`
    SELECT id,effective_from,per_delivery,base_mon_thu,base_fri_sun,
           lunch_mon_thu,lunch_fri_sun,dinner_mon_thu,dinner_fri_sun,rain_bonus,created_at
    FROM payment_rate_rules WHERE effective_from <= $1::date
    ORDER BY effective_from DESC,id DESC LIMIT 1
  `,[date]);
  const fallback={ id:null,effective_from:'2000-01-01',...defaultShiftPaymentRule(),base_mon_thu:60,base_fri_sun:75,created_at:null };
  const r=q.rows[0]||fallback;
  return {
    id:r.id,effective_from:r.effective_from,per_delivery:Number(r.per_delivery ?? 6),
    base_mon_thu:Number(r.base_mon_thu ?? 60),base_fri_sun:Number(r.base_fri_sun ?? 75),
    lunch_mon_thu:Number(r.lunch_mon_thu ?? 45),lunch_fri_sun:Number(r.lunch_fri_sun ?? 55),
    dinner_mon_thu:Number(r.dinner_mon_thu ?? 60),dinner_fri_sun:Number(r.dinner_fri_sun ?? 75),
    rain_bonus:Number(r.rain_bonus ?? 10),created_at:r.created_at||null
  };
}

function calculatePaymentAmounts({ date, shiftCode=null, deliveryCount, rule, worked=null, rain=false, tip=0, discount=0, adjustment=0, longeCount=0 }) {
  if (shiftCode) return calculateShiftPayment({date,shiftCode,deliveryCount,rule,worked,rain,tip,discount,adjustment,longeCount});
  const count=Math.max(0,Number(deliveryCount)||0);
  const perDelivery=roundMoney(rule?.per_delivery||0);
  const base=count>0?roundMoney(isFriSun(date)?rule?.base_fri_sun||0:rule?.base_mon_thu||0):0;
  const tipAmount=roundMoney(tip),discountAmount=Math.max(0,roundMoney(discount)),adjustmentAmount=roundMoney(adjustment);
  return {shift_code:null,shift_label:'Legado',worked:count>0,delivery_count:count,normal_count:count,longe_count:0,longe_unit_amount:longeUnitAmount(perDelivery),longe_extra_amount:0,per_delivery:perDelivery,base_amount:base,rain:false,rain_bonus:0,
    tip_amount:tipAmount,discount_amount:discountAmount,adjustment_amount:adjustmentAmount,
    total_amount:roundMoney(count*perDelivery+base+tipAmount-discountAmount+adjustmentAmount)};
}

async function getCourierDeliveryCount(courierId,date,shiftCode=null,client=pool) {
  const shift=['LUNCH','DINNER'].includes(String(shiftCode||'').trim().toUpperCase())?String(shiftCode).trim().toUpperCase():null;
  const q=shift?await client.query(`SELECT COUNT(o.id)::int AS c FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE d.courier_id=$1 AND d.operational_date=$2::date AND d.shift_code=$3`,[courierId,date,shift])
    :await client.query(`SELECT COUNT(o.id)::int AS c FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE d.courier_id=$1 AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$2::date`,[courierId,date]);
  return Number(q.rows[0]?.c||0);
}

// LONGE do turno: só pedidos com saída em modo ATIVO entram no pagamento; os de
// teste e os sem localização aparecem apenas como informação para o admin.
const LONGE_COUNT_COLUMNS=`COUNT(o.id) FILTER (WHERE lg.longe AND lg.rule_mode='ACTIVE')::int longe_count,
  COUNT(o.id) FILTER (WHERE lg.longe AND lg.rule_mode='TEST')::int longe_test_count,
  COUNT(o.id) FILTER (WHERE lg.rule_mode IN ('TEST','ACTIVE') AND lg.auto_status='NO_LOCATION' AND lg.manual_longe IS NULL)::int longe_unknown_count,
  COALESCE(BOOL_OR(lg.rule_mode='ACTIVE'),FALSE) longe_rule_active,COALESCE(BOOL_OR(lg.rule_mode='TEST'),FALSE) longe_rule_test`;
function longeCountsFrom(row){
  return {longe_count:Number(row?.longe_count||0),longe_test_count:Number(row?.longe_test_count||0),longe_unknown_count:Number(row?.longe_unknown_count||0),
    longe_rule_active:row?.longe_rule_active===true,longe_rule_test:row?.longe_rule_test===true};
}
async function getCourierLongeCounts(courierId,date,shiftCode=null,client=pool) {
  const shift=['LUNCH','DINNER'].includes(String(shiftCode||'').trim().toUpperCase())?String(shiftCode).trim().toUpperCase():null;
  if(!shift)return longeCountsFrom(null);
  const q=await client.query(`SELECT ${LONGE_COUNT_COLUMNS} FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
    LEFT JOIN dispatch_order_longe lg ON lg.dispatch_order_id=o.id WHERE d.courier_id=$1 AND d.operational_date=$2::date AND d.shift_code=$3`,[courierId,date,shift]);
  return longeCountsFrom(q.rows[0]);
}

async function courierWorkedShift(courierId,date,shiftCode,liveCount=0,client=pool) {
  if (!shiftCode) return Number(liveCount)>0;
  if (Number(liveCount)>0) return true;
  const q=await client.query(`SELECT 1 FROM courier_attendance WHERE courier_id=$1 AND attendance_date=$2::date AND shift_code=$3 LIMIT 1`,[courierId,date,shiftCode]);
  return q.rowCount>0;
}

async function buildPaymentRow(courier,payment,date,rule,liveCount=null,shiftCode=null,worked=null,liveLonge=null) {
  const shift=normalizeShiftCode(payment?.shift_code||shiftCode);
  const status=payment?.status||'OPEN',locked=status==='REVIEWED'||status==='PAID',pixLocked=status==='PAID';
  const count=locked&&payment?.delivery_count_snapshot!=null?Number(payment.delivery_count_snapshot):Number(liveCount??await getCourierDeliveryCount(courier.id,date,shift));
  const didWork=worked===null?await courierWorkedShift(courier.id,date,shift,count):!!worked;
  const longeInfo=liveLonge||await getCourierLongeCounts(courier.id,date,shift);
  const frozen=locked&&payment?.total_snapshot!=null;
  // Turno conferido/pago mantém as longas congeladas no fechamento (antes da regra = 0).
  const frozenLonge=Math.min(count,Number(payment?.longe_count_snapshot||0)),frozenPer=Number(payment?.per_delivery_snapshot||0);
  const frozenUnit=payment?.longe_unit_snapshot!=null?Number(payment.longe_unit_snapshot):longeUnitAmount(frozenPer);
  const calc=frozen?{
    shift_code:shift,shift_label:shift?shiftLabel(shift):'Legado',worked:didWork,delivery_count:count,
    normal_count:count-frozenLonge,longe_count:frozenLonge,longe_unit_amount:frozenUnit,longe_extra_amount:roundMoney(frozenLonge*(frozenUnit-frozenPer)),
    per_delivery:frozenPer,base_amount:Number(payment.base_snapshot||0),
    rain:!!payment.rain,rain_bonus:Number(payment.rain_bonus_snapshot||0),tip_amount:Number(payment.tip_amount||0),
    discount_amount:Number(payment.discount_amount||0),adjustment_amount:Number(payment.adjustment_amount||0),total_amount:Number(payment.total_snapshot||0)
  }:calculatePaymentAmounts({date,shiftCode:shift,deliveryCount:count,rule,worked:didWork,rain:!!payment?.rain,tip:payment?.tip_amount||0,discount:payment?.discount_amount||0,adjustment:payment?.adjustment_amount||0,longeCount:longeInfo.longe_count});
  const currentPixStatus=normalizedPixStatus(courier.pix_status,!!courier.pix_key);
  const lockedPixStatus=normalizedPixStatus(payment?.pix_status_snapshot,!!payment?.pix_key_snapshot);
  return {id:payment?.id||null,payment_date:date,courier_id:courier.id,courier_name:courier.name,nickname:courier.nickname||null,username:courier.username,
    shift_code:shift,shift_label:shift?shiftLabel(shift):'Legado',
    pix_key:pixLocked?(payment?.pix_key_snapshot??courier.pix_key??null):(courier.pix_key||null),pix_type:pixLocked?(payment?.pix_type_snapshot??courier.pix_type??null):(courier.pix_type||null),
    pix_holder_name:pixLocked?(payment?.pix_holder_name_snapshot??courier.pix_holder_name??null):(courier.pix_holder_name||null),
    pix_status:pixLocked?lockedPixStatus:currentPixStatus,pix_status_label:pixStatusLabel(pixLocked?lockedPixStatus:currentPixStatus),...calc,
    payment_method:payment?.payment_method||'',status,status_label:paymentStatusLabel(status),notes:payment?.notes||'',reviewed_at:payment?.reviewed_at||null,paid_at:payment?.paid_at||null,
    longe_test_count:frozen?0:longeInfo.longe_test_count,longe_unknown_count:frozen?0:longeInfo.longe_unknown_count,
    longe_rule_active:longeInfo.longe_rule_active,longe_rule_test:longeInfo.longe_rule_test,
    locked,rate_effective_from:rule?.effective_from||null};
}

async function getCourierPaymentPeriodShifts(courier,startDate,endDate) {
  const legacyRows=(await pool.query(`WITH deliveries AS (SELECT (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date payment_date,COUNT(o.id)::int delivery_count FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id WHERE d.courier_id=$1 AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2::date AND LEAST($3::date,($4::date-1)) GROUP BY 1), worked AS (SELECT payment_date FROM deliveries UNION SELECT payment_date FROM courier_payments WHERE courier_id=$1 AND shift_code IS NULL AND payment_date BETWEEN $2::date AND LEAST($3::date,($4::date-1))) SELECT to_char(w.payment_date,'YYYY-MM-DD') summary_date,NULL::text shift_code,COALESCE(d.delivery_count,0)::int live_delivery_count,p.* FROM worked w LEFT JOIN deliveries d ON d.payment_date=w.payment_date LEFT JOIN courier_payments p ON p.courier_id=$1 AND p.payment_date=w.payment_date AND p.shift_code IS NULL ORDER BY w.payment_date`,[courier.id,startDate,endDate,WORK_SHIFT_CUTOVER_DATE])).rows;
  const rows=(await pool.query(`WITH deliveries AS (
      SELECT d.operational_date AS payment_date,d.shift_code,COUNT(o.id)::int delivery_count,${LONGE_COUNT_COLUMNS} FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
      LEFT JOIN dispatch_order_longe lg ON lg.dispatch_order_id=o.id
      WHERE d.courier_id=$1 AND d.operational_date BETWEEN GREATEST($2::date,$4::date) AND $3::date AND d.shift_code IS NOT NULL GROUP BY 1,2
    ), worked AS (
      SELECT attendance_date AS payment_date,shift_code FROM courier_attendance WHERE courier_id=$1 AND attendance_date BETWEEN GREATEST($2::date,$4::date) AND $3::date AND shift_code IS NOT NULL
      UNION SELECT payment_date,shift_code FROM deliveries
      UNION SELECT payment_date,shift_code FROM courier_payments WHERE courier_id=$1 AND payment_date BETWEEN GREATEST($2::date,$4::date) AND $3::date AND shift_code IS NOT NULL
    ) SELECT p.*,to_char(w.payment_date,'YYYY-MM-DD') summary_date,w.shift_code,COALESCE(d.delivery_count,0)::int live_delivery_count,
      d.longe_count,d.longe_test_count,d.longe_unknown_count,d.longe_rule_active,d.longe_rule_test
      FROM worked w LEFT JOIN deliveries d ON d.payment_date=w.payment_date AND d.shift_code=w.shift_code
      LEFT JOIN courier_payments p ON p.courier_id=$1 AND p.payment_date=w.payment_date AND p.shift_code=w.shift_code ORDER BY w.payment_date,w.shift_code`,[courier.id,startDate,endDate,WORK_SHIFT_CUTOVER_DATE])).rows;
  const rules=(await pool.query(`SELECT id,to_char(effective_from,'YYYY-MM-DD') effective_from,per_delivery,base_mon_thu,base_fri_sun,lunch_mon_thu,lunch_fri_sun,dinner_mon_thu,dinner_fri_sun,rain_bonus,created_at
    FROM payment_rate_rules WHERE effective_from <= $1::date ORDER BY effective_from DESC,id DESC`,[endDate])).rows.map(r=>({
      ...r,per_delivery:Number(r.per_delivery),base_mon_thu:Number(r.base_mon_thu),base_fri_sun:Number(r.base_fri_sun),lunch_mon_thu:Number(r.lunch_mon_thu??45),lunch_fri_sun:Number(r.lunch_fri_sun??55),dinner_mon_thu:Number(r.dinner_mon_thu??60),dinner_fri_sun:Number(r.dinner_fri_sun??75),rain_bonus:Number(r.rain_bonus??10)}));
  rows.unshift(...legacyRows);
  const out=[]; for(const row of rows){const rule=rules.find(r=>r.effective_from<=row.summary_date)||{effective_from:'2000-01-01',...defaultShiftPaymentRule(),base_mon_thu:60,base_fri_sun:75};
    out.push(await buildPaymentRow(courier,row.id?row:null,row.summary_date,rule,Number(row.live_delivery_count||0),row.shift_code,true,longeCountsFrom(row)));}
  return out;
}

function summarizeCourierPaymentShifts(rows){
  return {total_amount:roundMoney(rows.reduce((s,r)=>s+Number(r.total_amount||0),0)),delivery_count:rows.reduce((s,r)=>s+Number(r.delivery_count||0),0),
    worked_shifts:rows.filter(r=>r.worked).length,worked_days:new Set(rows.filter(r=>r.worked).map(r=>r.payment_date)).size,paid_shifts:rows.filter(r=>r.status==='PAID').length};
}

async function getPaymentRows(date,requestedShift=null){
  const shift=paymentShiftForRequest(date,requestedShift),rule=await getPaymentRateRule(date);
  if(date<WORK_SHIFT_CUTOVER_DATE){
    const rows=(await pool.query(`WITH deliveries AS (SELECT d.courier_id,COUNT(o.id)::int delivery_count FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
      WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$1::date GROUP BY d.courier_id)
      SELECT u.*,COALESCE(del.delivery_count,0)::int live_delivery_count,p.id payment_id,p.* FROM users u LEFT JOIN deliveries del ON del.courier_id=u.id
      LEFT JOIN courier_payments p ON p.courier_id=u.id AND p.payment_date=$1::date AND p.shift_code IS NULL WHERE u.role='courier' AND (COALESCE(del.delivery_count,0)>0 OR p.id IS NOT NULL) ORDER BY u.name`,[date])).rows;
    const out=[];for(const r of rows)out.push(await buildPaymentRow(r,r.payment_id?r:null,date,rule,Number(r.live_delivery_count||0),null));return {rule,rows:out,shift_code:null,shift_label:'Legado'};
  }
  const params=[date,shift];
  const rows=(await pool.query(`WITH deliveries AS (SELECT d.courier_id,d.shift_code,COUNT(o.id)::int delivery_count,${LONGE_COUNT_COLUMNS} FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
      LEFT JOIN dispatch_order_longe lg ON lg.dispatch_order_id=o.id
      WHERE d.operational_date=$1::date AND ($2::text IS NULL OR d.shift_code=$2) GROUP BY d.courier_id,d.shift_code),
    worked AS (SELECT courier_id,shift_code FROM courier_attendance WHERE attendance_date=$1::date AND shift_code IS NOT NULL AND ($2::text IS NULL OR shift_code=$2)
      UNION SELECT courier_id,shift_code FROM deliveries UNION SELECT courier_id,shift_code FROM courier_payments WHERE payment_date=$1::date AND shift_code IS NOT NULL AND ($2::text IS NULL OR shift_code=$2))
    SELECT u.id,u.name,u.username,u.nickname,u.pix_key,u.pix_type,u.pix_holder_name,u.pix_status,w.shift_code,COALESCE(d.delivery_count,0)::int live_delivery_count,
      d.longe_count,d.longe_test_count,d.longe_unknown_count,d.longe_rule_active,d.longe_rule_test,
      p.id payment_id,p.tip_amount,p.discount_amount,p.adjustment_amount,p.payment_method,p.status,p.notes,p.rain,p.delivery_count_snapshot,p.per_delivery_snapshot,p.base_snapshot,p.rain_bonus_snapshot,p.total_snapshot,p.longe_count_snapshot,p.longe_unit_snapshot,
      p.pix_key_snapshot,p.pix_type_snapshot,p.pix_holder_name_snapshot,p.pix_status_snapshot,p.reviewed_at,p.paid_at
    FROM worked w JOIN users u ON u.id=w.courier_id LEFT JOIN deliveries d ON d.courier_id=w.courier_id AND d.shift_code=w.shift_code
    LEFT JOIN courier_payments p ON p.courier_id=w.courier_id AND p.payment_date=$1::date AND p.shift_code=w.shift_code WHERE u.role='courier' ORDER BY u.name,w.shift_code`,params)).rows;
  const out=[];for(const r of rows)out.push(await buildPaymentRow(r,r.payment_id?r:null,date,rule,Number(r.live_delivery_count||0),r.shift_code,true,longeCountsFrom(r)));
  return {rule,rows:out,shift_code:shift,shift_label:shift?shiftLabel(shift):'Todos os turnos'};
}

async function getAdminMonthlyPaymentRows(month) {
  const today=await getSPDate();
  const {start,end,through}=paymentMonthRange(month,today);
  const couriers=(await pool.query(`
    SELECT DISTINCT u.id,u.name,u.username,u.nickname,u.pix_key,u.pix_type,u.pix_holder_name,u.pix_status
    FROM users u
    WHERE u.role='courier' AND (
      EXISTS (SELECT 1 FROM courier_attendance a WHERE a.courier_id=u.id AND a.attendance_date BETWEEN $1::date AND $2::date)
      OR EXISTS (SELECT 1 FROM courier_payments p WHERE p.courier_id=u.id AND p.payment_date BETWEEN $1::date AND $2::date)
      OR EXISTS (SELECT 1 FROM dispatches d WHERE d.courier_id=u.id AND (
        d.operational_date BETWEEN $1::date AND $2::date
        OR (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1::date AND $2::date
      ))
    )
    ORDER BY u.name
  `,[start,through])).rows;
  const rows=[];
  for(let index=0;index<couriers.length;index+=5){
    const batch=await Promise.all(couriers.slice(index,index+5).map(courier=>getCourierPaymentPeriodShifts(courier,start,through)));
    rows.push(...batch.flat());
  }
  rows.sort((a,b)=>String(a.payment_date).localeCompare(String(b.payment_date))||String(a.courier_name).localeCompare(String(b.courier_name),'pt-BR')||String(a.shift_code||'').localeCompare(String(b.shift_code||'')));
  const summary=rows.reduce((acc,row)=>{
    acc.deliveries+=Number(row.delivery_count||0);
    acc.longe+=Number(row.longe_count||0);
    acc.total=roundMoney(acc.total+Number(row.total_amount||0));
    acc.courierIds.add(Number(row.courier_id));
    acc.shifts+=1;
    if(row.status==='PAID'){acc.paid=roundMoney(acc.paid+Number(row.total_amount||0));acc.paidCount+=1}
    else acc.pending=roundMoney(acc.pending+Number(row.total_amount||0));
    return acc;
  },{courierIds:new Set(),shifts:0,deliveries:0,longe:0,total:0,paid:0,pending:0,paidCount:0});
  summary.couriers=summary.courierIds.size;
  delete summary.courierIds;
  return {month,start,end,through,rows,summary};
}

// Domínio principal do app (ex.: app.suaempresa.com.br). Vazio = desligado.
// Com ele definido, quem abre o app por outro endereço (ex.: o .onrender.com)
// é levado ao principal pelo próprio navegador, só depois que as saídas
// guardadas sem internet foram enviadas. API e tempo real seguem nos dois.
const CANONICAL_HOST = (() => {
  const host = String(process.env.CANONICAL_HOST || "").trim().toLowerCase();
  if (!host) return null;
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    console.warn("CANONICAL_HOST ignorado: informe só o domínio, sem https:// nem caminho.");
    return null;
  }
  return host;
})();

app.get("/api/public/config", asyncRoute(async (req, res) => {
  res.json({
    canonicalHost: CANONICAL_HOST,
    registrationEnabled: (await getSetting("public_registration_enabled", "true")) === "true",
    version: VERSION,
    environment: APP_ENV,
    stagingSafeMode: STAGING_SAFE_MODE,
    ...publicSuspension(OPERATION_SUSPENSION)
  });
}));

await installPasswordRecovery({ app, pool, asyncRoute, auth, adminOnly, audit, sessionSecret });

app.post("/api/login", loginIpBurstLimiter, loginLimiter, asyncRoute(async (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const q = await pool.query("SELECT * FROM users WHERE username=$1", [username]);
  const user = q.rows[0];

  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    await audit(null, "LOGIN_FAILED", "security", null, { username, ...requestMeta(req) });
    return res.status(401).json({ error: "Usuário ou senha inválidos." });
  }
  if (!user.active) return res.status(403).json({ error: "Este usuário está desativado. Procure o administrador." });
  if (user.role === "courier" && user.approval_status === "PENDING") {
    return res.status(403).json({ error: "Seu cadastro está aguardando aprovação do administrador." });
  }
  if (user.role === "courier" && user.approval_status === "REJECTED") {
    return res.status(403).json({ error: "Seu cadastro não foi aprovado. Procure o administrador." });
  }

  await new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
  req.session.user = {
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role
  };

  await audit(user.id, "LOGIN", "user", user.id, requestMeta(req));
  res.json({
    user: {
      ...req.session.user,
      mustChangePassword: !!user.must_change_password
    },
    server_now: new Date().toISOString()
  });
}));

app.post("/api/register", registrationLimiter, asyncRoute(async (req, res) => {
  const registrationEnabled = (await getSetting("public_registration_enabled", "true")) === "true";
  if (!registrationEnabled) {
    return res.status(403).json({ error: "O cadastro público está desativado. Procure o administrador." });
  }

  const name = String(req.body.name || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  const nameError = personNameError(name, "Informe o nome completo.");
  if (nameError) return res.status(400).json({ error: nameError });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
    return res.status(400).json({ error: "Usuário deve ter 3 a 30 caracteres: letras, números, ponto, hífen ou underline." });
  }
  if (password.length < 8) return res.status(400).json({ error: "A senha deve ter pelo menos 8 caracteres." });

  try {
    const result = await pool.query(
      `INSERT INTO users(name,username,password_hash,role,approval_status,active,must_change_password)
       VALUES($1,$2,$3,'courier','PENDING',true,false)
       RETURNING id,name,username,role,active,approval_status`,
      [name, username, await bcrypt.hash(password, 12)]
    );
    const user = result.rows[0];
    await audit(user.id, "PUBLIC_REGISTRATION_PENDING", "user", user.id, requestMeta(req));
    await createNotification({
      type: "REGISTRATION_PENDING",
      severity: "info",
      title: "Novo cadastro aguardando aprovação",
      message: `${user.name} (@${user.username}) solicitou acesso ao DespacheFull.`,
      courierId: user.id,
      uniqueKey: `registration:${user.id}`
    });
    emitRealtime("courier:changed");
    res.status(201).json({
      user,
      message: "Cadastro recebido. Aguarde a aprovação do administrador."
    });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Esse usuário já existe." });
    throw e;
  }
}));

app.post("/api/logout", auth, asyncRoute(async (req, res) => {
  const userId = req.session.user.id;
  const socketId = String(req.body?.socket_id || "").trim();

  await audit(userId, "LOGOUT", "user", userId, requestMeta(req));
  await new Promise(resolve => req.session.destroy(() => resolve()));
  disconnectSocketForUser(socketId, userId);

  res.json({ ok: true });
}));

app.get("/api/me", auth, asyncRoute(async (req, res) => {
  const user = await currentUser(req.session.user.id);
  if (!user || !user.active) return res.status(401).json({ error: "Sessão inválida." });

  res.json({
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      role: user.role,
      mustChangePassword: !!user.must_change_password
    },
    server_now: new Date().toISOString()
  });
}));

app.post("/api/account/password", auth, asyncRoute(async (req, res) => {
  const currentPassword = String(req.body.current_password || "");
  const newPassword = String(req.body.new_password || "");

  if (newPassword.length < 8) {
    return res.status(400).json({ error: "A nova senha deve ter pelo menos 8 caracteres." });
  }

  const user = await currentUser(req.session.user.id);
  if (!user || !(await bcrypt.compare(currentPassword, user.password_hash))) {
    await audit(req.session.user.id, "PASSWORD_CHANGE_FAILED", "security", req.session.user.id, requestMeta(req));
    return res.status(400).json({ error: "Senha atual incorreta." });
  }
  if (await bcrypt.compare(newPassword, user.password_hash)) {
    return res.status(400).json({ error: "A nova senha deve ser diferente da senha atual." });
  }

  await pool.query(
    "UPDATE users SET password_hash=$1,must_change_password=false WHERE id=$2",
    [await bcrypt.hash(newPassword, 12), user.id]
  );

  const revoked = await revokeOtherUserSessions(user.id, req.sessionID);
  await audit(user.id, "PASSWORD_CHANGED", "user", user.id, {
    ...requestMeta(req),
    other_sessions_revoked: revoked.sessions,
    other_sockets_disconnected: revoked.sockets
  });
  res.json({
    ok: true,
    message: revoked.sessions
      ? "Senha alterada com sucesso. Os acessos abertos em outros aparelhos foram encerrados."
      : "Senha alterada com sucesso.",
    other_sessions_revoked: revoked.sessions
  });
}));


app.post("/api/presence", auth, asyncRoute(async (req, res) => {
  await touchPresence(
    req.session.user.id,
    req.session.user.role === "courier" ? "COURIER_WEB" : "ADMIN_WEB"
  );
  res.json({ ok: true, server_now: new Date().toISOString() });
}));

app.get("/api/admin/attendance/qr", auth, adminOnly, asyncRoute(async (req, res) => {
  const shift = getCurrentOperationalShift();
  if (!shift) {
    return res.status(409).json({
      error: "Nenhum turno de operação está aberto neste momento.",
      code: "OUTSIDE_OPERATIONAL_SHIFT",
      server_now: new Date().toISOString()
    });
  }

  const { token, payload } = createAttendanceQrToken(shift.operational_date, shift.shift_code);
  const baseUrl = `${req.protocol}://${req.get("host")}`;
  const checkinUrl = new URL("/", baseUrl);
  checkinUrl.searchParams.set("attendance_token", token);

  res.json({
    date: shift.operational_date,
    shift_code: shift.shift_code,
    shift_label: shift.shift_label,
    starts_at: shift.starts_at,
    ends_at: shift.ends_at,
    url: checkinUrl.toString(),
    expires_at: new Date(payload.exp).toISOString(),
    refresh_after_ms: 30000,
    server_now: new Date().toISOString()
  });
}));
app.get("/api/admin/attendance", auth, adminOnly, asyncRoute(async (req, res) => {
  const date = validDate(req.query.date) ? String(req.query.date) : await getSPDate();
  let attendanceView;
  try {
    attendanceView = resolveAttendanceViewShift(date, req.query.shift_code || req.query.shift || null);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code || "ATTENDANCE_SHIFT_INVALID" });
  }

  const rows = (await pool.query(`
    SELECT
      u.id AS courier_id,u.name,u.username,u.nickname,u.active,u.approval_status,
      a.id AS attendance_id,a.attendance_date,a.checked_in_at,a.checkin_method,
      a.admin_reason,admin_u.name AS checked_in_by_name,
      a.checked_out_at,a.checkout_reason,checkout_admin.name AS checked_out_by_name,
      p.last_seen_at,
      (p.last_seen_at >= NOW()-INTERVAL '150 seconds') AS is_online,
      active_dispatch.id AS active_dispatch_id,
      active_dispatch.operational_stage,
      active_dispatch.departed_at,
      active_dispatch.returning_at
    FROM users u
    LEFT JOIN courier_attendance a
      ON a.courier_id=u.id AND a.attendance_date=$1::date
     AND (($2::text IS NULL AND a.shift_code IS NULL) OR a.shift_code=$2::text)
    LEFT JOIN users admin_u ON admin_u.id=a.checked_in_by
    LEFT JOIN users checkout_admin ON checkout_admin.id=a.checked_out_by
    LEFT JOIN user_presence p ON p.user_id=u.id
    LEFT JOIN LATERAL (
      SELECT d.id,d.operational_stage,d.departed_at,d.returning_at
      FROM dispatches d
      WHERE d.courier_id=u.id AND d.status='ON_ROAD'
      ORDER BY d.departed_at DESC,d.id DESC
      LIMIT 1
    ) active_dispatch ON TRUE
    WHERE u.role='courier'
      AND u.active=true
      AND u.approval_status='APPROVED'
    ORDER BY
      CASE WHEN a.id IS NOT NULL THEN 0 ELSE 1 END,
      a.checked_in_at NULLS LAST,
      u.name
  `, [date, attendanceView.shift_code])).rows.map(r => ({
    ...r,
    attended: !!r.attendance_id,
    ended: !!r.checked_out_at,
    present: !!r.attendance_id && !r.checked_out_at,
    outside: !!r.attendance_id && !r.checked_out_at && !!r.active_dispatch_id,
    available: !!r.attendance_id && !r.checked_out_at && !r.active_dispatch_id
  }));

  const attended = rows.filter(r => r.attended).length;
  const present = rows.filter(r => r.present).length;
  const outside = rows.filter(r => r.outside).length;
  const ended = rows.filter(r => r.ended).length;

  res.json({
    date,
    shift_code: attendanceView.shift_code,
    shift_label: attendanceView.shift_label,
    legacy: attendanceView.legacy,
    summary: {
      eligible: rows.length,
      attended,
      present,
      outside,
      available: Math.max(0, present - outside),
      ended,
      absent: Math.max(0, rows.length - attended)
    },
    rows,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/admin/attendance/checkin", auth, adminOnly, asyncRoute(async (req, res) => {
  const courierId = Number(req.body.courier_id);
  const reason = String(req.body.reason || "").trim().slice(0, 250);
  if (!Number.isInteger(courierId) || courierId < 1) {
    return res.status(400).json({ error: "Selecione um motoboy." });
  }
  if (reason.length < 3) {
    return res.status(400).json({ error: "Informe o motivo da presença manual." });
  }

  const shift = getCurrentOperationalShift();
  if (!shift) {
    return res.status(409).json({
      error: "Nenhum turno está aberto para registrar presença agora.",
      code: "OUTSIDE_OPERATIONAL_SHIFT"
    });
  }

  const courier = (await pool.query(`
    SELECT id,name,active,approval_status
    FROM users
    WHERE id=$1 AND role='courier'
    LIMIT 1
  `, [courierId])).rows[0];

  if (!courier) return res.status(404).json({ error: "Motoboy não encontrado." });
  if (!courier.active || courier.approval_status !== "APPROVED") {
    return res.status(409).json({ error: "O motoboy precisa estar ativo e aprovado." });
  }

  const inserted = await pool.query(`
    INSERT INTO courier_attendance(
      courier_id,attendance_date,shift_code,checked_in_at,checkin_method,checked_in_by,admin_reason
    )
    VALUES($1,$2::date,$3,NOW(),'ADMIN_MANUAL',$4,$5)
    ON CONFLICT DO NOTHING
    RETURNING *
  `, [courierId, shift.operational_date, shift.shift_code, req.session.user.id, reason]);

  const attendance = inserted.rows[0] || await getCourierAttendance(courierId, shift.operational_date, shift.shift_code);
  if (!inserted.rowCount && attendance?.checked_out_at) {
    return res.status(409).json({
      error: `${courier.name} teve o expediente de ${shift.shift_label} encerrado. A presença manual não reabre turno encerrado.`,
      code: "SHIFT_ENDED",
      shift_code: shift.shift_code,
      checked_out_at: attendance.checked_out_at,
      server_now: new Date().toISOString()
    });
  }

  if (inserted.rowCount) {
    await auditBestEffort(req.session.user.id, "ATTENDANCE_MANUAL_CHECKIN", "courier_attendance", attendance.id, {
      courier_id: courierId,
      courier_name: courier.name,
      attendance_date: shift.operational_date,
      shift_code: shift.shift_code,
      reason
    });
    emitRealtime("attendance:changed", {
      courier_id: courierId,
      attendance_date: shift.operational_date,
      shift_code: shift.shift_code
    });
  }

  res.status(inserted.rowCount ? 201 : 200).json({
    attendance,
    shift_code: shift.shift_code,
    shift_label: shift.shift_label,
    duplicate: !inserted.rowCount,
    message: inserted.rowCount
      ? `Presença de ${courier.name} confirmada no turno de ${shift.shift_label}.`
      : `${courier.name} já possui presença registrada no turno de ${shift.shift_label}.`,
    server_now: new Date().toISOString()
  });
}));
app.post("/api/admin/attendance/:courierId/checkout", auth, adminOnly, asyncRoute(async (req, res) => {
  const courierId = Number(req.params.courierId);
  const reason = String(req.body.reason || "").trim().slice(0, 250);
  if (!Number.isInteger(courierId) || courierId < 1) {
    return res.status(400).json({ error: "Motoboy inválido." });
  }
  if (reason.length < 3) {
    return res.status(400).json({ error: "Informe o motivo do encerramento do expediente." });
  }

  const courier = (await pool.query(`
    SELECT id,name,active,approval_status
    FROM users
    WHERE id=$1 AND role='courier'
    LIMIT 1
  `, [courierId])).rows[0];
  if (!courier) return res.status(404).json({ error: "Motoboy não encontrado." });

  const date = await getSPDate();
  let attendanceView;
  try {
    attendanceView = resolveAttendanceViewShift(date, req.body.shift_code || req.body.shift || null);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code || "ATTENDANCE_SHIFT_INVALID" });
  }

  const attendance = await getCourierAttendance(courierId, date, attendanceView.shift_code);
  if (!attendance) {
    return res.status(409).json({
      error: `${courier.name} não possui presença registrada no turno de ${attendanceView.shift_label}.`,
      code: "ATTENDANCE_NOT_FOUND",
      shift_code: attendanceView.shift_code
    });
  }
  if (attendance.checked_out_at) {
    return res.status(409).json({
      error: `O expediente de ${attendanceView.shift_label} de ${courier.name} já foi encerrado.`,
      code: "SHIFT_ALREADY_ENDED",
      shift_code: attendanceView.shift_code,
      checked_out_at: attendance.checked_out_at
    });
  }

  const activeDispatch = (await pool.query(`
    SELECT id,dispatch_code,operational_stage,departed_at
    FROM dispatches
    WHERE courier_id=$1 AND status='ON_ROAD'
    ORDER BY departed_at DESC,id DESC
    LIMIT 1
  `, [courierId])).rows[0];

  if (activeDispatch) {
    return res.status(409).json({
      error: `${courier.name} ainda está ${activeDispatch.operational_stage === "RETURNING" ? "retornando para a loja" : "em rota"}. Finalize a saída antes de encerrar o expediente.`,
      code: "SHIFT_HAS_ACTIVE_DISPATCH",
      dispatch_id: activeDispatch.id,
      operational_stage: activeDispatch.operational_stage
    });
  }

  const updated = (await pool.query(`
    UPDATE courier_attendance
    SET checked_out_at=NOW(),checked_out_by=$1,checkout_reason=$2
    WHERE id=$3 AND checked_out_at IS NULL
    RETURNING *
  `, [req.session.user.id, reason, attendance.id])).rows[0];

  if (!updated) {
    return res.status(409).json({ error: "O expediente já foi encerrado.", code: "SHIFT_ALREADY_ENDED" });
  }

  await auditBestEffort(req.session.user.id, "ATTENDANCE_ADMIN_CHECKOUT", "courier_attendance", updated.id, {
    courier_id: courierId,
    courier_name: courier.name,
    attendance_date: date,
    shift_code: attendanceView.shift_code,
    checked_in_at: attendance.checked_in_at,
    checked_out_at: updated.checked_out_at,
    reason
  });

  emitRealtime("attendance:changed", {
    courier_id: courierId,
    attendance_date: date,
    shift_code: attendanceView.shift_code,
    shift_ended: true
  });
  emitRealtime("dashboard:changed");

  res.json({
    attendance: updated,
    shift_code: attendanceView.shift_code,
    shift_label: attendanceView.shift_label,
    message: `Expediente de ${attendanceView.shift_label} de ${courier.name} encerrado pelo Admin.`,
    server_now: new Date().toISOString()
  });
}));
app.post("/api/courier/attendance/checkin", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");

  const user = await currentUser(req.session.user.id);
  if (!user || !user.active || user.approval_status !== "APPROVED") {
    return res.status(403).json({ error: "Seu acesso não está ativo e aprovado." });
  }

  let payload;
  try {
    payload = await verifyAttendanceQrToken(req.body.token);
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.message || "QR de presença inválido.",
      code: err.code || "ATTENDANCE_QR_INVALID",
      server_now: new Date().toISOString()
    });
  }

  const inserted = await pool.query(`
    INSERT INTO courier_attendance(
      courier_id,attendance_date,shift_code,checked_in_at,checkin_method
    )
    VALUES($1,$2::date,$3,NOW(),'QR')
    ON CONFLICT DO NOTHING
    RETURNING *
  `, [req.session.user.id, payload.d, payload.s]);

  const attendance = inserted.rows[0] || await getCourierAttendance(req.session.user.id, payload.d, payload.s);
  if (!inserted.rowCount && attendance?.checked_out_at) {
    return res.status(409).json({
      error: `Seu expediente de ${shiftLabel(payload.s)} foi encerrado pelo Admin. O QR não pode reativar seu turno.`,
      code: "SHIFT_ENDED",
      shift_code: payload.s,
      checked_out_at: attendance.checked_out_at,
      server_now: new Date().toISOString()
    });
  }

  if (inserted.rowCount) {
    await auditBestEffort(req.session.user.id, "ATTENDANCE_QR_CHECKIN", "courier_attendance", attendance.id, {
      attendance_date: payload.d,
      shift_code: payload.s,
      checkin_method: "QR"
    });
    emitRealtime("attendance:changed", {
      courier_id: req.session.user.id,
      attendance_date: payload.d,
      shift_code: payload.s
    });
  }

  res.status(inserted.rowCount ? 201 : 200).json({
    attendance,
    shift_code: payload.s,
    shift_label: shiftLabel(payload.s),
    duplicate: !inserted.rowCount,
    message: inserted.rowCount
      ? `Presença confirmada no turno de ${shiftLabel(payload.s)}.`
      : `Sua presença de ${shiftLabel(payload.s)} já estava confirmada.`,
    server_now: new Date().toISOString()
  });
}));
app.get("/api/courier/dashboard", auth, courierOnly, asyncRoute(async (req, res) => {
  const courierId = req.session.user.id;
  // As consultas desta tela são independentes entre si: rodam em duas rodadas
  // de até 5 em vez de uma fila de ~10 — em paralelo só quando o banco tem folga;
  // num pico, em fila como antes. Mesmo SQL e mesma resposta.
  // Ver scripts/selftest-courier-dashboard-parallel.js.
  const [, user, attendanceDate, activeRow, operationalSla] = await adaptiveQueries.all([
    () => touchPresence(courierId, "COURIER_WEB"),
    () => currentUser(courierId),
    () => getSPDate(),
    () => pool.query(`
    SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,
           d.operational_stage,d.returning_at,d.returned_at,
           d.route_sla_minutes,d.return_sla_minutes,${orderArraySql("d")}
    FROM dispatches d
    WHERE d.courier_id=$1 AND d.status='ON_ROAD'
    ORDER BY d.id DESC LIMIT 1
  `, [courierId]).then(q => q.rows[0] || null),
    () => getOperationalSlaSettings()
  ]);
  const attendanceView = resolveAttendanceViewShift(attendanceDate);

  const [attendanceRow, progressMap, stats, recent, lastFinished] = await adaptiveQueries.all([
    () => getCourierAttendance(courierId, attendanceDate, attendanceView.shift_code),
    () => activeRow ? getDispatchProgressMap([activeRow.id]) : null,
    () => pool.query(`
    SELECT
      COUNT(o.id) FILTER (
        WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date =
              (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS today,
      COUNT(o.id) FILTER (
        WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo') >=
              date_trunc('week', NOW() AT TIME ZONE 'America/Sao_Paulo')
      )::int AS week,
      COUNT(o.id) FILTER (
        WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo') >=
              date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')
      )::int AS month
    FROM dispatches d
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE d.courier_id=$1
  `, [courierId]).then(q => q.rows[0]),
    () => pool.query(`
    SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,d.operational_stage,d.returning_at,d.returned_at,d.released_at,${orderArraySql("d")}
    FROM dispatches d
    WHERE d.courier_id=$1
    ORDER BY d.id DESC LIMIT 30
  `, [courierId]).then(q => q.rows),
    () => pool.query(`
    SELECT id,released_at,return_source
    FROM dispatches
    WHERE courier_id=$1 AND status='RELEASED' AND released_at IS NOT NULL
    ORDER BY released_at DESC,id DESC LIMIT 1
  `,[courierId]).then(q => q.rows[0] || null)
  ]);
  const active = activeRow ? decorateOperationalDispatches([activeRow], progressMap, operationalSla)[0] : null;

  res.json({
    active,
    last_finished: lastFinished,
    stats,
    recent,
    attendance: {
      date: attendanceDate,
      shift_code: attendanceView.shift_code,
      shift_label: attendanceView.shift_label,
      present: !!attendanceRow && !attendanceRow.checked_out_at,
      attended: !!attendanceRow,
      shift_ended: !!attendanceRow?.checked_out_at,
      checked_in_at: attendanceRow?.checked_in_at || null,
      checked_out_at: attendanceRow?.checked_out_at || null,
      checkout_reason: attendanceRow?.checkout_reason || null,
      checkin_method: attendanceRow?.checkin_method || null
    },
    operational_sla: operationalSla,
    mustChangePassword: !!user?.must_change_password,
    server_now: new Date().toISOString()
  });
}));



app.post("/api/courier/dispatches/:id/start-return", auth, courierOnly, asyncRoute(async (req,res) => {
  res.status(410).json({ error: "Não é mais necessário iniciar retorno. Confirme todas as entregas para finalizar a saída automaticamente.", code: "MANUAL_RETURN_REMOVED" });
}));

app.post("/api/courier/dispatches/:id/release-request", auth, courierOnly, asyncRoute(async (req,res) => {
  const reason=String(req.body?.reason||"").trim().slice(0,200);
  if(reason.length<4)return res.status(400).json({error:"Informe o motivo (mínimo 4 caracteres)."});
  const active=(await pool.query("SELECT id,courier_id FROM dispatches WHERE id=$1 AND courier_id=$2 AND status='ON_ROAD'",[req.params.id,req.session.user.id])).rows[0];
  if(!active)return res.status(404).json({error:"Saída ativa não encontrada."});
  await auditBestEffort(req.session.user.id,"COURIER_RELEASE_REQUESTED","dispatch",active.id,{reason});
  await createNotification({type:"COURIER_RELEASE_REQUEST",severity:"warning",title:"Motoboy solicita liberação",message:"Motoboy #"+active.courier_id+" solicita liberação da saída #"+active.id+": "+reason,courierId:active.courier_id,dispatchId:active.id});
  emitRealtime("dispatch:changed",{courier_id:active.courier_id,dispatch_id:active.id,change:"RELEASE_REQUESTED"});
  res.json({ok:true,message:"Solicitação registrada."});
}));
app.post("/api/courier/dispatches/:id/arrive", auth, courierOnly, asyncRoute(async (req,res) => {
  res.status(410).json({ error: "A chegada à loja não é mais necessária. A saída é finalizada automaticamente quando todas as entregas forem confirmadas.", code: "ARRIVAL_CHECKIN_REMOVED" });
}));

// O app do motoboy não mostra nada da regra LONGE: só o total, que já inclui as longas pagas.
function courierPaymentView(row){
  return Object.fromEntries(Object.entries(row).filter(([key])=>!key.startsWith('longe_')&&key!=='normal_count'));
}

app.get("/api/courier/payment/today", auth, courierOnly, asyncRoute(async (req,res)=>{
  await touchPresence(req.session.user.id,'COURIER_WEB');
  const date=await getSPDate(),rule=await getPaymentRateRule(date);
  const courier=(await pool.query(`SELECT id,name,username,nickname,pix_key,pix_type,pix_holder_name,pix_status FROM users WHERE id=$1 AND role='courier'`,[req.session.user.id])).rows[0];
  if(!courier)return res.status(404).json({error:'Motoboy não encontrado.'});
  const current=getCurrentOperationalShift();
  const fallback=resolveAttendanceViewShift(date,null);
  const currentShift=current?.shift_code||fallback.shift_code;
  const todayRows=(await getPaymentRows(date)).rows.filter(x=>Number(x.courier_id)===Number(courier.id));
  let row=todayRows.find(x=>x.shift_code===currentShift)||await buildPaymentRow(courier,null,date,rule,0,currentShift,false);
  const boundaries=(await pool.query(`SELECT to_char(date_trunc('week',$1::date)::date,'YYYY-MM-DD') week_start,to_char(date_trunc('month',$1::date)::date,'YYYY-MM-DD') month_start`,[date])).rows[0];
  const periodStart=boundaries.week_start<boundaries.month_start?boundaries.week_start:boundaries.month_start;
  const period=await getCourierPaymentPeriodShifts(courier,periodStart,date),week=period.filter(x=>x.payment_date>=boundaries.week_start),month=period.filter(x=>x.payment_date>=boundaries.month_start);
  res.json({payment:courierPaymentView(row),summary:{today:summarizeCourierPaymentShifts(todayRows),week:summarizeCourierPaymentShifts(week),month:summarizeCourierPaymentShifts(month),week_start:boundaries.week_start,month_start:boundaries.month_start,through:date},
    formula:'entregas × valor por entrega + base do turno + chuva + gorjeta - desconto + ajuste',server_now:new Date().toISOString()});
}));


app.get("/api/courier/payment/month", auth, courierOnly, asyncRoute(async (req,res)=>{
  const month=String(req.query.month||'');
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Mês inválido. Use AAAA-MM.'});
  const today=await getSPDate();
  const start=month+'-01';
  if(start>today.slice(0,7)+'-01')return res.status(400).json({error:'Selecione o mês atual ou um mês anterior.'});
  const end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
  const through=end<today?end:today;
  const courier=(await pool.query("SELECT id,name,username,nickname,pix_key,pix_type,pix_holder_name,pix_status FROM users WHERE id=$1 AND role='courier'",[req.session.user.id])).rows[0];
  if(!courier)return res.status(404).json({error:'Motoboy não encontrado.'});
  const shifts=await getCourierPaymentPeriodShifts(courier,start,through);
  // Legacy payments are daily totals. Distinguish deliveries by actual local departure time,
  // but never fabricate per-shift payment amounts for records without a shift code.
  const legacyBreakdown=(await pool.query(`
    SELECT to_char((d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date,'YYYY-MM-DD') payment_date,
      CASE WHEN EXTRACT(HOUR FROM d.departed_at AT TIME ZONE 'America/Sao_Paulo') BETWEEN 10 AND 16 THEN 'LUNCH'
           WHEN EXTRACT(HOUR FROM d.departed_at AT TIME ZONE 'America/Sao_Paulo') >= 17 THEN 'DINNER'
           ELSE 'UNKNOWN' END shift_code,
      COUNT(o.id)::int delivery_count
    FROM dispatches d JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE d.courier_id=$1 AND d.shift_code IS NULL
      AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2::date AND $3::date
    GROUP BY 1,2`,[courier.id,start,through])).rows;
  const legacyByDate=new Map();
  for(const item of legacyBreakdown){
    if(!legacyByDate.has(item.payment_date))legacyByDate.set(item.payment_date,[]);
    legacyByDate.get(item.payment_date).push({shift_code:item.shift_code,delivery_count:Number(item.delivery_count)});
  }
  const grouped=new Map();
  for(const shift of shifts){
    const date=shift.payment_date;
    if(!grouped.has(date))grouped.set(date,[]);
    grouped.get(date).push({shift_code:shift.shift_code,shift_label:shift.shift_label,delivery_count:shift.delivery_count,total_amount:shift.total_amount,status:shift.status,...(!shift.shift_code?{legacy_breakdown:legacyByDate.get(date)||[]}: {})});
  }
  const days=[];
  const count=Number(end.slice(-2));
  for(let day=1;day<=count;day++){
    const date=month+'-'+String(day).padStart(2,'0');
    const items=grouped.get(date)||[];
    days.push({date,future:date>today,delivery_count:items.reduce((n,x)=>n+Number(x.delivery_count||0),0),
      total_amount:roundMoney(items.reduce((n,x)=>n+Number(x.total_amount||0),0)),shifts:items});
  }
  res.json({month,through,days,summary:summarizeCourierPaymentShifts(shifts),server_now:new Date().toISOString()});
}));

app.get("/api/courier/pix", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const date = await getSPDate();

  const courier = (await pool.query(`
    SELECT id,name,username,pix_key,pix_type,pix_holder_name,pix_status,
           pix_verified_at,pix_updated_at
    FROM users
    WHERE id=$1 AND role='courier'
  `, [req.session.user.id])).rows[0];

  if (!courier) return res.status(404).json({ error: "Motoboy não encontrado." });

  const paidToday = (await pool.query(`
    SELECT EXISTS(
      SELECT 1 FROM courier_payments
      WHERE courier_id=$1 AND payment_date=$2::date AND status='PAID'
    ) AS paid
  `, [req.session.user.id, date])).rows[0]?.paid === true;

  const status = normalizedPixStatus(courier.pix_status, !!courier.pix_key);

  res.json({
    pix: {
      pix_key: courier.pix_key || "",
      pix_type: courier.pix_type || "",
      pix_holder_name: courier.pix_holder_name || "",
      status,
      status_label: pixStatusLabel(status),
      verified_at: courier.pix_verified_at || null,
      updated_at: courier.pix_updated_at || null,
      can_edit: !paidToday,
      locked_reason: paidToday
        ? "O pagamento de hoje já foi marcado como PAGO. O PIX poderá ser alterado a partir do próximo dia."
        : null
    },
    server_now: new Date().toISOString()
  });
}));

app.put("/api/courier/pix", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const date = await getSPDate();

  const paidToday = (await pool.query(`
    SELECT EXISTS(
      SELECT 1 FROM courier_payments
      WHERE courier_id=$1 AND payment_date=$2::date AND status='PAID'
    ) AS paid
  `, [req.session.user.id, date])).rows[0]?.paid === true;

  if (paidToday) {
    return res.status(409).json({
      error: "O pagamento de hoje já foi marcado como PAGO. Você poderá alterar o PIX a partir do próximo dia.",
      code: "PIX_LOCKED_TODAY"
    });
  }

  const pix = normalizePixInput(req.body);
  const current = (await pool.query(`
    SELECT id,name,username,pix_key,pix_type,pix_holder_name,pix_status
    FROM users
    WHERE id=$1 AND role='courier'
  `, [req.session.user.id])).rows[0];

  if (!current) return res.status(404).json({ error: "Motoboy não encontrado." });

  const unchanged =
    String(current.pix_key || "") === String(pix.pix_key || "") &&
    String(current.pix_type || "") === String(pix.pix_type || "") &&
    String(current.pix_holder_name || "") === String(pix.pix_holder_name || "");

  if (unchanged) {
    const currentStatus = normalizedPixStatus(current.pix_status, !!current.pix_key);
    return res.json({
      pix: {
        pix_key: current.pix_key || "",
        pix_type: current.pix_type || "",
        pix_holder_name: current.pix_holder_name || "",
        status: currentStatus,
        status_label: pixStatusLabel(currentStatus),
        can_edit: true
      },
      message: currentStatus === "VERIFIED"
        ? "Seu PIX já está confirmado."
        : currentStatus === "PENDING"
          ? "Seu PIX já está aguardando confirmação do administrador."
          : "Nenhum PIX cadastrado.",
      server_now: new Date().toISOString()
    });
  }

  const newStatus = pix.empty ? "NONE" : "PENDING";
  const q = await pool.query(`
    UPDATE users
    SET pix_key=$1,
        pix_type=$2,
        pix_holder_name=$3,
        pix_status=$4,
        pix_verified_at=NULL,
        pix_verified_by=NULL,
        pix_updated_at=NOW()
    WHERE id=$5 AND role='courier'
    RETURNING id,name,username,pix_key,pix_type,pix_holder_name,pix_status,
              pix_verified_at,pix_updated_at
  `, [pix.pix_key,pix.pix_type,pix.pix_holder_name,newStatus,req.session.user.id]);

  await savePixHistory({
    courierId: current.id,
    pixKey: pix.pix_key,
    pixType: pix.pix_type,
    holderName: pix.pix_holder_name,
    status: newStatus,
    source: "COURIER",
    changedBy: current.id
  });

  await audit(current.id, pix.empty ? "COURIER_PIX_REMOVED" : "COURIER_PIX_SUBMITTED", "user", current.id, {
    pix_type: pix.pix_type,
    pix_status: newStatus
  });

  if (!pix.empty) {
    await createNotification({
      type: "PIX_PENDING",
      severity: "info",
      title: "PIX aguardando confirmação",
      message: `${current.name} cadastrou ou alterou a chave PIX. Confira os dados antes do pagamento.`,
      courierId: current.id,
      uniqueKey: `pix-pending:${current.id}:${Date.now()}`
    });
  }

  emitRealtime("courier:changed");
  emitRealtime("payment:changed", { courier_id: current.id });
  emitRealtime("pix:changed", { courier_id: current.id });

  res.json({
    pix: {
      pix_key: q.rows[0].pix_key || "",
      pix_type: q.rows[0].pix_type || "",
      pix_holder_name: q.rows[0].pix_holder_name || "",
      status: newStatus,
      status_label: pixStatusLabel(newStatus),
      verified_at: null,
      updated_at: q.rows[0].pix_updated_at,
      can_edit: true
    },
    message: pix.empty
      ? "PIX removido."
      : "PIX enviado. Aguarde a confirmação do administrador antes de ele ser usado para pagamento.",
    server_now: new Date().toISOString()
  });
}));

app.get("/api/courier/anotaai/deliveries", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const deliveries = await applyOperationalAddresses(await getCourierAnotaAiDeliveries(req.session.user.id), "anotaai");
  res.json({
    ...deliveries,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/courier/anotaai/orders/:orderId/confirm-delivery", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const orderId = String(req.params.orderId || "").trim();
  if (!orderId) return res.status(400).json({ error: "Pedido Anota AI inválido." });

  const row = (await pool.query(`
    SELECT
      a.order_id,a.display_id,a.status AS order_status,
      l.dispatch_id,l.local_order_number,
      d.courier_id,d.departed_at,d.status AS dispatch_status,
      c.confirmed_at
    FROM anotaai_dispatch_links l
    JOIN anotaai_orders a ON a.order_id=l.anotaai_order_id
    JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN anotaai_delivery_confirmations c
      ON c.anotaai_order_id=a.order_id AND c.dispatch_id=d.id
    WHERE l.anotaai_order_id=$1
      AND d.courier_id=$2
      AND d.departed_at >= NOW()-INTERVAL '48 hours'
    ORDER BY d.departed_at DESC,d.id DESC
    LIMIT 1
  `, [orderId, req.session.user.id])).rows[0];

  if (!row) {
    return res.status(404).json({
      error: "Essa entrega Anota AI não está vinculada a você.",
      code: "ANOTAAI_DELIVERY_NOT_ASSIGNED"
    });
  }

  if (["CANCELLED","DENIED","CANCELLATION_REQUESTED"].includes(String(row.order_status || "").toUpperCase())) {
    return res.status(409).json({
      error: "Esse pedido está cancelado no Anota AI e não pode ser confirmado.",
      code: "ANOTAAI_DELIVERY_CANCELLED"
    });
  }

  if (row.confirmed_at) {
    await markConfirmedIncident(row.dispatch_id,"anotaai",row.order_id);
    await queueAnotaAiDeliveryFinalization(row.order_id,row.dispatch_id);
    return res.json({
      ok: true,
      already_confirmed: true,
      confirmed_at: row.confirmed_at,
      message: "Essa entrega já foi confirmada."
    });
  }

  const confirmed = (await pool.query(`
    INSERT INTO anotaai_delivery_confirmations(
      anotaai_order_id,dispatch_id,courier_id,confirmed_at
    )
    VALUES($1,$2,$3,NOW())
    ON CONFLICT(anotaai_order_id,dispatch_id) DO UPDATE SET
      confirmed_at=COALESCE(anotaai_delivery_confirmations.confirmed_at,EXCLUDED.confirmed_at)
    RETURNING confirmed_at
  `, [row.order_id,row.dispatch_id,req.session.user.id])).rows[0];

  // Persist the physical delivery first. The durable worker performs FINALIZE
  // after READY succeeds, so a platform outage neither skips READY nor loses delivery.
  await queueAnotaAiDeliveryFinalization(row.order_id,row.dispatch_id);
  await markConfirmedIncident(row.dispatch_id,"anotaai",row.order_id);
  setImmediate(() => runAnotaAiDispatchWorkerOnce().catch(error =>
    console.error("Anota AI delivery finalization:", anotaAiSafeError(error))));

  await auditBestEffort(req.session.user.id, "ANOTAAI_DELIVERY_CONFIRMED", "dispatch", row.dispatch_id, {
    anotaai_order_id: row.order_id,
    order_number: row.local_order_number,
    confirmation_mode: "NO_CODE"
  });

  emitRealtime("dispatch:changed", {
    courier_id: req.session.user.id,
    dispatch_id: row.dispatch_id,
    change: "ANOTAAI_DELIVERY_CONFIRMED"
  });
  emitRealtime("delivery:changed", {
    courier_id: req.session.user.id,
    order_id: row.order_id,
    platform: "anotaai"
  });

  await maybeAutoMarkDispatchReturning(row.dispatch_id, {
    actorUserId: req.session.user.id,
    source: "AUTO_ANOTAAI_CONFIRMED"
  });

  res.json({
    ok: true,
    confirmed: true,
    confirmed_at: confirmed.confirmed_at,
    message: "Entrega Anota AI confirmada."
  });
}));

app.get("/api/courier/ifood/deliveries", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const deliveries = await applyOperationalAddresses(await getCourierIfoodDeliveries(req.session.user.id), "ifood");

  res.json({
    ...deliveries,
    server_now: new Date().toISOString()
  });
}));

let ifoodDeliveryEffectsRunning = false;

async function runIfoodDeliveryEffects() {
  if (ifoodDeliveryEffectsRunning) return;
  ifoodDeliveryEffectsRunning = true;
  try {
    const pending = await claimIfoodDeliveryEffects(pool);
    await Promise.all(pending.map(async row => {
      try {
        await deliveryIncidentService.resolveConfirmed({
          dispatchId:row.dispatch_id, platform:"ifood", orderId:row.ifood_order_id
        });
        await maybeAutoMarkDispatchReturning(row.dispatch_id, {
          actorUserId:row.courier_id, source:"AUTO_IFOOD_VERIFIED"
        });
        const done = await finishIfoodDeliveryEffects(pool,row);
        if (done.rowCount) await auditBestEffort(
          row.courier_id, "IFOOD_DELIVERY_CODE_VERIFIED", "ifood_order", row.ifood_order_id,
          { dispatch_id:row.dispatch_id, http_status:row.last_http_status }
        );
      } catch (error) {
        // The persisted lease expires even if the process stops during recovery.
        console.error("iFood delivery effects:",error?.code || "database_error");
      }
    }));
  } finally {
    ifoodDeliveryEffectsRunning = false;
  }
}

function scheduleIfoodDeliveryEffects() {
  setImmediate(() => runIfoodDeliveryEffects().catch(error => {
    console.error("iFood delivery effects queue:",error?.code || "database_error");
  }));
}

const ifoodDeliveryConfirmation = createIfoodDeliveryConfirmation({
  pool,
  canonicalStatus:canonicalIfoodOrderStatus,
  isMerchantAllowed:ifoodMerchantAllowed,
  isConfigured:ifoodConfigured,
  normalizeCode:normalizeDeliveryCode,
  assertExternalMutationAllowed,
  verifyCode:(orderId,code) => ifoodApi(
    `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}/verifyDeliveryCode`,
    { method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({ code }) },
    { retryUnauthorized:false }
  ),
  emitRealtime,
  onEffectsReady:scheduleIfoodDeliveryEffects,
  notifyCourierHelp:notice => createNotification({...notice,push:!STAGING_SAFE_MODE}),
  logTiming:sample => console.info("IFOOD_DELIVERY_TIMING",JSON.stringify(sample))
});

app.get("/api/courier/ifood/orders/:orderId/confirmation", auth, courierOnly,
  asyncRoute(ifoodDeliveryConfirmation.status));

app.post("/api/courier/ifood/orders/:orderId/confirmation/help", auth, courierOnly, deliveryIncidentLimiter,
  asyncRoute(ifoodDeliveryConfirmation.requestHelp));

app.post("/api/courier/ifood/orders/:orderId/verify-delivery", auth, courierOnly, deliveryCodeLimiter,
  asyncRoute(ifoodDeliveryConfirmation.verify));

app.get("/api/courier/ifood/available", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");

  const orders = await getAvailableIfoodOrders(req.query.q || "", req.query.limit || 30);

  const partnerCount = Number((await pool.query(`
    SELECT COUNT(*)::int AS c
    FROM ifood_orders o
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    WHERE UPPER(COALESCE(o.order_type,''))='DELIVERY'
      AND UPPER(COALESCE(o.delivered_by,''))='IFOOD'
      AND l.ifood_order_id IS NULL
      AND UPPER(COALESCE(o.status,''))<>'CANCELLED'
      AND UPPER(COALESCE(o.status,''))<>'CONCLUDED'
      AND UPPER(COALESCE(o.status,''))<>'DISPATCHED'
  `)).rows[0]?.c || 0);

  res.json({
    orders,
    partnerDeliveryCount: partnerCount,
    server_now: new Date().toISOString()
  });
}));

function platformInspectionEntry(rows, order) {
  const key = plainLocalOrderNumber(order);
  return rows.find(x => plainLocalOrderNumber(x.order_number) === key) || null;
}

async function resolveCourierOrderPlatforms(orders, body = {}) {
  const [ifoodInspection, anotaAiInspection] = await Promise.all([
    inspectIfoodOrdersForDeparture(orders),
    inspectAnotaAiOrdersForDeparture(orders)
  ]);
  const requested = requestedPlatformMap(body, orders);
  const ifoodLinks = [];
  const anotaAiLinks = [];
  const ambiguities = [];
  const errors = [];
  const selections = [];

  for (const order of orders) {
    const key = plainLocalOrderNumber(order);
    const ifoodMatched = platformInspectionEntry(ifoodInspection.matched, order);
    const anotaMatched = platformInspectionEntry(anotaAiInspection.matched, order);
    const ifoodAccepted = platformInspectionEntry(ifoodInspection.accepted, order);
    const anotaAccepted = platformInspectionEntry(anotaAiInspection.accepted, order);
    const ifoodBlocked = platformInspectionEntry(ifoodInspection.blocked, order);
    const anotaBlocked = platformInspectionEntry(anotaAiInspection.blocked, order);
    const ifoodBlockedIsCurrent = Boolean(ifoodBlocked) &&
      !["IFOOD_ORDER_DAY_NOT_FOUND","IFOOD_MERCHANT_MISMATCH"].includes(String(ifoodBlocked.code || ""));
    const hasIfood = Boolean(ifoodMatched || ifoodAccepted || ifoodBlockedIsCurrent);
    const hasAnota = Boolean(anotaMatched || anotaAccepted || anotaBlocked);
    let platform = requested.get(key) || null;

    if (hasIfood && hasAnota && !platform) {
      ambiguities.push({
        order_number: order,
        code: "ORDER_PLATFORM_REQUIRED",
        platforms: [
          {
            platform: "ifood",
            label: "iFood",
            valid: Boolean(ifoodAccepted),
            status: ifoodAccepted?.status || ifoodMatched?.status || null,
            message: ifoodBlocked?.message || null
          },
          {
            platform: "anotaai",
            label: "Anota AI",
            valid: Boolean(anotaAccepted),
            status: anotaAccepted?.status || anotaMatched?.status || null,
            message: anotaBlocked?.message || null
          }
        ]
      });
      continue;
    }

    if (!platform) {
      if (hasIfood && !hasAnota) platform = "ifood";
      else if (hasAnota && !hasIfood) platform = "anotaai";
    }

    if (!platform) {
      errors.push({
        order_number: order,
        code: "ORDER_PLATFORM_NOT_FOUND",
        message: `Pedido ${order} não foi encontrado nem no iFood nem no Anota AI.`
      });
      continue;
    }

    if (platform === "ifood") {
      if (!hasIfood) {
        errors.push({
          order_number: order,
          code: "ORDER_PLATFORM_MISMATCH",
          message: `O pedido ${order} não foi encontrado no iFood.`
        });
        continue;
      }
      if (ifoodBlocked || !ifoodAccepted) {
        errors.push(ifoodBlocked || {
          order_number: order,
          code: "IFOOD_ORDER_REQUIRED",
          message: `O pedido ${order} não está disponível no iFood.`
        });
        continue;
      }
      ifoodLinks.push(ifoodAccepted);
      selections.push({ order_number: order, platform: "ifood", external_order_id: ifoodAccepted.order_id });
      continue;
    }

    if (!hasAnota) {
      errors.push({
        order_number: order,
        code: "ORDER_PLATFORM_MISMATCH",
        message: `O pedido ${order} não foi encontrado no Anota AI.`
      });
      continue;
    }
    if (anotaBlocked || !anotaAccepted) {
      errors.push(anotaBlocked || {
        order_number: order,
        code: "ANOTAAI_ORDER_REQUIRED",
        message: `O pedido ${order} não está disponível no Anota AI.`
      });
      continue;
    }
    anotaAiLinks.push(anotaAccepted);
    selections.push({ order_number: order, platform: "anotaai", external_order_id: anotaAccepted.order_id });
  }

  return {
    ifoodInspection,
    anotaAiInspection,
    ifoodLinks,
    anotaAiLinks,
    ambiguities,
    errors,
    selections
  };
}

app.get("/api/courier/orders/lookup", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");

  let order = String(req.query.order || "").trim();
  if (!order) return res.status(400).json({ error: "Informe o pedido." });
  if (!order.startsWith("#")) order = "#" + order;

  const result = await resolveCourierOrderPlatforms([order], {});

  if (result.ambiguities.length) {
    return res.json({
      found: true,
      valid: false,
      requires_selection: true,
      code: "ORDER_PLATFORM_REQUIRED",
      order_number: order,
      platforms: result.ambiguities[0].platforms,
      message: "Esse número existe no iFood e no Anota AI. Escolha qual pedido você está levando."
    });
  }

  if (result.errors.length) {
    const error = result.errors[0];
    const known = Boolean(
      result.ifoodInspection.matched.length ||
      result.ifoodInspection.blocked.length ||
      result.anotaAiInspection.matched.length ||
      result.anotaAiInspection.blocked.length
    );
    return res.json({
      found: known,
      valid: false,
      requires_selection: false,
      ...error
    });
  }

  const selected = result.selections[0];
  const link = selected?.platform === "ifood" ? result.ifoodLinks[0] : result.anotaAiLinks[0];
  return res.json({
    found: true,
    valid: true,
    requires_selection: false,
    platform: selected.platform,
    platform_label: selected.platform === "ifood" ? "iFood" : "Anota AI",
    order_number: order,
    external_order_id: selected.external_order_id,
    status: link?.status || null
  });
}));

app.get("/api/courier/ifood/lookup", auth, courierOnly, asyncRoute(async (req, res) => {
  await touchPresence(req.session.user.id, "COURIER_WEB");

  let order = String(req.query.order || "").trim();
  if (!order) return res.status(400).json({ error: "Informe o pedido." });
  if (!order.startsWith("#")) order = "#" + order;

  const inspection = await inspectIfoodOrdersForDeparture([order]);

  if (inspection.blocked.length) {
    return res.json({
      found: true,
      valid: false,
      ...inspection.blocked[0]
    });
  }

  if (inspection.accepted.length) {
    return res.json({
      found: true,
      valid: true,
      ...inspection.accepted[0]
    });
  }

  res.json({
    found: false,
    valid: false,
    manual: false,
    code: "IFOOD_ORDER_REQUIRED",
    order_number: order,
    message: "Pedido não encontrado no iFood. O motoboy só pode sair com pedidos iFood vinculados e disponíveis."
  });
}));

function validateDepartureCount(body) {
  const count = body.order_count;
  const raw = body.order_numbers;
  if (!Number.isInteger(count) || count < 1 || count > 5 || !Array.isArray(raw) || raw.length !== count ||
      raw.some(x=>typeof x !== 'string' || !plainLocalOrderNumber(x)) ||
      new Set(raw.map(plainLocalOrderNumber)).size !== count) {
    throw Object.assign(new Error("Escolha de 1 a 5 pedidos e preencha exatamente essa quantidade, sem repetir."), { status: 400 });
  }
}


async function assignCompletedIfoodOrder({ actorUserId, courierId, link, departedAt, adminReason }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::int)', [courierId]);
    const actor = (await client.query("SELECT role FROM users WHERE id=$1 AND active=TRUE", [actorUserId])).rows[0];
    if (actor?.role !== 'admin') throw Object.assign(new Error('Apenas o Admin pode alocar uma entrega concluída.'), { status:403 });
    const courier = (await client.query("SELECT id FROM users WHERE id=$1 AND role='courier' AND active=TRUE AND approval_status='APPROVED' FOR UPDATE", [courierId])).rows[0];
    if (!courier) throw Object.assign(new Error('Motoboy indisponível para esta operação.'), { status:409 });
    const order = (await client.query('SELECT * FROM ifood_orders WHERE order_id=$1 FOR UPDATE', [link.order_id])).rows[0];
    const merchant = String(process.env.IFOOD_MERCHANT_ID || '').trim().toLowerCase();
    if (!order || !['CONCLUDED','DELIVERED'].includes(canonicalIfoodOrderStatus(order.status)) ||
        order.order_type !== 'DELIVERY' || order.delivered_by !== 'MERCHANT' ||
        (merchant && String(order.merchant_id || '').toLowerCase() !== merchant) ||
        plainLocalOrderNumber(order.display_id) !== plainLocalOrderNumber(link.order_number) ||
        !order.order_created_at || orderDateSP(order.order_created_at) !== orderDateSP(departedAt)) {
      throw Object.assign(new Error('O pedido mudou no iFood. Atualize e valide novamente.'), { status:409 });
    }
    const time = Date.parse(departedAt);
    if (!Number.isFinite(time) || time > Date.now() || time < Date.now()-23*60*60*1000 ||
        time < +new Date(order.order_created_at) || !adminReason || adminReason.length < 3 || adminReason.length > 250) {
      throw Object.assign(new Error('Confira o motivo e o horário real da saída (últimas 23 horas, após a criação do pedido).'), { status:400 });
    }
    if ((await client.query('SELECT 1 FROM ifood_dispatch_links WHERE ifood_order_id=$1', [order.order_id])).rowCount) {
      throw Object.assign(new Error('Esse pedido já possui um motoboy vinculado.'), { status:409, code:'IFOOD_ORDER_ALREADY_LINKED' });
    }
    // Do not double-count a prior manual entry that has no UUID association.
    const manual = await client.query(`SELECT 1 FROM dispatch_orders o JOIN dispatches d ON d.id=o.dispatch_id
      LEFT JOIN ifood_dispatch_links l ON l.dispatch_id=d.id AND l.local_order_number=o.order_number
      WHERE LOWER(o.order_number)=LOWER($1) AND l.ifood_order_id IS NULL
        AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=($2::timestamptz AT TIME ZONE 'America/Sao_Paulo')::date
      LIMIT 1`, [link.order_number, departedAt]);
    if (manual.rowCount) throw Object.assign(new Error('Existe um lançamento manual deste número nesta data. Confira o histórico antes de alocar para não contar duas vezes.'), { status:409 });
    const recoveredShift=resolveDispatchShift({departedAt,recovery:true,recoveryShiftCode:null});
    const payment=(await client.query(`SELECT status FROM courier_payments WHERE courier_id=$1 AND payment_date=$2::date AND shift_code=$3 FOR UPDATE`,[courierId,recoveredShift.operational_date,recoveredShift.shift_code])).rows[0];
    if(payment&&payment.status!=='OPEN')throw Object.assign(new Error(`O pagamento de ${recoveredShift.shift_label} já foi revisado ou pago. Reabra este turno no Financeiro antes de vincular o pedido.`),{status:409});
    const code = 'DSP-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2,6).toUpperCase();
    // This is a historical allocation, not a departure or an arrival check-in.
    // Keep any real active route unchanged and do not fabricate returned_at.
    const dispatch = (await client.query(`INSERT INTO dispatches(
      dispatch_code,order_number,courier_id,registered_by,registration_source,admin_reason,
      departed_at,status,operational_stage,closed_reason,released_at,released_by)
      VALUES($1,$2,$3,$4,'ADMIN_RECOVERED',$5,$6::timestamptz,'RELEASED','COMPLETED','COMPLETED_ORDER_ASSIGNED',NOW(),$4)
      RETURNING *`, [code,link.order_number,courierId,actorUserId,adminReason,departedAt])).rows[0];
    await client.query('INSERT INTO dispatch_orders(dispatch_id,order_number,platform) VALUES($1,$2,\'ifood\')', [dispatch.id,link.order_number]);
    await client.query(`INSERT INTO ifood_dispatch_links(ifood_order_id,dispatch_id,local_order_number,ifood_dispatch_status)
      VALUES($1,$2,$3,'CONCLUDED')`, [order.order_id,dispatch.id,link.order_number]);
    await client.query(`INSERT INTO audit_logs(user_id,action,entity,entity_id,details) VALUES($1,'COMPLETED_ORDER_ASSIGNED','dispatch',$2,$3::jsonb)`,
      [actorUserId,dispatch.id,JSON.stringify({courier_id:courierId,ifood_order_id:order.order_id,order_number:link.order_number,
        reason:adminReason,departed_at:departedAt,departure_time_source:'ADMIN_REPORTED',ifood_status:order.status,completed_assignment:true})]);
    await client.query('COMMIT');
    return { dispatch:{...dispatch,order_numbers:[link.order_number]}, completedAssignment:true };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally { client.release(); }
}

async function assignCompletedAnotaAiOrder({ actorUserId, courierId, link, departedAt, adminReason }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1::int)", [courierId]);

    const actor = (await client.query(
      "SELECT role FROM users WHERE id=$1 AND active=TRUE",
      [actorUserId]
    )).rows[0];
    if (actor?.role !== "admin") {
      throw Object.assign(new Error("Apenas o Admin pode alocar uma entrega concluída."), { status: 403 });
    }

    const courier = (await client.query(
      "SELECT id FROM users WHERE id=$1 AND role='courier' AND active=TRUE AND approval_status='APPROVED' FOR UPDATE",
      [courierId]
    )).rows[0];
    if (!courier) {
      throw Object.assign(new Error("Motoboy indisponível para esta operação."), { status: 409 });
    }

    const order = (await client.query(
      "SELECT * FROM anotaai_orders WHERE order_id=$1 FOR UPDATE",
      [link.order_id]
    )).rows[0];

    const status = String(order?.status || "").trim().toUpperCase();
    const orderType = String(order?.order_type || "").trim().toUpperCase();
    if (!order || status !== "FINISHED" || orderType !== "DELIVERY" ||
        plainLocalOrderNumber(order.display_id) !== plainLocalOrderNumber(link.order_number)) {
      throw Object.assign(new Error("O pedido mudou no Anota AI. Atualize e valide novamente."), { status: 409 });
    }

    const time = Date.parse(departedAt);
    const createdAt = Date.parse(order.remote_created_at || "");
    if (!Number.isFinite(time) || time > Date.now() || time < Date.now()-23*60*60*1000 ||
        (Number.isFinite(createdAt) && time < createdAt) ||
        !adminReason || adminReason.length < 3 || adminReason.length > 250) {
      throw Object.assign(new Error("Confira o motivo e o horário real da saída (últimas 23 horas, após a criação do pedido)."), { status: 400 });
    }

    if ((await client.query(
      "SELECT 1 FROM anotaai_dispatch_links WHERE anotaai_order_id=$1",
      [order.order_id]
    )).rowCount) {
      throw Object.assign(new Error("Esse pedido Anota AI já possui um motoboy vinculado."), {
        status: 409,
        code: "ANOTAAI_ORDER_ALREADY_LINKED"
      });
    }

    const recoveredShift = resolveDispatchShift({
      departedAt,
      recovery: true,
      recoveryShiftCode: null
    });
    const payment = (await client.query(`
      SELECT status FROM courier_payments
      WHERE courier_id=$1 AND payment_date=$2::date AND shift_code=$3
      FOR UPDATE
    `, [courierId,recoveredShift.operational_date,recoveredShift.shift_code])).rows[0];

    if (payment && payment.status !== "OPEN") {
      throw Object.assign(new Error(
        `O pagamento de ${recoveredShift.shift_label} já foi revisado ou pago. Reabra este turno no Financeiro antes de vincular o pedido.`
      ), { status: 409 });
    }

    const code = "DSP-" + Date.now().toString(36).toUpperCase() + "-" +
      Math.random().toString(36).slice(2,6).toUpperCase();

    const dispatch = (await client.query(`
      INSERT INTO dispatches(
        dispatch_code,order_number,courier_id,registered_by,registration_source,admin_reason,
        departed_at,status,operational_stage,closed_reason,released_at,released_by,
        operational_date,shift_code
      )
      VALUES(
        $1,$2,$3,$4,'ADMIN_RECOVERED',$5,$6::timestamptz,
        'RELEASED','COMPLETED','COMPLETED_ANOTAAI_ORDER_ASSIGNED',NOW(),$4,$7::date,$8
      )
      RETURNING *
    `, [
      code,link.order_number,courierId,actorUserId,adminReason,departedAt,
      recoveredShift.operational_date,recoveredShift.shift_code
    ])).rows[0];

    await client.query(
      "INSERT INTO dispatch_orders(dispatch_id,order_number,platform) VALUES($1,$2,'anotaai')",
      [dispatch.id,link.order_number]
    );

    await client.query(`
      INSERT INTO anotaai_dispatch_links(anotaai_order_id,dispatch_id,local_order_number)
      VALUES($1,$2,$3)
    `, [order.order_id,dispatch.id,link.order_number]);

    await client.query(`
      INSERT INTO anotaai_delivery_confirmations(
        anotaai_order_id,dispatch_id,courier_id,confirmed_at
      )
      VALUES($1,$2,$3,COALESCE($4::timestamptz,NOW()))
      ON CONFLICT(anotaai_order_id,dispatch_id) DO NOTHING
    `, [order.order_id,dispatch.id,courierId,order.remote_updated_at || null]);

    await client.query(`
      INSERT INTO audit_logs(user_id,action,entity,entity_id,details)
      VALUES($1,'COMPLETED_ANOTAAI_ORDER_ASSIGNED','dispatch',$2,$3::jsonb)
    `, [
      actorUserId,
      dispatch.id,
      JSON.stringify({
        courier_id: courierId,
        anotaai_order_id: order.order_id,
        order_number: link.order_number,
        reason: adminReason,
        departed_at: departedAt,
        departure_time_source: "ADMIN_REPORTED",
        anotaai_status: status,
        completed_assignment: true
      })
    ]);

    await client.query("COMMIT");
    return {
      dispatch: { ...dispatch, order_numbers: [link.order_number] },
      completedAssignment: true
    };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

async function addRouteOrder(req, res, recovery) {
  const courierId = recovery ? Number(req.body.courier_id) : req.session.user.id;
  if (!Number.isInteger(courierId) || courierId < 1) return res.status(400).json({error:'Selecione um motoboy.'});
  const courier = (await pool.query("SELECT * FROM users WHERE id=$1 AND role='courier'", [courierId])).rows[0];
  if (!courier?.active || courier.approval_status !== 'APPROVED' || (!recovery && courier.must_change_password)) {
    return res.status(403).json({error:'Motoboy indisponível para esta operação.'});
  }

  const orders = normalizeOrders(req.body);
  if (orders.length !== 1 || !Array.isArray(req.body.order_numbers) || req.body.order_numbers.length !== 1) {
    return res.status(400).json({error:'Informe exatamente um pedido.'});
  }

  const reason = String(req.body.reason || '').trim();
  if (recovery && (reason.length < 3 || reason.length > 250)) {
    return res.status(400).json({error:'Informe o motivo do vínculo (3 a 250 caracteres).'});
  }

  let departedAt = null;
  if (recovery) {
    departedAt = req.body.departed_at;
    const time = Date.parse(departedAt);
    if (!Number.isFinite(time) || time > Date.now() || time < Date.now()-23*60*60*1000) {
      return res.status(400).json({error:'Informe o horário real da saída, nas últimas 23 horas.'});
    }
  }

  let ifoodLinks = [];
  let anotaAiLinks = [];
  let selectedPlatform = "ifood";
  let completedAssignment = false;

  if (recovery) {
    const requested = requestedPlatformMap(req.body, orders);
    const requestedPlatform = requested.get(plainLocalOrderNumber(orders[0])) || null;
    const ifoodOrderId = String(req.body.ifood_order_id || '').trim().slice(0,100) || null;
    const anotaAiOrderId = String(req.body.anotaai_order_id || '').trim().slice(0,100) || null;

    const [ifoodInspection, anotaInspection] = await Promise.all([
      inspectIfoodOrdersForDeparture(orders, {
        recovery: true,
        allowCompleted: true,
        orderId: ifoodOrderId,
        referenceAt: departedAt
      }),
      inspectAnotaAiOrdersForAdminAllocation(orders, {
        orderId: anotaAiOrderId,
        referenceAt: departedAt
      })
    ]);

    const ifoodAccepted = ifoodInspection.accepted[0] || null;
    const anotaAccepted = anotaInspection.accepted[0] || null;

    if (ifoodAccepted && anotaAccepted && !requestedPlatform) {
      return res.status(409).json({
        error: "Esse número existe no iFood e no Anota AI. Escolha a plataforma antes de alocar.",
        code: "ORDER_PLATFORM_REQUIRED",
        platforms: [
          { platform: "ifood", label: "iFood", status: ifoodAccepted.status },
          { platform: "anotaai", label: "Anota AI", status: anotaAccepted.status }
        ]
      });
    }

    selectedPlatform = requestedPlatform ||
      (ifoodAccepted && !anotaAccepted ? "ifood" : null) ||
      (anotaAccepted && !ifoodAccepted ? "anotaai" : null);

    if (selectedPlatform === "ifood") {
      if (!ifoodAccepted) {
        const blocked = ifoodInspection.blocked[0];
        return res.status(409).json({
          error: blocked?.message || "Pedido não encontrado ou indisponível no iFood.",
          code: blocked?.code || "IFOOD_ORDER_REQUIRED"
        });
      }
      ifoodLinks = [ifoodAccepted];
      completedAssignment = ['CONCLUDED','DELIVERED'].includes(ifoodAccepted.status);
    } else if (selectedPlatform === "anotaai") {
      if (!anotaAccepted) {
        const blocked = anotaInspection.blocked[0];
        return res.status(409).json({
          error: blocked?.message || "Pedido não encontrado ou indisponível no Anota AI.",
          code: blocked?.code || "ANOTAAI_ORDER_REQUIRED"
        });
      }
      anotaAiLinks = [anotaAccepted];
      completedAssignment = anotaAccepted.status === "FINISHED";
    } else {
      const blocked = anotaInspection.blocked[0] || ifoodInspection.blocked[0];
      return res.status(409).json({
        error: blocked?.message || `Pedido ${orders[0]} não foi encontrado no iFood nem no Anota AI.`,
        code: blocked?.code || "ORDER_PLATFORM_NOT_FOUND"
      });
    }
  } else {
    // Adição à rota pelo motoboy: mesma validação da saída direta (iFood ou Anota AI).
    const resolution = await resolveCourierOrderPlatforms(orders, req.body);
    if (resolution.ambiguities.length) {
      return res.status(409).json({
        error: "Esse número existe no iFood e no Anota AI. Escolha a plataforma e confirme novamente.",
        code: "ORDER_PLATFORM_REQUIRED",
        platforms: resolution.ambiguities[0].platforms
      });
    }
    if (resolution.errors.length) {
      const first = resolution.errors[0];
      return res.status(409).json({ error: first.message, code: first.code || "ORDER_PLATFORM_INVALID" });
    }
    ifoodLinks = resolution.ifoodLinks;
    anotaAiLinks = resolution.anotaAiLinks;
    if (ifoodLinks.length + anotaAiLinks.length !== 1) {
      return res.status(409).json({ error: "Pedido não encontrado no iFood nem no Anota AI.", code: "ORDER_PLATFORM_REQUIRED" });
    }
    selectedPlatform = anotaAiLinks.length ? "anotaai" : "ifood";
  }

  if (!completedAssignment) {
    const routeShift = dispatchShiftAt();
    if (!routeShift) {
      return res.status(409).json({
        error:'A hamburgueria está entre turnos. Aguarde o próximo turno para adicionar uma entrega.',
        code:'OUTSIDE_OPERATIONAL_SHIFT'
      });
    }
    const attendance = await getCourierAttendance(courierId, routeShift.operational_date, routeShift.shift_code);
    if (!attendance || attendance.checked_out_at) {
      return res.status(403).json({
        error:'É necessário estar com presença confirmada e expediente aberto neste turno.',
        code:'ATTENDANCE_REQUIRED',
        shift_code:routeShift.shift_code
      });
    }
  }

  let result;
  try {
    if (completedAssignment && selectedPlatform === "ifood") {
      result = await assignCompletedIfoodOrder({
        actorUserId:req.session.user.id,
        courierId,
        link:ifoodLinks[0],
        departedAt,
        adminReason:reason
      });
    } else if (completedAssignment && selectedPlatform === "anotaai") {
      result = await assignCompletedAnotaAiOrder({
        actorUserId:req.session.user.id,
        courierId,
        link:anotaAiLinks[0],
        departedAt,
        adminReason:reason
      });
    } else {
      result = await createDispatchTransaction({
        actorUserId:req.session.user.id,
        courierId,
        orders,
        source:recovery ? 'ADMIN_RECOVERED' : 'COURIER',
        adminReason:reason || null,
        departedAt,
        ifoodLinks,
        anotaAiLinks,
        append:!recovery,
        recovery
      });
    }
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({error:'Este pedido já está vinculado. Atualize a rota.'});
    }
    throw err;
  }

  emitRealtime('dispatch:changed',{courier_id:courierId,dispatch_id:result.dispatch.id,change:'ORDER_ADDED'});
  emitRealtime('payment:changed',{courier_id:courierId,change:'ORDER_ADDED'});
  // Só o pedido que o motoboy ainda vai entregar toca no celular; a entrega já
  // feita lançada na conta dele aparece só no app.
  if (recovery && !completedAssignment) notifyCourier(courierId, courierPushMessages.orderAddedToRoute({ orderNumber: orders[0] }));
  if (ifoodLinks.length) emitRealtime('ifood:changed');
  if (anotaAiLinks.length) emitRealtime('anotaai:changed');

  res.status(201).json({
    dispatch:result.dispatch,
    external_dispatch:recovery,
    completed_assignment:completedAssignment,
    platform:selectedPlatform
  });

  if (!recovery && ifoodLinks.length) {
    setImmediate(() => runIfoodDispatchWorkerOnce().catch(err =>
      console.error('iFood dispatch after route addition:', ifoodDispatchErrorText(err))
    ));
  }
  if (anotaAiLinks.length) {
    setImmediate(() => runAnotaAiDispatchWorkerOnce().catch(err =>
      console.error('Anota AI dispatch after route addition:', anotaAiSafeError(err))
    ));
  }
}
// O motoboy pode incluir mais uma entrega na saída em andamento, mesmo com a
// conferência de sacolas ligada: o pedido entra no fim da rota (extra_orders).
app.post('/api/courier/route/orders', auth, courierOnly, asyncRoute((req,res)=>addRouteOrder(req,res,false)));
app.post('/api/admin/dispatches/link-external', auth, adminOnly, asyncRoute((req,res)=>addRouteOrder(req,res,true)));

app.post("/api/courier/depart", auth, courierOnly, asyncRoute(async (req, res) => {
  // Conferência de sacolas: a saída definitiva sai da pré-saída. Pedidos, plataformas e
  // token idempotente vêm do banco, nunca da tela.
  const preDepartureId = req.body?.pre_departure_id ? Number(req.body.pre_departure_id) : null;
  let preDeparture = null;
  if (preDepartureId) {
    try {
      preDeparture = await preDepartureService.prepareDispatch({
        courierId: req.session.user.id,
        id: preDepartureId,
        compositionVersion: req.body.composition_version
      });
    } catch (e) {
      return sendServiceError(res, e);
    }
    if (preDeparture.already_dispatched) {
      const replay = (await pool.query(`
        SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,d.registration_source,${orderArraySql("d")}
        FROM dispatches d WHERE d.client_token=$1 LIMIT 1
      `, [preDeparture.client_token])).rows[0];
      if (replay) return res.json({ dispatch: replay, duplicate: true, pre_departure_id: preDepartureId, server_now: new Date().toISOString() });
    }
    req.body.order_numbers = preDeparture.order_numbers;
    req.body.order_count = preDeparture.order_numbers.length;
    req.body.platform_selections = preDeparture.platform_selections;
    req.body.client_token = preDeparture.client_token;
    req.body.offline_queued = false;
    req.body.estimated_departed_at = null;
  } else if ((await preDepartureService.readCourierSettings(req.session.user.id)).pre_departure) {
    return sendServiceError(res, directDepartureRequiresCheck());
  }
  validateDepartureCount(req.body);
  await touchPresence(req.session.user.id, "COURIER_WEB");

  const user = await currentUser(req.session.user.id);
  if (user?.must_change_password) {
    return res.status(403).json({ error: "Altere sua senha temporária antes de registrar uma saída." });
  }

  const departureShift = dispatchShiftAt();
  if (!departureShift) {
    return res.status(409).json({
      error: "A hamburgueria está entre turnos. Aguarde o próximo turno para registrar uma saída.",
      code: "OUTSIDE_OPERATIONAL_SHIFT",
      server_now: new Date().toISOString()
    });
  }

  const attendanceDate = departureShift.operational_date;
  const attendance = await getCourierAttendance(req.session.user.id, attendanceDate, departureShift.shift_code);
  if (!attendance) {
    return res.status(403).json({
      error: `Confirme sua presença no turno de ${departureShift.shift_label} antes de registrar uma saída.`,
      code: "ATTENDANCE_REQUIRED",
      attendance_date: attendanceDate,
      shift_code: departureShift.shift_code,
      server_now: new Date().toISOString()
    });
  }
  if (attendance.checked_out_at) {
    return res.status(403).json({
      error: `Seu expediente de ${departureShift.shift_label} foi encerrado pelo Admin. Você não pode registrar novas saídas neste turno.`,
      code: "SHIFT_ENDED",
      attendance_date: attendanceDate,
      shift_code: departureShift.shift_code,
      checked_out_at: attendance.checked_out_at,
      server_now: new Date().toISOString()
    });
  }

  const orders = normalizeOrders(req.body);
  const clientToken = String(req.body.client_token || "").trim().slice(0, 100) || null;

  // v2.9: o motoboy precisa estar online para validar o pedido no iFood no
  // momento da saída. A saída manual/offline fica exclusiva do administrador.
  if (req.body.offline_queued === true) {
    await logOperationalConflict({
      type: "COURIER_OFFLINE_DEPARTURE_BLOCKED",
      severity: "warning",
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders,
      details: { reason: "IFOOD_ONLINE_VALIDATION_REQUIRED" }
    });
    return res.status(409).json({
      error: "Saída offline não é permitida para motoboy. Conecte-se à internet para validar os pedidos no iFood ou Anota AI, ou peça ao administrador para registrar uma saída manual.",
      code: "IFOOD_ONLINE_VALIDATION_REQUIRED",
      server_now: new Date().toISOString()
    });
  }

  const platformResolution = await resolveCourierOrderPlatforms(orders, req.body);

  if (platformResolution.ambiguities.length) {
    await logOperationalConflict({
      type: "ORDER_PLATFORM_SELECTION_REQUIRED",
      severity: "info",
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders: platformResolution.ambiguities.map(x => x.order_number),
      details: { ambiguities: platformResolution.ambiguities }
    });
    return res.status(409).json({
      error: "Um número de pedido existe em mais de uma plataforma. Escolha iFood ou Anota AI antes de despachar.",
      code: "ORDER_PLATFORM_REQUIRED",
      ambiguities: platformResolution.ambiguities,
      server_now: new Date().toISOString()
    });
  }

  if (platformResolution.errors.length) {
    const first = platformResolution.errors[0];
    if (preDepartureId) await preDepartureService.block({ id: preDepartureId, code: first.code || "ORDER_PLATFORM_INVALID", message: first.message, orderNumber: first.order_number });
    await logOperationalConflict({
      type: "COURIER_PLATFORM_ORDER_BLOCKED",
      severity: "warning",
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders: platformResolution.errors.map(x => x.order_number),
      details: { errors: platformResolution.errors }
    });
    return res.status(409).json({
      error: first.message,
      code: first.code || "ORDER_PLATFORM_INVALID",
      platform_error: first,
      server_now: new Date().toISOString()
    });
  }

  const ifoodLinks = platformResolution.ifoodLinks;
  const anotaAiLinks = platformResolution.anotaAiLinks;

  if (ifoodLinks.length + anotaAiLinks.length !== orders.length) {
    return res.status(409).json({
      error: "Todos os pedidos precisam estar identificados no iFood ou no Anota AI antes da saída.",
      code: "ORDER_PLATFORM_REQUIRED",
      server_now: new Date().toISOString()
    });
  }

  if (clientToken) {
    const replay = await pool.query(`
      SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,d.registration_source,
             ${orderArraySql("d")}
      FROM dispatches d
      WHERE d.client_token=$1
      LIMIT 1
    `, [clientToken]);

    if (replay.rowCount) {
      await logOperationalConflict({
        type: "IDEMPOTENT_REPLAY",
        severity: "info",
        actorUserId: req.session.user.id,
        courierId: req.session.user.id,
        orders,
        details: { client_token: clientToken }
      });
      return res.json({
        dispatch: replay.rows[0],
        duplicate: true,
        server_now: new Date().toISOString()
      });
    }
  }

  const inspection = await inspectOrders(orders, ifoodLinks, anotaAiLinks);

  if (inspection.active.length) {
    await logOperationalConflict({
      type: "ACTIVE_ORDER_DUPLICATE",
      severity: "critical",
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders: inspection.active.map(x => x.order_number),
      details: { conflicts: inspection.active }
    });

    return res.status(409).json({
      error: "Um ou mais pedidos já estão em uma saída ativa. Não é possível duplicar um pedido que está na rua.",
      code: "ORDER_ALREADY_ACTIVE",
      conflicts: inspection.active,
      server_now: new Date().toISOString()
    });
  }

  if (inspection.recent.length && req.body.confirm_recent_orders !== true) {
    await logOperationalConflict({
      type: "RECENT_ORDER_WARNING",
      severity: "warning",
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders: inspection.recent.map(x => x.order_number),
      details: { recent: inspection.recent }
    });

    return res.status(409).json({
      error: "Um ou mais pedidos já foram usados nesta data. Confirme se deseja continuar.",
      code: "RECENT_ORDER_CONFIRMATION",
      recent: recentWarningPayload(inspection.recent),
      server_now: new Date().toISOString()
    });
  }

  const activeQ = await pool.query(`
    SELECT d.id,d.departed_at,d.order_number,d.operational_stage,d.returning_at,${orderArraySql("d")}
    FROM dispatches d
    WHERE d.courier_id=$1 AND d.status='ON_ROAD'
    ORDER BY d.departed_at DESC,d.id DESC
    LIMIT 1
  `, [req.session.user.id]);

  if (activeQ.rowCount) {
    const active = activeQ.rows[0];
    const returning = operationalStage(active.operational_stage) === "RETURNING";
    return res.status(409).json({
      error: returning
        ? "Você ainda está retornando. Toque em ‘Cheguei na loja’ antes de registrar outra saída."
        : "Você ainda possui uma saída em andamento. Finalize as entregas, inicie o retorno e confirme ‘Cheguei na loja’ antes de registrar outra saída.",
      code: "RETURN_CHECKIN_REQUIRED",
      active,
      server_now: new Date().toISOString()
    });
  }

  const queuedDeparture = req.body.offline_queued === true
    ? normalizeQueuedDepartureTime(req.body.estimated_departed_at)
    : null;

  if (req.body.offline_queued === true && queuedDeparture) {
    const delayMinutes = Math.max(
      0,
      Math.round((Date.now() - Date.parse(queuedDeparture)) / 60000)
    );
    if (delayMinutes >= 5) {
      await logOperationalConflict({
        type: "OFFLINE_SYNC_DELAY",
        severity: delayMinutes >= 15 ? "critical" : "warning",
        actorUserId: req.session.user.id,
        courierId: req.session.user.id,
        orders,
        details: {
          delay_minutes: delayMinutes,
          estimated_departed_at: queuedDeparture
        }
      });
    }
  }

  let result;
  try {
    result = await createDispatchTransaction({
      actorUserId: req.session.user.id,
      courierId: req.session.user.id,
      orders,
      source: "COURIER",
      clientToken,
      departedAt: queuedDeparture,
      ifoodLinks,
      anotaAiLinks,
      preDepartureId,
      preDepartureCompositionVersion: preDeparture?.composition_version,
      enforcePreDeparture: true
    });
  } catch (e) {
    if (e.code === "PRE_DEPARTURE_REQUIRED" || (preDepartureId && String(e.code || "").match(/^(PRE_DEPARTURE_|ROUTE_STALE|ACK_REQUIRED|ORDER_RESERVED)/))) {
      return sendServiceError(res, e);
    }
    if (e.code === "PENDING_DELIVERIES_BLOCK_NEW_DEPARTURE") {
      return res.status(409).json({
        error: e.message,
        code: e.code,
        active: e.active || null,
        server_now: new Date().toISOString()
      });
    }
    if (["IFOOD_ORDER_ALREADY_LINKED","ANOTAAI_ORDER_ALREADY_LINKED","ANOTAAI_ORDER_CHANGED"].includes(e.code)) {
      return res.status(409).json({
        error: e.message,
        code: e.code
      });
    }

    if (e.code === "23505" && String(e.constraint || "").includes("active_order_locks")) {
      const raceInspection = await inspectOrders(orders, ifoodLinks, anotaAiLinks);
      await logOperationalConflict({
        type: "ACTIVE_ORDER_RACE_BLOCKED",
        severity: "critical",
        actorUserId: req.session.user.id,
        courierId: req.session.user.id,
        orders,
        details: { conflicts: raceInspection.active }
      });
      return res.status(409).json({
        error: "Outro registro utilizou este pedido ao mesmo tempo. Atualize e confira o pedido.",
        code: "ORDER_ALREADY_ACTIVE",
        conflicts: raceInspection.active
      });
    }
    throw e;
  }

  if (!result.duplicate) {
    await auditBestEffort(req.session.user.id, "DEPARTURE_REGISTERED", "dispatch", result.dispatch.id, {
      order_numbers: orders,
      order_count: orders.length,
      departed_at: result.dispatch.departed_at,
      source: "COURIER",
      platform_selections: platformResolution.selections,
      pending_delivery_gate_enforced: true,
      pre_departure_id: preDepartureId
    });
  }

  emitRealtime("dispatch:changed", { courier_id: req.session.user.id, dispatch_id: result.dispatch.id, change: "CREATED" });

  const ifoodDispatchQueued = ifoodLinks.length;
  const anotaAiDispatchCount = anotaAiLinks.length;

  res.status(result.duplicate ? 200 : 201).json({
    dispatch: result.dispatch,
    closed_previous: result.closedPrevious,
    duplicate: result.duplicate,
    pre_departure_id: preDepartureId,
    platforms: platformResolution.selections,
    ifood_dispatch: {
      linked_orders: ifoodDispatchQueued,
      queued: ifoodDispatchQueued > 0,
      automatic_enabled: ifoodDispatchEnabled(),
      mode: ifoodDispatchQueued
        ? (ifoodDispatchEnabled() ? "ASYNC_AUTOMATIC" : "WAITING_ENABLE")
        : "NONE"
    },
    anotaai_dispatch: {
      linked_orders: anotaAiDispatchCount
    },
    server_now: new Date().toISOString()
  });

  if (ifoodDispatchQueued > 0) {
    setImmediate(() => {
      runIfoodDispatchWorkerOnce().catch(err => {
        console.error("iFood dispatch after departure:", ifoodDispatchErrorText(err));
      });
    });
  }

  if (anotaAiDispatchCount > 0) {
    setImmediate(() => {
      runAnotaAiDispatchWorkerOnce().catch(err => {
        console.error("Anota AI dispatch after departure:", anotaAiSafeError(err));
      });
    });
  }
}));


function normalizePeriodQuery(query) {
  const from = validDate(query.from) ? String(query.from) : null;
  const to = validDate(query.to) ? String(query.to) : null;
  if (!from || !to) {
    const err = new Error("Informe as datas inicial e final.");
    err.status = 400;
    throw err;
  }
  if (from > to) {
    const err = new Error("A data inicial não pode ser maior que a data final.");
    err.status = 400;
    throw err;
  }
  return { from, to };
}

function parsePositiveInt(v, fallback, max = 500) {
  const n = Number.parseInt(String(v ?? ""), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function parseHistoryFilters(query) {
  const page = parsePositiveInt(query.page, 1, 100000);
  const pageSize = parsePositiveInt(query.page_size, 25, 100);
  const courierId = query.courier_id && /^\d+$/.test(String(query.courier_id))
    ? Number(query.courier_id)
    : null;
  const status = ["ON_ROAD", "RELEASED"].includes(String(query.status || "").toUpperCase())
    ? String(query.status).toUpperCase()
    : null;
  const from = validDate(query.from) ? String(query.from) : null;
  const to = validDate(query.to) ? String(query.to) : null;
  const search = String(query.search || "").trim().slice(0, 100);

  if (from && to && from > to) {
    const err = new Error("A data inicial não pode ser maior que a data final.");
    err.status = 400;
    throw err;
  }

  return { page, pageSize, courierId, status, from, to, search };
}


async function transferDispatchOrderAdmin({
  actorUserId,
  orderItemId,
  targetCourierId,
  reason
}) {
  const operationalSla = await getOperationalSlaSettings();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const orderRow = (await client.query(`
      SELECT
        o.id AS order_item_id,o.dispatch_id,o.order_number,o.platform,
        d.courier_id AS source_courier_id,d.departed_at,d.released_at,d.status,
        d.operational_stage,d.returning_at,d.returned_at,
        d.route_sla_minutes,d.return_sla_minutes,d.operational_date,d.shift_code,
        d.dispatch_code,d.registration_source,
        u.name AS source_courier_name
      FROM dispatch_orders o
      JOIN dispatches d ON d.id=o.dispatch_id
      JOIN users u ON u.id=d.courier_id
      WHERE o.id=$1
      FOR UPDATE OF o,d
    `, [orderItemId])).rows[0];

    if (!orderRow) {
      throw Object.assign(new Error("Pedido não encontrado no histórico."), { status: 404, code: "TRANSFER_ORDER_NOT_FOUND" });
    }

    if (Number(orderRow.source_courier_id) === Number(targetCourierId)) {
      throw Object.assign(new Error("Esse pedido já está alocado para esse motoboy."), { status: 409, code: "TRANSFER_SAME_COURIER" });
    }

    const targetCourier = (await client.query(`
      SELECT id,name,active,approval_status
      FROM users
      WHERE id=$1 AND role='courier'
      FOR UPDATE
    `, [targetCourierId])).rows[0];

    if (!targetCourier || !targetCourier.active || targetCourier.approval_status !== "APPROVED") {
      throw Object.assign(new Error("O motoboy de destino precisa estar ativo e aprovado."), { status: 409, code: "TRANSFER_TARGET_UNAVAILABLE" });
    }

    const lockIds = [Number(orderRow.source_courier_id), Number(targetCourierId)].sort((a,b)=>a-b);
    for (const id of lockIds) await client.query("SELECT pg_advisory_xact_lock($1::int)", [id]);

    const paymentDate = orderRow.operational_date || orderDateSP(orderRow.departed_at);
    const shiftCode = normalizeShiftCode(orderRow.shift_code);
    const paymentRows = (await client.query(`
      SELECT courier_id,status
      FROM courier_payments
      WHERE courier_id=ANY($1::int[])
        AND payment_date=$2::date
        AND shift_code IS NOT DISTINCT FROM $3::text
      FOR UPDATE
    `, [[Number(orderRow.source_courier_id), Number(targetCourierId)], paymentDate, shiftCode])).rows;

    const lockedPayment = paymentRows.find(x => x.status && x.status !== "OPEN");
    if (lockedPayment) {
      throw Object.assign(new Error("O pagamento desse turno já foi conferido ou pago. Reabra o turno no Financeiro antes de transferir o pedido."), {
        status: 409,
        code: "TRANSFER_PAYMENT_LOCKED"
      });
    }

    const sourceCount = Number((await client.query(
      "SELECT COUNT(*)::int AS c FROM dispatch_orders WHERE dispatch_id=$1",
      [orderRow.dispatch_id]
    )).rows[0].c || 0);

    let targetDispatchId = Number(orderRow.dispatch_id);
    let reusedTargetRoute = false;
    let createdTargetDispatch = false;

    if (orderRow.status === "ON_ROAD") {
      const activeTarget = (await client.query(`
        SELECT *
        FROM dispatches
        WHERE courier_id=$1 AND status='ON_ROAD'
        ORDER BY departed_at DESC,id DESC
        LIMIT 1
        FOR UPDATE
      `, [targetCourierId])).rows[0];

      if (activeTarget) {
        if (operationalStage(activeTarget.operational_stage) === "RETURNING") {
          throw Object.assign(new Error("O motoboy de destino já está retornando para a loja. Confirme a chegada antes de transferir um pedido em rota."), {
            status: 409,
            code: "TRANSFER_TARGET_RETURNING"
          });
        }
        const targetCount = Number((await client.query(
          "SELECT COUNT(*)::int AS c FROM dispatch_orders WHERE dispatch_id=$1",
          [activeTarget.id]
        )).rows[0].c || 0);
        if (targetCount >= 5) {
          throw Object.assign(new Error("A rota do motoboy de destino já possui 5 pedidos."), { status: 409, code: "TRANSFER_TARGET_ROUTE_FULL" });
        }
        targetDispatchId = Number(activeTarget.id);
        reusedTargetRoute = true;
      } else if (sourceCount === 1) {
        await client.query("UPDATE dispatches SET courier_id=$2 WHERE id=$1", [orderRow.dispatch_id,targetCourierId]);
      } else {
        const code = "DSP-" + Date.now().toString(36).toUpperCase() + "-T" + Math.random().toString(36).slice(2,5).toUpperCase();
        const newDispatch = (await client.query(`
          INSERT INTO dispatches(
            dispatch_code,order_number,courier_id,departed_at,status,
            registered_by,registration_source,admin_reason,closed_reason,
            operational_stage,route_sla_minutes,return_sla_minutes,
            operational_date,shift_code
          )
          VALUES($1,$2,$3,$4::timestamptz,'ON_ROAD',$5,'ADMIN_TRANSFER',$6,NULL,
                 'EN_ROUTE',$7,$8,$9::date,$10)
          RETURNING id
        `, [
          code,orderRow.order_number,targetCourierId,orderRow.departed_at,actorUserId,reason,
          operationalRouteSlaMinutes(1, operationalSla),orderRow.return_sla_minutes || operationalSla.returnMinutes,
          paymentDate,shiftCode
        ])).rows[0];
        targetDispatchId = Number(newDispatch.id);
        createdTargetDispatch = true;
      }
    } else if (sourceCount === 1) {
      await client.query("UPDATE dispatches SET courier_id=$2 WHERE id=$1", [orderRow.dispatch_id,targetCourierId]);
    } else {
      const code = "DSP-" + Date.now().toString(36).toUpperCase() + "-T" + Math.random().toString(36).slice(2,5).toUpperCase();
      const newDispatch = (await client.query(`
        INSERT INTO dispatches(
          dispatch_code,order_number,courier_id,departed_at,released_at,released_by,status,
          registered_by,registration_source,admin_reason,closed_reason,
          operational_stage,returning_at,returned_at,returned_by,
          return_source,return_reason,arrival_source,arrival_reason,
          route_sla_minutes,return_sla_minutes,operational_date,shift_code
        )
        VALUES(
          $1,$2,$3,$4::timestamptz,COALESCE($5::timestamptz,NOW()),$6,'RELEASED',
          $6,'ADMIN_TRANSFER',$7,'ORDER_TRANSFERRED_CORRECTION',
          'COMPLETED',$8::timestamptz,COALESCE($9::timestamptz,$5::timestamptz,NOW()),$6,
          'ADMIN_TRANSFER','ORDER_TRANSFERRED_CORRECTION','ADMIN_TRANSFER','ORDER_TRANSFERRED_CORRECTION',
          $10,$11,$12::date,$13
        )
        RETURNING id
      `, [
        code,orderRow.order_number,targetCourierId,orderRow.departed_at,orderRow.released_at,
        actorUserId,reason,orderRow.returning_at,orderRow.returned_at,
        operationalRouteSlaMinutes(1, operationalSla),orderRow.return_sla_minutes || operationalSla.returnMinutes,
        paymentDate,shiftCode
      ])).rows[0];
      targetDispatchId = Number(newDispatch.id);
      createdTargetDispatch = true;
    }

    if (targetDispatchId !== Number(orderRow.dispatch_id)) {
      await client.query("UPDATE dispatch_orders SET dispatch_id=$2 WHERE id=$1", [orderItemId,targetDispatchId]);

      await client.query(`
        UPDATE ifood_dispatch_links
        SET dispatch_id=$2
        WHERE dispatch_id=$1 AND LOWER(local_order_number)=LOWER($3)
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number]);

      await client.query(`
        UPDATE anotaai_dispatch_links
        SET dispatch_id=$2
        WHERE dispatch_id=$1 AND LOWER(local_order_number)=LOWER($3)
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number]);

      await client.query(`
        UPDATE ifood_dispatch_jobs
        SET dispatch_id=$2,updated_at=NOW()
        WHERE dispatch_id=$1
          AND ifood_order_id IN (
            SELECT ifood_order_id FROM ifood_dispatch_links
            WHERE dispatch_id=$2 AND LOWER(local_order_number)=LOWER($3)
          )
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number]);

      await client.query(`
        UPDATE ifood_delivery_confirmations c
        SET dispatch_id=$2,courier_id=$4,updated_at=NOW()
        WHERE dispatch_id=$1
          AND ifood_order_id IN (
            SELECT ifood_order_id FROM ifood_dispatch_links
            WHERE dispatch_id=$2 AND LOWER(local_order_number)=LOWER($3)
          )
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number,targetCourierId]);

      await client.query(`
        UPDATE anotaai_delivery_confirmations c
        SET dispatch_id=$2,courier_id=$4
        WHERE dispatch_id=$1
          AND anotaai_order_id IN (
            SELECT anotaai_order_id FROM anotaai_dispatch_links
            WHERE dispatch_id=$2 AND LOWER(local_order_number)=LOWER($3)
          )
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number,targetCourierId]);

      await client.query(`
        UPDATE active_order_locks
        SET dispatch_id=$2,courier_id=$4
        WHERE dispatch_id=$1
          AND LOWER(order_number)=LOWER($3)
          AND platform=$5
      `, [orderRow.dispatch_id,targetDispatchId,orderRow.order_number,targetCourierId,orderRow.platform]);

      const remaining = (await client.query(
        "SELECT id,order_number FROM dispatch_orders WHERE dispatch_id=$1 ORDER BY id LIMIT 1",
        [orderRow.dispatch_id]
      )).rows[0];

      if (remaining) {
        await client.query("UPDATE dispatches SET order_number=$2 WHERE id=$1", [orderRow.dispatch_id,remaining.order_number]);
      } else {
        await client.query("DELETE FROM dispatches WHERE id=$1", [orderRow.dispatch_id]);
      }
    } else {
      await client.query(
        "UPDATE active_order_locks SET courier_id=$2 WHERE dispatch_id=$1 AND LOWER(order_number)=LOWER($3) AND platform=$4",
        [orderRow.dispatch_id,targetCourierId,orderRow.order_number,orderRow.platform]
      );
      await client.query(
        "UPDATE ifood_delivery_confirmations SET courier_id=$2,updated_at=NOW() WHERE dispatch_id=$1",
        [orderRow.dispatch_id,targetCourierId]
      );
      await client.query(
        "UPDATE anotaai_delivery_confirmations SET courier_id=$2 WHERE dispatch_id=$1",
        [orderRow.dispatch_id,targetCourierId]
      );
    }

    if (orderRow.status === "ON_ROAD") {
      const targetCount = Number((await client.query(
        "SELECT COUNT(*)::int AS c FROM dispatch_orders WHERE dispatch_id=$1",
        [targetDispatchId]
      )).rows[0].c || 1);
      await client.query(
        "UPDATE dispatches SET route_sla_minutes=$2 WHERE id=$1",
        [targetDispatchId,operationalRouteSlaMinutes(targetCount,operationalSla)]
      );
      if (targetDispatchId !== Number(orderRow.dispatch_id)) {
        const sourceLeft = Number((await client.query(
          "SELECT COUNT(*)::int AS c FROM dispatch_orders WHERE dispatch_id=$1",
          [orderRow.dispatch_id]
        )).rows[0]?.c || 0);
        if (sourceLeft > 0) {
          await client.query(
            "UPDATE dispatches SET route_sla_minutes=$2 WHERE id=$1",
            [orderRow.dispatch_id,operationalRouteSlaMinutes(sourceLeft,operationalSla)]
          );
        }
      }
    }

    await client.query(`
      INSERT INTO audit_logs(user_id,action,entity,entity_id,details)
      VALUES($1,'ORDER_TRANSFERRED','dispatch',$2,$3::jsonb)
    `, [
      actorUserId,
      targetDispatchId,
      JSON.stringify({
        order_item_id: Number(orderItemId),
        order_number: orderRow.order_number,
        platform: orderRow.platform,
        from_dispatch_id: Number(orderRow.dispatch_id),
        to_dispatch_id: targetDispatchId,
        from_courier_id: Number(orderRow.source_courier_id),
        from_courier_name: orderRow.source_courier_name,
        to_courier_id: Number(targetCourierId),
        to_courier_name: targetCourier.name,
        reason,
        payment_date: paymentDate,
        shift_code: shiftCode,
        reused_target_route: reusedTargetRoute,
        created_target_dispatch: createdTargetDispatch
      })
    ]);

    await client.query("COMMIT");

    return {
      order_number: orderRow.order_number,
      platform: orderRow.platform,
      from_courier_id: Number(orderRow.source_courier_id),
      from_courier_name: orderRow.source_courier_name,
      to_courier_id: Number(targetCourierId),
      to_courier_name: targetCourier.name,
      from_dispatch_id: Number(orderRow.dispatch_id),
      to_dispatch_id: targetDispatchId
    };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

app.post("/api/admin/dispatch-orders/:orderItemId/transfer", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderItemId = Number(req.params.orderItemId);
  const targetCourierId = Number(req.body?.target_courier_id);
  const reason = String(req.body?.reason || "").trim().slice(0,250);

  if (!Number.isInteger(orderItemId) || orderItemId < 1) {
    return res.status(400).json({ error: "Pedido inválido." });
  }
  if (!Number.isInteger(targetCourierId) || targetCourierId < 1) {
    return res.status(400).json({ error: "Selecione o motoboy de destino." });
  }
  if (reason.length < 3) {
    return res.status(400).json({ error: "Informe o motivo da transferência." });
  }

  try {
    const transfer = await transferDispatchOrderAdmin({
      actorUserId: req.session.user.id,
      orderItemId,
      targetCourierId,
      reason
    });

    emitRealtime("dispatch:changed", { courier_id: transfer.from_courier_id, change: "ORDER_TRANSFERRED" });
    emitRealtime("dispatch:changed", { courier_id: transfer.to_courier_id, dispatch_id: transfer.to_dispatch_id, change: "ORDER_TRANSFERRED" });
    emitRealtime("payment:changed", { courier_id: transfer.from_courier_id, change: "ORDER_TRANSFERRED" });
    emitRealtime("payment:changed", { courier_id: transfer.to_courier_id, change: "ORDER_TRANSFERRED" });
    emitRealtime("ifood:changed", { courier_ids: [transfer.from_courier_id, transfer.to_courier_id] });
    emitRealtime("anotaai:changed");
    notifyCourier(transfer.to_courier_id, courierPushMessages.orderTransferredIn({ orderNumber: transfer.order_number }));
    if (Number(transfer.from_courier_id) !== Number(transfer.to_courier_id)) {
      notifyCourier(transfer.from_courier_id, courierPushMessages.orderTransferredOut({
        orderNumber: transfer.order_number,
        toName: transfer.to_courier_name
      }));
    }

    res.json({
      ok: true,
      transfer,
      message: `Pedido ${transfer.order_number} transferido de ${transfer.from_courier_name} para ${transfer.to_courier_name}.`,
      server_now: new Date().toISOString()
    });
  } catch (err) {
    if (err?.status) {
      return res.status(err.status).json({ error: err.message, code: err.code || "ORDER_TRANSFER_FAILED" });
    }
    throw err;
  }
}));

app.get("/api/admin/history", auth, adminOnly, asyncRoute(async (req, res) => {
  const f = parseHistoryFilters(req.query);
  const params = [];
  const where = [];

  if (f.courierId) {
    params.push(f.courierId);
    where.push(`d.courier_id=$${params.length}`);
  }
  if (f.status) {
    params.push(f.status);
    where.push(`d.status=$${params.length}`);
  }
  if (f.from) {
    params.push(f.from);
    where.push(`(d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date >= $${params.length}::date`);
  }
  if (f.to) {
    params.push(f.to);
    where.push(`(d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date <= $${params.length}::date`);
  }
  if (f.search) {
    params.push(`%${f.search}%`);
    const p = params.length;
    where.push(`(
      u.name ILIKE $${p}
      OR u.username ILIKE $${p}
      OR d.dispatch_code ILIKE $${p}
      OR d.order_number ILIKE $${p}
      OR EXISTS (
        SELECT 1 FROM dispatch_orders so
        WHERE so.dispatch_id=d.id AND so.order_number ILIKE $${p}
      )
    )`);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const countQ = await pool.query(`
    SELECT COUNT(*)::int AS total
    FROM dispatches d
    JOIN users u ON u.id=d.courier_id
    ${whereSql}
  `, params);

  const total = countQ.rows[0].total;
  const offset = (f.page - 1) * f.pageSize;
  params.push(f.pageSize);
  const limitParam = params.length;
  params.push(offset);
  const offsetParam = params.length;

  const rows = (await pool.query(`
    SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.released_at,d.status,
           d.operational_stage,d.returning_at,d.returned_at,d.route_sla_minutes,d.return_sla_minutes,
           d.registration_source,d.admin_reason,d.registered_by,
           u.id AS courier_id,u.name AS courier_name,u.username,
           ru.name AS registered_by_name,
           ${orderArraySql("d")},
           COALESCE((
             SELECT json_agg(json_build_object(
               'id',so.id,
               'order_number',so.order_number,
               'platform',so.platform
             ) ORDER BY so.id)
             FROM dispatch_orders so
             WHERE so.dispatch_id=d.id
           ),'[]'::json) AS order_items
    FROM dispatches d
    JOIN users u ON u.id=d.courier_id
    LEFT JOIN users ru ON ru.id=d.registered_by
    ${whereSql}
    ORDER BY d.departed_at DESC,d.id DESC
    LIMIT $${limitParam} OFFSET $${offsetParam}
  `, params)).rows;

  res.json({
    rows,
    pagination: {
      page: f.page,
      pageSize: f.pageSize,
      total,
      pages: Math.max(1, Math.ceil(total / f.pageSize))
    },
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/reports/period", auth, adminOnly, asyncRoute(async (req, res) => {
  const { from, to } = normalizePeriodQuery(req.query);

  const metrics = (await pool.query(`
    WITH dispatch_counts AS (
      SELECT d.id,d.courier_id,d.departed_at,COUNT(o.id)::int AS order_count
      FROM dispatches d
      JOIN dispatch_orders o ON o.dispatch_id=d.id
      WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
            BETWEEN $1::date AND $2::date
      GROUP BY d.id,d.courier_id,d.departed_at
    )
    SELECT
      COUNT(*)::int AS dispatches,
      COALESCE(SUM(order_count),0)::int AS orders,
      COUNT(DISTINCT courier_id)::int AS couriers,
      ROUND(COALESCE(AVG(order_count),0)::numeric,2) AS avg_orders_per_dispatch,
      COALESCE(MAX(order_count),0)::int AS max_orders_per_dispatch
    FROM dispatch_counts
  `, [from, to])).rows[0];

  const byCourier = (await pool.query(`
    SELECT
      u.id,u.name,u.username,
      COUNT(DISTINCT d.id)::int AS dispatches,
      COUNT(o.id)::int AS orders,
      ROUND((COUNT(o.id)::numeric / NULLIF(COUNT(DISTINCT d.id),0)),2) AS avg_orders_per_dispatch,
      MIN(d.departed_at) AS first_departure,
      MAX(d.departed_at) AS last_departure
    FROM dispatches d
    JOIN users u ON u.id=d.courier_id
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
          BETWEEN $1::date AND $2::date
    GROUP BY u.id,u.name,u.username
    ORDER BY orders DESC,dispatches DESC,u.name
  `, [from, to])).rows;

  const byDay = (await pool.query(`
    SELECT
      to_char((d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date,'YYYY-MM-DD') AS day,
      COUNT(DISTINCT d.id)::int AS dispatches,
      COUNT(o.id)::int AS orders
    FROM dispatches d
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
          BETWEEN $1::date AND $2::date
    GROUP BY 1
    ORDER BY 1
  `, [from, to])).rows;

  const byHour = (await pool.query(`
    SELECT
      EXTRACT(HOUR FROM (d.departed_at AT TIME ZONE 'America/Sao_Paulo'))::int AS hour,
      COUNT(DISTINCT d.id)::int AS dispatches,
      COUNT(o.id)::int AS orders
    FROM dispatches d
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
          BETWEEN $1::date AND $2::date
    GROUP BY 1
    ORDER BY 1
  `, [from, to])).rows;

  const busiestHour = byHour.reduce(
    (best, row) => !best || row.orders > best.orders ? row : best,
    null
  );

  res.json({
    from,
    to,
    metrics: {
      orders: metrics.orders,
      dispatches: metrics.dispatches,
      couriers: metrics.couriers,
      avgOrdersPerDispatch: Number(metrics.avg_orders_per_dispatch || 0),
      maxOrdersPerDispatch: metrics.max_orders_per_dispatch,
      busiestHour: busiestHour ? busiestHour.hour : null,
      busiestHourOrders: busiestHour ? busiestHour.orders : 0
    },
    byCourier,
    byDay,
    byHour,
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/reports/comparison", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    WITH base AS (
      SELECT
        (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date AS day,
        date_trunc('month', d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date AS month_start,
        o.id AS order_id,
        d.id AS dispatch_id
      FROM dispatches d
      JOIN dispatch_orders o ON o.dispatch_id=d.id
    )
    SELECT
      COUNT(order_id) FILTER (
        WHERE day=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS today_orders,
      COUNT(order_id) FILTER (
        WHERE day=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date-1
      )::int AS yesterday_orders,
      COUNT(DISTINCT dispatch_id) FILTER (
        WHERE day=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS today_dispatches,
      COUNT(DISTINCT dispatch_id) FILTER (
        WHERE day=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date-1
      )::int AS yesterday_dispatches,
      COUNT(order_id) FILTER (
        WHERE month_start=date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS current_month_orders,
      COUNT(order_id) FILTER (
        WHERE month_start=(date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')-INTERVAL '1 month')::date
      )::int AS previous_month_orders,
      COUNT(DISTINCT dispatch_id) FILTER (
        WHERE month_start=date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS current_month_dispatches,
      COUNT(DISTINCT dispatch_id) FILTER (
        WHERE month_start=(date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')-INTERVAL '1 month')::date
      )::int AS previous_month_dispatches
    FROM base
  `);

  const r = q.rows[0];
  const pct = (current, previous) => {
    if (!previous) return current ? 100 : 0;
    return Number((((current - previous) / previous) * 100).toFixed(1));
  };

  res.json({
    todayVsYesterday: {
      orders: {
        current: r.today_orders,
        previous: r.yesterday_orders,
        changePct: pct(r.today_orders, r.yesterday_orders)
      },
      dispatches: {
        current: r.today_dispatches,
        previous: r.yesterday_dispatches,
        changePct: pct(r.today_dispatches, r.yesterday_dispatches)
      }
    },
    monthVsPrevious: {
      orders: {
        current: r.current_month_orders,
        previous: r.previous_month_orders,
        changePct: pct(r.current_month_orders, r.previous_month_orders)
      },
      dispatches: {
        current: r.current_month_dispatches,
        previous: r.previous_month_dispatches,
        changePct: pct(r.current_month_dispatches, r.previous_month_dispatches)
      }
    },
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/reports/period.csv", auth, adminOnly, asyncRoute(async (req, res) => {
  const { from, to } = normalizePeriodQuery(req.query);

  const rows = (await pool.query(`
    SELECT
      to_char(d.departed_at AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY') AS date_br,
      to_char(d.departed_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI:SS') AS time_br,
      u.name AS courier_name,
      u.username,
      o.order_number,
      d.dispatch_code,
      CASE
        WHEN d.status='RELEASED' THEN 'CONCLUÍDO'
        WHEN d.operational_stage='RETURNING' THEN 'RETORNANDO'
        ELSE 'EM ROTA'
      END AS status,
      CASE WHEN d.returning_at IS NULL THEN '' ELSE
        to_char(d.returning_at AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI:SS')
      END AS returning_br,
      CASE WHEN COALESCE(d.returned_at,d.released_at) IS NULL THEN '' ELSE
        to_char(COALESCE(d.returned_at,d.released_at) AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI:SS')
      END AS returned_br,
      COALESCE(d.route_sla_minutes,0)::int AS route_sla_minutes,
      COALESCE(d.return_sla_minutes,0)::int AS return_sla_minutes
    FROM dispatches d
    JOIN users u ON u.id=d.courier_id
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date
          BETWEEN $1::date AND $2::date
    ORDER BY d.departed_at,o.id
  `, [from, to])).rows;

  const header = [
    "Data","Horário da saída","Motoboy","Usuário","Pedido",
    "Código da saída","Status","Retorno iniciado","Chegada na loja","SLA rota (min)","SLA retorno (min)"
  ];
  const lines = [header.map(csvCell).join(";")];

  for (const r of rows) {
    lines.push([
      r.date_br,r.time_br,r.courier_name,r.username,r.order_number,
      r.dispatch_code,r.status,r.returning_br,r.returned_br,r.route_sla_minutes,r.return_sla_minutes
    ].map(csvCell).join(";"));
  }

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="despachefull-${from}-a-${to}.csv"`
  );
  res.send("\uFEFF" + lines.join("\r\n"));

  await audit(req.session.user.id, "PERIOD_REPORT_EXPORTED", "report", null, {
    from,
    to,
    rows: rows.length
  });
}));


app.post("/api/admin/dispatches/manual", auth, adminOnly, asyncRoute(async (req, res) => {
  const courierId = Number(req.body.courier_id);
  if (!Number.isInteger(courierId) || courierId < 1) {
    return res.status(400).json({ error: "Selecione um motoboy." });
  }

  const courierQ = await pool.query(`
    SELECT id,name,username,active,approval_status
    FROM users
    WHERE id=$1 AND role='courier'
  `, [courierId]);

  const courier = courierQ.rows[0];
  if (!courier) return res.status(404).json({ error: "Motoboy não encontrado." });
  if (!courier.active || courier.approval_status !== "APPROVED") {
    return res.status(400).json({ error: "O motoboy selecionado não está ativo e aprovado." });
  }

  const departureShift = dispatchShiftAt();
  if (!departureShift) {
    return res.status(409).json({
      error: "A hamburgueria está entre turnos. Aguarde o próximo turno para registrar uma saída manual.",
      code: "OUTSIDE_OPERATIONAL_SHIFT"
    });
  }
  const attendanceDate = departureShift.operational_date;
  const attendance = await getCourierAttendance(courierId, attendanceDate, departureShift.shift_code);
  if (!attendance) {
    return res.status(409).json({
      error: `Este motoboy ainda não confirmou presença no turno de ${departureShift.shift_label}.`,
      code: "ATTENDANCE_REQUIRED",
      attendance_date: attendanceDate,
      shift_code: departureShift.shift_code
    });
  }
  if (attendance.checked_out_at) {
    return res.status(403).json({
      error: `O expediente de ${departureShift.shift_label} deste motoboy já foi encerrado pelo Admin. Nova saída bloqueada neste turno.`,
      code: "SHIFT_ENDED",
      attendance_date: attendanceDate,
      shift_code: departureShift.shift_code,
      checked_out_at: attendance.checked_out_at
    });
  }

  const orders = normalizeOrders(req.body);
  const reason = String(req.body.reason || "").trim().slice(0, 250);

  const ifoodInspection = await inspectIfoodOrdersForDeparture(orders);
  if (ifoodInspection.blocked.length) {
    return res.status(409).json({
      error: ifoodInspection.blocked[0].message,
      code: ifoodInspection.blocked[0].code,
      ifood: ifoodInspection.blocked[0]
    });
  }
  const clientToken = String(req.body.client_token || "").trim().slice(0, 100) || null;

  if (clientToken) {
    const replay = await pool.query("SELECT id FROM dispatches WHERE client_token=$1 LIMIT 1", [clientToken]);
    if (replay.rowCount) {
      return res.json({ duplicate: true, dispatch: { id: replay.rows[0].id } });
    }
  }

  const activeCourierDispatch = (await pool.query(`
    SELECT id,dispatch_code,departed_at,operational_stage,returning_at
    FROM dispatches
    WHERE courier_id=$1 AND status='ON_ROAD'
    ORDER BY departed_at DESC,id DESC
    LIMIT 1
  `, [courierId])).rows[0];

  if (activeCourierDispatch) {
    return res.status(409).json({
      error: "Este motoboy possui uma saída ativa. Confirme as entregas pendentes ou solicite liberação administrativa antes de registrar outra saída.",
      code: "PENDING_DELIVERIES_BLOCK_NEW_DEPARTURE",
      active: activeCourierDispatch
    });
  }

  const inspection = await inspectOrders(orders, ifoodInspection.accepted);

  if (inspection.active.length) {
    await logOperationalConflict({
      type: "ACTIVE_ORDER_DUPLICATE_ADMIN",
      severity: "critical",
      actorUserId: req.session.user.id,
      courierId,
      orders: inspection.active.map(x => x.order_number),
      details: { conflicts: inspection.active }
    });

    return res.status(409).json({
      error: "Pedido já está em uma saída ativa. Corrija a situação antes de registrar novamente.",
      code: "ORDER_ALREADY_ACTIVE",
      conflicts: inspection.active
    });
  }

  if (inspection.recent.length && req.body.confirm_recent_orders !== true) {
    await logOperationalConflict({
      type: "RECENT_ORDER_WARNING_ADMIN",
      severity: "warning",
      actorUserId: req.session.user.id,
      courierId,
      orders: inspection.recent.map(x => x.order_number),
      details: { recent: inspection.recent }
    });

    return res.status(409).json({
      error: "Pedido utilizado nesta data. Confirme para continuar.",
      code: "RECENT_ORDER_CONFIRMATION",
      recent: recentWarningPayload(inspection.recent)
    });
  }

  let result;
  try {
    result = await createDispatchTransaction({
      actorUserId: req.session.user.id,
      courierId,
      orders,
      source: "ADMIN",
      adminReason: reason || "Registro manual pelo administrador",
      clientToken,
      ifoodLinks: ifoodInspection.accepted
    });
  } catch (e) {
    if (e.code === "PENDING_DELIVERIES_BLOCK_NEW_DEPARTURE") {
      return res.status(409).json({
        error: e.message,
        code: e.code,
        active: e.active || null
      });
    }

    if (e.code === "23505" && String(e.constraint || "").includes("active_order_locks")) {
      const raceInspection = await inspectOrders(orders, ifoodInspection.accepted);

      await logOperationalConflict({
        type: "ACTIVE_ORDER_RACE_BLOCKED_ADMIN",
        severity: "critical",
        actorUserId: req.session.user.id,
        courierId,
        orders,
        details: { conflicts: raceInspection.active }
      });

      return res.status(409).json({
        error: "Outro registro utilizou este pedido ao mesmo tempo. Atualize e confira o pedido.",
        code: "ORDER_ALREADY_ACTIVE",
        conflicts: raceInspection.active
      });
    }

    throw e;
  }

  if (!result.duplicate) {
    await auditBestEffort(req.session.user.id, "MANUAL_DEPARTURE_REGISTERED", "dispatch", result.dispatch.id, {
      courier_id: courierId,
      courier_name: courier.name,
      order_numbers: orders,
      order_count: orders.length,
      reason: reason || "Não informado",
      pending_delivery_gate_enforced: true
    });

    await createNotification({
      type: "MANUAL_DEPARTURE",
      severity: "info",
      title: "Saída manual registrada",
      message: `${courier.name}: ${orders.join(", ")}. Motivo: ${reason || "não informado"}`,
      courierId,
      dispatchId: result.dispatch.id,
      uniqueKey: `manual:${result.dispatch.id}`
    });
  }

  emitRealtime("dispatch:changed", { courier_id: courierId, dispatch_id: result.dispatch.id, change: "CREATED" });
  res.status(result.duplicate ? 200 : 201).json({
    dispatch: result.dispatch,
    closed_previous: result.closedPrevious,
    duplicate: result.duplicate,
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/notifications", auth, adminOnly, asyncRoute(async (req, res) => {
  const limit = parsePositiveInt(req.query.limit, 50, 150);
  const unreadOnly = String(req.query.unread_only || "") === "true";

  const params = [limit];
  const where = unreadOnly ? "WHERE n.read_at IS NULL" : "";

  const rows = (await pool.query(`
    SELECT n.id,n.type,n.severity,n.title,n.message,n.courier_id,n.dispatch_id,
           n.created_at,n.read_at,u.name AS courier_name
    FROM notifications n
    LEFT JOIN users u ON u.id=n.courier_id
    ${where}
    ORDER BY n.created_at DESC,n.id DESC
    LIMIT $1
  `, params)).rows;

  const countQ = await pool.query(
    "SELECT COUNT(*)::int AS unread FROM notifications WHERE read_at IS NULL"
  );

  res.json({
    rows,
    unread: countQ.rows[0].unread,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/admin/notifications/:id/read", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    UPDATE notifications
    SET read_at=COALESCE(read_at,NOW())
    WHERE id=$1
    RETURNING id,read_at
  `, [req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Notificação não encontrada." });

  emitRealtime("notification:changed");
  res.json({ notification: q.rows[0] });
}));

app.post("/api/admin/notifications/read-all", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    UPDATE notifications
    SET read_at=NOW()
    WHERE read_at IS NULL
  `);

  await audit(req.session.user.id, "NOTIFICATIONS_MARKED_READ", "notification", null, {
    count: q.rowCount
  });

  emitRealtime("notification:changed");
  res.json({ ok: true, count: q.rowCount });
}));

app.get("/api/admin/settings/notifications", auth, adminOnly, asyncRoute(async (req, res) => {
  res.json({
    settings: {
      attention: await notificationEnabled("notify_attention"),
      delayed: await notificationEnabled("notify_delayed"),
      critical: await notificationEnabled("notify_critical"),
      registration: await notificationEnabled("notify_registration"),
      sound: await notificationEnabled("notification_sound")
    }
  });
}));

app.put("/api/admin/settings/notifications", auth, adminOnly, asyncRoute(async (req, res) => {
  const settings = {
    attention: !!req.body.attention,
    delayed: !!req.body.delayed,
    critical: !!req.body.critical,
    registration: !!req.body.registration,
    sound: !!req.body.sound
  };

  await setSetting("notify_attention", settings.attention ? "true" : "false");
  await setSetting("notify_delayed", settings.delayed ? "true" : "false");
  await setSetting("notify_critical", settings.critical ? "true" : "false");
  await setSetting("notify_registration", settings.registration ? "true" : "false");
  await setSetting("notification_sound", settings.sound ? "true" : "false");

  await audit(req.session.user.id, "NOTIFICATION_SETTINGS_UPDATED", "settings", null, settings);

  emitRealtime("notification:settings-changed");
  res.json({ settings });
}));


app.post("/api/admin/push/configure", auth, adminOnly, asyncRoute(async (req, res) => {
  const subject = `${req.protocol}://${req.get("host")}`;
  const config = await ensureVapidConfig(subject);
  res.json({ publicKey: config.publicKey, subject: config.subject });
}));

app.get("/api/admin/push/status", auth, adminOnly, asyncRoute(async (req, res) => {
  const config = await getVapidConfig();
  const countQ = await pool.query("SELECT COUNT(*)::int AS count FROM push_subscriptions");
  res.json({
    configured: !!config,
    publicKey: config?.publicKey || null,
    subscriptions: countQ.rows[0].count
  });
}));

app.post("/api/admin/push/subscribe", auth, adminOnly, asyncRoute(async (req, res) => {
  const sub = req.body.subscription || {};
  const endpoint = String(sub.endpoint || "");
  const p256dh = String(sub.keys?.p256dh || "");
  const authKey = String(sub.keys?.auth || "");

  if (!endpoint || !p256dh || !authKey) {
    return res.status(400).json({ error: "Assinatura push inválida." });
  }

  await pool.query(`
    INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth,user_agent,last_seen_at)
    VALUES($1,$2,$3,$4,$5,NOW())
    ON CONFLICT(endpoint) DO UPDATE SET
      user_id=EXCLUDED.user_id,
      p256dh=EXCLUDED.p256dh,
      auth=EXCLUDED.auth,
      user_agent=EXCLUDED.user_agent,
      last_seen_at=NOW()
  `, [
    req.session.user.id,
    endpoint,
    p256dh,
    authKey,
    String(req.get("user-agent") || "").slice(0, 300)
  ]);

  await audit(req.session.user.id, "PUSH_SUBSCRIBED", "push", null, {});
  res.json({ ok: true });
}));

app.delete("/api/admin/push/subscribe", auth, adminOnly, asyncRoute(async (req, res) => {
  const endpoint = String(req.body.endpoint || "");
  if (endpoint) await pool.query("DELETE FROM push_subscriptions WHERE endpoint=$1", [endpoint]);
  res.json({ ok: true });
}));

// Notificações no celular para qualquer conta (admin ou motoboy). O aparelho
// fica ligado a quem está logado; motoboys só recebem o "Aviso para todos".
app.post("/api/push/configure", auth, asyncRoute(async (req, res) => {
  const subject = `${req.protocol}://${req.get("host")}`;
  const config = await ensureVapidConfig(subject);
  res.json({ publicKey: config.publicKey });
}));

app.post("/api/push/subscribe", auth, asyncRoute(async (req, res) => {
  const sub = req.body.subscription || {};
  const endpoint = String(sub.endpoint || "");
  const p256dh = String(sub.keys?.p256dh || "");
  const authKey = String(sub.keys?.auth || "");

  if (!/^https:\/\/\S+$/.test(endpoint) || endpoint.length > 1000 || !p256dh || p256dh.length > 300 || !authKey || authKey.length > 300) {
    return res.status(400).json({ error: "Assinatura de notificação inválida." });
  }

  const previous = (await pool.query("SELECT user_id FROM push_subscriptions WHERE endpoint=$1", [endpoint])).rows[0];
  await pool.query(`
    INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth,user_agent,last_seen_at)
    VALUES($1,$2,$3,$4,$5,NOW())
    ON CONFLICT(endpoint) DO UPDATE SET
      user_id=EXCLUDED.user_id,
      p256dh=EXCLUDED.p256dh,
      auth=EXCLUDED.auth,
      user_agent=EXCLUDED.user_agent,
      last_seen_at=NOW()
  `, [
    req.session.user.id,
    endpoint,
    p256dh,
    authKey,
    String(req.get("user-agent") || "").slice(0, 300)
  ]);

  // O app confirma a assinatura a cada login; só registra quando o celular é novo
  // ou passou para outra pessoa.
  if (Number(previous?.user_id) !== Number(req.session.user.id)) {
    await audit(req.session.user.id, "PUSH_SUBSCRIBED", "push", null, {});
  }
  res.json({ ok: true });
}));

app.delete("/api/push/subscribe", auth, asyncRoute(async (req, res) => {
  const endpoint = String(req.body.endpoint || "");
  if (endpoint) {
    await pool.query("DELETE FROM push_subscriptions WHERE endpoint=$1 AND user_id=$2", [endpoint, req.session.user.id]);
  }
  res.json({ ok: true });
}));

// Teste: manda uma notificação só para este celular, da própria conta.
const pushTestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 6,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: req => `push-test:${req.session?.user?.id || "anon"}`,
  skipFailedRequests: true,
  message: { error: "Muitos testes seguidos. Aguarde alguns minutos.", code: "PUSH_TEST_RATE_LIMIT" }
});

app.post("/api/push/test", auth, pushTestLimiter, asyncRoute(async (req, res) => {
  const endpoint = String(req.body?.endpoint || "");
  const config = await getVapidConfig();
  const subs = config && endpoint
    ? await pushSubscriptionsFor(pool, { roles: ["admin", "courier"], onlyUserId: req.session.user.id, endpoint })
    : [];
  if (!subs.length) {
    return res.status(409).json({ error: "Este celular ainda não está com as notificações ativadas.", code: "PUSH_NOT_ENABLED" });
  }
  webpush.setVapidDetails(vapidSubject(config.subject), config.publicKey, config.privateKey);
  const result = await sendWebPush({ webpush, db: pool, subscriptions: subs, payload: pushTestPayload(), ttl: 300, urgency: "high" });
  if (!result.sent) {
    return res.status(502).json({ error: "O serviço de notificações do celular não aceitou o teste. Desative e ative as notificações de novo.", code: "PUSH_TEST_FAILED" });
  }
  res.json({ ok: true, sent: result.sent });
}));

// Aviso para todos.
const announcementLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: req => `announcement:${req.session?.user?.id || "anon"}`,
  skipFailedRequests: true,
  message: { error: "Muitos avisos seguidos. Aguarde alguns minutos para enviar outro.", code: "ANNOUNCEMENT_RATE_LIMIT" }
});

app.get("/api/announcements/current", auth, asyncRoute(async (req, res) => {
  const announcement = await currentAnnouncementForUser(pool, req.session.user.id);
  res.json({ announcement });
}));

app.post("/api/announcements/:id/read", auth, asyncRoute(async (req, res) => {
  const id = parseAnnouncementId(req.params.id);
  const found = await markAnnouncementRead(pool, id, req.session.user.id);
  if (!found) return res.status(404).json({ error: "Aviso não encontrado." });
  res.json({ ok: true });
}));

app.get("/api/admin/announcements", auth, adminOnly, asyncRoute(async (req, res) => {
  const [rows, devices] = await Promise.all([listAnnouncements(pool), pushDeviceCounts(pool)]);
  res.json({ rows, devices });
}));

app.post("/api/admin/announcements", auth, adminOnly, announcementLimiter, asyncRoute(async (req, res) => {
  const input = normalizeAnnouncementInput(req.body || {});
  const senderId = req.session.user.id;
  const announcement = await createAnnouncement(pool, { ...input, createdBy: senderId });
  emitRealtime("announcement:changed", { all: true, id: announcement.id });

  let push = { sent: 0, failed: 0, removed: 0, devices: 0 };
  try {
    push = await sendAnnouncementPush(announcement, senderId);
    await recordAnnouncementPush(pool, announcement.id, push);
  } catch (err) {
    console.error("Falha ao enviar notificações do aviso:", err.message);
  }

  await audit(senderId, "ANNOUNCEMENT_SENT", "announcement", announcement.id, {
    title: announcement.title,
    push_sent: push.sent,
    push_failed: push.failed
  });
  res.json({ announcement, push });
}));

app.post("/api/admin/announcements/:id/end", auth, adminOnly, asyncRoute(async (req, res) => {
  const id = parseAnnouncementId(req.params.id);
  const ended = await endAnnouncement(pool, id);
  if (!ended) return res.status(404).json({ error: "Aviso não encontrado ou já encerrado." });
  emitRealtime("announcement:changed", { all: true, id });
  await audit(req.session.user.id, "ANNOUNCEMENT_ENDED", "announcement", id, {});
  res.json({ ok: true });
}));


app.get("/api/admin/peak", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    SELECT
      COUNT(o.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '15 minutes')::int AS orders_15,
      COUNT(o.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '30 minutes')::int AS orders_30,
      COUNT(o.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '60 minutes')::int AS orders_60,
      COUNT(DISTINCT d.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '15 minutes')::int AS dispatches_15,
      COUNT(DISTINCT d.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '30 minutes')::int AS dispatches_30,
      COUNT(DISTINCT d.id) FILTER (WHERE d.departed_at >= NOW()-INTERVAL '60 minutes')::int AS dispatches_60
    FROM dispatches d
    JOIN dispatch_orders o ON o.dispatch_id=d.id
  `);

  const team = await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE operational IN ('NA_RUA','RETORNANDO'))::int AS on_road,
      COUNT(*) FILTER (WHERE operational='NA_RUA')::int AS en_route,
      COUNT(*) FILTER (WHERE operational='RETORNANDO')::int AS returning,
      COUNT(*) FILTER (WHERE operational='DISPONIVEL')::int AS available,
      COUNT(*) FILTER (WHERE operational='AUSENTE')::int AS absent,
      COUNT(*) FILTER (WHERE operational='AUSENTE')::int AS offline,
      COUNT(*) FILTER (WHERE operational='INATIVO')::int AS inactive
    FROM (
      SELECT CASE
        WHEN u.active=false THEN 'INATIVO'
        WHEN a.id IS NULL THEN 'AUSENTE'
        WHEN EXISTS(SELECT 1 FROM dispatches d WHERE d.courier_id=u.id AND d.status='ON_ROAD' AND d.operational_stage='RETURNING') THEN 'RETORNANDO'
        WHEN EXISTS(SELECT 1 FROM dispatches d WHERE d.courier_id=u.id AND d.status='ON_ROAD') THEN 'NA_RUA'
        ELSE 'DISPONIVEL'
      END AS operational
      FROM users u
      LEFT JOIN courier_attendance a
        ON a.courier_id=u.id
       AND a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      WHERE u.role='courier' AND u.approval_status='APPROVED'
    ) x
  `);

  res.json({
    orders: {
      last15: q.rows[0].orders_15,
      last30: q.rows[0].orders_30,
      last60: q.rows[0].orders_60
    },
    dispatches: {
      last15: q.rows[0].dispatches_15,
      last30: q.rows[0].dispatches_30,
      last60: q.rows[0].dispatches_60
    },
    team: team.rows[0],
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/orders/search", auth, adminOnly, asyncRoute(async (req, res) => {
  let q = String(req.query.q || "").trim();
  if (!q) return res.json({ rows: [] });
  if (!q.startsWith("#")) q = "#" + q;

  const rows = (await pool.query(`
    SELECT o.order_number,d.id AS dispatch_id,d.dispatch_code,d.departed_at,
           d.released_at,d.status,d.registration_source,d.admin_reason,
           u.id AS courier_id,u.name AS courier_name,u.username
    FROM dispatch_orders o
    JOIN dispatches d ON d.id=o.dispatch_id
    JOIN users u ON u.id=d.courier_id
    WHERE o.order_number ILIKE $1
    ORDER BY d.departed_at DESC,d.id DESC
    LIMIT 20
  `, [`%${q}%`])).rows;

  res.json({ rows, server_now: new Date().toISOString() });
}));

app.get("/api/admin/conflicts", auth, adminOnly, asyncRoute(async (req, res) => {
  const limit = parsePositiveInt(req.query.limit, 100, 300);
  const rows = (await pool.query(`
    SELECT c.id,c.conflict_type,c.severity,c.order_numbers,c.details,c.created_at,
           c.resolved_at,au.name AS actor_name,cu.name AS courier_name
    FROM operational_conflicts c
    LEFT JOIN users au ON au.id=c.actor_user_id
    LEFT JOIN users cu ON cu.id=c.courier_id
    ORDER BY c.created_at DESC,c.id DESC
    LIMIT $1
  `, [limit])).rows;

  const counts = (await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '24 hours')::int AS last24h,
      COUNT(*) FILTER (WHERE resolved_at IS NULL)::int AS open,
      COUNT(*) FILTER (WHERE severity='critical' AND created_at >= NOW()-INTERVAL '24 hours')::int AS critical24h
    FROM operational_conflicts
  `)).rows[0];

  res.json({ rows, counts, server_now: new Date().toISOString() });
}));

app.post("/api/admin/conflicts/:id/resolve", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    UPDATE operational_conflicts
    SET resolved_at=COALESCE(resolved_at,NOW()),resolved_by=$1
    WHERE id=$2
    RETURNING id,resolved_at
  `, [req.session.user.id, req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Conflito não encontrado." });
  emitRealtime("conflict:changed");
  res.json({ conflict: q.rows[0] });
}));


function ifoodWallboardPreparationState(row, nowMs = Date.now()) {
  const minutes = Number(row?.preparation_time_minutes || 0);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return {
      preparation_status: "UNAVAILABLE",
      preparation_base_at: null,
      preparation_deadline_at: null
    };
  }

  const scheduled = String(row?.order_timing || "").toUpperCase() === "SCHEDULED";
  const baseValue = scheduled && row?.preparation_start_at
    ? row.preparation_start_at
    : (row?.confirmed_at || row?.order_created_at || row?.preparation_start_at);

  const baseMs = Date.parse(baseValue || "");
  if (!Number.isFinite(baseMs)) {
    return {
      preparation_status: "UNAVAILABLE",
      preparation_base_at: null,
      preparation_deadline_at: null
    };
  }

  const totalMs = minutes * 60_000;
  const elapsedMs = nowMs - baseMs;
  const ratio = elapsedMs / totalMs;

  return {
    preparation_status: ratio >= 1 ? "LATE" : ratio >= 0.5 ? "ALERT" : "NORMAL",
    preparation_base_at: new Date(baseMs).toISOString(),
    preparation_deadline_at: new Date(baseMs + totalMs).toISOString()
  };
}

app.get("/api/admin/wallboard", auth, adminOnly, asyncRoute(async (req, res) => {
  const orders = (await pool.query(`
    WITH bounds AS (
      SELECT
        (date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo') AS start_at,
        ((date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 day') AT TIME ZONE 'America/Sao_Paulo') AS end_at
    )
    SELECT
      o.order_id,
      o.display_id,
      o.status,
      o.delivered_by,
      o.order_timing,
      o.order_created_at,
      o.preparation_start_at,
      o.last_event_at,
      o.updated_at,
      ce.confirmed_at,
      m.name AS merchant_name,
      pt.preparation_time_minutes,
      pt.synced_at AS preparation_time_synced_at,
      pt.last_error AS preparation_time_error,
      l.ifood_dispatch_status,
      l.dispatch_id AS linked_dispatch_id,
      d.status AS local_dispatch_status,
      d.departed_at,
      u.name AS courier_name,
      dc.status AS delivery_confirmation_status,
      dc.verified_at,
      dc.concluded_at,
      CASE
        WHEN UPPER(COALESCE(o.status,'')) IN ('CANCELLED','ORDER_CANCELLED') THEN 'CANCELLED'
        WHEN UPPER(COALESCE(dc.status,'')) IN ('VERIFIED','CONCLUDED')
          OR UPPER(COALESCE(o.status,'')) IN ('CONCLUDED','DELIVERED')
          OR UPPER(COALESCE(l.ifood_dispatch_status,''))='CONCLUDED' THEN 'CONFIRMED'
        WHEN UPPER(COALESCE(o.status,''))='DISPATCHED'
          OR UPPER(COALESCE(l.ifood_dispatch_status,'')) IN ('API_ACCEPTED','DISPATCHED')
          OR UPPER(COALESCE(d.status,''))='ON_ROAD' THEN 'ON_ROAD'
        ELSE 'PREPARING'
      END AS operational_status
    FROM ifood_orders o
    CROSS JOIN bounds b
    LEFT JOIN ifood_merchants m ON m.merchant_id=o.merchant_id
    LEFT JOIN ifood_preparation_times pt ON pt.merchant_id=o.merchant_id
    LEFT JOIN LATERAL (
      SELECT e.event_created_at AS confirmed_at
      FROM ifood_events e
      WHERE e.order_id=o.order_id
        AND UPPER(COALESCE(e.full_code,e.code,'')) IN ('CONFIRMED','CFM')
      ORDER BY e.event_created_at ASC NULLS LAST,e.received_at ASC
      LIMIT 1
    ) ce ON TRUE
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN ifood_delivery_confirmations dc ON dc.ifood_order_id=o.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE UPPER(COALESCE(o.order_type,''))='DELIVERY'
      AND (
        (o.order_created_at >= b.start_at AND o.order_created_at < b.end_at)
        OR (o.order_created_at IS NULL AND o.updated_at >= b.start_at AND o.updated_at < b.end_at)
      )
    ORDER BY COALESCE(o.order_created_at,o.last_event_at,o.updated_at) ASC,o.order_id ASC
  `)).rows;

  // KDS: somente DELIVERY entra no quadro de despacho.
  // TAKEOUT/DINE_IN continuam preservados no histórico/iFood, mas não ocupam o Telão.
  // Cancelados deixam o quadro operacional, mas continuam preservados no histórico/iFood.
  // O tempo de preparo vem do iFood (Meu Tempo de Preparo), nunca de um prazo fixo local.
  const nowMs = Date.now();
  const visibleOrders = orders
    .filter(x => x.operational_status !== 'CANCELLED')
    .map(x => x.operational_status === 'PREPARING'
      ? { ...x, ...ifoodWallboardPreparationState(x, nowMs) }
      : x);
  const preparing = visibleOrders.filter(x => x.operational_status === 'PREPARING').length;
  const onRoad = visibleOrders.filter(x => x.operational_status === 'ON_ROAD').length;
  const confirmed = visibleOrders.filter(x => x.operational_status === 'CONFIRMED').length;

  res.json({
    metrics: {
      preparing,
      onRoad,
      confirmedToday: confirmed,
      totalToday: visibleOrders.length
    },
    orders: visibleOrders,
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/anotaai/status", auth, adminOnly, asyncRoute(async (req, res) => {
  const pageIds = await getAnotaAiPageIds();
  const counts = (await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status='ANALYSIS')::int AS analysis,
      COUNT(*) FILTER (WHERE status='PRODUCTION')::int AS production,
      COUNT(*) FILTER (WHERE status='READY')::int AS ready,
      COUNT(*) FILTER (WHERE status='FINISHED')::int AS finished,
      COUNT(*) FILTER (WHERE status IN ('CANCELLED','DENIED'))::int AS cancelled
    FROM anotaai_orders
  `)).rows[0];
  const states = (await pool.query(`
    SELECT page_id,last_poll_at,last_success_at,last_error,last_error_at,
           last_order_count,total_orders_received
    FROM anotaai_sync_state
    ORDER BY page_id
  `)).rows;
  const recentOrders = (await pool.query(`
    SELECT
      a.order_id,a.page_id,a.display_id,a.status,a.status_code,a.sales_channel,a.order_type,
      a.customer_name,a.remote_created_at,a.remote_updated_at,a.updated_at,
      l.dispatch_id AS linked_dispatch_id,
      l.anotaai_dispatch_status,
      l.attempts AS dispatch_attempts,
      l.retry_cycle AS dispatch_retry_cycle,
      l.last_error AS dispatch_last_error,
      l.last_http_status AS dispatch_last_http_status,
      l.next_attempt_at AS dispatch_next_attempt_at,
      d.courier_id AS linked_courier_id,
      u.name AS local_courier_name
    FROM anotaai_orders a
    LEFT JOIN anotaai_dispatch_links l ON l.anotaai_order_id=a.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    ORDER BY COALESCE(a.remote_updated_at,a.remote_created_at,a.updated_at) DESC
    LIMIT 80
  `)).rows;

  res.json({
    configured: anotaAiConfigured(),
    automaticSyncEnabled: anotaAiAutoEnabled(),
    syncing: anotaAiSyncRunning,
    pages: pageIds.map(pageId => ({ page_id: pageId })),
    counts,
    states,
    recentOrders,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/admin/anotaai/test-connection", auth, adminOnly, asyncRoute(async (req, res) => {
  if (!anotaAiConfigured()) {
    return res.status(503).json({
      error: "ANOTAAI_CLIENT_ID/ANOTAAI_CLIENT_SECRET não estão configurados."
    });
  }
  await anotaAiClient.getAccessToken(true);
  const pageIds = await getAnotaAiPageIds();
  const checkedPages = [];
  for (const pageId of pageIds) {
    const body = await anotaAiClient.listOrders(pageId, { currentPage: 1 });
    if (body?.success === false) throw new Error(String(body?.message || body?.err || "O Anota AI recusou a consulta da loja."));
    checkedPages.push({ page_id: pageId, orders: Number(body?.info?.count || 0) });
  }
  await auditBestEffort(req.session.user.id, "ANOTAAI_CONNECTION_TESTED", "anotaai", null, {
    pages: checkedPages.length
  });
  res.json({
    ok: true,
    connected: true,
    pages: checkedPages,
    message: checkedPages.length
      ? `OAuth autenticado e ${checkedPages.length} loja(s) consultada(s).`
      : "OAuth autenticado. Agora vincule a loja usando a Chave de integração do Anota AI."
  });
}));

app.post("/api/admin/anotaai/link-page", auth, adminOnly, asyncRoute(async (req, res) => {
  if (!anotaAiConfigured()) {
    return res.status(503).json({
      error: "Configure ANOTAAI_CLIENT_ID e ANOTAAI_CLIENT_SECRET antes de vincular a loja."
    });
  }
  const pageToken = String(req.body?.page_token || "").trim();
  if (!pageToken || pageToken.length > 4096) {
    return res.status(400).json({ error: "Chave de integração da loja inválida." });
  }

  assertExternalMutationAllowed("vinculação de loja no Anota AI");
  const linked = await anotaAiClient.linkPage(pageToken);
  const pageId = linked.pageId || anotaAiEnvironmentPageIds()[0] || null;
  if (pageId) {
    await pool.query(`
      INSERT INTO anotaai_pages(page_id,active,source,linked_at,last_seen_at)
      VALUES($1,TRUE,'LINK_PAGE',NOW(),NOW())
      ON CONFLICT(page_id) DO UPDATE SET active=TRUE,last_seen_at=NOW()
    `, [pageId]);
  }
  await auditBestEffort(req.session.user.id, "ANOTAAI_PAGE_LINKED", "anotaai_page", null, {
    page_id: pageId || null,
    page_stored: Boolean(pageId)
  });

  res.json({
    ok: true,
    linked: true,
    pageStored: Boolean(pageId),
    page_id: pageId || null,
    message: pageId
      ? "Loja Anota AI vinculada. A sincronização já pode ser testada."
      : "A loja foi vinculada, mas o Anota AI não informou o ID da página. Configure ANOTAAI_PAGE_ID no Render e tente novamente."
  });
}));

app.post("/api/admin/anotaai/sync-now", auth, adminOnly, asyncRoute(async (req, res) => {
  const result = await syncAnotaAiOnce({ reason: "admin_manual" });
  await auditBestEffort(req.session.user.id, "ANOTAAI_MANUAL_SYNC", "anotaai", null, {
    pages: result.pages?.length || 0,
    listed: result.listed || 0,
    inserted: result.inserted || 0,
    changed: result.changed || 0,
    errors: result.errors?.length || 0
  });
  res.json(result);
}));

app.post("/api/admin/anotaai/orders/:id/retry-dispatch", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();
  const row = (await pool.query(`
    SELECT
      a.order_id,a.display_id,
      l.dispatch_id,l.anotaai_dispatch_status,l.attempts,l.retry_cycle
    FROM anotaai_orders a
    JOIN anotaai_dispatch_links l ON l.anotaai_order_id=a.order_id
    WHERE a.order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!row) return res.status(404).json({ error: "Pedido/vínculo Anota AI não encontrado." });
  if (row.anotaai_dispatch_status !== "DEAD") {
    return res.status(409).json({
      error: row.anotaai_dispatch_status === "SENT"
        ? "Esse despacho já foi confirmado como enviado ao Anota AI."
        : "O replay manual só é permitido após uma falha definitiva."
    });
  }

  const replay = (await pool.query(`
    UPDATE anotaai_dispatch_links
    SET anotaai_dispatch_status='FAILED',
        attempts=0,
        retry_cycle=retry_cycle+1,
        processing_started_at=NULL,
        next_attempt_at=NOW(),
        last_http_status=NULL,
        last_error=NULL
    WHERE anotaai_order_id=$1
      AND anotaai_dispatch_status='DEAD'
    RETURNING retry_cycle
  `, [orderId])).rows[0];

  if (!replay) {
    return res.status(409).json({
      error: "O estado desse despacho mudou. Atualize a tela antes de tentar novamente."
    });
  }

  await auditBestEffort(
    req.session.user.id,
    "ANOTAAI_DISPATCH_RETRY_REQUESTED",
    "anotaai_order",
    null,
    {
      order_id: orderId,
      display_id: row.display_id,
      dispatch_id: row.dispatch_id,
      previous_status: row.anotaai_dispatch_status,
      previous_attempts: Number(row.attempts || 0),
      previous_retry_cycle: Math.max(1, Number(row.retry_cycle) || 1),
      new_retry_cycle: Math.max(1, Number(replay.retry_cycle) || 1)
    }
  );

  emitRealtime("anotaai:changed", {
    change: "ANOTAAI_DISPATCH_RETRY_REQUESTED",
    dispatch_id: row.dispatch_id,
    order_id: orderId
  });

  setImmediate(() => {
    runAnotaAiDispatchWorkerOnce().catch(error => {
      console.error("Anota AI dispatch after manual retry:", anotaAiSafeError(error));
    });
  });

  res.status(202).json({
    ok: true,
    queued: true,
    message: "Nova tentativa do despacho Anota AI foi enfileirada."
  });
}));

app.get("/api/admin/ifood/status", auth, adminOnly, asyncRoute(async (req, res) => {
  const configuredMerchantId = ifoodPrimaryMerchantId();

  const merchants = (await pool.query(`
    SELECT merchant_id AS id,name,corporate_name,last_seen_at
    FROM ifood_merchants
    ORDER BY name NULLS LAST,merchant_id
  `)).rows;

  const preparationTimes = (await pool.query(`
    SELECT
      p.merchant_id,p.preparation_time_minutes,p.source,p.synced_at,
      p.last_error,p.last_error_at,p.updated_at,m.name AS merchant_name
    FROM ifood_preparation_times p
    LEFT JOIN ifood_merchants m ON m.merchant_id=p.merchant_id
    ORDER BY m.name NULLS LAST,p.merchant_id
  `)).rows;

  const state = (await pool.query(`
    SELECT last_poll_at,last_success_at,last_error,last_error_at,last_event_count,total_events_received
    FROM ifood_sync_state
    WHERE singleton=1
  `)).rows[0] || {};

  const counts = (await pool.query(`
    SELECT
      COUNT(*)::int AS orders,
      COUNT(*) FILTER (WHERE delivered_by='MERCHANT')::int AS merchant_delivery,
      COUNT(*) FILTER (WHERE delivered_by='IFOOD')::int AS ifood_delivery,
      COUNT(*) FILTER (WHERE is_test=true)::int AS test_orders,
      COUNT(*) FILTER (
        WHERE UPPER(COALESCE(order_type,''))='DELIVERY'
          AND UPPER(COALESCE(delivered_by,''))='MERCHANT'
          AND (
            UPPER(COALESCE(status,''))='CONFIRMED'
            OR UPPER(COALESCE(status,''))='READY_TO_PICKUP'
            OR UPPER(COALESCE(status,''))='PREPARATION_STARTED'
            OR UPPER(COALESCE(status,'')) IN ('SEPARATION_STARTED','SEPARATION_ENDED')
          )
          AND NOT EXISTS (
            SELECT 1 FROM ifood_dispatch_links l WHERE l.ifood_order_id=ifood_orders.order_id
          )
      )::int AS available_merchant_delivery
    FROM ifood_orders
    WHERE ($1::text IS NULL OR merchant_id=$1)
  `, [configuredMerchantId || null])).rows[0];

  const dispatchCounts = (await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE j.status IN ('PENDING','RETRY','PROCESSING'))::int AS pending,
      COUNT(*) FILTER (WHERE j.status='FAILED')::int AS failed,
      COUNT(*) FILTER (WHERE j.status='SENT')::int AS sent
    FROM ifood_dispatch_jobs j
    LEFT JOIN ifood_orders o ON o.order_id=j.ifood_order_id
    WHERE ($1::text IS NULL OR o.merchant_id=$1)
  `, [configuredMerchantId || null])).rows[0] || { pending: 0, failed: 0, sent: 0 };

  counts.dispatch_pending = dispatchCounts.pending || 0;
  counts.dispatch_failed = dispatchCounts.failed || 0;
  counts.dispatch_sent = dispatchCounts.sent || 0;

  const deliveryConfirmationCounts = (await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE dc.status='VERIFIED')::int AS verified,
      COUNT(*) FILTER (WHERE dc.status='PROCESSING')::int AS processing,
      COUNT(*) FILTER (WHERE dc.status='FAILED')::int AS failed,
      COUNT(*) FILTER (WHERE dc.status='CONCLUDED')::int AS concluded
    FROM ifood_delivery_confirmations dc
    LEFT JOIN ifood_orders o ON o.order_id=dc.ifood_order_id
    WHERE dc.updated_at >= NOW()-INTERVAL '24 hours'
      AND ($1::text IS NULL OR o.merchant_id=$1)
  `, [configuredMerchantId || null])).rows[0] || {};

  counts.delivery_verified = deliveryConfirmationCounts.verified || 0;
  counts.delivery_processing = deliveryConfirmationCounts.processing || 0;
  counts.delivery_confirmation_failed = deliveryConfirmationCounts.failed || 0;
  counts.delivery_concluded = deliveryConfirmationCounts.concluded || 0;

  const recentOrders = (await pool.query(`
    SELECT
      o.order_id,o.display_id,o.merchant_id,o.status,o.order_type,o.category,o.sales_channel,
      o.delivered_by,o.is_test,o.order_created_at,o.last_event_code,o.last_event_at,o.updated_at,
      l.dispatch_id,u.name AS local_courier_name,d.status AS local_dispatch_status,
      l.ifood_dispatch_status,
      j.status AS dispatch_job_status,j.attempts AS dispatch_attempts,
      j.last_error AS dispatch_last_error,j.last_http_status AS dispatch_last_http_status,
      j.accepted_at AS dispatch_accepted_at,j.next_attempt_at AS dispatch_next_attempt_at,
      dc.status AS delivery_confirmation_status,dc.verified_at AS delivery_verified_at,
      dc.concluded_at AS delivery_concluded_at,dc.last_error AS delivery_confirmation_error
    FROM ifood_orders o
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN ifood_dispatch_jobs j ON j.ifood_order_id=o.order_id
    LEFT JOIN ifood_delivery_confirmations dc ON dc.ifood_order_id=o.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE ($1::text IS NULL OR o.merchant_id=$1)
    ORDER BY COALESCE(o.last_event_at,o.updated_at) DESC
    LIMIT 30
  `, [configuredMerchantId || null])).rows;

  const runtimeControl = await getIfoodRuntimeControl();
  const allowedMerchantIds = ifoodAllowedMerchantIds();
  const environment = ifoodEnvironment();
  const automaticGate = await ifoodAutomaticDispatchAllowed();

  const configuredMerchantRow = configuredMerchantId
    ? merchants.find(m => String(m.id) === configuredMerchantId)
    : null;

  const targetMerchants = configuredMerchantId
    ? [{
        id: configuredMerchantId,
        name: configuredMerchantRow?.name || "Merchant configurado",
        corporate_name: configuredMerchantRow?.corporate_name || null,
        source: "IFOOD_MERCHANT_ID"
      }]
    : merchants.filter(m => ifoodMerchantAllowed(m.id));

  const lastSuccessMs = state?.last_success_at ? Date.parse(state.last_success_at) : NaN;
  const syncAgeSeconds = Number.isFinite(lastSuccessMs)
    ? Math.max(0, Math.round((Date.now() - lastSuccessMs) / 1000))
    : null;

  const merchantSafety = merchants.map(m => ({
    id: m.id,
    name: m.name,
    allowed: ifoodMerchantAllowed(m.id)
  }));

  res.json({
    configured: ifoodConfigured(),
    autoEnabled: ifoodAutoEnabled(),
    preparationTimeConfigured: ifoodPreparationTimeConfigured(),
    preparationTimes,
    dispatchEnabled: ifoodDispatchEnabled(),
    dispatchWorkerRunning: ifoodDispatchWorkerRunning,
    environment,
    configuredMerchantId: configuredMerchantId || null,
    merchantResolutionMode: configuredMerchantId ? "merchant_id" : "merchant_api",
    targetMerchants,
    productionSafetyReady: ifoodProductionSafetyReady(),
    allowedMerchantCount: allowedMerchantIds.length,
    merchantSafety,
    runtimeControl,
    automaticDispatchAllowed: automaticGate.allowed,
    automaticDispatchBlockReason: automaticGate.reason,
    syncAgeSeconds,
    phase: "FASE_7_PRODUCAO_MERCHANT_ID",
    tokenCached: Boolean(
      ifoodTokenCache.accessToken &&
      ifoodTokenCache.expiresAt > Date.now() + 60_000
    ),
    syncing: ifoodSyncRunning,
    merchants,
    state,
    counts,
    recentOrders,
    server_now: new Date().toISOString()
  });
}));


app.post("/api/admin/ifood/dispatch-control/pause", auth, adminOnly, asyncRoute(async (req, res) => {
  const reason = String(req.body?.reason || "Pausa de emergência pelo administrador")
    .trim()
    .slice(0, 300);

  await pool.query(`
    UPDATE ifood_runtime_control SET
      dispatch_paused=TRUE,
      pause_reason=$1,
      changed_by=$2,
      changed_at=NOW()
    WHERE singleton=1
  `, [reason, req.session.user.id]);

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_DISPATCH_PAUSED",
    "ifood",
    null,
    { reason }
  );

  await createNotification({
    type: "IFOOD_DISPATCH_PAUSED",
    severity: "warning",
    title: "Despachos iFood pausados",
    message: reason,
    uniqueKey: `ifood-pause:${Date.now()}`
  }).catch(() => {});

  emitRealtime("ifood:changed");

  res.json({
    ok: true,
    paused: true,
    message: "Novos despachos automáticos do iFood foram pausados."
  });
}));

app.post("/api/admin/ifood/dispatch-control/resume", auth, adminOnly, asyncRoute(async (req, res) => {
  if (!ifoodProductionSafetyReady()) {
    return res.status(409).json({
      error: "Não é possível retomar em PRODUÇÃO sem IFOOD_ALLOWED_MERCHANT_IDS."
    });
  }

  await pool.query(`
    UPDATE ifood_runtime_control SET
      dispatch_paused=FALSE,
      pause_reason=NULL,
      changed_by=$1,
      changed_at=NOW()
    WHERE singleton=1
  `, [req.session.user.id]);

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_DISPATCH_RESUMED",
    "ifood",
    null,
    {
      environment: ifoodEnvironment(),
      allowedMerchantCount: ifoodAllowedMerchantIds().length
    }
  );

  emitRealtime("ifood:changed");

  setImmediate(() => {
    runIfoodDispatchWorkerOnce().catch(err => {
      console.error("iFood dispatch after resume:", ifoodDispatchErrorText(err));
    });
  });

  res.json({
    ok: true,
    paused: false,
    message: "Despachos automáticos do iFood foram retomados."
  });
}));

app.get("/api/admin/ifood/merchant-operational/:id", auth, adminOnly, asyncRoute(async (req, res) => {
  const merchantId = String(req.params.id || "").trim();

  const known = (await pool.query(`
    SELECT merchant_id,name
    FROM ifood_merchants
    WHERE merchant_id=$1
    LIMIT 1
  `, [merchantId])).rows[0];

  if (!known) {
    return res.status(404).json({ error: "Loja iFood não conhecida pelo DespacheFull." });
  }

  const result = await fetchIfoodMerchantOperationalData(merchantId);

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_MERCHANT_OPERATIONAL_CHECK",
    "ifood_merchant",
    null,
    {
      merchant_id: merchantId,
      allowed: result.allowed,
      state: result.status?.state || null
    }
  );

  res.json({
    ...result,
    knownName: known.name,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/admin/ifood/test-connection", auth, adminOnly, asyncRoute(async (req, res) => {
  if (!ifoodConfigured()) {
    return res.status(503).json({
      error: "IFOOD_CLIENT_ID/IFOOD_CLIENT_SECRET não estão configurados."
    });
  }

  const configuredMerchantId = ifoodPrimaryMerchantId();

  if (configuredMerchantId) {
    // Força token novo após a autorização do merchant no Portal do Parceiro.
    await getIfoodAccessToken(true);

    const known = await upsertConfiguredIfoodMerchant(configuredMerchantId);

    const merchants = [{
      id: configuredMerchantId,
      name: known?.name || "Merchant configurado",
      corporateName: known?.corporateName || null,
      source: "environment"
    }];

    await auditBestEffort(
      req.session.user.id,
      "IFOOD_CONNECTION_TESTED",
      "ifood",
      null,
      {
        merchants: 1,
        merchant_id: configuredMerchantId,
        mode: "IFOOD_MERCHANT_ID"
      }
    );

    return res.json({
      ok: true,
      connected: true,
      merchantResolutionMode: "merchant_id",
      merchants,
      message:
        "Credenciais autenticadas. Merchant de produção configurado por IFOOD_MERCHANT_ID. Use “Sincronizar agora” para validar ORDER + EVENTS."
    });
  }

  const merchants = await fetchAndStoreIfoodMerchants();

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_CONNECTION_TESTED",
    "ifood",
    null,
    { merchants: merchants.length, mode: "MERCHANT_API" }
  );

  res.json({
    ok: true,
    connected: true,
    merchantResolutionMode: "merchant_api",
    merchants,
    message: `${merchants.length} loja(s) acessível(is) via módulo Merchant.`
  });
}));


app.post("/api/admin/ifood/orders/:id/confirm-test", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();

  const order = (await pool.query(`
    SELECT order_id,display_id,status,last_event_code,is_test,category,order_type
    FROM ifood_orders
    WHERE order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!order) return res.status(404).json({ error: "Pedido iFood não encontrado." });
  if (order.is_test !== true) {
    return res.status(403).json({
      error: "Este botão é permitido somente para pedidos de teste."
    });
  }

  const status = canonicalIfoodOrderStatus(order.status);

  if (status !== "PLACED") {
    return res.status(409).json({
      error: `O pedido de teste está em ${status}; somente PLACED pode ser confirmado por este botão.`
    });
  }

  assertExternalMutationAllowed("confirmação de pedido de teste no iFood");
  const { body } = await ifoodApi(
    `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}/confirm`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    }
  );

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_TEST_ORDER_CONFIRM_REQUESTED",
    "ifood_order",
    null,
    {
      order_id: orderId,
      display_id: order.display_id
    }
  );

  res.status(202).json({
    ok: true,
    accepted: true,
    response: body || null,
    message: "Confirmação enviada ao iFood. Sincronize novamente em alguns segundos."
  });
}));


function normalizeIfoodCancellationReasons(body) {
  const raw = Array.isArray(body?.reasons)
    ? body.reasons
    : Array.isArray(body)
      ? body
      : [];

  const normalized = raw.map((item, index) => {
    if (item === null || item === undefined) return null;

    if (typeof item === "string" || typeof item === "number") {
      const code = String(item).trim();
      return code ? { code, description: code, source_field: "scalar" } : null;
    }

    if (typeof item !== "object") return null;

    const candidates = [
      ["code", item.code],
      ["cancelCodeId", item.cancelCodeId],
      ["cancellationCode", item.cancellationCode],
      ["reasonCode", item.reasonCode],
      ["id", item.id],
      ["value", item.value]
    ];

    const selected = candidates.find(([, value]) =>
      value !== null && value !== undefined && String(value).trim() !== ""
    );

    const code = selected ? String(selected[1]).trim() : "";
    if (!code) return null;

    const description = String(
      item.description ?? item.reasonDescription ?? item.name ?? item.label ?? `Motivo ${index + 1}`
    ).trim();

    return {
      code,
      description: description || `Motivo ${index + 1}`,
      source_field: selected[0]
    };
  }).filter(Boolean);

  return { raw, normalized };
}

app.get("/api/admin/ifood/orders/:id/cancellation-reasons-test", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();

  const order = (await pool.query(`
    SELECT order_id,display_id,status,is_test
    FROM ifood_orders
    WHERE order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!order) return res.status(404).json({ error: "Pedido iFood não encontrado." });
  if (order.is_test !== true) {
    return res.status(403).json({ error: "Consulta de cancelamento permitida somente para pedido de teste." });
  }

  const status = canonicalIfoodOrderStatus(order.status);
  if (["CANCELLED","CONCLUDED","DISPATCHED"].includes(status)) {
    return res.status(409).json({ error: `O pedido está em ${status} e não pode ser cancelado por este fluxo.` });
  }

  const { body } = await ifoodApi(
    `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}/cancellationReasons`
  );

  const { raw: rawReasons, normalized: reasons } = normalizeIfoodCancellationReasons(body);

  if (!reasons.length && rawReasons.length) {
    const keys = [...new Set(rawReasons.flatMap(item =>
      item && typeof item === "object" ? Object.keys(item) : []
    ))].slice(0, 12);
    return res.status(502).json({
      error: "O iFood retornou motivos de cancelamento sem um campo de código reconhecível.",
      received_fields: keys
    });
  }

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_TEST_CANCELLATION_REASONS_READ",
    "ifood_order",
    null,
    { order_id: orderId, display_id: order.display_id, reasons_count: reasons.length }
  );

  res.json({ ok: true, order_id: orderId, display_id: order.display_id, reasons });
}));

app.post("/api/admin/ifood/orders/:id/cancel-test", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();
  const requestedReason = String(req.body?.reason || "").trim();

  const order = (await pool.query(`
    SELECT order_id,display_id,status,is_test
    FROM ifood_orders
    WHERE order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!order) return res.status(404).json({ error: "Pedido iFood não encontrado." });
  if (order.is_test !== true) {
    return res.status(403).json({ error: "Cancelamento controlado permitido somente para pedido de teste." });
  }

  const status = canonicalIfoodOrderStatus(order.status);
  if (["CANCELLED","CONCLUDED","DISPATCHED"].includes(status)) {
    return res.status(409).json({ error: `O pedido está em ${status} e não pode ser cancelado por este fluxo.` });
  }

  const { body: reasonsBody } = await ifoodApi(
    `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}/cancellationReasons`
  );
  const { raw: rawReasons, normalized: reasons } = normalizeIfoodCancellationReasons(reasonsBody);

  if (!reasons.length && rawReasons.length) {
    const keys = [...new Set(rawReasons.flatMap(item =>
      item && typeof item === "object" ? Object.keys(item) : []
    ))].slice(0, 12);
    return res.status(502).json({
      error: "O iFood retornou motivos de cancelamento sem um campo de código reconhecível.",
      received_fields: keys
    });
  }

  if (!reasons.length) {
    return res.status(409).json({ error: "O iFood não retornou motivos válidos de cancelamento para este pedido." });
  }

  const reason = reasons.find(r => String(r?.code || "") === requestedReason);
  if (!reason) {
    return res.status(400).json({
      error: "Motivo de cancelamento inválido para este pedido.",
      reasons
    });
  }

  // A documentação pública do Order ainda exemplifica { reason: "<codigo>" },
  // porém o backend de homologação PDV atualmente também exige cancellationCode.
  // Enviamos ambos usando exclusivamente o código devolvido por /cancellationReasons.
  const cancellationCodeRaw = String(reason.code).trim();
  const cancellationCode = /^\d+$/.test(cancellationCodeRaw)
    ? Number(cancellationCodeRaw)
    : cancellationCodeRaw;
  const cancellationPayload = {
    reason: cancellationCodeRaw,
    cancellationCode
  };

  assertExternalMutationAllowed("cancelamento de pedido no iFood");
  const { body } = await ifoodApi(
    `${IFOOD_ORDER_BASE}/orders/${encodeURIComponent(orderId)}/requestCancellation`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cancellationPayload)
    }
  );

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_TEST_CANCELLATION_REQUESTED",
    "ifood_order",
    null,
    {
      order_id: orderId,
      display_id: order.display_id,
      reason: cancellationCodeRaw,
      cancellation_code: cancellationCode,
      reason_description: reason.description || null
    }
  );

  emitRealtime("ifood:changed");

  res.status(202).json({
    ok: true,
    accepted: true,
    reason,
    response: body || null,
    message: "Solicitação de cancelamento aceita pelo iFood. Aguarde o evento CANCELLED no polling."
  });
}));


app.post("/api/admin/ifood/orders/:id/dispatch-test", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();

  const row = (await pool.query(`
    SELECT
      o.order_id,o.display_id,o.status,o.order_type,o.delivered_by,o.is_test,
      l.dispatch_id,u.name AS courier_name
    FROM ifood_orders o
    LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN dispatches d ON d.id=l.dispatch_id
    LEFT JOIN users u ON u.id=d.courier_id
    WHERE o.order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!row) return res.status(404).json({ error: "Pedido iFood não encontrado." });
  if (row.is_test !== true) {
    return res.status(403).json({
      error: "Despacho controlado permitido somente para pedido de teste."
    });
  }
  if (!row.dispatch_id) {
    return res.status(409).json({
      error: "O pedido ainda não está vinculado a uma saída do DespacheFull."
    });
  }
  if (String(row.order_type || "").toUpperCase() !== "DELIVERY") {
    return res.status(409).json({ error: "Pedido não é DELIVERY." });
  }
  if (String(row.delivered_by || "").toUpperCase() !== "MERCHANT") {
    return res.status(409).json({ error: "Pedido não é de entrega própria." });
  }

  const result = await processIfoodDispatchByOrder(orderId, { manualTest: true });

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_TEST_DISPATCH_REQUESTED",
    "ifood_order",
    null,
    {
      order_id: orderId,
      display_id: row.display_id,
      dispatch_id: row.dispatch_id,
      courier_name: row.courier_name,
      result
    }
  );

  emitRealtime("ifood:changed");

  res.status(result.accepted ? 202 : 200).json({
    ...result,
    message: result.accepted
      ? "iFood aceitou o despacho do pedido de teste. Sincronize os eventos em alguns segundos."
      : result.alreadyDone
        ? "O pedido já está despachado/concluído no iFood."
        : result.skipped
          ? "O despacho já está sendo processado."
          : "Processamento concluído."
  });
}));

app.post("/api/admin/ifood/orders/:id/retry-dispatch", auth, adminOnly, asyncRoute(async (req, res) => {
  const orderId = String(req.params.id || "").trim();

  const row = (await pool.query(`
    SELECT o.order_id,o.display_id,o.delivered_by,l.dispatch_id,j.status AS job_status
    FROM ifood_orders o
    JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
    LEFT JOIN ifood_dispatch_jobs j ON j.ifood_order_id=o.order_id
    WHERE o.order_id=$1
    LIMIT 1
  `, [orderId])).rows[0];

  if (!row) return res.status(404).json({ error: "Pedido/vínculo não encontrado." });
  if (String(row.delivered_by || "").toUpperCase() !== "MERCHANT") {
    return res.status(409).json({ error: "Pedido não é de entrega própria." });
  }
  if (row.job_status === "PROCESSING") {
    return res.status(409).json({ error: "Esse despacho já está sendo processado." });
  }

  await ensureIfoodDispatchJob(orderId);
  await pool.query(`
    UPDATE ifood_dispatch_jobs SET
      status='RETRY',
      attempts=0,
      locked_at=NULL,
      next_attempt_at=NOW(),
      last_http_status=NULL,
      last_error=NULL,
      updated_at=NOW()
    WHERE ifood_order_id=$1
  `, [orderId]);

  const result = await processIfoodDispatchByOrder(orderId);

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_DISPATCH_RETRY_REQUESTED",
    "ifood_order",
    null,
    { order_id: orderId, display_id: row.display_id, result }
  );

  emitRealtime("ifood:changed");
  res.json({ ...result, message: "Nova tentativa executada." });
}));

app.post("/api/admin/ifood/sync-now", auth, adminOnly, asyncRoute(async (req, res) => {
  if (!ifoodConfigured()) {
    return res.status(503).json({
      error: "Credenciais do iFood não configuradas."
    });
  }

  const result = await syncIfoodOnce({ reason: "admin_manual" });

  await auditBestEffort(
    req.session.user.id,
    "IFOOD_MANUAL_SYNC",
    "ifood",
    null,
    result
  );

  if (!result.realtimeEmitted) emitRealtime("ifood:changed", { reason: "admin_manual" });
  res.json(result);
}));

app.get("/api/admin/monitoring", auth, adminOnly, asyncRoute(async (req, res) => {
  const dbStart = Date.now();
  await pool.query("SELECT 1");
  const dbLatencyMs = Date.now() - dbStart;

  const errorQ = await pool.query(`
    SELECT id,request_id,method,path,status_code,message,created_at
    FROM system_errors
    ORDER BY created_at DESC,id DESC
    LIMIT 50
  `);

  const countsQ = await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '1 hour')::int AS errors_hour,
      COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '24 hours')::int AS errors_day
    FROM system_errors
  `);

  const dispatchQ = await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '1 hour')::int AS dispatches_hour,
      COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '24 hours')::int AS dispatches_day
    FROM dispatches
  `);

  res.json({
    version: VERSION,
    dbLatencyMs,
    pool: {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
      max: databaseConfig.poolConfig.max
    },
    activity: dispatchQ.rows[0],
    errors: countsQ.rows[0],
    recentErrors: errorQ.rows,
    server_now: new Date().toISOString()
  });
}));



app.get("/api/admin/health-center", auth, adminOnly, asyncRoute(async (req, res) => {
  const startedAt = Date.now();
  await pool.query("SELECT 1");
  const dbLatencyMs = Date.now() - startedAt;

  const [
    ifoodStateQ,
    ifoodQueueQ,
    ifoodIssuesQ,
    anotaStateQ,
    anotaQueueQ,
    anotaIssuesQ,
    errorsQ,
    recentErrorsQ,
    conflictsQ,
    conflictRowsQ,
    locksQ
  ] = await Promise.all([
    pool.query(`
      SELECT last_poll_at,last_success_at,last_error,last_error_at,last_event_count,total_events_received
      FROM ifood_sync_state
      WHERE singleton=1
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status='PENDING')::int AS pending,
        COUNT(*) FILTER (WHERE status='RETRY')::int AS retry,
        COUNT(*) FILTER (WHERE status='PROCESSING')::int AS processing,
        COUNT(*) FILTER (WHERE status='FAILED')::int AS failed,
        COUNT(*) FILTER (WHERE status='SENT')::int AS sent,
        COUNT(*) FILTER (
          WHERE status='PROCESSING'
            AND locked_at < NOW()-INTERVAL '3 minutes'
        )::int AS stale_processing,
        COUNT(*) FILTER (
          WHERE status IN ('PENDING','RETRY')
            AND next_attempt_at < NOW()-INTERVAL '2 minutes'
        )::int AS overdue
      FROM ifood_dispatch_jobs
    `),
    pool.query(`
      SELECT
        j.ifood_order_id AS order_id,o.display_id,j.dispatch_id,j.status,
        j.attempts,j.last_http_status,j.last_error,j.updated_at,
        u.name AS courier_name
      FROM ifood_dispatch_jobs j
      JOIN ifood_orders o ON o.order_id=j.ifood_order_id
      LEFT JOIN dispatches d ON d.id=j.dispatch_id
      LEFT JOIN users u ON u.id=d.courier_id
      WHERE j.status='FAILED'
         OR (j.status='PROCESSING' AND j.locked_at < NOW()-INTERVAL '3 minutes')
         OR (j.status IN ('PENDING','RETRY') AND j.next_attempt_at < NOW()-INTERVAL '2 minutes')
      ORDER BY
        CASE WHEN j.status='FAILED' THEN 0
             WHEN j.status='PROCESSING' THEN 1
             ELSE 2 END,
        j.updated_at DESC
      LIMIT 25
    `),
    pool.query(`
      SELECT MAX(last_poll_at) AS last_poll_at,
             MAX(last_success_at) AS last_success_at,
             MAX(last_error_at) AS last_error_at,
             (ARRAY_AGG(last_error ORDER BY last_error_at DESC NULLS LAST))[1] AS last_error,
             COALESCE(SUM(last_order_count),0)::bigint AS last_order_count,
             COALESCE(SUM(total_orders_received),0)::bigint AS total_orders_received
      FROM anotaai_sync_state
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE anotaai_dispatch_status='PENDING')::int AS pending,
        COUNT(*) FILTER (WHERE anotaai_dispatch_status='FAILED')::int AS retry,
        COUNT(*) FILTER (WHERE anotaai_dispatch_status='PROCESSING')::int AS processing,
        COUNT(*) FILTER (WHERE anotaai_dispatch_status='DEAD')::int AS dead,
        COUNT(*) FILTER (WHERE anotaai_dispatch_status='SENT')::int AS sent,
        COUNT(*) FILTER (
          WHERE anotaai_dispatch_status='PROCESSING'
            AND processing_started_at < NOW()-INTERVAL '3 minutes'
        )::int AS stale_processing,
        COUNT(*) FILTER (
          WHERE anotaai_dispatch_status IN ('PENDING','FAILED')
            AND next_attempt_at < NOW()-INTERVAL '2 minutes'
        )::int AS overdue
      FROM anotaai_dispatch_links
    `),
    pool.query(`
      SELECT
        l.anotaai_order_id AS order_id,a.display_id,l.dispatch_id,
        l.anotaai_dispatch_status AS status,l.attempts,l.retry_cycle,
        l.last_http_status,l.last_error,l.next_attempt_at,
        COALESCE(l.processing_started_at,l.next_attempt_at,l.linked_at) AS updated_at,
        u.name AS courier_name
      FROM anotaai_dispatch_links l
      JOIN anotaai_orders a ON a.order_id=l.anotaai_order_id
      LEFT JOIN dispatches d ON d.id=l.dispatch_id
      LEFT JOIN users u ON u.id=d.courier_id
      WHERE l.anotaai_dispatch_status='DEAD'
         OR (l.anotaai_dispatch_status='PROCESSING' AND l.processing_started_at < NOW()-INTERVAL '3 minutes')
         OR (l.anotaai_dispatch_status IN ('PENDING','FAILED') AND l.next_attempt_at < NOW()-INTERVAL '2 minutes')
      ORDER BY
        CASE WHEN l.anotaai_dispatch_status='DEAD' THEN 0
             WHEN l.anotaai_dispatch_status='PROCESSING' THEN 1
             ELSE 2 END,
        COALESCE(l.processing_started_at,l.next_attempt_at,l.linked_at) DESC
      LIMIT 25
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '15 minutes')::int AS last15m,
        COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '1 hour')::int AS last1h,
        COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '24 hours')::int AS last24h,
        COUNT(*) FILTER (
          WHERE created_at >= NOW()-INTERVAL '1 hour'
            AND COALESCE(status_code,500) >= 500
        )::int AS server_last1h
      FROM system_errors
    `),
    pool.query(`
      SELECT id,request_id,method,path,status_code,message,created_at
      FROM system_errors
      WHERE created_at >= NOW()-INTERVAL '24 hours'
        AND COALESCE(status_code,500) >= 500
      ORDER BY created_at DESC,id DESC
      LIMIT 10
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE resolved_at IS NULL)::int AS backlog_open,
        COUNT(*) FILTER (
          WHERE resolved_at IS NULL
            AND created_at >= NOW()-INTERVAL '3 hours'
        )::int AS open,
        COUNT(*) FILTER (
          WHERE resolved_at IS NULL
            AND severity='critical'
            AND created_at >= NOW()-INTERVAL '3 hours'
        )::int AS critical_open,
        COUNT(*) FILTER (
          WHERE resolved_at IS NULL
            AND severity='warning'
            AND created_at >= NOW()-INTERVAL '3 hours'
        )::int AS warning_open
      FROM operational_conflicts
    `),
    pool.query(`
      SELECT c.id,c.conflict_type,c.severity,c.order_numbers,c.details,c.created_at,
             au.name AS actor_name,cu.name AS courier_name
      FROM operational_conflicts c
      LEFT JOIN users au ON au.id=c.actor_user_id
      LEFT JOIN users cu ON cu.id=c.courier_id
      WHERE c.resolved_at IS NULL
        AND c.created_at >= NOW()-INTERVAL '3 hours'
      ORDER BY
        CASE WHEN c.severity='critical' THEN 0
             WHEN c.severity='warning' THEN 1
             ELSE 2 END,
        c.created_at DESC,c.id DESC
      LIMIT 15
    `),
    pool.query(`
      SELECT l.order_number,l.order_date,l.platform,l.dispatch_id,l.courier_id,l.created_at,
             d.status AS dispatch_status,u.name AS courier_name
      FROM active_order_locks l
      LEFT JOIN dispatches d ON d.id=l.dispatch_id
      LEFT JOIN users u ON u.id=l.courier_id
      WHERE d.id IS NULL
         OR (
              d.status='ON_ROAD'
              AND l.created_at < NOW()-INTERVAL '12 hours'
            )
         OR (
              COALESCE(d.status,'') <> 'ON_ROAD'
              AND COALESCE(d.return_source,'') NOT IN ('ADMIN_PENDING_DELIVERIES_OVERRIDE','LEGACY')
            )
      ORDER BY l.created_at ASC
      LIMIT 20
    `)
  ]);

  const runtimeControl = await getIfoodRuntimeControl().catch(() => ({ dispatch_paused: false, pause_reason: null }));
  const ifoodState = ifoodStateQ.rows[0] || {};
  const anotaState = anotaStateQ.rows[0] || {};
  const ifoodQueue = ifoodQueueQ.rows[0] || {};
  const anotaQueue = anotaQueueQ.rows[0] || {};
  const errors = errorsQ.rows[0] || {};
  const conflicts = conflictsQ.rows[0] || {};
  const lockRows = locksQ.rows || [];

  const ageSeconds = value => {
    const parsed = Date.parse(value || "");
    return Number.isFinite(parsed) ? Math.max(0, Math.floor((Date.now() - parsed) / 1000)) : null;
  };
  const ifoodSyncAgeSeconds = ageSeconds(ifoodState.last_success_at);
  const anotaSyncAgeSeconds = ageSeconds(anotaState.last_success_at);
  const ifoodSyncStale = ifoodAutoEnabled() && (ifoodSyncAgeSeconds === null || ifoodSyncAgeSeconds > 120);
  const anotaSyncStale = anotaAiAutoEnabled() && (anotaSyncAgeSeconds === null || anotaSyncAgeSeconds > 120);

  const criticalReasons = [];
  const attentionReasons = [];

  if (!ifoodConfigured()) criticalReasons.push("Credenciais iFood ausentes");
  if (ifoodDispatchEnabled() && !ifoodProductionSafetyReady()) criticalReasons.push("Proteção de produção iFood incompleta");
  if (anotaAiAutoEnabled() && !anotaAiConfigured()) criticalReasons.push("Anota AI automático sem credenciais válidas");
  if (Number(ifoodQueue.failed || 0) > 0) criticalReasons.push(`${ifoodQueue.failed} falha(s) definitiva(s) no iFood`);
  if (Number(anotaQueue.dead || 0) > 0) criticalReasons.push(`${anotaQueue.dead} falha(s) definitiva(s) no Anota AI`);
  if (Number(ifoodQueue.stale_processing || 0) > 0) criticalReasons.push(`${ifoodQueue.stale_processing} job(s) iFood travado(s)`);
  if (Number(anotaQueue.stale_processing || 0) > 0) criticalReasons.push(`${anotaQueue.stale_processing} job(s) Anota AI travado(s)`);
  if (Number(conflicts.critical_open || 0) > 0) criticalReasons.push(`${conflicts.critical_open} conflito(s) crítico(s) aberto(s)`);

  if (ifoodSyncStale) attentionReasons.push("Sincronização iFood atrasada");
  if (anotaSyncStale) attentionReasons.push("Sincronização Anota AI atrasada");
  if (Number(ifoodQueue.retry || 0) > 0) attentionReasons.push("Fila iFood possui tentativa em retry");
  if (Number(anotaQueue.retry || 0) > 0) attentionReasons.push("Fila Anota AI possui tentativa em retry");
  if (Number(ifoodQueue.overdue || 0) + Number(anotaQueue.overdue || 0) > 0) attentionReasons.push("Existem jobs vencidos na fila");
  if (runtimeControl.dispatch_paused) attentionReasons.push("Despacho iFood pausado");
  if (Number(errors.server_last1h || 0) > 0) attentionReasons.push(`${errors.server_last1h} erro(s) 5xx da aplicação na última hora`);
  if (Number(conflicts.warning_open || 0) > 0) attentionReasons.push(`${conflicts.warning_open} conflito(s) em atenção`);
  if (lockRows.length > 0) attentionReasons.push(`${lockRows.length} lock(s) operacional(is) anormal(is)`);
  if (pool.waitingCount > 0) attentionReasons.push(`${pool.waitingCount} conexão(ões) aguardando no banco`);
  if (dbLatencyMs > 250) attentionReasons.push(`Latência do banco em ${dbLatencyMs} ms`);

  const severity = criticalReasons.length ? "CRITICAL" : attentionReasons.length ? "ATTENTION" : "OPERATIONAL";

  const componentStatus = ({ critical = false, attention = false }) =>
    critical ? "CRITICAL" : attention ? "ATTENTION" : "OPERATIONAL";

  const ifoodStatus = componentStatus({
    critical: !ifoodConfigured() ||
      (ifoodDispatchEnabled() && !ifoodProductionSafetyReady()) ||
      Number(ifoodQueue.failed || 0) > 0 || Number(ifoodQueue.stale_processing || 0) > 0,
    attention: ifoodSyncStale || runtimeControl.dispatch_paused ||
      Number(ifoodQueue.retry || 0) > 0 || Number(ifoodQueue.overdue || 0) > 0
  });

  const anotaStatus = componentStatus({
    critical: (anotaAiAutoEnabled() && !anotaAiConfigured()) ||
      Number(anotaQueue.dead || 0) > 0 || Number(anotaQueue.stale_processing || 0) > 0,
    attention: anotaSyncStale || Number(anotaQueue.retry || 0) > 0 ||
      Number(anotaQueue.overdue || 0) > 0
  });

  const serverStatus = componentStatus({
    critical: false,
    attention: Number(errors.server_last1h || 0) > 0 || pool.waitingCount > 0 || dbLatencyMs > 250
  });

  const exceptions = [];

  if (!ifoodConfigured()) {
    exceptions.push({
      key: "ifood:credentials-missing",
      source: "IFOOD",
      severity: "CRITICAL",
      kind: "CONFIGURATION",
      title: "Credenciais iFood ausentes",
      detail: "O servidor não consegue autenticar no iFood até as credenciais serem configuradas.",
      updated_at: null,
      action: "OPEN_MONITORING"
    });
  }

  if (ifoodDispatchEnabled() && !ifoodProductionSafetyReady()) {
    exceptions.push({
      key: "ifood:production-safety",
      source: "IFOOD",
      severity: "CRITICAL",
      kind: "CONFIGURATION",
      title: "Proteção de produção iFood incompleta",
      detail: "O despacho automático está ativo sem todas as proteções exigidas para produção.",
      updated_at: null,
      action: "OPEN_MONITORING"
    });
  }

  if (anotaAiAutoEnabled() && !anotaAiConfigured()) {
    exceptions.push({
      key: "anotaai:credentials-missing",
      source: "ANOTAAI",
      severity: "CRITICAL",
      kind: "CONFIGURATION",
      title: "Anota AI automático sem credenciais",
      detail: "A sincronização automática está habilitada, mas as credenciais do Anota AI estão incompletas.",
      updated_at: null,
      action: "OPEN_MONITORING"
    });
  }

  for (const row of ifoodIssuesQ.rows) {
    const stale = row.status === "PROCESSING";
    const terminal = row.status === "FAILED";
    exceptions.push({
      key: `ifood:${row.order_id}:${row.status}`,
      source: "IFOOD",
      severity: terminal || stale ? "CRITICAL" : "ATTENTION",
      kind: terminal ? "DISPATCH_FAILED" : stale ? "JOB_STALE" : "QUEUE_DELAY",
      title: terminal ? `iFood #${row.display_id || row.order_id} com falha definitiva`
        : stale ? `iFood #${row.display_id || row.order_id} com processamento travado`
        : `iFood #${row.display_id || row.order_id} aguardando além do esperado`,
      detail: row.last_error || `Status ${row.status}`,
      order_id: row.order_id,
      display_id: row.display_id,
      dispatch_id: row.dispatch_id,
      courier_name: row.courier_name,
      attempts: Number(row.attempts || 0),
      updated_at: row.updated_at,
      action: terminal ? "RETRY_IFOOD" : null
    });
  }

  for (const row of anotaIssuesQ.rows) {
    const terminal = row.status === "DEAD";
    const stale = row.status === "PROCESSING";
    exceptions.push({
      key: `anotaai:${row.order_id}:${row.status}:${row.retry_cycle || 1}`,
      source: "ANOTAAI",
      severity: terminal || stale ? "CRITICAL" : "ATTENTION",
      kind: terminal ? "DISPATCH_DEAD" : stale ? "JOB_STALE" : "QUEUE_DELAY",
      title: terminal ? `Anota AI #${row.display_id || row.order_id} em falha definitiva`
        : stale ? `Anota AI #${row.display_id || row.order_id} com processamento travado`
        : `Anota AI #${row.display_id || row.order_id} aguardando além do esperado`,
      detail: row.last_error || `Status ${row.status}`,
      order_id: row.order_id,
      display_id: row.display_id,
      dispatch_id: row.dispatch_id,
      courier_name: row.courier_name,
      attempts: Number(row.attempts || 0),
      retry_cycle: Number(row.retry_cycle || 1),
      updated_at: row.updated_at,
      action: terminal ? "RETRY_ANOTAAI" : null
    });
  }

  if (ifoodSyncStale) {
    exceptions.push({
      key: "ifood:sync-stale",
      source: "IFOOD",
      severity: "ATTENTION",
      kind: "SYNC_STALE",
      title: "Sincronização iFood atrasada",
      detail: ifoodSyncAgeSeconds === null ? "Ainda não houve sincronização com sucesso." : `Último sucesso há ${ifoodSyncAgeSeconds}s.`,
      updated_at: ifoodState.last_success_at || null,
      action: "SYNC_IFOOD"
    });
  }

  if (anotaSyncStale) {
    exceptions.push({
      key: "anotaai:sync-stale",
      source: "ANOTAAI",
      severity: "ATTENTION",
      kind: "SYNC_STALE",
      title: "Sincronização Anota AI atrasada",
      detail: anotaSyncAgeSeconds === null ? "Ainda não houve sincronização com sucesso." : `Último sucesso há ${anotaSyncAgeSeconds}s.`,
      updated_at: anotaState.last_success_at || null,
      action: "SYNC_ANOTAAI"
    });
  }

  for (const row of conflictRowsQ.rows) {
    exceptions.push({
      key: `conflict:${row.id}`,
      source: "OPERAÇÃO",
      severity: row.severity === "critical" ? "CRITICAL" : "ATTENTION",
      kind: "OPERATIONAL_CONFLICT",
      title: `Conflito operacional: ${row.conflict_type}`,
      detail: Array.isArray(row.order_numbers) && row.order_numbers.length
        ? `Pedido(s): ${row.order_numbers.join(", ")}`
        : "Conflito operacional aguardando revisão.",
      courier_name: row.courier_name || row.actor_name || null,
      updated_at: row.created_at,
      conflict_id: row.id,
      action: "RESOLVE_CONFLICT"
    });
  }

  for (const row of lockRows) {
    exceptions.push({
      key: `lock:${row.order_number}:${row.order_date}:${row.platform}`,
      source: "OPERAÇÃO",
      severity: "ATTENTION",
      kind: "LOCK_ANOMALY",
      title: `Lock anormal no pedido ${row.order_number}`,
      detail: row.dispatch_status === "ON_ROAD"
        ? "Lock ativo há mais de 12 horas."
        : `Lock permanece ativo com saída em status ${row.dispatch_status || "inexistente"}.`,
      dispatch_id: row.dispatch_id,
      courier_name: row.courier_name,
      updated_at: row.created_at,
      action: null
    });
  }

  for (const row of recentErrorsQ.rows.slice(0, 5)) {
    exceptions.push({
      key: `system-error:${row.id}`,
      source: "SISTEMA",
      severity: "ATTENTION",
      kind: "SYSTEM_ERROR",
      title: `${row.method || ""} ${row.path || "Erro da aplicação"}`.trim(),
      detail: row.message,
      request_id: row.request_id,
      updated_at: row.created_at,
      action: "OPEN_MONITORING"
    });
  }

  const priority = { CRITICAL: 0, ATTENTION: 1, INFO: 2 };
  exceptions.sort((a, b) => {
    const p = (priority[a.severity] ?? 9) - (priority[b.severity] ?? 9);
    if (p) return p;
    return Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0);
  });

  const mem = process.memoryUsage();

  res.json({
    overall: {
      status: severity,
      criticalReasons,
      attentionReasons,
      exceptionCount: exceptions.filter(x => x.severity !== "INFO").length
    },
    components: {
      ifood: {
        status: ifoodStatus,
        configured: ifoodConfigured(),
        autoSyncEnabled: ifoodAutoEnabled(),
        dispatchEnabled: ifoodDispatchEnabled(),
        dispatchPaused: Boolean(runtimeControl.dispatch_paused),
        pauseReason: runtimeControl.pause_reason || null,
        syncAgeSeconds: ifoodSyncAgeSeconds,
        lastSuccessAt: ifoodState.last_success_at || null,
        lastError: ifoodState.last_error || null,
        queue: ifoodQueue
      },
      anotaai: {
        status: anotaStatus,
        configured: anotaAiConfigured(),
        autoSyncEnabled: anotaAiAutoEnabled(),
        syncAgeSeconds: anotaSyncAgeSeconds,
        lastSuccessAt: anotaState.last_success_at || null,
        lastError: anotaState.last_error || null,
        queue: anotaQueue
      },
      server: {
        status: serverStatus,
        version: VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        dbLatencyMs,
        pool: {
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
          max: databaseConfig.poolConfig.max
        },
        memory: {
          rssMb: Math.round(mem.rss / 1024 / 1024),
          heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024)
        },
        errors
      },
      operation: {
        status: componentStatus({
          critical: Number(conflicts.critical_open || 0) > 0,
          attention: Number(conflicts.warning_open || 0) > 0 || lockRows.length > 0
        }),
        conflicts,
        abnormalLocks: lockRows.length
      }
    },
    exceptions: exceptions.slice(0, 50),
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/payments", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=validDate(req.query.date)?String(req.query.date):await getSPDate();
  const requested=String(req.query.shift_code||req.query.shift||'').trim()||null;
  const {rule,rows,shift_code,shift_label}=await getPaymentRows(date,requested);
  const summary=rows.reduce((a,r)=>{a.deliveries+=Number(r.delivery_count||0);a.longe+=Number(r.longe_count||0);a.longe_test+=Number(r.longe_test_count||0);a.total=roundMoney(a.total+Number(r.total_amount||0));a.courier_ids.add(Number(r.courier_id));a.shifts+=1;
    if(r.status==='PAID'){a.paid=roundMoney(a.paid+Number(r.total_amount||0));a.paid_count++}else a.pending=roundMoney(a.pending+Number(r.total_amount||0));if(r.status==='REVIEWED')a.reviewed_count++;return a},
    {courier_ids:new Set(),shifts:0,deliveries:0,longe:0,longe_test:0,total:0,paid:0,pending:0,paid_count:0,reviewed_count:0});
  summary.couriers=summary.courier_ids.size;delete summary.courier_ids;
  res.json({date,shift_code,shift_label,day_group:isFriSun(date)?'SEX_DOM':'SEG_QUI',rule,formula:'normais × valor por entrega + longas × valor longa (2x) + base do turno + chuva + gorjeta - desconto + ajuste',rows,summary,server_now:new Date().toISOString()});
}));

app.get("/api/admin/payments/month", auth, adminOnly, asyncRoute(async (req,res)=>{
  const month=String(req.query.month||'').trim();
  const data=await getAdminMonthlyPaymentRows(month);
  res.json({...data,formula:'normais × valor por entrega + longas × valor longa (2x) + base do turno + chuva + gorjeta - desconto + ajuste',server_now:new Date().toISOString()});
}));

app.get("/api/admin/payments/sheets", auth, adminOnly, asyncRoute(async (req,res)=>{
  const month=String(req.query.month||'').trim();
  if(!validMonth(month))return res.status(400).json({error:'Mês inválido. Use AAAA-MM.'});
  const book=(await pool.query(`SELECT month_key,lunch_spreadsheet_id,dinner_spreadsheet_id,updated_at FROM payment_sheet_books WHERE month_key=$1`,[month])).rows[0]||null;
  const closures=(await pool.query(`SELECT to_char(payment_date,'YYYY-MM-DD') payment_date,shift_code,tab_title,row_count,sync_status,attempts,last_error,last_attempt_at,next_retry_at,synced_at FROM payment_sheet_day_closures WHERE payment_date BETWEEN ($1||'-01')::date AND (($1||'-01')::date+INTERVAL '1 month'-INTERVAL '1 day')::date ORDER BY payment_date DESC,shift_code`,[month])).rows;
  const config=googleSheetsConfig();
  res.json({
    month,
    configured:googleSheetsCredentialsConfigured(),
    service_account_email:config.clientEmail||null,
    lunch_url:googleSpreadsheetUrl(book?.lunch_spreadsheet_id),
    dinner_url:googleSpreadsheetUrl(book?.dinner_spreadsheet_id),
    updated_at:book?.updated_at||null,
    closures
  });
}));

app.get("/api/admin/payments/sheets/test-connection", auth, adminOnly, asyncRoute(async (req,res)=>{
  const month=String(req.query.month||'').trim();
  if(!validMonth(month))return res.status(400).json({error:'Mês inválido. Use AAAA-MM.'});
  const book=(await pool.query(`SELECT lunch_spreadsheet_id,dinner_spreadsheet_id FROM payment_sheet_books WHERE month_key=$1`,[month])).rows[0];
  if(!book)return res.status(409).json({error:'Vincule as planilhas de almoço e janta deste mês antes de testar.',code:'PAYMENT_SHEETS_NOT_LINKED'});
  const result=await testGoogleSheetsConnection({
    month,
    lunchSpreadsheetId:book.lunch_spreadsheet_id,
    dinnerSpreadsheetId:book.dinner_spreadsheet_id
  });
  res.json({...result,message:result.ok?'Conexão com o Google validada. Nenhuma célula foi alterada.':'A autenticação funcionou, mas faltam abas esperadas em uma ou mais planilhas.'});
}));

app.put("/api/admin/payments/sheets", auth, adminOnly, asyncRoute(async (req,res)=>{
  const month=String(req.body?.month||'').trim();
  if(!validMonth(month))return res.status(400).json({error:'Mês inválido. Use AAAA-MM.'});
  const lunchId=extractGoogleSpreadsheetId(req.body?.lunch_url||req.body?.lunch_spreadsheet_id);
  const dinnerId=extractGoogleSpreadsheetId(req.body?.dinner_url||req.body?.dinner_spreadsheet_id);
  await pool.query(`INSERT INTO payment_sheet_books(month_key,lunch_spreadsheet_id,dinner_spreadsheet_id,updated_by,updated_at) VALUES($1,$2,$3,$4,NOW()) ON CONFLICT(month_key) DO UPDATE SET lunch_spreadsheet_id=EXCLUDED.lunch_spreadsheet_id,dinner_spreadsheet_id=EXCLUDED.dinner_spreadsheet_id,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[month,lunchId,dinnerId,req.session.user.id]);
  await audit(req.session.user.id,'PAYMENT_SHEETS_LINKED','payment_sheet_book',null,{month,lunch_spreadsheet_id:lunchId,dinner_spreadsheet_id:dinnerId});
  res.json({month,lunch_url:googleSpreadsheetUrl(lunchId),dinner_url:googleSpreadsheetUrl(dinnerId),message:'Planilhas de almoço e janta vinculadas para este mês.'});
}));

app.post("/api/admin/payments/close-day", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=String(req.body?.date||'').trim(),shift=String(req.body?.shift_code||'').trim().toUpperCase();
  if(!validDate(date))return res.status(400).json({error:'Data inválida.'});
  if(!['LUNCH','DINNER'].includes(shift))return res.status(400).json({error:'Selecione Almoço ou Janta antes de fechar o dia.',code:'PAYMENT_SHIFT_REQUIRED'});
  paymentShiftForRequest(date,shift);
  const month=date.slice(0,7),book=(await pool.query(`SELECT lunch_spreadsheet_id,dinner_spreadsheet_id FROM payment_sheet_books WHERE month_key=$1`,[month])).rows[0];
  if(!book)return res.status(409).json({error:'Vincule as planilhas de almoço e janta deste mês antes de fechar o dia.',code:'PAYMENT_SHEETS_NOT_LINKED'});
  const spreadsheetId=shift==='LUNCH'?book.lunch_spreadsheet_id:book.dinner_spreadsheet_id;
  const {rows}=await getPaymentRows(date,shift);
  assertExternalMutationAllowed("envio de fechamento ao Google Planilhas");

  const lockKey=`payment-sheet:${date}:${shift}`;
  const lockClient=await pool.connect();
  let locked=false;
  try{
    locked=(await lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) locked',[lockKey])).rows[0]?.locked===true;
    if(!locked)return res.status(409).json({error:'Este fechamento já está sendo sincronizado. Aguarde alguns segundos.',code:'PAYMENT_SHEET_SYNC_IN_PROGRESS'});

    const previous=(await lockClient.query(`SELECT sync_status,synced_at FROM payment_sheet_day_closures WHERE payment_date=$1::date AND shift_code=$2`,[date,shift])).rows[0]||null;
    await lockClient.query(`INSERT INTO payment_sheet_day_closures(payment_date,shift_code,spreadsheet_id,tab_title,row_count,synced_by,sync_status,attempts,last_error,last_attempt_at)
      VALUES($1::date,$2,$3,$4,0,$5,'SYNCING',1,NULL,NOW())
      ON CONFLICT(payment_date,shift_code) DO UPDATE SET spreadsheet_id=EXCLUDED.spreadsheet_id,tab_title=EXCLUDED.tab_title,synced_by=EXCLUDED.synced_by,
      sync_status='SYNCING',attempts=payment_sheet_day_closures.attempts+1,last_error=NULL,last_attempt_at=NOW()`,
      [date,shift,spreadsheetId,paymentDaySheetTitle(date,shift),req.session.user.id]);

    try{
      const result=await syncPaymentDayToGoogleSheets({date,shiftCode:shift,rows,spreadsheetId});
      await lockClient.query(`UPDATE payment_sheet_day_closures SET spreadsheet_id=$3,tab_title=$4,row_count=$5,synced_by=$6,sync_status='SYNCED',last_error=NULL,next_retry_at=NULL,synced_at=NOW(),last_attempt_at=NOW() WHERE payment_date=$1::date AND shift_code=$2`,
        [date,shift,spreadsheetId,result.tabTitle,result.rows,req.session.user.id]);
      await audit(req.session.user.id,previous?'PAYMENT_DAY_UPDATED':'PAYMENT_DAY_CLOSED','payment',null,{payment_date:date,shift_code:shift,rows:result.rows,spreadsheet_id:spreadsheetId,tab_title:result.tabTitle});
      return res.json({...result,updated:Boolean(previous),sync_status:'SYNCED',message:`${shiftLabel(shift)} de ${date.split('-').reverse().join('/')} ${previous?'atualizado':'fechado'} e sincronizado com a aba ${result.tabTitle}.`});
    }catch(err){
      await lockClient.query(`UPDATE payment_sheet_day_closures SET sync_status='FAILED',last_error=$3,last_attempt_at=NOW(),next_retry_at=NOW()+INTERVAL '2 minutes' WHERE payment_date=$1::date AND shift_code=$2`,[date,shift,String(err?.message||err).slice(0,1000)]);
      throw err;
    }
  }finally{
    if(locked)await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))',[lockKey]).catch(()=>{});
    lockClient.release();
  }
}));

app.get("/api/admin/payments/drive/status", auth, adminOnly, asyncRoute(async (req,res)=>{
  const config=googleSheetsConfig();
  res.json({configured:config.configured,spreadsheet_url:config.spreadsheetUrl,service_account_email:config.clientEmail||null,mode:'ONE_WAY_EXPORT'});
}));

app.post("/api/admin/payments/drive/sync", auth, adminOnly, asyncRoute(async (req,res)=>{
  const month=String(req.body?.month||'').trim();
  const data=await getAdminMonthlyPaymentRows(month);
  assertExternalMutationAllowed("sincronização com Google Planilhas");
  const result=await syncPaymentsToGoogleSheets({month,rows:data.rows});
  await audit(req.session.user.id,'PAYMENT_DRIVE_SYNCED','payment',null,{month,rows:result.rows,tab_title:result.tabTitle});
  res.json({...result,message:`${result.rows} fechamento(s) sincronizados com o Google Planilhas.`});
}));

app.get("/api/admin/payments/rules", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=validDate(req.query.date)?String(req.query.date):await getSPDate(),current=await getPaymentRateRule(date);
  const history=(await pool.query(`SELECT r.id,r.effective_from,r.per_delivery,r.base_mon_thu,r.base_fri_sun,r.lunch_mon_thu,r.lunch_fri_sun,r.dinner_mon_thu,r.dinner_fri_sun,r.rain_bonus,r.created_at,u.name created_by_name
    FROM payment_rate_rules r LEFT JOIN users u ON u.id=r.created_by ORDER BY r.effective_from DESC,r.id DESC LIMIT 30`)).rows.map(r=>({...r,...Object.fromEntries(['per_delivery','base_mon_thu','base_fri_sun','lunch_mon_thu','lunch_fri_sun','dinner_mon_thu','dinner_fri_sun','rain_bonus'].map(k=>[k,Number(r[k]||0)]))}));
  res.json({current,history,date,server_now:new Date().toISOString()});
}));

app.put("/api/admin/payments/rules", auth, adminOnly, asyncRoute(async (req,res)=>{
  const effectiveFrom=validDate(req.body.effective_from)?String(req.body.effective_from):await getSPDate();
  const values=['per_delivery','lunch_mon_thu','lunch_fri_sun','dinner_mon_thu','dinner_fri_sun','rain_bonus'].map(k=>parseMoneyValue(req.body[k],NaN));
  if(!values.every(Number.isFinite)||values.some(x=>x<0||x>100000))return res.status(400).json({error:'Informe valores válidos e positivos para todos os turnos.'});
  const [per,lm,lf,dm,df,rain]=values;
  const q=await pool.query(`INSERT INTO payment_rate_rules(effective_from,per_delivery,base_mon_thu,base_fri_sun,lunch_mon_thu,lunch_fri_sun,dinner_mon_thu,dinner_fri_sun,rain_bonus,created_by)
    VALUES($1::date,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(effective_from) DO UPDATE SET per_delivery=EXCLUDED.per_delivery,lunch_mon_thu=EXCLUDED.lunch_mon_thu,lunch_fri_sun=EXCLUDED.lunch_fri_sun,
    dinner_mon_thu=EXCLUDED.dinner_mon_thu,dinner_fri_sun=EXCLUDED.dinner_fri_sun,rain_bonus=EXCLUDED.rain_bonus,created_by=EXCLUDED.created_by,created_at=NOW() RETURNING *`,
    [effectiveFrom,per,dm,df,lm,lf,dm,df,rain,req.session.user.id]);
  await audit(req.session.user.id,'PAYMENT_RULE_UPDATED','payment_rule',q.rows[0].id,{effective_from:effectiveFrom,per_delivery:per,lunch_mon_thu:lm,lunch_fri_sun:lf,dinner_mon_thu:dm,dinner_fri_sun:df,rain_bonus:rain});
  emitRealtime('payment:changed',{all:true,change:'RULE_UPDATED'});res.json({rule:await getPaymentRateRule(effectiveFrom),message:'Regra de pagamento por turno salva.'});
}));

app.put("/api/admin/payments/:date/:courierId", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=String(req.params.date||''),courierId=Number(req.params.courierId);if(!validDate(date))return res.status(400).json({error:'Data inválida.'});if(!Number.isInteger(courierId)||courierId<1)return res.status(400).json({error:'Motoboy inválido.'});
  const shift=paymentShiftForRequest(date,req.body.shift_code||req.query.shift_code||null);if(date>=WORK_SHIFT_CUTOVER_DATE&&!shift)return res.status(400).json({error:'Informe o turno do pagamento.',code:'PAYMENT_SHIFT_REQUIRED'});
  const courier=(await pool.query(`SELECT id,name,username,nickname,pix_key,pix_type,pix_holder_name,pix_status FROM users WHERE id=$1 AND role='courier'`,[courierId])).rows[0];if(!courier)return res.status(404).json({error:'Motoboy não encontrado.'});
  const existing=(await pool.query(`SELECT * FROM courier_payments WHERE payment_date=$1::date AND courier_id=$2 AND (($3::text IS NULL AND shift_code IS NULL) OR shift_code=$3) LIMIT 1`,[date,courierId,shift])).rows[0]||null;
  /* payment-longe-backend-v1 */ const longeProvided=req.body.longe_count!==undefined;const longeCount=Number(req.body.longe_count);if(longeProvided&&(!Number.isSafeInteger(longeCount)||longeCount<0||longeCount>10000))return res.status(400).json({error:"LONGE deve ser um número inteiro entre 0 e 10000."});const tip=parseMoneyValue(req.body.tip_amount,0),discount=parseMoneyValue(req.body.discount_amount,0),adjustment=longeProvided?longeCount*6:parseMoneyValue(req.body.adjustment_amount,0),rain=!!req.body.rain;
  const paymentMethod=String(req.body.payment_method||'').trim().slice(0,40)||null,notes=String(req.body.notes||'').trim().slice(0,600)||null,status=String(req.body.status||'OPEN').trim().toUpperCase();
  if(!['OPEN','REVIEWED','PAID'].includes(status))return res.status(400).json({error:'Status de pagamento inválido.'});if(![tip,discount,adjustment].every(Number.isFinite)||tip<0||discount<0)return res.status(400).json({error:'Gorjeta, desconto ou ajuste inválido.'});
  if(existing?.status==='PAID'&&status!=='PAID'&&req.body.confirm_reopen_paid!==true)return res.status(409).json({error:'Este pagamento já está marcado como PAGO. Confirme explicitamente para reabrir.',code:'PAYMENT_REOPEN_CONFIRMATION'});
  if(existing?.status==='REVIEWED'&&status==='OPEN'&&req.body.confirm_reopen_reviewed!==true)return res.status(409).json({error:'Este pagamento já foi CONFERIDO. Confirme explicitamente para reabrir.',code:'PAYMENT_REVIEWED_REOPEN_CONFIRMATION'});
  const liveCount=await getCourierDeliveryCount(courierId,date,shift),worked=await courierWorkedShift(courierId,date,shift,liveCount),rule=await getPaymentRateRule(date),liveLonge=await getCourierLongeCounts(courierId,date,shift);
  const preserve=!!existing&&['REVIEWED','PAID'].includes(existing.status)&&['REVIEWED','PAID'].includes(status),finalTip=preserve?Number(existing.tip_amount||0):tip,finalDiscount=preserve?Number(existing.discount_amount||0):discount,finalAdjustment=preserve?Number(existing.adjustment_amount||0):adjustment,finalRain=preserve?!!existing.rain:rain;
  // Com a regra LONGE ativa no turno, a contagem manual antiga não soma de novo: a correção é feita pedido a pedido.
  if(!preserve&&liveLonge.longe_rule_active&&req.body.longe_count!==undefined&&roundMoney(adjustment)!==roundMoney(Number(existing?.adjustment_amount||0)))
    return res.status(409).json({error:'Com a regra LONGE ativa neste turno, as longas são calculadas pelo endereço. Corrija pedido a pedido na coluna Longas.',code:'LONGE_MANUAL_COUNT_BLOCKED'});
  const calc=preserve?{delivery_count:Number(existing.delivery_count_snapshot||0),per_delivery:Number(existing.per_delivery_snapshot||0),base_amount:Number(existing.base_snapshot||0),rain_bonus:Number(existing.rain_bonus_snapshot||0),total_amount:Number(existing.total_snapshot||0),
      longe_count:Number(existing.longe_count_snapshot||0),longe_unit_amount:existing.longe_unit_snapshot!=null?Number(existing.longe_unit_snapshot):longeUnitAmount(existing.per_delivery_snapshot)}:
    calculatePaymentAmounts({date,shiftCode:shift,deliveryCount:liveCount,rule,worked,rain:finalRain,tip:finalTip,discount:finalDiscount,adjustment:finalAdjustment,longeCount:liveLonge.longe_count});
  const currentPixStatus=normalizedPixStatus(courier.pix_status,!!courier.pix_key),existingPixStatus=normalizedPixStatus(existing?.pix_status_snapshot,!!existing?.pix_key_snapshot),preservingPaidPix=existing?.status==='PAID'&&status==='PAID';
  if(status==='PAID'&&String(paymentMethod||'').toUpperCase()==='PIX'&&!((preservingPaidPix?existingPixStatus==='VERIFIED'&&!!existing?.pix_key_snapshot:currentPixStatus==='VERIFIED'&&!!courier.pix_key&&!!courier.pix_type&&!!courier.pix_holder_name)))
    return res.status(409).json({error:'O PIX deste motoboy ainda não foi confirmado.',code: "PIX_NOT_VERIFIED"});
  const lock=status==='REVIEWED'||status==='PAID',reviewedAt=lock?(existing?.reviewed_at||new Date()):null,paidAt=status==='PAID'?(existing?.paid_at||new Date()):null;
  const pix=lock?(preservingPaidPix?{key:existing.pix_key_snapshot,type:existing.pix_type_snapshot,holder:existing.pix_holder_name_snapshot,status:existingPixStatus}:{key:courier.pix_key,type:courier.pix_type,holder:courier.pix_holder_name,status:currentPixStatus}):{key:null,type:null,holder:null,status:null};
  let q;if(shift){q=await pool.query(`INSERT INTO courier_payments(payment_date,courier_id,shift_code,rain,tip_amount,discount_amount,adjustment_amount,payment_method,status,notes,delivery_count_snapshot,per_delivery_snapshot,base_snapshot,rain_bonus_snapshot,total_snapshot,pix_key_snapshot,pix_type_snapshot,pix_holder_name_snapshot,pix_status_snapshot,reviewed_at,reviewed_by,paid_at,paid_by,longe_count_snapshot,longe_unit_snapshot,updated_at)
    VALUES($1::date,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,NOW()) ON CONFLICT(payment_date,courier_id,shift_code) WHERE shift_code IS NOT NULL DO UPDATE SET rain=EXCLUDED.rain,tip_amount=EXCLUDED.tip_amount,discount_amount=EXCLUDED.discount_amount,adjustment_amount=EXCLUDED.adjustment_amount,payment_method=EXCLUDED.payment_method,status=EXCLUDED.status,notes=EXCLUDED.notes,delivery_count_snapshot=EXCLUDED.delivery_count_snapshot,per_delivery_snapshot=EXCLUDED.per_delivery_snapshot,base_snapshot=EXCLUDED.base_snapshot,rain_bonus_snapshot=EXCLUDED.rain_bonus_snapshot,total_snapshot=EXCLUDED.total_snapshot,pix_key_snapshot=EXCLUDED.pix_key_snapshot,pix_type_snapshot=EXCLUDED.pix_type_snapshot,pix_holder_name_snapshot=EXCLUDED.pix_holder_name_snapshot,pix_status_snapshot=EXCLUDED.pix_status_snapshot,reviewed_at=EXCLUDED.reviewed_at,reviewed_by=EXCLUDED.reviewed_by,paid_at=EXCLUDED.paid_at,paid_by=EXCLUDED.paid_by,longe_count_snapshot=EXCLUDED.longe_count_snapshot,longe_unit_snapshot=EXCLUDED.longe_unit_snapshot,updated_at=NOW() RETURNING *`,
    [date,courierId,shift,finalRain,finalTip,finalDiscount,finalAdjustment,paymentMethod,status,notes,lock?calc.delivery_count:null,lock?calc.per_delivery:null,lock?calc.base_amount:null,lock?calc.rain_bonus:null,lock?calc.total_amount:null,pix.key,pix.type,pix.holder,pix.status,reviewedAt,lock?req.session.user.id:null,paidAt,status==='PAID'?req.session.user.id:null,lock?Number(calc.longe_count||0):null,lock?calc.longe_unit_amount:null]);}
  else {if(existing)q=await pool.query(`UPDATE courier_payments SET tip_amount=$3,discount_amount=$4,adjustment_amount=$5,payment_method=$6,status=$7,notes=$8,delivery_count_snapshot=$9,per_delivery_snapshot=$10,base_snapshot=$11,total_snapshot=$12,pix_key_snapshot=$13,pix_type_snapshot=$14,pix_holder_name_snapshot=$15,pix_status_snapshot=$16,reviewed_at=$17,reviewed_by=$18,paid_at=$19,paid_by=$20,updated_at=NOW() WHERE id=$1 AND courier_id=$2 RETURNING *`,[existing.id,courierId,finalTip,finalDiscount,finalAdjustment,paymentMethod,status,notes,lock?calc.delivery_count:null,lock?calc.per_delivery:null,lock?calc.base_amount:null,lock?calc.total_amount:null,pix.key,pix.type,pix.holder,pix.status,reviewedAt,lock?req.session.user.id:null,paidAt,status==='PAID'?req.session.user.id:null]);else q=await pool.query(`INSERT INTO courier_payments(payment_date,courier_id,tip_amount,discount_amount,adjustment_amount,payment_method,status,notes) VALUES($1::date,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,[date,courierId,finalTip,finalDiscount,finalAdjustment,paymentMethod,status,notes]);}
  const row=await buildPaymentRow(courier,q.rows[0],date,rule,liveCount,shift,worked,liveLonge);await audit(req.session.user.id,'PAYMENT_UPDATED','courier_payment',q.rows[0].id,{payment_date:date,shift_code:shift,courier_id:courierId,courier_name:courier.name,delivery_count:row.delivery_count,longe_count:row.longe_count,total_amount:row.total_amount,status,rain:finalRain});
  emitRealtime('payment:changed',{courier_id:courierId,shift_code:shift});
  res.json({payment:row,message:`Pagamento de ${row.shift_label} atualizado.`,server_now:new Date().toISOString()});
}));

app.get("/api/admin/payments.csv", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=validDate(req.query.date)?String(req.query.date):await getSPDate(),requested=String(req.query.shift_code||req.query.shift||'').trim()||null;const {rows}=await getPaymentRows(date,requested);
  const header=['Data','Turno','Motoboy','Apelido','Titular PIX','Chave PIX','Tipo PIX','Status PIX','Nº Entregas','Normais','Longas','Valor longa','Valor por Entrega','Base','Chuva','Adicional chuva','Gorjeta','Desconto','Ajuste','Forma PGMT','Status','Total','Observações'];
  const lines=[header.map(csvCell).join(';')];for(const r of rows)lines.push([date,r.shift_label,r.courier_name,r.nickname||'',r.pix_holder_name||'',r.pix_key||'',r.pix_type||'',r.pix_status_label||'',r.delivery_count,r.normal_count??r.delivery_count,r.longe_count||0,r.longe_unit_amount??longeUnitAmount(r.per_delivery),r.per_delivery,r.base_amount,r.rain?'SIM':'NÃO',r.rain_bonus,r.tip_amount,r.discount_amount,r.adjustment_amount,r.payment_method||'',paymentStatusLabel(r.status),r.total_amount,r.notes||''].map(csvCell).join(';'));
  res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="despachefull-pagamentos-${date}${requested?'-'+requested.toLowerCase():''}.csv"`);res.send('\uFEFF'+lines.join('\r\n'));
  await audit(req.session.user.id,'PAYMENT_REPORT_EXPORTED','payment',null,{date,shift_code:requested,rows:rows.length});
}));

// ---- Regra LONGE (6,7 km pela rota do Google) ----
function longeDestinationFromOrder(order) {
  const nav = buildDeliveryDestination(order);
  const fields = deliveryAddressFields(ifoodDeliveryAddress(order));
  return { latitude: nav?.latitude ?? null, longitude: nav?.longitude ?? null, neighborhood: fields.neighborhood, city: fields.city };
}
const longeRule = createLongeService({ pool, describeDestination: longeDestinationFromOrder, emitRealtime });
await longeRule.recoverInterruptedJobs();

function longeBoolean(value) {
  if (value === true || value === false || value === null) return value;
  const text = String(value ?? "").trim().toUpperCase();
  if (["LONGE","TRUE","1"].includes(text)) return true;
  if (["NORMAL","FALSE","0"].includes(text)) return false;
  if (["AUTO","AUTOMATIC","AUTOMATICO","AUTOMÁTICO"].includes(text)) return null;
  return undefined;
}

app.get("/api/admin/longe", auth, adminOnly, asyncRoute(async (req,res)=>{
  const [state,rule]=await Promise.all([longeRule.getState(),getPaymentRateRule(await getSPDate())]);
  res.json({...state,per_delivery:rule.per_delivery,longe_unit_amount:longeUnitAmount(rule.per_delivery),server_now:new Date().toISOString()});
}));

app.post("/api/admin/longe/preview", auth, adminOnly, asyncRoute(async (req,res)=>{
  const {job}=await longeRule.startJob({kind:"PREVIEW",actorUserId:req.session.user.id});
  res.status(202).json({job,message:"Prévia iniciada: calculando a rota do Google para as entregas já registradas (endereços próximos agrupados)."});
}));

app.post("/api/admin/longe/zone", auth, adminOnly, asyncRoute(async (req,res)=>{
  if(req.body?.confirm!==true)return res.status(400).json({error:"Confirme a geração única da zona.",code:"LONGE_ZONE_CONFIRMATION"});
  const {job}=await longeRule.startJob({kind:"ZONE",actorUserId:req.session.user.id});
  res.status(202).json({job,message:"Gerando a zona de 6,7 km pela rota do Google. Isso é feito uma única vez."});
}));

app.get("/api/admin/longe/jobs/:id", auth, adminOnly, asyncRoute(async (req,res)=>{
  const job=await longeRule.getJob(req.params.id);
  if(!job)return res.status(404).json({error:"Cálculo não encontrado."});
  res.json({job});
}));

app.put("/api/admin/longe/mode", auth, adminOnly, asyncRoute(async (req,res)=>{
  const result=await longeRule.setMode({actorUserId:req.session.user.id,mode:req.body?.mode,reason:req.body?.reason});
  setImmediate(()=>longeRule.classifyPending().catch(error=>console.error("LONGE classify:",String(error?.message||error))));
  const labels={OFF:"desligada",TEST:"em teste (sem alterar o pagamento)",ACTIVE:"ativa no pagamento"};
  res.json({...result,message:`Regra LONGE ${labels[result.to]}. Vale para saídas a partir de agora.`});
}));

app.get("/api/admin/longe/orders", auth, adminOnly, asyncRoute(async (req,res)=>{
  const date=String(req.query.date||"");
  if(!validDate(date))return res.status(400).json({error:"Data inválida."});
  const shift=String(req.query.shift_code||"").trim().toUpperCase()||null;
  if(shift&&!["LUNCH","DINNER"].includes(shift))return res.status(400).json({error:"Turno inválido."});
  const courierId=req.query.courier_id?Number(req.query.courier_id):null;
  if(courierId!==null&&(!Number.isInteger(courierId)||courierId<1))return res.status(400).json({error:"Motoboy inválido."});
  const rule=await getPaymentRateRule(date);
  res.json({date,shift_code:shift,courier_id:courierId,longe_unit_amount:longeUnitAmount(rule.per_delivery),per_delivery:rule.per_delivery,orders:await longeRule.listOrders({date,shiftCode:shift,courierId})});
}));

app.put("/api/admin/longe/orders/:orderItemId", auth, adminOnly, asyncRoute(async (req,res)=>{
  const longe=longeBoolean(req.body?.longe);
  if(longe===undefined)return res.status(400).json({error:"Informe LONGE, NORMAL ou AUTOMÁTICO."});
  const result=await longeRule.correctOrder({actorUserId:req.session.user.id,orderItemId:req.params.orderItemId,longe,reason:req.body?.reason});
  res.json({...result,message:`Pedido ${result.order_number} corrigido para ${result.longe?"LONGE":"normal"}. Motivo registrado no histórico.`});
}));

// Pré-saída (conferência de sacolas), sequência de entrega e correção de endereço.
// Tudo atrás de feature flags em app_settings, desligadas por padrão.
function preDepartureOrderDetails(platform, payload) {
  const order = parseJsonPayload(payload);
  if (!order) return { navigation: null, fields: {}, customer_name: "" };
  const address = ifoodDeliveryAddress(order);
  return {
    navigation: buildDeliveryDestination(order),
    fields: { ...deliveryAddressFields(address), reference: typeof address.reference === "string" ? address.reference.trim() : "" },
    customer_name: buildOrderCustomerName(order)
  };
}
const preDepartureService = createPreDepartureService({
  pool,
  describeOrder: preDepartureOrderDetails,
  emitRealtime,
  audit: auditBestEffort,
  autoCheckBags: true,
  onAddressCorrected: ({ platform, externalOrderId, latitude, longitude }) => longeRule.applyOperationalLocation({ platform, externalOrderId, latitude, longitude })
});
await preDepartureService.recoverInterrupted();
const deliveryIncidentService=createDeliveryIncidentService({pool,emitRealtime,audit:auditBestEffort,notify:createNotification});
async function markConfirmedIncident(dispatchId,platform,orderId){
 try{await deliveryIncidentService.resolveConfirmed({dispatchId,platform,orderId});}
 catch(e){console.error("Delivery incident resolution:",e?.code||"database_error");}
}

const SERVICE_ERROR_FIELDS = ["blockers","current_status","composition_version","version","route_version","order_number","platform","pre_departure_id","missing","problems","holder_courier_id"];
function sendServiceError(res, e) {
  if (!e?.status) throw e;
  if (res.locals && e.status >= 500) res.locals.errorCode = String(e.code || "");
  const extra = Object.fromEntries(SERVICE_ERROR_FIELDS.filter(k => e[k] !== undefined).map(k => [k, e[k]]));
  return res.status(e.status).json({ error: e.message, code: e.code || null, ...extra, server_now: new Date().toISOString() });
}
function directDepartureRequiresCheck() {
  return Object.assign(new Error("Antes de sair, confira as sacolas: digite os pedidos e toque em Conferir sacolas."), {
    status: 409, code: "PRE_DEPARTURE_REQUIRED"
  });
}
function routeId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error("Identificador inválido."), { status: 400, code: "INVALID_ID" });
  return id;
}
const serviceRoute = fn => asyncRoute(async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (!e?.status || res.headersSent) throw e;
    sendServiceError(res, e);
  }
});
async function requirePreDepartureFlag(flag, courierId) {
  const settings = courierId === undefined ? await preDepartureService.readSettings() : await preDepartureService.readCourierSettings(courierId);
  if (!settings[flag]) throw Object.assign(new Error("Recurso desativado pelo administrador."), { status: 409, code: "FEATURE_DISABLED" });
  return settings;
}

// As mesmas barreiras da saída: senha temporária, turno, presença e expediente.
async function courierDepartureGate(courierId) {
  const user = await currentUser(courierId);
  if (user?.must_change_password) return { status: 403, body: { error: "Altere sua senha temporária antes de registrar uma saída.", code: "PASSWORD_CHANGE_REQUIRED" } };
  // Mesma janela da saída definitiva (almoço até 17:59, janta até 01:59).
  const preDepartureShift = dispatchShiftAt();
  const shift = preDepartureShift;
  if (!shift) return { status: 409, body: { error: "A hamburgueria está entre turnos. Aguarde o próximo turno para registrar uma saída.", code: "OUTSIDE_OPERATIONAL_SHIFT" } };
  const attendance = await getCourierAttendance(courierId, shift.operational_date, shift.shift_code);
  if (!attendance) return { status: 403, body: { error: `Confirme sua presença no turno de ${shift.shift_label} antes de registrar uma saída.`, code: "ATTENDANCE_REQUIRED" } };
  if (attendance.checked_out_at) return { status: 403, body: { error: `Seu expediente de ${shift.shift_label} foi encerrado pelo Admin.`, code: "SHIFT_ENDED" } };
  return null;
}

// Pedidos digitados → vínculos iFood/Anota AI na ordem digitada (mesma validação da saída).
async function resolvePreDepartureLinks(orderNumbers, body) {
  const resolution = await resolveCourierOrderPlatforms(orderNumbers, body);
  if (resolution.ambiguities.length) {
    return { error: { status: 409, body: { error: "Um número de pedido existe em mais de uma plataforma. Escolha iFood ou Anota AI.", code: "ORDER_PLATFORM_REQUIRED", ambiguities: resolution.ambiguities } } };
  }
  if (resolution.errors.length) {
    const first = resolution.errors[0];
    return { error: { status: 409, body: { error: first.message, code: first.code || "ORDER_PLATFORM_INVALID", platform_error: first } } };
  }
  const links = orderNumbers.map(order => {
    const key = plainLocalOrderNumber(order);
    const ifood = resolution.ifoodLinks.find(x => plainLocalOrderNumber(x.order_number) === key);
    if (ifood) return { platform: "ifood", order_id: ifood.order_id, order_number: order, order_date: ifood.order_date };
    const anota = resolution.anotaAiLinks.find(x => plainLocalOrderNumber(x.order_number) === key);
    return anota ? { platform: "anotaai", order_id: anota.order_id, order_number: order, order_date: anota.order_date } : null;
  });
  if (links.some(x => !x)) return { error: { status: 409, body: { error: "Todos os pedidos precisam estar identificados no iFood ou no Anota AI.", code: "ORDER_PLATFORM_REQUIRED" } } };
  return { links };
}

// Apenas relatórios de problema. Nunca confirma entrega nem desbloqueia uma saída.
function courierIncidentEnabled(settings, pilot, courierId) {
  return settings.required && incidentEnabledForCourier(pilot, courierId, { allCouriers: settings.scope === "all" });
}
app.post("/api/courier/dispatches/:id/incidents",auth,courierOnly,deliveryIncidentLimiter,serviceRoute(async(req,res)=>{
 const courierId=req.session.user.id;
 const [settings,pilot]=await Promise.all([
   preDepartureService.readCourierSettings(courierId,pool,{honorOpen:false}),readIncidentPilotSettings(pool)
 ]);
 if(!courierIncidentEnabled(settings,pilot,courierId)){
   return res.status(409).json({error:"Ocorrências ainda não habilitadas para este motoboy.",code:"INCIDENT_FEATURE_DISABLED"});
 }
 const result=await deliveryIncidentService.report({courierId:req.session.user.id,
   dispatchId:routeId(req.params.id),platform:req.body?.platform,orderId:req.body?.order_id,reason:req.body?.reason});
 res.status(result.created?201:200).json({incident:result.incident,created:result.created,
   message:"Ocorrência registrada; entrega continua pendente.",server_now:new Date().toISOString()});
}));
app.put("/api/admin/delivery-incidents/pilot",auth,adminOnly,serviceRoute(async(req,res)=>{
 const settings=await saveIncidentPilotSettings({
   pool,adminId:req.session.user.id,enabled:req.body?.enabled,
   courierId:req.body?.courier_id,reason:req.body?.reason,
   matchesConfiguredPilot:preDepartureService.matchesConfiguredPilot,
   audit:auditBestEffort,emitRealtime
 });
 res.json({settings,server_now:new Date().toISOString()});
}));
app.get("/api/admin/delivery-incidents",auth,adminOnly,serviceRoute(async(req,res)=>{
 res.json({incidents:await deliveryIncidentService.list({includeResolved:req.query?.history==="true",limit:req.query?.limit}),
   server_now:new Date().toISOString()});
}));
app.post("/api/admin/delivery-incidents/:id/decision",auth,adminOnly,serviceRoute(async(req,res)=>{
 const result=await deliveryIncidentService.decide({adminId:req.session.user.id,incidentId:routeId(req.params.id),
   action:req.body?.action,reason:req.body?.reason});
 res.json({incident:result.incident,changed:result.changed,
   message:result.incident.status==="CONTINUE_APPROVED"?"Avanço autorizado; entrega continua pendente.":"Nova tentativa solicitada.",
   server_now:new Date().toISOString()});
}));

app.get("/api/courier/pre-departure", auth, courierOnly, serviceRoute(async (req, res) => {
  const settings = await preDepartureService.readCourierSettings(req.session.user.id);
  const [preDeparture, route, incidentPilot] = await Promise.all([
    settings.pre_departure ? preDepartureService.current(req.session.user.id) : null,
    preDepartureService.activeRouteForCourier(req.session.user.id),
    readIncidentPilotSettings(pool)
  ]);
  res.json({
    enabled: { pre_departure: settings.pre_departure, route_planner: settings.route_planner },
    incident_feature: { enabled: courierIncidentEnabled(settings,incidentPilot,req.session.user.id), pilot_only: settings.scope !== "all" },
    pre_departure: preDeparture,
    route,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/courier/pre-departures", auth, courierOnly, serviceRoute(async (req, res) => {
  await requirePreDepartureFlag("pre_departure", req.session.user.id);
  validateDepartureCount(req.body);
  await touchPresence(req.session.user.id, "COURIER_WEB");
  const gate = await courierDepartureGate(req.session.user.id);
  if (gate) return res.status(gate.status).json({ ...gate.body, server_now: new Date().toISOString() });
  const orders = normalizeOrders(req.body);
  const resolved = await resolvePreDepartureLinks(orders, req.body);
  if (resolved.error) return res.status(resolved.error.status).json({ ...resolved.error.body, server_now: new Date().toISOString() });
  const preDeparture = await preDepartureService.create({ courierId: req.session.user.id, links: resolved.links });
  res.status(preDeparture.duplicate ? 200 : 201).json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/pre-departures/:id/orders/:orderId/check", auth, courierOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.setCheck({
    courierId: req.session.user.id,
    id: routeId(req.params.id),
    orderId: routeId(req.params.orderId),
    compositionVersion: req.body?.composition_version,
    checked: req.body?.checked !== false
  });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

async function preDepartureLinkFromBody(req) {
  let order = String(req.body?.order_number || "").trim();
  if (!order) throw Object.assign(new Error("Informe o pedido."), { status: 400, code: "ORDER_REQUIRED" });
  if (!order.startsWith("#")) order = "#" + order;
  const resolved = await resolvePreDepartureLinks([order], { platform_selections: req.body?.platform ? [{ order_number: order, platform: req.body.platform }] : [] });
  if (resolved.error) throw Object.assign(new Error(resolved.error.body.error), { status: resolved.error.status, code: resolved.error.body.code });
  return resolved.links[0];
}

app.post("/api/courier/pre-departures/:id/orders/:orderId/replace", auth, courierOnly, serviceRoute(async (req, res) => {
  const link = await preDepartureLinkFromBody(req);
  const preDeparture = await preDepartureService.replaceOrder({ courierId: req.session.user.id, id: routeId(req.params.id), orderId: routeId(req.params.orderId), link, compositionVersion: req.body?.composition_version });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/pre-departures/:id/orders", auth, courierOnly, serviceRoute(async (req, res) => {
  const link = await preDepartureLinkFromBody(req);
  const preDeparture = await preDepartureService.addOrder({ courierId: req.session.user.id, id: routeId(req.params.id), link, compositionVersion: req.body?.composition_version });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.delete("/api/courier/pre-departures/:id/orders/:orderId", auth, courierOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.removeOrder({ courierId: req.session.user.id, id: routeId(req.params.id), orderId: routeId(req.params.orderId), compositionVersion: req.body?.composition_version });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/pre-departures/:id/route", auth, courierOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.computeRoute(routeId(req.params.id), { courierId: req.session.user.id, force: req.body?.retry === true });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/pre-departures/:id/ack", auth, courierOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.acknowledge({ courierId: req.session.user.id, id: routeId(req.params.id), version: req.body?.version });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/pre-departures/:id/cancel", auth, courierOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.cancel({ actorUserId: req.session.user.id, courierId: req.session.user.id, id: routeId(req.params.id), reason: req.body?.reason || "" });
  res.json({ pre_departure: preDeparture, server_now: new Date().toISOString() });
}));

app.post("/api/courier/routes/:dispatchId/ack", auth, courierOnly, serviceRoute(async (req, res) => {
  const route = await preDepartureService.acknowledgeRoute({ courierId: req.session.user.id, dispatchId: routeId(req.params.dispatchId), routeVersion: req.body?.route_version });
  res.json({ route, server_now: new Date().toISOString() });
}));

app.get("/api/admin/pre-departure/overview", auth, adminOnly, serviceRoute(async (req, res) => {
  const [overview,incidents,incidentPilot]=await Promise.all([
    preDepartureService.adminOverview(),deliveryIncidentService.list({limit:100}),readIncidentPilotSettings(pool)
  ]);
  res.json({ ...overview,delivery_incidents:incidents,incident_pilot:incidentPilot,server_now:new Date().toISOString() });
}));

app.put("/api/admin/pre-departure/settings", auth, adminOnly, serviceRoute(async (req, res) => {
  const settings = await preDepartureService.saveSettings({
    actorUserId: req.session.user.id,
    flags: req.body?.flags || {},
    scope: req.body?.scope,
    params: req.body?.params,
    ttlMinutes: req.body?.ttl_minutes,
    reason: req.body?.reason
  });
  res.json({ settings, server_now: new Date().toISOString() });
}));

app.put("/api/admin/pre-departure/couriers/:id/exemption", auth, adminOnly, serviceRoute(async (req, res) => {
  const exemption = await preDepartureService.saveCourierExemption({
    actorUserId: req.session.user.id,
    courierId: routeId(req.params.id),
    exempt: req.body?.exempt,
    reason: req.body?.reason
  });
  res.json({ exemption, server_now: new Date().toISOString() });
}));

// Ponto de partida das rotas: o admin confirma no mapa o local da loja (R. Tapajós, 846).
app.put("/api/admin/pre-departure/store-origin", auth, adminOnly, serviceRoute(async (req, res) => {
  const origin = await preDepartureService.confirmStoreOrigin({ adminId: req.session.user.id, latitude: req.body?.latitude, longitude: req.body?.longitude, reason: req.body?.reason });
  res.json({ store_origin: origin });
}));

app.post("/api/admin/pre-departures/:id/cancel", auth, adminOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.cancel({ actorUserId: req.session.user.id, id: routeId(req.params.id), reason: req.body?.reason, byAdmin: true });
  res.json({ pre_departure: preDeparture });
}));

app.post("/api/admin/pre-departures/:id/route", auth, adminOnly, serviceRoute(async (req, res) => {
  res.json({ pre_departure: await preDepartureService.computeRoute(routeId(req.params.id), { force: true }) });
}));

app.post("/api/admin/pre-departures/:id/sequence", auth, adminOnly, serviceRoute(async (req, res) => {
  const preDeparture = await preDepartureService.adminSequence({ adminId: req.session.user.id, id: routeId(req.params.id), sequence: req.body?.sequence, reason: req.body?.reason });
  res.json({ pre_departure: preDeparture });
}));

app.get("/api/admin/pre-departures/:id/events", auth, adminOnly, serviceRoute(async (req, res) => {
  res.json({ events: await preDepartureService.events({ preDepartureId: routeId(req.params.id) }) });
}));

app.get("/api/admin/dispatches/:id/route", auth, adminOnly, serviceRoute(async (req, res) => {
  const route = await preDepartureService.dispatchRouteView(routeId(req.params.id));
  if (!route) return res.status(404).json({ error: "Esta saída não tem sequência registrada.", code: "ROUTE_NOT_FOUND" });
  res.json({ route, events: await preDepartureService.events({ dispatchId: routeId(req.params.id) }) });
}));

app.put("/api/admin/dispatches/:id/route/sequence", auth, adminOnly, serviceRoute(async (req, res) => {
  res.json({ route: await preDepartureService.adminResequenceRoute({ adminId: req.session.user.id, dispatchId: routeId(req.params.id), sequence: req.body?.sequence, reason: req.body?.reason, expectedRouteVersion: req.body?.expected_route_version }) });
}));

app.post("/api/admin/dispatches/:id/route/recalculate", auth, adminOnly, serviceRoute(async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) return res.status(400).json({ error: "Informe o motivo (mínimo de 5 caracteres).", code: "REASON_REQUIRED" });
  res.json({ route: await preDepartureService.recalculatePending(routeId(req.params.id), { actorUserId: req.session.user.id, cause: "ADMIN_RECALCULATE", reason }) });
}));

const ADDRESS_PLATFORMS = new Set(["ifood", "anotaai"]);
app.get("/api/admin/orders/address-lookup", auth, adminOnly, serviceRoute(async (req, res) => {
  const number = plainLocalOrderNumber(req.query?.number);
  if (!number) return res.status(400).json({ error: "Informe o número do pedido.", code: "ORDER_REQUIRED" });
  const rows = (await pool.query(`
    SELECT 'ifood' AS platform,order_id AS external_order_id,display_id,status,order_created_at AS created_at FROM ifood_orders
      WHERE LOWER(COALESCE(display_id,''))=$1 AND order_created_at >= NOW()-INTERVAL '36 hours'
    UNION ALL
    SELECT 'anotaai',order_id,display_id,status,remote_created_at FROM anotaai_orders
      WHERE LOWER(REGEXP_REPLACE(COALESCE(display_id,''),'^#',''))=$1 AND COALESCE(remote_created_at,created_at) >= NOW()-INTERVAL '36 hours'
    ORDER BY created_at DESC LIMIT 10
  `, [number])).rows;
  res.json({ orders: rows });
}));
app.get("/api/admin/orders/:platform/:externalId/address", auth, adminOnly, serviceRoute(async (req, res) => {
  if (!ADDRESS_PLATFORMS.has(req.params.platform)) return res.status(400).json({ error: "Plataforma inválida." });
  res.json({ address: await preDepartureService.addressInfo(req.params.platform, req.params.externalId) });
}));

app.post("/api/admin/orders/address/geocode", auth, adminOnly, serviceRoute(async (req, res) => {
  await requirePreDepartureFlag("address_correction");
  res.json({ location: await preDepartureService.geocodePreview(req.body?.fields || {}) });
}));

app.put("/api/admin/orders/:platform/:externalId/address", auth, adminOnly, serviceRoute(async (req, res) => {
  await requirePreDepartureFlag("address_correction");
  if (!ADDRESS_PLATFORMS.has(req.params.platform)) return res.status(400).json({ error: "Plataforma inválida." });
  const result = await preDepartureService.correctAddress({
    adminId: req.session.user.id,
    platform: req.params.platform,
    externalOrderId: req.params.externalId,
    fields: req.body?.fields || {},
    latitude: req.body?.latitude,
    longitude: req.body?.longitude,
    locationSource: req.body?.location_source || "GOOGLE",
    reason: req.body?.reason,
    expectedVersion: req.body?.expected_version,
    recalculate: req.body?.recalculate !== false
  });
  res.json({ address: result, message: `Endereço atualizado (versão ${result.version}). O endereço original da plataforma continua no histórico; a plataforma não é alterada.` });
}));

app.post("/api/admin/orders/:platform/:externalId/occurrence", auth, adminOnly, serviceRoute(async (req, res) => {
  if (!ADDRESS_PLATFORMS.has(req.params.platform)) return res.status(400).json({ error: "Plataforma inválida." });
  res.json(await preDepartureService.registerOccurrence({ adminId: req.session.user.id, platform: req.params.platform, externalOrderId: req.params.externalId, note: req.body?.note }));
}));

// Endereço corrigido pelo admin vale para a navegação do motoboy; o original fica no histórico.
async function applyOperationalAddresses(deliveries, platform) {
  const items = [...(deliveries.current || []), ...(deliveries.pending || []), ...(deliveries.completed || [])];
  const ids = [...new Set(items.map(x => x.order_id).filter(Boolean))];
  if (!ids.length) return deliveries;
  const rows = (await pool.query(`
    SELECT DISTINCT ON (external_order_id) *
    FROM order_address_overrides
    WHERE platform=$1 AND external_order_id = ANY($2::text[])
    ORDER BY external_order_id,version DESC
  `, [platform, ids])).rows;
  const overrides = new Map(rows.map(r => [r.external_order_id, r]));
  for (const item of items) {
    const ov = overrides.get(item.order_id);
    if (!ov) continue;
    item.address_parts = { ...(item.address_parts || {}), street: ov.street, number: ov.number, complement: ov.complement || "", neighborhood: ov.neighborhood, city: ov.city, state: ov.state || "", postal_code: ov.postal_code || "" };
    item.navigation = { latitude: ov.latitude, longitude: ov.longitude, address: ov.formatted_address, address_complete: true, source: "address", prefer_coordinates: true };
    item.delivery_details = { ...(item.delivery_details || {}), complement: ov.complement || null, reference: ov.reference || null };
    item.address_override = { version: ov.version, changed_at: ov.created_at, reason: ov.reason };
  }
  return deliveries;
}

app.get("/api/admin/dashboard", auth, adminOnly, asyncRoute(async (req, res) => {
  const dashboardDate = await getSPDate();
  const dashboardShift = resolveAttendanceViewShift(dashboardDate, null).shift_code;
  const metrics = (await pool.query(`
    SELECT
      (
        SELECT COUNT(*)
        FROM courier_attendance a
        JOIN users u ON u.id=a.courier_id
        WHERE a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
          AND a.shift_code=$1
          AND a.checked_out_at IS NULL
          AND u.role='courier' AND u.active=true AND u.approval_status='APPROVED'
      )::int AS active_couriers,
      (SELECT COUNT(*) FROM users WHERE role='courier' AND approval_status='PENDING')::int AS pending_couriers,
      (
        SELECT COUNT(DISTINCT d.courier_id)
        FROM dispatches d
        JOIN courier_attendance a
          ON a.courier_id=d.courier_id
         AND a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
         AND a.shift_code=$1
        WHERE d.status='ON_ROAD'
          AND a.checked_out_at IS NULL
      )::int AS on_road,
      (
        SELECT COUNT(*)
        FROM ifood_orders o
        WHERE (COALESCE(o.order_created_at,o.updated_at) AT TIME ZONE 'America/Sao_Paulo')::date =
              (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS today_orders,
      (
        SELECT COUNT(*)
        FROM ifood_orders o
        LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
        WHERE (COALESCE(o.order_created_at,o.updated_at) AT TIME ZONE 'America/Sao_Paulo')::date =
              (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
          AND UPPER(COALESCE(o.order_type,''))='DELIVERY'
          AND UPPER(COALESCE(o.delivered_by,''))='MERCHANT'
          AND UPPER(COALESCE(o.status,o.last_event_code,'')) IN (
            'CONFIRMED','READY_TO_PICKUP','PREPARATION_STARTED','SEPARATION_STARTED','SEPARATION_ENDED'
          )
          AND l.ifood_order_id IS NULL
      )::int AS waiting_dispatch,
      (
        SELECT COUNT(o.id) FROM dispatch_orders o JOIN dispatches d ON d.id=o.dispatch_id
        WHERE d.status='ON_ROAD'
      )::int AS active_orders,
      (
        SELECT COUNT(*)
        FROM ifood_orders o
        WHERE (COALESCE(o.order_created_at,o.updated_at) AT TIME ZONE 'America/Sao_Paulo')::date =
              (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
          AND UPPER(COALESCE(o.status,o.last_event_code,'')) IN ('CONCLUDED','DELIVERED')
      )::int AS delivered_today
  `, [dashboardShift])).rows[0];

  const activeRaw = (await pool.query(`
    SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.status,
           d.operational_stage,d.returning_at,d.returned_at,
           d.route_sla_minutes,d.return_sla_minutes,
           u.id AS courier_id,u.name AS courier_name,u.username,${orderArraySql("d")}
    FROM dispatches d JOIN users u ON u.id=d.courier_id
    WHERE d.status='ON_ROAD'
    ORDER BY d.departed_at ASC
  `)).rows;
  const operationalSla = await getOperationalSlaSettings();
  const progressMap = await getDispatchProgressMap(activeRaw.map(r => r.id));
  const active = decorateOperationalDispatches(activeRaw, progressMap, operationalSla);

  const recent = (await pool.query(`
    SELECT d.id,d.dispatch_code,d.order_number,d.departed_at,d.released_at,d.status,
           u.name AS courier_name,${orderArraySql("d")}
    FROM dispatches d JOIN users u ON u.id=d.courier_id
    ORDER BY d.id DESC LIMIT 150
  `)).rows;

  const couriers = (await pool.query(`
    SELECT
      u.id,u.name,u.username,u.nickname,u.pix_key,u.pix_type,u.pix_holder_name,
      u.pix_status,u.pix_verified_at,u.pix_updated_at,u.active,u.approval_status,
      u.must_change_password,
      (
        SELECT COUNT(o.id)
        FROM dispatches d
        JOIN dispatch_orders o ON o.dispatch_id=d.id
        WHERE d.courier_id=u.id
          AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date =
              (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )::int AS today_count,
      EXISTS(
        SELECT 1 FROM dispatches d2
        WHERE d2.courier_id=u.id AND d2.status='ON_ROAD'
      ) AS on_road,
      p.last_seen_at,
      (p.last_seen_at >= NOW()-INTERVAL '150 seconds') AS is_online,
      (SELECT MAX(d3.departed_at) FROM dispatches d3 WHERE d3.courier_id=u.id) AS last_departure,
      a.id AS attendance_id,
      a.checked_in_at,
      a.checkin_method,
      a.admin_reason AS attendance_admin_reason,
      a.checked_out_at,
      a.checkout_reason,
      (a.id IS NOT NULL) AS attended_today,
      (a.id IS NOT NULL AND a.checked_out_at IS NULL) AS present_today,
      CASE
        WHEN u.active=false THEN 'INATIVO'
        WHEN a.id IS NULL THEN 'AUSENTE'
        WHEN a.checked_out_at IS NOT NULL THEN 'ENCERRADO'
        WHEN EXISTS(
          SELECT 1 FROM dispatches d4
          WHERE d4.courier_id=u.id
            AND d4.status='ON_ROAD'
            AND d4.operational_stage='RETURNING'
        ) THEN 'RETORNANDO'
        WHEN EXISTS(
          SELECT 1 FROM dispatches d4
          WHERE d4.courier_id=u.id AND d4.status='ON_ROAD'
        ) THEN 'NA_RUA'
        ELSE 'DISPONIVEL'
      END AS operational_status
    FROM users u
    LEFT JOIN user_presence p ON p.user_id=u.id
    LEFT JOIN courier_attendance a
      ON a.courier_id=u.id
     AND a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
     AND a.shift_code=$1
    WHERE u.role='courier'
      AND u.approval_status<>'DELETED'
    ORDER BY
      CASE u.approval_status WHEN 'PENDING' THEN 0 WHEN 'REJECTED' THEN 2 ELSE 1 END,
      CASE
        WHEN u.active=false THEN 7
        WHEN a.id IS NULL THEN 6
        WHEN a.checked_out_at IS NOT NULL THEN 5
        WHEN EXISTS(
          SELECT 1 FROM dispatches d4
          WHERE d4.courier_id=u.id
            AND d4.status='ON_ROAD'
            AND d4.operational_stage='RETURNING'
        ) THEN 1
        WHEN EXISTS(
          SELECT 1 FROM dispatches d4
          WHERE d4.courier_id=u.id AND d4.status='ON_ROAD'
        ) THEN 2
        ELSE 3
      END,
      u.name
  `, [dashboardShift])).rows;

  const timeMetrics = (await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE status='RELEASED')::int AS completed,
      ROUND(AVG(EXTRACT(EPOCH FROM (returning_at-departed_at))/60.0) FILTER (WHERE returning_at IS NOT NULL),1) AS avg_route_minutes,
      ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(returned_at,released_at)-returning_at))/60.0) FILTER (WHERE returning_at IS NOT NULL AND COALESCE(returned_at,released_at) IS NOT NULL),1) AS avg_return_minutes,
      ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(returned_at,released_at)-departed_at))/60.0) FILTER (WHERE COALESCE(returned_at,released_at) IS NOT NULL),1) AS avg_total_minutes,
      COUNT(*) FILTER (
        WHERE returning_at IS NOT NULL AND COALESCE(returned_at,released_at) IS NOT NULL
          AND EXTRACT(EPOCH FROM (returning_at-departed_at))/60.0 <= COALESCE(route_sla_minutes,99999)
          AND EXTRACT(EPOCH FROM (COALESCE(returned_at,released_at)-returning_at))/60.0 <= COALESCE(return_sla_minutes,99999)
      )::int AS within_sla,
      COUNT(*) FILTER (WHERE returning_at IS NOT NULL AND COALESCE(returned_at,released_at) IS NOT NULL)::int AS sla_measured
    FROM dispatches
    WHERE (departed_at AT TIME ZONE 'America/Sao_Paulo')::date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
  `)).rows[0];

  const exceptions = active
    .filter(x => x.sla_state !== 'NORMAL')
    .sort((a,b) => ({CRITICAL:0,DELAYED:1,ATTENTION:2}[a.sla_state] ?? 9) - ({CRITICAL:0,DELAYED:1,ATTENTION:2}[b.sla_state] ?? 9));

  res.json({
    metrics: {
      activeCouriers: metrics.active_couriers,
      pendingCouriers: metrics.pending_couriers,
      onRoad: metrics.on_road,
      enRoute: active.filter(x => x.operational_stage==='EN_ROUTE').length,
      returning: active.filter(x => x.operational_stage==='RETURNING').length,
      available: Math.max(0, metrics.active_couriers - metrics.on_road),
      todayOrders: metrics.today_orders,
      waitingDispatch: metrics.waiting_dispatch,
      activeOrders: metrics.active_orders,
      deliveredToday: metrics.delivered_today,
      exceptions: exceptions.length
    },
    active,
    exceptions,
    timeMetrics: {
      completed: Number(timeMetrics.completed || 0),
      avgRouteMinutes: Number(timeMetrics.avg_route_minutes || 0),
      avgReturnMinutes: Number(timeMetrics.avg_return_minutes || 0),
      avgTotalMinutes: Number(timeMetrics.avg_total_minutes || 0),
      withinSlaPercent: Number(timeMetrics.sla_measured || 0) > 0
        ? Math.round((Number(timeMetrics.within_sla || 0) / Number(timeMetrics.sla_measured)) * 100)
        : null,
      measured: Number(timeMetrics.sla_measured || 0)
    },
    recent,
    couriers,
    alerts: await getAlertSettings(),
    operationalSla,
    server_now: new Date().toISOString()
  });
}));

app.post("/api/admin/couriers", auth, adminOnly, asyncRoute(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const nickname = String(req.body.nickname || "").trim().slice(0, 80) || null;
  const pix = normalizePixInput(req.body);
  const pixStatus = pix.empty ? "NONE" : "VERIFIED";
  const verifiedAt = pix.empty ? null : new Date();

  if (name.length < 3 || username.length < 3 || password.length < 8) {
    return res.status(400).json({ error: "Preencha nome, usuário e senha de pelo menos 8 caracteres." });
  }
  const nameError = personNameError(name, "Informe o nome completo do motoboy.");
  if (nameError) return res.status(400).json({ error: nameError });

  try {
    const q = await pool.query(`
      INSERT INTO users(
        name,username,password_hash,role,approval_status,active,must_change_password,
        nickname,pix_key,pix_type,pix_holder_name,pix_status,pix_verified_at,pix_verified_by,pix_updated_at
      )
      VALUES($1,$2,$3,'courier','APPROVED',true,false,$4,$5,$6,$7,$8,$9,$10,NOW())
      RETURNING id,name,username,nickname,pix_key,pix_type,pix_holder_name,pix_status,
                pix_verified_at,active,approval_status,must_change_password
    `, [
      name, username, await bcrypt.hash(password, 12), nickname,
      pix.pix_key, pix.pix_type, pix.pix_holder_name, pixStatus,
      verifiedAt, pix.empty ? null : req.session.user.id
    ]);

    if (!pix.empty) {
      await savePixHistory({
        courierId: q.rows[0].id,
        pixKey: pix.pix_key,
        pixType: pix.pix_type,
        holderName: pix.pix_holder_name,
        status: "VERIFIED",
        source: "ADMIN_CREATED",
        changedBy: req.session.user.id,
        verifiedAt,
        verifiedBy: req.session.user.id
      });
    }

    await audit(req.session.user.id, "COURIER_CREATED_APPROVED", "user", q.rows[0].id, {
      username,
      pix_status: pixStatus
    });
    emitRealtime("courier:changed");
    emitRealtime("payment:changed", { courier_id: q.rows[0].id });
    res.status(201).json({ user: q.rows[0] });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Esse usuário já existe." });
    throw e;
  }
}));

app.delete("/api/admin/couriers/:id", auth, adminOnly, loginLimiter, asyncRoute(async (req, res) => {
  const courierId = Number(req.params.id);
  const adminPassword = String(req.body?.admin_password || "");

  if (!Number.isInteger(courierId) || courierId < 1) {
    return res.status(400).json({ error: "Motoboy inválido." });
  }
  if (!adminPassword) {
    return res.status(400).json({
      error: "Digite a senha do seu perfil para confirmar a exclusão.",
      code: "ADMIN_PASSWORD_REQUIRED"
    });
  }

  const admin = await currentUser(req.session.user.id);
  const passwordOk = !!admin
    && admin.role === "admin"
    && admin.active
    && await bcrypt.compare(adminPassword, admin.password_hash);

  if (!passwordOk) {
    await auditBestEffort(
      req.session.user.id,
      "COURIER_DELETE_PASSWORD_FAILED",
      "user",
      courierId,
      requestMeta(req)
    );
    return res.status(403).json({
      error: "Senha do administrador incorreta.",
      code: "ADMIN_PASSWORD_INVALID"
    });
  }

  const replacementPasswordHash = await bcrypt.hash(crypto.randomUUID(), 12);
  const replacementUsername = `deleted_${courierId}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const client = await pool.connect();
  let courier;

  try {
    await client.query("BEGIN");

    courier = (await client.query(`
      SELECT id,name,username,approval_status
      FROM users
      WHERE id=$1 AND role='courier' AND approval_status<>'DELETED'
      FOR UPDATE
    `, [courierId])).rows[0];

    if (!courier) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Motoboy não encontrado ou já excluído." });
    }

    const activeDispatch = (await client.query(`
      SELECT id,dispatch_code,operational_stage
      FROM dispatches
      WHERE courier_id=$1 AND status='ON_ROAD'
      ORDER BY departed_at DESC,id DESC
      LIMIT 1
      FOR UPDATE
    `, [courierId])).rows[0];

    if (activeDispatch) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: `${courier.name} ainda está ${activeDispatch.operational_stage === "RETURNING" ? "retornando para a loja" : "em rota"}. Finalize a saída antes de excluir o perfil.`,
        code: "COURIER_DELETE_ACTIVE_DISPATCH",
        dispatch_id: activeDispatch.id
      });
    }

    await client.query(`
      UPDATE courier_attendance
      SET checked_out_at=COALESCE(checked_out_at,NOW()),
          checked_out_by=COALESCE(checked_out_by,$1),
          checkout_reason=COALESCE(checkout_reason,'Perfil excluído pelo administrador')
      WHERE courier_id=$2
        AND attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
        AND checked_out_at IS NULL
    `, [req.session.user.id, courierId]);

    await client.query(`
      UPDATE users
      SET active=false,
          approval_status='DELETED',
          username=$1,
          password_hash=$2,
          must_change_password=false,
          nickname=NULL,
          pix_key=NULL,
          pix_type=NULL,
          pix_holder_name=NULL,
          pix_status='NONE',
          pix_verified_at=NULL,
          pix_verified_by=NULL,
          pix_updated_at=NOW()
      WHERE id=$3 AND role='courier'
    `, [replacementUsername, replacementPasswordHash, courierId]);

    await client.query("DELETE FROM user_presence WHERE user_id=$1", [courierId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  await auditBestEffort(req.session.user.id, "COURIER_DELETED", "user", courierId, {
    courier_name: courier.name,
    former_username: courier.username,
    history_preserved: true,
    active_profile_data_removed: true,
    ...requestMeta(req)
  });

  await revokeUserAccess(courierId);

  emitRealtime("courier:changed");
  emitRealtime("attendance:changed", { courier_id: courierId, deleted: true });
  emitRealtime("payment:changed", { courier_id: courierId });
  emitRealtime("pix:changed", { courier_id: courierId, deleted: true });

  res.json({
    ok: true,
    message: `${courier.name} foi excluído. O histórico de entregas e auditoria foi preservado.`
  });
}));

app.patch("/api/admin/couriers/:id", auth, adminOnly, asyncRoute(async (req, res) => {
  const active = !!req.body.active;
  const q = await pool.query(`
    UPDATE users SET active=$1
    WHERE id=$2 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,active,approval_status,must_change_password
  `, [active, req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Motoboy não encontrado." });

  await audit(req.session.user.id, active ? "COURIER_ACTIVATED" : "COURIER_DEACTIVATED", "user", q.rows[0].id, {});
  if (!active) await revokeUserAccess(q.rows[0].id);
  emitRealtime("courier:changed");
  res.json({ user: q.rows[0] });
}));

app.post("/api/admin/couriers/:id/approve", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    UPDATE users SET approval_status='APPROVED',active=true
    WHERE id=$1 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,active,approval_status,must_change_password
  `, [req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Motoboy não encontrado." });

  await audit(req.session.user.id, "COURIER_APPROVED", "user", q.rows[0].id, {});
  emitRealtime("courier:changed");
  res.json({ user: q.rows[0] });
}));

app.post("/api/admin/couriers/:id/reject", auth, adminOnly, asyncRoute(async (req, res) => {
  const q = await pool.query(`
    UPDATE users SET approval_status='REJECTED',active=false
    WHERE id=$1 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,active,approval_status,must_change_password
  `, [req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Motoboy não encontrado." });

  await audit(req.session.user.id, "COURIER_REJECTED", "user", q.rows[0].id, {});
  await revokeUserAccess(q.rows[0].id);
  emitRealtime("courier:changed");
  res.json({ user: q.rows[0] });
}));


app.patch("/api/admin/couriers/:id/profile", auth, adminOnly, asyncRoute(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const nickname = String(req.body.nickname || "").trim().slice(0, 80) || null;
  const pix = normalizePixInput(req.body);

  const nameError = personNameError(name, "Informe o nome completo do motoboy.");
  if (nameError) return res.status(400).json({ error: nameError });

  const existing = (await pool.query(`
    SELECT id,pix_key,pix_type,pix_holder_name,pix_status
    FROM users
    WHERE id=$1 AND role='courier' AND approval_status<>'DELETED'
  `, [req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: "Motoboy não encontrado." });

  const pixChanged =
    String(existing.pix_key || "") !== String(pix.pix_key || "") ||
    String(existing.pix_type || "") !== String(pix.pix_type || "") ||
    String(existing.pix_holder_name || "") !== String(pix.pix_holder_name || "");

  const newPixStatus = pix.empty
    ? "NONE"
    : pixChanged ? "VERIFIED" : normalizedPixStatus(existing.pix_status, !!existing.pix_key);

  const q = await pool.query(`
    UPDATE users
    SET name=$1,
        nickname=$2,
        pix_key=$3,
        pix_type=$4,
        pix_holder_name=$5,
        pix_status=$6,
        pix_verified_at=CASE WHEN $7::boolean THEN $8 ELSE pix_verified_at END,
        pix_verified_by=CASE WHEN $7::boolean THEN $9 ELSE pix_verified_by END,
        pix_updated_at=CASE WHEN $7::boolean THEN NOW() ELSE pix_updated_at END
    WHERE id=$10 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,nickname,pix_key,pix_type,pix_holder_name,pix_status,
              pix_verified_at,pix_updated_at,active,approval_status
  `, [
    name,nickname,pix.pix_key,pix.pix_type,pix.pix_holder_name,newPixStatus,
    pixChanged, pix.empty ? null : new Date(), pix.empty ? null : req.session.user.id,
    req.params.id
  ]);

  if (pixChanged) {
    await savePixHistory({
      courierId: q.rows[0].id,
      pixKey: pix.pix_key,
      pixType: pix.pix_type,
      holderName: pix.pix_holder_name,
      status: newPixStatus,
      source: "ADMIN_EDIT",
      changedBy: req.session.user.id,
      verifiedAt: pix.empty ? null : new Date(),
      verifiedBy: pix.empty ? null : req.session.user.id
    });
  }

  await audit(req.session.user.id, "COURIER_PROFILE_UPDATED", "user", q.rows[0].id, {
    has_pix: !!pix.pix_key,
    pix_type: pix.pix_type,
    pix_status: newPixStatus,
    pix_changed: pixChanged
  });

  emitRealtime("courier:changed");
  emitRealtime("payment:changed", { courier_id: q.rows[0].id });
  emitRealtime("pix:changed", { courier_id: q.rows[0].id });
  res.json({ user: q.rows[0] });
}));

app.post("/api/admin/couriers/:id/pix/verify", auth, adminOnly, asyncRoute(async (req, res) => {
  const courier = (await pool.query(`
    SELECT id,name,username,pix_key,pix_type,pix_holder_name,pix_status
    FROM users
    WHERE id=$1 AND role='courier' AND approval_status<>'DELETED'
  `, [req.params.id])).rows[0];

  if (!courier) return res.status(404).json({ error: "Motoboy não encontrado." });
  if (!courier.pix_key || !courier.pix_type || !courier.pix_holder_name) {
    return res.status(400).json({ error: "O motoboy ainda não cadastrou todos os dados do PIX." });
  }

  const verifiedAt = new Date();
  const q = await pool.query(`
    UPDATE users
    SET pix_status='VERIFIED',
        pix_verified_at=$1,
        pix_verified_by=$2,
        pix_updated_at=COALESCE(pix_updated_at,NOW())
    WHERE id=$3 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,pix_key,pix_type,pix_holder_name,pix_status,pix_verified_at,pix_updated_at
  `, [verifiedAt, req.session.user.id, courier.id]);

  await savePixHistory({
    courierId: courier.id,
    pixKey: courier.pix_key,
    pixType: courier.pix_type,
    holderName: courier.pix_holder_name,
    status: "VERIFIED",
    source: "ADMIN_VERIFIED",
    changedBy: req.session.user.id,
    verifiedAt,
    verifiedBy: req.session.user.id
  });

  await audit(req.session.user.id, "COURIER_PIX_VERIFIED", "user", courier.id, {
    pix_type: courier.pix_type
  });

  emitRealtime("courier:changed");
  emitRealtime("payment:changed", { courier_id: courier.id });
  emitRealtime("pix:changed", { courier_id: courier.id });

  res.json({
    user: q.rows[0],
    message: "PIX confirmado. A chave já pode ser usada nos pagamentos."
  });
}));

app.post("/api/admin/couriers/:id/reset-password", auth, adminOnly, asyncRoute(async (req, res) => {
  const newPassword = String(req.body.new_password || "");
  if (newPassword.length < 8) {
    return res.status(400).json({ error: "A senha temporária deve ter pelo menos 8 caracteres." });
  }

  const q = await pool.query(`
    UPDATE users
    SET password_hash=$1,must_change_password=true
    WHERE id=$2 AND role='courier' AND approval_status<>'DELETED'
    RETURNING id,name,username,must_change_password
  `, [await bcrypt.hash(newPassword, 12), req.params.id]);

  if (!q.rowCount) return res.status(404).json({ error: "Motoboy não encontrado." });

  await audit(req.session.user.id, "PASSWORD_RESET_BY_ADMIN", "user", q.rows[0].id, {
    target_username: q.rows[0].username,
    ...requestMeta(req)
  });

  await revokeUserAccess(q.rows[0].id);
  notifyCourier(q.rows[0].id, courierPushMessages.passwordReset());

  res.json({
    user: q.rows[0],
    message: "Senha redefinida. O motoboy deverá alterá-la no próximo acesso."
  });
}));

app.post("/api/admin/dispatches/:id/start-return", auth, adminOnly, asyncRoute(async (req,res) => {
  res.status(410).json({ code:"MANUAL_RETURN_REMOVED", error:"O retorno manual foi removido. Todas as entregas precisam ser confirmadas ou liberadas pelo administrador." });
}));

app.post("/api/admin/dispatches/:id/release", auth, adminOnly, asyncRoute(async (req, res) => {
  const reason = String(req.body?.reason || "").trim().slice(0,200);
  if (reason.length < 4) {
    return res.status(400).json({
      error: "Informe o motivo da liberação administrativa (mínimo 4 caracteres).",
      code: "ADMIN_RELEASE_REASON_REQUIRED"
    });
  }

  const dispatch = await completeDispatchReturn({
    dispatchId: req.params.id,
    actorUserId: req.session.user.id,
    source: "ADMIN_PENDING_DELIVERIES_OVERRIDE",
    reason
  });
  if (!dispatch) return res.status(404).json({ error: "Saída ativa não encontrada." });
  res.json({ dispatch, server_now: new Date().toISOString() });
}));

app.get("/api/admin/security", auth, adminOnly, asyncRoute(async (req, res) => {
  const adminUser = await currentUser(req.session.user.id);
  const defaultAdminPassword = adminUser?.role === "admin"
    ? await bcrypt.compare("admin123", adminUser.password_hash)
    : false;

  res.json({
    registrationEnabled: (await getSetting("public_registration_enabled", "true")) === "true",
    adminPasswordLooksDefault: defaultAdminPassword,
    version: VERSION
  });
}));

app.put("/api/admin/security/registration", auth, adminOnly, asyncRoute(async (req, res) => {
  const enabled = !!req.body.enabled;
  await setSetting("public_registration_enabled", enabled ? "true" : "false");
  await audit(req.session.user.id, "PUBLIC_REGISTRATION_SETTING_CHANGED", "settings", null, { enabled });
  emitRealtime("security:changed");
  res.json({ registrationEnabled: enabled });
}));

app.get("/api/admin/system-health", auth, adminOnly, asyncRoute(async (req, res) => {
  const started = Date.now();
  const dbResult = await pool.query("SELECT NOW() AS db_now");
  const dbLatencyMs = Date.now() - started;

  let sessionCount = null;
  try {
    const s = await pool.query("SELECT COUNT(*)::int AS c FROM user_sessions");
    sessionCount = s.rows[0].c;
  } catch {}

  res.json({
    version: VERSION,
    server: "online",
    database: "connected",
    dbLatencyMs,
    databaseTime: dbResult.rows[0].db_now,
    serverTime: new Date().toISOString(),
    activeSessions: sessionCount,
    nodeEnv: process.env.NODE_ENV || "development"
  });
}));

app.get("/api/admin/backup/dispatches.csv", auth, adminOnly, asyncRoute(async (req, res) => {
  const rows = (await pool.query(`
    SELECT
      to_char(d.departed_at AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY') AS date_br,
      to_char(d.departed_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI:SS') AS time_br,
      u.name AS courier_name,
      u.username,
      o.order_number,
      d.dispatch_code,
      CASE
        WHEN d.status='RELEASED' THEN 'CONCLUÍDO'
        WHEN d.operational_stage='RETURNING' THEN 'RETORNANDO'
        ELSE 'EM ROTA'
      END AS status,
      CASE WHEN d.returning_at IS NULL THEN '' ELSE
        to_char(d.returning_at AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI:SS')
      END AS returning_br,
      CASE WHEN COALESCE(d.returned_at,d.released_at) IS NULL THEN '' ELSE
        to_char(COALESCE(d.returned_at,d.released_at) AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI:SS')
      END AS returned_br,
      COALESCE(d.route_sla_minutes,0)::int AS route_sla_minutes,
      COALESCE(d.return_sla_minutes,0)::int AS return_sla_minutes
    FROM dispatches d
    JOIN users u ON u.id=d.courier_id
    JOIN dispatch_orders o ON o.dispatch_id=d.id
    ORDER BY d.departed_at,o.id
  `)).rows;

  const header = [
    "Data","Horário da saída","Motoboy","Usuário","Pedido",
    "Código da saída","Status","Retorno iniciado","Chegada na loja","SLA rota (min)","SLA retorno (min)"
  ];
  const lines = [header.map(csvCell).join(";")];

  for (const r of rows) {
    lines.push([
      r.date_br,r.time_br,r.courier_name,r.username,r.order_number,
      r.dispatch_code,r.status,r.returning_br,r.returned_br,r.route_sla_minutes,r.return_sla_minutes
    ].map(csvCell).join(";"));
  }

  const stamp = new Date().toISOString().slice(0,10);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="despachefull-backup-${stamp}.csv"`);
  res.send("\uFEFF" + lines.join("\r\n"));

  await audit(req.session.user.id, "FULL_HISTORY_EXPORTED", "backup", null, {
    rows: rows.length,
    ...requestMeta(req)
  });
}));

app.get("/api/admin/settings/operational-sla", auth, adminOnly, asyncRoute(async (req, res) => {
  res.json({ sla: await getOperationalSlaSettings() });
}));

app.put("/api/admin/settings/operational-sla", auth, adminOnly, asyncRoute(async (req, res) => {
  const route = req.body?.route || {};
  const values = [1,2,3,4,5].map(n => Number(route[n] ?? route[String(n)]));
  const returnMinutes = Number(req.body?.returnMinutes);
  const criticalOverMinutes = Number(req.body?.criticalOverMinutes);

  if (!values.every(Number.isInteger) || values.some(v => v < 5 || v > 180)) {
    return res.status(400).json({ error: "As metas de rota devem ser minutos inteiros entre 5 e 180." });
  }
  if (!Number.isInteger(returnMinutes) || returnMinutes < 3 || returnMinutes > 120) {
    return res.status(400).json({ error: "A meta de retorno deve ficar entre 3 e 120 minutos." });
  }
  if (!Number.isInteger(criticalOverMinutes) || criticalOverMinutes < 1 || criticalOverMinutes > 120) {
    return res.status(400).json({ error: "O limite crítico adicional deve ficar entre 1 e 120 minutos." });
  }

  for (let i=0;i<5;i++) await setSetting(`route_sla_${i+1}_minutes`, values[i]);
  await setSetting('return_sla_minutes', returnMinutes);
  await setSetting('sla_critical_over_minutes', criticalOverMinutes);

  await audit(req.session.user.id, "OPERATIONAL_SLA_UPDATED", "settings", null, {
    route: Object.fromEntries(values.map((v,i)=>[i+1,v])), returnMinutes, criticalOverMinutes
  });
  emitRealtime("settings:changed");
  res.json({ sla: await getOperationalSlaSettings() });
}));

app.get("/api/admin/settings/alerts", auth, adminOnly, asyncRoute(async (req, res) => {
  res.json({ alerts: await getAlertSettings() });
}));

app.put("/api/admin/settings/alerts", auth, adminOnly, asyncRoute(async (req, res) => {
  const attention = Number(req.body.attention);
  const delayed = Number(req.body.delayed);
  const critical = Number(req.body.critical);

  if (![attention, delayed, critical].every(Number.isInteger) ||
      attention < 1 || critical > 720 || !(attention < delayed && delayed < critical)) {
    return res.status(400).json({ error: "Use minutos inteiros e mantenha Atenção < Demorado < Crítico." });
  }

  for (const [key, value] of [
    ["alert_attention_minutes", attention],
    ["alert_delayed_minutes", delayed],
    ["alert_critical_minutes", critical]
  ]) {
    await setSetting(key, value);
  }

  await audit(req.session.user.id, "ALERT_SETTINGS_UPDATED", "settings", null, {
    attention, delayed, critical
  });

  emitRealtime("settings:changed");
  res.json({ alerts: { attention, delayed, critical } });
}));

app.get("/api/admin/reports/daily", auth, adminOnly, asyncRoute(async (req, res) => {
  const date = validDate(req.query.date) ? String(req.query.date) : await getSPDate();

  const metrics = (await pool.query(`
    SELECT
      (
        SELECT COUNT(*)
        FROM ifood_orders o
        WHERE (COALESCE(o.order_created_at,o.updated_at) AT TIME ZONE 'America/Sao_Paulo')::date=$1::date
      )::int AS orders,
      (
        SELECT COUNT(*)
        FROM dispatch_orders o
        JOIN dispatches d ON d.id=o.dispatch_id
        WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$1::date
      )::int AS dispatched_orders,
      (
        SELECT COUNT(*)
        FROM dispatches d
        WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$1::date
      )::int AS dispatches,
      (
        SELECT COUNT(*)
        FROM courier_attendance a
        JOIN users u ON u.id=a.courier_id
        WHERE a.attendance_date=$1::date
          AND u.role='courier'
      )::int AS couriers,
      (
        SELECT COALESCE(MAX(order_count),0)
        FROM (
          SELECT COUNT(o.id)::int AS order_count
          FROM dispatches d
          JOIN dispatch_orders o ON o.dispatch_id=d.id
          WHERE (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$1::date
          GROUP BY d.id
        ) x
      )::int AS max_orders_per_dispatch
  `, [date])).rows[0];

  const byCourier = (await pool.query(`
    SELECT
      u.id,u.name,u.username,
      a.checked_in_at,a.checkin_method,a.admin_reason,
      a.checked_out_at,a.checkout_reason,checkout_admin.name AS checked_out_by_name,
      CASE
        WHEN a.checked_out_at IS NOT NULL THEN ROUND(EXTRACT(EPOCH FROM (a.checked_out_at-a.checked_in_at))/60.0)::int
        WHEN a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date THEN ROUND(EXTRACT(EPOCH FROM (NOW()-a.checked_in_at))/60.0)::int
        ELSE NULL
      END AS shift_minutes,
      COUNT(DISTINCT d.id)::int AS dispatches,
      COUNT(o.id)::int AS orders,
      MIN(d.departed_at) AS first_departure,
      MAX(d.departed_at) AS last_departure
    FROM courier_attendance a
    JOIN users u ON u.id=a.courier_id
    LEFT JOIN users checkout_admin ON checkout_admin.id=a.checked_out_by
    LEFT JOIN dispatches d
      ON d.courier_id=u.id
     AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=$1::date
    LEFT JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE a.attendance_date=$1::date
    GROUP BY
      u.id,u.name,u.username,
      a.checked_in_at,a.checkin_method,a.admin_reason,
      a.checked_out_at,a.checkout_reason,checkout_admin.name,a.attendance_date
    ORDER BY a.checked_in_at,u.name
  `, [date])).rows;

  res.json({
    date,
    metrics,
    byCourier,
    attendance: byCourier,
    server_now: new Date().toISOString()
  });
}));

app.get("/api/admin/reports/daily.csv", auth, adminOnly, asyncRoute(async (req, res) => {
  const date = validDate(req.query.date) ? String(req.query.date) : await getSPDate();

  const rows = (await pool.query(`
    SELECT
      to_char(a.attendance_date,'DD/MM/YYYY') AS date_br,
      to_char(a.checked_in_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI:SS') AS presence_time_br,
      u.name AS courier_name,
      u.username,
      a.checkin_method,
      a.admin_reason,
      to_char(a.checked_out_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI:SS') AS checkout_time_br,
      a.checkout_reason,
      checkout_admin.name AS checkout_admin_name,
      CASE
        WHEN a.checked_out_at IS NOT NULL THEN ROUND(EXTRACT(EPOCH FROM (a.checked_out_at-a.checked_in_at))/60.0)::int
        WHEN a.attendance_date=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date THEN ROUND(EXTRACT(EPOCH FROM (NOW()-a.checked_in_at))/60.0)::int
        ELSE NULL
      END AS shift_minutes,
      to_char(d.departed_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI:SS') AS departure_time_br,
      o.order_number,
      d.dispatch_code,
      CASE
        WHEN d.id IS NULL THEN ''
        WHEN d.status='RELEASED' THEN 'CONCLUÍDO'
        WHEN d.operational_stage='RETURNING' THEN 'RETORNANDO'
        ELSE 'EM ROTA'
      END AS status
    FROM courier_attendance a
    JOIN users u ON u.id=a.courier_id
    LEFT JOIN users checkout_admin ON checkout_admin.id=a.checked_out_by
    LEFT JOIN dispatches d
      ON d.courier_id=u.id
     AND (d.departed_at AT TIME ZONE 'America/Sao_Paulo')::date=a.attendance_date
    LEFT JOIN dispatch_orders o ON o.dispatch_id=d.id
    WHERE a.attendance_date=$1::date
    ORDER BY a.checked_in_at,u.name,d.departed_at,o.id
  `, [date])).rows;

  const header = [
    "Data","Presença","Motoboy","Usuário","Origem da presença","Motivo Admin",
    "Encerramento","Motivo encerramento","Admin encerramento","Tempo de expediente (min)",
    "Horário da saída","Pedido","Código da saída","Status"
  ];
  const lines = [header.map(csvCell).join(";")];

  for (const r of rows) {
    lines.push([
      r.date_br,
      r.presence_time_br,
      r.courier_name,
      r.username,
      r.checkin_method,
      r.admin_reason || "",
      r.checkout_time_br || "",
      r.checkout_reason || "",
      r.checkout_admin_name || "",
      r.shift_minutes ?? "",
      r.departure_time_br || "",
      r.order_number || "",
      r.dispatch_code || "",
      r.status || ""
    ].map(csvCell).join(";"));
  }

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="despachefull-presenca-${date}.csv"`);
  res.send("\uFEFF" + lines.join("\r\n"));

  await auditBestEffort(req.session.user.id, "DAILY_ATTENDANCE_REPORT_EXPORTED", "report", null, {
    date,
    rows: rows.length
  });
}));


app.get("/api/admin/audit", auth, adminOnly, asyncRoute(async (req, res) => {
  const rows = (await pool.query(`
    SELECT a.id,a.action,a.entity,a.entity_id,a.details,a.created_at,u.name AS user_name
    FROM audit_logs a
    LEFT JOIN users u ON u.id=a.user_id
    ORDER BY a.id DESC LIMIT 300
  `)).rows;

  res.json({ rows, server_now: new Date().toISOString() });
}));

// Relatórios da CSP em modo relatório. Público (o navegador envia sem login),
// com limite por IP, corpo pequeno e resumo deduplicado em memória.
const cspReports = createCspReportStore();
const cspReportLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false });
app.post(CSP_REPORT_PATH, cspReportLimiter,
  express.json({ limit: "16kb", type: ["application/csp-report", "application/reports+json", "application/json"] }),
  (req, res) => {
    try {
      for (const report of normalizeCspReports(req.body)) cspReports.record(report);
    } catch (err) {
      console.warn("CSP report ignorado:", err?.message || err);
    }
    res.status(204).end();
  });

app.get("/api/admin/csp-reports", auth, adminOnly, (req, res) => {
  res.json(cspReports.summary());
});

app.get("/api/live", (req, res) => {
  res.json({ ok: true, version: VERSION, time: new Date().toISOString() });
});

app.get("/api/health", async (req, res) => {
  try {
    const started = Date.now();
    await pool.query("SELECT 1");
    // Visitantes anônimos recebem só o estado básico. Os detalhes de
    // integrações (iFood pausado, flags, sincronização) ficam para o admin
    // logado e para a homologação segura (STAGING_SAFE_MODE), cujo gate de CI
    // valida esses campos. Não depende de APP_ENV estar definido em produção.
    const showDetails = STAGING_SAFE_MODE || req.session?.user?.role === "admin";
    if (!showDetails) {
      return res.json({ ok: true, database: "connected", time: new Date().toISOString() });
    }
    const ifoodControl = await getIfoodRuntimeControl().catch(() => ({ dispatch_paused: null }));

    res.json({
      ok: true,
      database: "connected",
      dbLatencyMs: Date.now() - started,
      time: new Date().toISOString(),
      version: VERSION,
      environment: APP_ENV,
      stagingSafeMode: STAGING_SAFE_MODE,
      externalMutationsAllowed: !STAGING_SAFE_MODE,
      ifood: {
        configured: ifoodConfigured(),
        environment: ifoodEnvironment(),
        eventSyncEnabled: ifoodAutoEnabled(),
        dispatchFlagEnabled: ifoodDispatchEnabled(),
        dispatchPaused: ifoodControl.dispatch_paused,
        productionSafetyReady: ifoodProductionSafetyReady()
      },
      anotaai: {
        configured: anotaAiConfigured(),
        automaticSyncEnabled: anotaAiAutoEnabled(),
        syncing: anotaAiSyncRunning
      }
    });
  } catch (err) {
    res.status(503).json({
      ok: false,
      database: "unavailable",
      time: new Date().toISOString()
    });
  }
});

// Rotas do app (SPA) devolvem o index.html. Caminhos /api/ nunca caem aqui:
// seguem para as rotas registradas depois (ex.: fila pública da Tagme) ou para
// o 404 em JSON no fim do arquivo.
app.get("/{*splat}", (req, res, next) => {
  if (req.path === "/api" || req.path.startsWith("/api/")) return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

io.use(createSocketSuspensionGuard(OPERATION_SUSPENSION));
io.use(async (socket, next) => {
  try {
    const sessionUser = socket.request.session?.user;
    if (!sessionUser?.id) {
      const error = new Error("Sessão necessária.");
      error.data = { code: "SOCKET_AUTH_REQUIRED" };
      return next(error);
    }

    const account = await currentUser(sessionUser.id);

    if (!sessionAccountValid(sessionUser, account)) {
      if (socket.request.session) {
        await new Promise(resolve => socket.request.session.destroy(() => resolve()));
      }
      const error = new Error("Sessão inválida.");
      error.data = { code: "SOCKET_AUTH_REQUIRED" };
      return next(error);
    }

    socket.data.sessionId = String(socket.request.sessionID || "");
    socket.data.user = {
      id: Number(account.id),
      role: account.role,
      username: account.username
    };
    next();
  } catch (err) {
    console.error("Socket authentication error:", err?.message || err);
    const error = new Error("Sessão inválida.");
    error.data = { code: "SOCKET_AUTH_REQUIRED" };
    next(error);
  }
});

io.on("connection", socket => {
  const user = socket.data.user;
  socket.join(user.role === "admin" ? SOCKET_ROOMS.admins : SOCKET_ROOMS.couriers);
  socket.join(SOCKET_ROOMS.user(user.id));
  socket.emit("server:time", { now: new Date().toISOString() });

  const authTimer = setInterval(async () => {
    if (!socket.connected) return;
    try {
      await new Promise((resolve, reject) => {
        if (!socket.request.session?.reload) return reject(new Error("Sessão ausente."));
        socket.request.session.reload(err => err ? reject(err) : resolve());
      });

      const sessionUser = socket.request.session?.user;
      if (!sessionUser?.id || Number(sessionUser.id) !== Number(user.id)) {
        socket.disconnect(true);
        return;
      }

      const account = await currentUser(user.id);
      // O papel precisa continuar o mesmo: a sala do socket foi escolhida por ele.
      if (!sessionAccountValid(sessionUser, account) || account.role !== user.role) socket.disconnect(true);
    } catch {
      socket.disconnect(true);
    }
  }, 60 * 1000);
  authTimer.unref?.();

  socket.on("disconnect", () => clearInterval(authTimer));
});

// Client-side clocks run locally; periodic synchronization is sufficient.
setInterval(() => emitRealtime("server:time", { now: new Date().toISOString() }), 60 * 1000);

setInterval(checkTimeNotifications, 30 * 1000);
setTimeout(checkTimeNotifications, 5000);

// Envia READY na saída e FINALIZE após a confirmação física de entrega.
// A fila é durável: falhas externas não desfazem a saída do motoboy e são reprocessadas.
setInterval(() => {
  runAnotaAiDispatchWorkerOnce().catch(error => {
    console.error("Anota AI dispatch worker:", anotaAiSafeError(error));
  });
}, 10 * 1000);

setTimeout(() => {
  runAnotaAiDispatchWorkerOnce().catch(error => {
    console.error("Anota AI dispatch startup:", anotaAiSafeError(error));
  });
}, 12_000);

// Anota AI recomenda polling de pedidos a cada 30 segundos.
// A integração só chama a API quando credenciais e ANOTAAI_ENABLED=true estão configurados.
setInterval(() => {
  if (!anotaAiAutoEnabled() || !anotaAiConfigured()) return;
  syncAnotaAiOnce({ reason: "automatic_30s" })
    .catch(error => console.error("Anota AI automatic sync:", anotaAiSafeError(error)));
}, 30 * 1000);

setTimeout(() => {
  if (!anotaAiAutoEnabled() || !anotaAiConfigured()) return;
  syncAnotaAiOnce({ reason: "automatic_startup" })
    .catch(error => console.error("Anota AI startup sync:", anotaAiSafeError(error)));
}, 10_000);

// Limpeza automática do banco: uma vez por dia, a partir das 4h30 de São Paulo.
// Desliga com DB_RETENTION_ENABLED=false no Render. Regras em lib/db-retention.js.
let dbRetentionRunning = false;
async function runDbRetentionIfDue() {
  if (dbRetentionRunning || OPERATION_SUSPENSION.suspended || !dbRetentionEnabled()) return;
  const lastRunDay = await getSetting("db_retention_last_day", null);
  if (!retentionDue({ lastRunDay })) return;
  dbRetentionRunning = true;
  const client = await pool.connect();
  let locked = false;
  try {
    locked = (await client.query("SELECT pg_try_advisory_lock(hashtext('db_retention')) AS locked")).rows[0]?.locked === true;
    if (!locked) return;
    const result = await runDbRetention(client);
    await setSetting("db_retention_last_day", saoPauloClock().day);
    await setSetting("db_retention_last_result", JSON.stringify(result));
    console.log("Limpeza automática do banco:", JSON.stringify(result));
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext('db_retention'))").catch(() => {});
    client.release();
    dbRetentionRunning = false;
  }
}
setInterval(() => {
  runDbRetentionIfDue().catch(error => console.error("Limpeza automática do banco:", error?.message || error));
}, 10 * 60 * 1000).unref?.();

// iFood Fase 1: polling automático somente quando IFOOD_ENABLED=true.
// Com false, nenhuma chamada automática ao iFood é feita.
setInterval(() => {
  if (!ifoodAutoEnabled() || !ifoodConfigured()) return;

  syncIfoodOnce({ reason: "automatic_30s" })
    .catch(err => {
      console.error("iFood automatic sync:", ifoodSafeError(err));
    });
}, 30 * 1000);

setTimeout(() => {
  if (!ifoodAutoEnabled() || !ifoodConfigured()) return;

  syncIfoodOnce({ reason: "automatic_startup" })
    .catch(err => {
      console.error("iFood startup sync:", ifoodSafeError(err));
    });
}, 8000);


// Periodic recovery also handles jobs persisted before a restart.
if (!STAGING_SAFE_MODE) setInterval(scheduleIfoodDeliveryEffects, 5000).unref();

setInterval(() => {
  runIfoodDispatchWorkerOnce().catch(err => {
    console.error("iFood dispatch interval:", ifoodDispatchErrorText(err));
  });
}, 5 * 1000);

setTimeout(() => {
  resetStaleIfoodDispatchJobs()
    .then(() => runIfoodDispatchWorkerOnce())
    .catch(err => {
      console.error("iFood dispatch startup:", ifoodDispatchErrorText(err));
    });
}, 12000);

setTimeout(() => {
  createNotification({
    type: "SYSTEM_STARTED",
    severity: "info",
    title: "DespacheFull online",
    message: `Servidor v${VERSION} iniciado e conectado.`,
    uniqueKey: `system-start:${Date.now()}`
  }).catch(() => {});
}, 2500);


async function runPaymentSheetRetryWorkerOnce(){
  if(STAGING_SAFE_MODE||!googleSheetsCredentialsConfigured())return;
  const jobs=(await pool.query(`SELECT c.payment_date::text payment_date,c.shift_code,c.attempts,
      CASE WHEN c.shift_code='LUNCH' THEN b.lunch_spreadsheet_id ELSE b.dinner_spreadsheet_id END spreadsheet_id
    FROM payment_sheet_day_closures c
    JOIN payment_sheet_books b ON b.month_key=to_char(c.payment_date,'YYYY-MM')
    WHERE c.sync_status='FAILED' AND c.attempts<5 AND COALESCE(c.next_retry_at,NOW())<=NOW()
    ORDER BY c.last_attempt_at ASC NULLS FIRST LIMIT 2`)).rows;
  for(const job of jobs){
    const date=String(job.payment_date).slice(0,10),shift=String(job.shift_code),spreadsheetId=String(job.spreadsheet_id||'');
    if(!spreadsheetId)continue;
    const lockKey=`payment-sheet:${date}:${shift}`,client=await pool.connect();
    let locked=false;
    try{
      locked=(await client.query('SELECT pg_try_advisory_lock(hashtext($1)) locked',[lockKey])).rows[0]?.locked===true;
      if(!locked)continue;
      const claimed=await client.query(`UPDATE payment_sheet_day_closures SET sync_status='SYNCING',attempts=attempts+1,last_error=NULL,last_attempt_at=NOW()
        WHERE payment_date=$1::date AND shift_code=$2 AND sync_status='FAILED' RETURNING attempts`,[date,shift]);
      if(!claimed.rowCount)continue;
      try{
        const {rows}=await getPaymentRows(date,shift);
        const result=await syncPaymentDayToGoogleSheets({date,shiftCode:shift,rows,spreadsheetId});
        await client.query(`UPDATE payment_sheet_day_closures SET sync_status='SYNCED',tab_title=$3,row_count=$4,last_error=NULL,next_retry_at=NULL,synced_at=NOW(),last_attempt_at=NOW()
          WHERE payment_date=$1::date AND shift_code=$2`,[date,shift,result.tabTitle,result.rows]);
      }catch(err){
        await client.query(`UPDATE payment_sheet_day_closures SET sync_status='FAILED',last_error=$3,next_retry_at=NOW()+INTERVAL '2 minutes',last_attempt_at=NOW()
          WHERE payment_date=$1::date AND shift_code=$2`,[date,shift,String(err?.message||err).slice(0,1000)]);
      }
    }finally{
      if(locked)await client.query('SELECT pg_advisory_unlock(hashtext($1))',[lockKey]).catch(()=>{});
      client.release();
    }
  }
}

setInterval(()=>runPaymentSheetRetryWorkerOnce().catch(err=>console.error('Google Sheets payment retry:',String(err?.message||err))),60*1000);
// Regra LONGE: classifica as saídas novas fora da transação de despacho (falha aqui nunca bloqueia uma saída).
setInterval(()=>longeRule.classifyPending().catch(err=>console.error('LONGE classify:',String(err?.message||err))),15*1000);
// Pré-saída parada além do prazo expira e libera os pedidos reservados.
setInterval(()=>preDepartureService.expireStale().catch(err=>console.error('Pré-saída expire:',String(err?.message||err))),60*1000);
setTimeout(()=>runPaymentSheetRetryWorkerOnce().catch(err=>console.error('Google Sheets payment retry startup:',String(err?.message||err))),20_000);

// Tagme queue: independent from dispatch/payment systems. No personal data is persisted.
// Disabled until TAGME_WEBHOOK_SECRET (32+ chars) is provisioned and payload contract homologated.
await pool.query(`
CREATE TABLE IF NOT EXISTS tagme_queue_snapshot (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  waiting_groups INTEGER NOT NULL CHECK (waiting_groups BETWEEN 0 AND 1000),
  last_event_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS tagme_queue_event_ids (
  event_id TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`);
const tagmeLimiter=rateLimit({windowMs:60*1000,limit:120,standardHeaders:"draft-8",legacyHeaders:false});
app.post("/api/integrations/tagme/webhook",tagmeLimiter,async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  const secret=String(process.env.TAGME_WEBHOOK_SECRET||"");
  if(secret.length<32)return res.status(503).json({ok:false,code:"TAGME_NOT_CONFIGURED"});
  if(!authorizedTagme(req,secret))return res.status(401).json({ok:false,code:"UNAUTHORIZED"});
  const event=parseTagmeCount(req.body);
  if(!event)return res.status(422).json({ok:false,code:"INVALID_COUNT_EVENT"});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tagme-queue'))");
    const duplicate=await client.query("SELECT 1 FROM tagme_queue_event_ids WHERE event_id=$1",[event.eventId]);
    if(duplicate.rowCount){await client.query("COMMIT");return res.status(200).json({ok:true,duplicate:true});}
    const current=await client.query("SELECT occurred_at FROM tagme_queue_snapshot WHERE singleton=TRUE");
    if(!current.rowCount || new Date(current.rows[0].occurred_at).getTime()<Date.parse(event.occurredAt)){
      await client.query(`INSERT INTO tagme_queue_snapshot(singleton,waiting_groups,last_event_id,occurred_at,received_at)
        VALUES(TRUE,$1,$2,$3,NOW()) ON CONFLICT(singleton) DO UPDATE
        SET waiting_groups=EXCLUDED.waiting_groups,last_event_id=EXCLUDED.last_event_id,
        occurred_at=EXCLUDED.occurred_at,received_at=NOW()`,[event.count,event.eventId,event.occurredAt]);
    }
    await client.query("INSERT INTO tagme_queue_event_ids(event_id) VALUES($1)",[event.eventId]);
    await client.query("DELETE FROM tagme_queue_event_ids WHERE received_at<NOW()-INTERVAL '7 days'");
    await client.query("COMMIT");
    return res.status(200).json({ok:true});
  }catch(err){await client.query("ROLLBACK").catch(()=>{});console.error("Tagme webhook failed:",err?.code||"DB_ERROR");return res.status(503).json({ok:false,code:"TEMPORARILY_UNAVAILABLE"});}
  finally{client.release();}
});
app.get("/api/public/oldman/queue",async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  if(String(process.env.TAGME_WEBHOOK_SECRET||"").length<32)return res.json({available:false,reason:"integration_pending"});
  try{
    const {rows}=await pool.query("SELECT waiting_groups,received_at FROM tagme_queue_snapshot WHERE singleton=TRUE AND received_at>NOW()-INTERVAL '15 minutes'");
    if(!rows.length)return res.json({available:false,reason:"stale_or_pending"});
    return res.json({available:true,waiting_groups:rows[0].waiting_groups,updated_at:rows[0].received_at});
  }catch{return res.status(503).json({available:false,reason:"temporarily_unavailable"});}
});

// Deve ser o último registro de rota: qualquer /api/ não encontrado responde
// 404 em JSON (em vez da página do app com status 200).
app.use("/api", (req, res) => {
  res.status(404).json({ error: "Rota não encontrada.", request_id: req.requestId || null });
});

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (res.locals) res.locals.errorCode = String(err.code || err.name || "");
  console.error(`[${req.requestId || "-"}]`, err);
  recordSystemError(req, status, err).catch(() => {});
  // Erros criados de propósito (com status) já trazem mensagem para o usuário.
  // Erros inesperados podem conter detalhes internos (SQL, integrações): só o
  // admin vê a mensagem original; os demais recebem texto genérico + código.
  const deliberate = Boolean(err.status);
  const isAdmin = req.session?.user?.role === "admin";
  const message = deliberate || isAdmin
    ? (err.message || "Erro interno do servidor.")
    : "Erro interno do servidor. Se persistir, informe o código ao administrador.";
  res.status(status).json({
    error: message,
    request_id: req.requestId || null
  });
});

// Depois de todas as tabelas criadas: as novas também ficam fechadas para a API pública.
await lockPublicTables(pool);

const port = Number(process.env.PORT || 3000);
server.listen(port, () => {
  console.log(`DespacheFull ${VERSION} rodando na porta ${port}`);
  // Only the explicitly provisioned staging database can run authenticated synthetic tests.
  // No test endpoint, no production access, and no external provider writes.
  const hostedSmokeMode = process.env.STAGING_HOSTED_E2E_RUN;
  if (APP_ENV === "staging" && STAGING_SAFE_MODE && ["yes","ifood-confirmation"].includes(hostedSmokeMode)) {
    setImmediate(async () => {
      try {
        const { runHostedAuthSmoke, runHostedIfoodConfirmationSmoke } = await import("./scripts/staging-hosted-auth-e2e.js");
        const smoke = hostedSmokeMode === "ifood-confirmation" ? runHostedIfoodConfirmationSmoke : runHostedAuthSmoke;
        await smoke({ pool, port });
      } catch (error) {
        console.error("STAGING_HOSTED_AUTH_E2E_FAILED", String(error?.code || error?.message || "unknown").slice(0, 200));
      }
    });
  }
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: encerrando DespacheFull com segurança...`);

  const force = setTimeout(() => {
    console.error("Shutdown forçado após timeout.");
    process.exit(1);
  }, 10000);
  force.unref();

  server.close(async () => {
    try {
      await pool.end();
    } finally {
      clearTimeout(force);
      process.exit(0);
    }
  });
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
