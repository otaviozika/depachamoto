// Notificações no celular do motoboy quando outra pessoa (caixa ou plataforma)
// muda algo que é dele. Regras:
// - só o que é urgente e muda o que ele faz na rua: pedido cancelado,
//   pedido entrando, passado ou saindo da rota dele e senha redefinida.
//   Pagamento, PIX, presença, expediente, saída registrada, liberação, entrega
//   já feita lançada na conta e baixa pelo código aparecem só no app;
// - só o número do pedido: nada de nome, endereço ou telefone do cliente,
//   porque a notificação aparece na tela bloqueada;
// - mensagens curtas (ele pode estar pilotando);
// - notificações do mesmo pedido usam a mesma etiqueta e substituem a anterior.

const PLATFORM_LABEL = { ifood: "iFood", anotaai: "Anota AI" };

export function orderLabel(value) {
  const text = String(value ?? "").trim().replace(/^#+/, "").trim();
  return text ? `#${text}` : "o pedido";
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
  orderTransferredIn({ orderNumber }) {
    return push("order_transferred_in", "Pedido passado para você",
      `O caixa passou o pedido ${orderLabel(orderNumber)} para você.`, orderTag(orderNumber), 1800);
  },
  orderTransferredOut({ orderNumber, toName }) {
    const target = String(toName || "").trim() || "outro motoboy";
    return push("order_transferred_out", "Pedido saiu da sua rota",
      `O caixa passou o pedido ${orderLabel(orderNumber)} para ${target}.`, orderTag(orderNumber), 1800);
  },
  passwordReset() {
    return push("password_reset", "Senha redefinida",
      "O caixa redefiniu sua senha do DespacheFull. Entre com a senha temporária que ele te passou. Se não foi combinado, fale com a loja.",
      "despachefull-senha", 86400);
  }
};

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
