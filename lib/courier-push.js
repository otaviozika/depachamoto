// Notificações no celular do motoboy quando outra pessoa (caixa ou plataforma)
// muda algo que é dele. Regras:
// - só o número do pedido: nada de nome, endereço ou telefone do cliente,
//   porque a notificação aparece na tela bloqueada;
// - mensagens curtas (ele pode estar pilotando);
// - notificações do mesmo pedido usam a mesma etiqueta e substituem a anterior.

const PLATFORM_LABEL = { ifood: "iFood", anotaai: "Anota AI" };
const MONEY = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

export function orderLabel(value) {
  const text = String(value ?? "").trim().replace(/^#+/, "").trim();
  return text ? `#${text}` : "o pedido";
}

export function orderList(values) {
  const labels = (Array.isArray(values) ? values : [values]).map(orderLabel);
  if (labels.length <= 1) return labels[0] || "";
  return `${labels.slice(0, -1).join(", ")} e ${labels[labels.length - 1]}`;
}

function shortDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
  return match ? `${match[3]}/${match[2]}` : "";
}

function money(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? MONEY.format(amount).replace(/ /g, " ") : "";
}

function orderTag(orderNumber) {
  return `despachefull-pedido-${String(orderNumber ?? "").replace(/[^0-9a-z]/gi, "") || "x"}`;
}

function push(kind, title, message, tag, ttl = 3600) {
  return { kind, title, message, tag, url: "/", ttl };
}

export const courierPushMessages = {
  orderCancelled({ platform, orderNumber }) {
    return push("order_cancelled", "Pedido cancelado",
      `O pedido ${orderLabel(orderNumber)} foi cancelado no ${PLATFORM_LABEL[platform] || "app da loja"}. Fale com o caixa antes de entregar.`,
      orderTag(orderNumber), 1800);
  },
  orderAddedToRoute({ orderNumber }) {
    return push("order_added", "Pedido novo na sua rota",
      `O caixa colocou o pedido ${orderLabel(orderNumber)} na sua rota.`, orderTag(orderNumber), 1800);
  },
  completedOrderAssigned({ orderNumber }) {
    return push("completed_order_assigned", "Entrega lançada na sua conta",
      `O caixa lançou na sua conta o pedido ${orderLabel(orderNumber)}, que já foi entregue.`, orderTag(orderNumber));
  },
  orderTransferredIn({ orderNumber }) {
    return push("order_transferred_in", "Pedido passado para você",
      `O caixa passou o pedido ${orderLabel(orderNumber)} para você.`, orderTag(orderNumber), 1800);
  },
  orderTransferredOut({ orderNumber, toName }) {
    const target = String(toName || "").trim() || "outro motoboy";
    return push("order_transferred_out", "Pedido saiu da sua rota",
      `O caixa passou o pedido ${orderLabel(orderNumber)} para ${target}.`, orderTag(orderNumber), 1800);
  },
  manualDeparture({ orderNumbers }) {
    const list = Array.isArray(orderNumbers) ? orderNumbers : [orderNumbers];
    return push("manual_departure", "Saída registrada pelo caixa",
      `O caixa registrou uma saída no seu nome com ${list.length > 1 ? "os pedidos" : "o pedido"} ${orderList(list)}.`,
      "despachefull-saida", 1800);
  },
  released() {
    return push("released", "Liberado para nova saída",
      "O caixa liberou você para uma nova saída.", "despachefull-saida", 1800);
  },
  checkin({ shiftLabel }) {
    return push("checkin", "Presença confirmada",
      `O caixa confirmou sua presença no turno de ${shiftLabel || "hoje"}.`, "despachefull-expediente");
  },
  checkout({ shiftLabel }) {
    return push("checkout", "Expediente encerrado",
      `O caixa encerrou seu expediente de ${shiftLabel || "hoje"}.`, "despachefull-expediente");
  },
  paymentReviewed({ shiftLabel, date, amount }) {
    return push("payment_reviewed", "Pagamento conferido",
      `Seu pagamento de ${shiftLabel || "hoje"} ${shortDate(date)} foi conferido: ${money(amount)}.`.replace(/ +/g, " "),
      `despachefull-pagamento-${date}-${shiftLabel || ""}`, 86400);
  },
  paymentPaid({ shiftLabel, date, amount, method }) {
    const how = String(method || "").trim();
    return push("payment_paid", "Pagamento feito",
      `Seu pagamento de ${shiftLabel || "hoje"} ${shortDate(date)} foi pago: ${money(amount)}${how ? ` (${how})` : ""}.`.replace(/ +/g, " "),
      `despachefull-pagamento-${date}-${shiftLabel || ""}`, 86400);
  },
  pixVerified() {
    return push("pix_verified", "PIX confirmado",
      "A loja confirmou seu PIX. Os pagamentos vão para essa chave.", "despachefull-pix", 86400);
  },
  deliveryConfirmed({ platform, orderNumber }) {
    return push("delivery_confirmed", "Pedido confirmado",
      `Código aceito: o pedido ${orderLabel(orderNumber)} foi dado como entregue no ${PLATFORM_LABEL[platform] || "app da loja"}.`,
      orderTag(orderNumber), 1800);
  },
  passwordReset() {
    return push("password_reset", "Senha redefinida",
      "O caixa redefiniu sua senha do DespacheFull. Entre com a senha temporária que ele te passou. Se não foi combinado, fale com a loja.",
      "despachefull-senha", 86400);
  }
};

