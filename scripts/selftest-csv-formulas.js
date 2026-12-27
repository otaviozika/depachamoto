// Exportações CSV: texto digitado por motoboy ou caixa não pode virar fórmula ao
// abrir no Excel/Planilhas, e valores legítimos (telefone PIX, dinheiro) não mudam.
import assert from "node:assert/strict";
import fs from "node:fs";
import { csvCell } from "../lib/csv.js";

const inner = value => {
  const cell = csvCell(value);
  assert.ok(cell.startsWith('"') && cell.endsWith('"'), `célula sem aspas: ${cell}`);
  return cell.slice(1, -1).replaceAll('""', '"');
};

let cases = 0;
const check = (value, expected) => { assert.equal(inner(value), expected, `valor: ${JSON.stringify(value)}`); cases++; };

// 1. Fórmulas são neutralizadas com apóstrofo e o texto continua legível.
for (const formula of [
  "=1+1", "=cmd|' /C calc'!A0", '=HYPERLINK("http://exemplo.invalid","Clique")', "@SUM(A1:A9)",
  "+SUM(1,2)", "-SUM(1,2)", "+cmd|' /C calc'!A0", "-2+3+cmd|' /C calc'!A0", "=", "@",
  " =1+1", "\u00a0=1+1", "\t=1+1", "\r=1+1", "\n=1+1", "\u0000=1+1", "\ufeff=1+1",
  "\uff1d1+1", "\uff0bSUM(1)", "\uff0dSUM(1)", "\uff20SUM(1)"
]) check(formula, `'${formula}`);

// 2. O que parece número ou telefone não muda: a chave PIX precisa ser copiável.
for (const safe of [
  "+5511999999999", "+55 (11) 99999-9999", "-10.00", "-10,50", "+3", "-", "0", "12345678901",
  "123.456.789-01", "12.345.678/0001-90"
]) check(safe, safe);
check(-10.5, "-10.5");
check(0, "0");

// 3. Texto comum, vazio e acentos ficam iguais.
for (const text of ["João da Silva", "maria@exemplo.invalid", "Titular = João", "a-b", "R$ 6,00", "CONCLUÍDO", ""]) check(text, text);
check(null, "");
check(undefined, "");
check(false, "false");

// 4. Separador, aspas e quebra de linha não criam célula nova.
assert.equal(csvCell('a";"=1+1'), '"a"";""=1+1"'); cases++;
assert.equal(csvCell("linha 1\r\n=2"), '"linha 1\r\n=2"'); cases++;

// 5. Todas as exportações do servidor passam pela mesma função.
const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
assert.match(server, /import \{ csvCell \} from "\.\/lib\/csv\.js";/);
assert.doesNotMatch(server, /function csvCell\(/, "a versão antiga não pode voltar ao server.js");
const exports = [...server.matchAll(/app\.get\("([^"]+\.csv)"/g)].map(m => ({ route: m[1], start: m.index }));
assert.deepEqual(exports.map(x => x.route).sort(), [
  "/api/admin/backup/dispatches.csv", "/api/admin/payments.csv",
  "/api/admin/reports/daily.csv", "/api/admin/reports/period.csv"
], "exportação CSV nova: use csvCell e inclua aqui");
for (const { route, start } of exports) {
  const next = server.indexOf("\napp.", start + 1);
  const body = server.slice(start, next < 0 ? undefined : next);
  const joins = (body.match(/\.join\((["']);\1\)/g) || []).length;
  const protectedJoins = (body.match(/\.map\(csvCell\)\.join\((["']);\1\)/g) || []).length;
  assert.ok(protectedJoins >= 2, `${route}: cabeçalho e linhas devem usar csvCell`);
  assert.equal(joins, protectedJoins, `${route}: há linha montada sem csvCell`);
  cases++;
}

console.log(JSON.stringify({ result: "PASS", feature: "csv_formulas", cases }));
