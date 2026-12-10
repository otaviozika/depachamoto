import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../public/index.html");
const js = read("../public/courier-welcome.js");
const css = read("../public/courier-welcome.css");
const sw = read("../public/service-worker.js");

// Carrega o script num "navegador" mínimo para testar a lógica sem DOM real.
const store = new Map();
const sandbox = {
  window: {},
  document: { body: null, getElementById: () => null },
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  },
  setTimeout, clearTimeout
};
sandbox.window.matchMedia = () => ({ matches: false });
vm.runInNewContext(js, sandbox);
const { firstName, shouldShowCourierWelcome } = sandbox.window.__courierWelcome;

const checks = {
  firstName: firstName("  João   da Silva ") === "João" && firstName("") === "" && firstName(null) === "",
  alwaysAfterLogin: shouldShowCourierWelcome({ userId: 7, today: "2026-12-10", fromLogin: true }) === true,
  firstOpenOfDay: shouldShowCourierWelcome({ userId: 7, today: "2026-12-10", fromLogin: false }) === true,
  onceADayOnReopen: (() => {
    store.set("df-courier-welcome:7", "2026-12-10");
    return shouldShowCourierWelcome({ userId: 7, today: "2026-12-10", fromLogin: false }) === false
      && shouldShowCourierWelcome({ userId: 7, today: "2026-12-11", fromLogin: false }) === true
      && shouldShowCourierWelcome({ userId: 8, today: "2026-12-10", fromLogin: false }) === true;
  })(),
  noBodyNoCrash: sandbox.window.showCourierWelcome({ id: 1, name: "Ana" }, { fromLogin: true }) === null,
  greetingText: js.includes(">Olá<") && js.includes("Seja bem-vindo(a)"),
  nameAsPlainText: js.includes('querySelector(".cw-name").textContent = name') && !js.includes("${name}"),
  skippable: js.includes('addEventListener("click", close)') && js.includes("Toque para pular"),
  reducedMotion: css.includes("prefers-reduced-motion:reduce") && js.includes("prefers-reduced-motion: reduce"),
  motoAndPassingText: css.includes("@keyframes cw-ride") && css.includes("@keyframes cw-pass") && js.includes("cw-moto"),
  loadedInIndex: html.includes('<link rel="stylesheet" href="/courier-welcome.css?v=1">')
    && html.includes('<script src="/courier-welcome.js?v=1"></script>'),
  loginPassesFlag: html.includes("showApp({fromLogin:true})") && html.includes("function showApp(options={})"),
  courierOnly: (() => {
    const start = html.indexOf("function showApp(options={})");
    const body = html.slice(start, html.indexOf("\nasync function loadAdmin", start));
    const call = body.indexOf("window.showCourierWelcome?.(me");
    return call > body.indexOf("$('courierApp').classList.remove('hidden')") && call > body.indexOf("}else{");
  })(),
  cachedOffline: sw.includes('"/courier-welcome.css"') && sw.includes('"/courier-welcome.js"')
};

for (const [name, ok] of Object.entries(checks)) assert.ok(ok, `Falhou: ${name}`);
console.log(JSON.stringify({ result: "PASS", checks }, null, 2));