// Qual notificação de pagamento mandar quando o admin muda o status.
// Só avisa na mudança (abrir de novo ou salvar igual não avisa).
export function paymentPushFor({ previousStatus, status, shiftLabel, date, amount, method }) {
  if (status === previousStatus) return null;
  if (status === "PAID") return courierPushMessages.paymentPaid({ shiftLabel, date, amount, method });
  if (status === "REVIEWED" && previousStatus !== "PAID") return courierPushMessages.paymentReviewed({ shiftLabel, date, amount });
  return null;
}

// Trava contra repetição para eventos que chegam das plataformas (o mesmo
// cancelamento pode vir mais de uma vez). Devolve true só na primeira vez.
export async function claimCourierPush(db, { uniqueKey, courierId, kind }) {
  const q = await db.query(
    `INSERT INTO courier_push_log(unique_key,courier_id,kind) VALUES($1,$2,$3)
     ON CONFLICT (unique_key) DO NOTHING
     RETURNING unique_key`,
    [String(uniqueKey), courierId, kind]
  );
  return q.rows.length > 0;
}

// Motoboy dono do pedido, se ele ainda estiver na rua com essa saída.
export async function courierOnRouteForOrder(db, { platform, orderId }) {
  const link = platform === "ifood"
    ? { table: "ifood_dispatch_links", column: "ifood_order_id" }
    : platform === "anotaai"
      ? { table: "anotaai_dispatch_links", column: "anotaai_order_id" }
      : null;
  if (!link || !orderId) return null;
  const q = await db.query(
    `SELECT d.courier_id, l.local_order_number
     FROM ${link.table} l
     JOIN dispatches d ON d.id=l.dispatch_id
     WHERE l.${link.column}=$1 AND d.status='ON_ROAD'
     LIMIT 1`,
    [String(orderId)]
  );
  return q.rows[0] || null;
}

// Número do pedido para o aviso de entrega confirmada pelo código do cliente.
export async function ifoodOrderNumberForPush(db, orderId) {
  if (!orderId) return null;
  const q = await db.query(
    `SELECT COALESCE(NULLIF(l.local_order_number,''), o.display_id) AS order_number
     FROM ifood_orders o
     LEFT JOIN ifood_dispatch_links l ON l.ifood_order_id=o.order_id
     WHERE o.order_id=$1
     LIMIT 1`,
    [String(orderId)]
  );
  return q.rows[0]?.order_number || null;
}
