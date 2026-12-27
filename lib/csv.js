// Célula de CSV segura para abrir no Excel, LibreOffice e Google Planilhas.
//
// Nome, apelido, titular do PIX e observações são digitados por pessoas. Um texto
// iniciado por = + - @ seria executado como fórmula ao abrir o arquivo; o
// apóstrofo na frente faz o programa tratá-lo como texto.
//
// Ignora espaços e caracteres invisíveis antes do sinal e cobre as versões de
// largura dupla (＝＋－＠), que alguns programas convertem.
const FORMULA_START = /^[\s\u0000-\u001f\u007f\u200b-\u200d\u2060\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/;

// Só dígitos e pontuação de número ou telefone, com sinal opcional: não há o que
// executar. Fica como está para não estragar valor negativo nem chave PIX de
// telefone (+55…), que o caixa copia do arquivo.
const PLAIN_NUMBER_OR_PHONE = /^[+-]?[\d ().,-]*$/;

export function csvCell(value) {
  const text = String(value ?? "");
  const risky = FORMULA_START.test(text) && !PLAIN_NUMBER_OR_PHONE.test(text);
  return `"${(risky ? `'${text}` : text).replaceAll('"', '""')}"`;
}
