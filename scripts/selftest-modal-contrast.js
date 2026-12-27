// As janelas brancas (.modal-box) ficam fora de #courierApp e herdam a cor do <body>.
// No tema escuro do motoboy o <body> tem letra clara: sem cor própria, o texto some no fundo branco.
import fs from "node:fs";
import assert from "node:assert/strict";

const html=fs.readFileSync(new URL("../public/index.html",import.meta.url),"utf8");
const dark=fs.readFileSync(new URL("../public/courier-dark.css",import.meta.url),"utf8");

const rootVars=Object.fromEntries([...html.match(/:root\{([^}]*)\}/)[1].matchAll(/(--[\w-]+):([^;]+)/g)].map(m=>[m[1],m[2].trim()]));
const hex=value=>{
  const v=value.replace(/var\((--[\w-]+)\)/,(_,name)=>rootVars[name]).trim();
  const h=v.slice(1);
  assert.match(v,/^#([0-9a-f]{3}|[0-9a-f]{6})$/i,`cor inesperada: ${value}`);
  return (h.length===3?[...h].map(c=>c+c).join(""):h).match(/../g).map(x=>parseInt(x,16)/255);
};
const lum=value=>hex(value).map(c=>c<=.03928?c/12.92:((c+.055)/1.055)**2.4).reduce((s,c,i)=>s+c*[.2126,.7152,.0722][i],0);
const contrast=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((m,n)=>n-m);return (x+.05)/(y+.05)};
const decl=(body,prop)=>body.match(new RegExp(`(?:^|;)${prop}:([^;!]+)`))?.[1];

const base=html.match(/(?:^|\})\.modal-box\{([^}]*)\}/m)?.[1];
assert.ok(base,"regra base .modal-box não encontrada");
const background=decl(base,"background"),color=decl(base,"color");
const inherited=decl(dark.match(/body:has\(#courierApp:not\(\.hidden\)\)\{([^}]*)\}/)[1],"color");

assert.ok(contrast(background,inherited)<4.5,"o teste perdeu o sentido: a cor herdada já contrasta com a janela");
assert.ok(color,".modal-box precisa definir a própria cor de texto, junto do fundo");
assert.ok(contrast(background,color)>=7,`contraste baixo nas janelas: ${contrast(background,color).toFixed(2)}`);
assert.match(html,/<div id="deliveryConfirmModal" class="modal">\s*<div class="modal-box"/);

console.log(`selftest-modal-contrast: OK (${contrast(background,color).toFixed(1)}:1; herdada seria ${contrast(background,inherited).toFixed(1)}:1)`);
