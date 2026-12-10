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
  greetingText: js.includes(">Olá<") === false && js.includes("Olá<tspan") && js.includes("Seja bem-vindo(a)"),
  nameAsPlainText: js.includes('querySelectorAll(".cw-name").forEach((el) => { el.textContent = name; })')
    && !js.includes("${name}<") && !sandbox.window.__courierWelcome.sceneMarkup(sandbox.window.__courierWelcome.layout(560, 5)).includes("cw-name\" fill=\"url(#cwg-name)\">x"),
  skippable: js.includes('addEventListener("click", close)') && js.includes("Toque para pular"),
  reducedMotion: css.includes("prefers-reduced-motion:reduce") && js.includes("prefers-reduced-motion: reduce"),
  figmaMotoWithSpinningWheels: js.includes('<g id="cw-wr">') && js.includes('<g id="cw-wf">') && js.includes('<g id="cw-body">')
    && (js.match(/<path /g) || []).length > 100,
  motoAndTextPassAcross: (() => {
    const cw = sandbox.window.__courierWelcome;
    const L = cw.layout(563, 9);
    const at = (t, id, attr) => (cw.sceneFrame(t, L).find((x) => x[0] === id && x[1] === attr) || [])[2];
    const motoX = (t) => Number(/translate\((-?[\d.]+)/.exec(at(t, "cw-moto", "transform"))[1]);
    const lineX = (t) => Number(/translate\((-?[\d.]+)/.exec(at(t, "cw-l1", "transform"))[1]);
    return motoX(0) + 1018 * L.s < 0 && motoX(2.4) + 600 * L.s > 0 && motoX(2.4) + 600 * L.s < L.W && motoX(cw.DURATION_S) + 177 * L.s > L.W
      && lineX(0.31) > L.W && Math.abs(lineX(2.4) - L.cx) < 1 && lineX(cw.DURATION_S) < 0
      && at(2.4, "cw-wr", "transform") !== at(2.6, "cw-wr", "transform");
  })(),
  fitsLongNames: (() => {
    const cw = sandbox.window.__courierWelcome;
    const short = cw.layout(563, 3), long = cw.layout(563, 16);
    return long.fs1 < short.fs1 && long.fs1 * 0.6 * 22 <= 563 * 0.9 + 1;
  })(),
  loadedInIndex: html.includes('<link rel="stylesheet" href="/courier-welcome.css?v=2">')
    && html.includes('<script src="/courier-welcome.js?v=2"></script>'),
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
