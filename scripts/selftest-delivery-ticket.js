// Comanda da entrega: teclas, estados do botão, carimbo e lista do que falta.
// O envio ao iFood continua coberto por selftest-ifood-code-reconciliation.js.
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

const html=fs.readFileSync(new URL("../public/index.html",import.meta.url),"utf8");
const css=fs.readFileSync(new URL("../public/courier-dark.css",import.meta.url),"utf8");
const begin=html.indexOf("const DELIVERY_FINISHED_STATES=");
const end=html.indexOf("function setIfoodConfirmationMode(",begin);
assert.ok(begin!==-1&&end>begin,"bloco da comanda não encontrado");
const escapeHtml=html.match(/function escapeHtml\(v\)\{.*\}/)[0];

function element(){
  const classes=new Set();
  return {
    textContent:"",innerHTML:"",value:"",dataset:{},style:{},children:[],
    classList:{toggle:(name,on)=>{on?classes.add(name):classes.delete(name)},contains:name=>classes.has(name)},
    replaceChildren(...items){this.children=items},querySelector:()=>({focus(){}}),dispatchEvent(){this.oninput?.()}
  };
}

const SAIDA="2026-12-18T22:55:06.000Z";
const order=(id,extra={})=>({order_id:id,display_id:id,departed_at:SAIDA,customer_name:"Pedro Souza",state:"WAITING_CODE",platform:"ifood",
  address_parts:{street:"Rua dos Ipês",number:"87",neighborhood:"Vila Nova"},...extra});

function harness({current=[order("3134"),order("3135"),order("3137")],target={}}={}){
  const fields={},messages=[];
  const context=vm.createContext({
    $:id=>fields[id]??=element(),document:{createElement:element},Event:class{},navigator:{},
    message:(id,text)=>messages.push(text),
    serverNowMs:()=>Date.parse("2026-12-18T23:41:00.000Z"),
    courierDeliveriesNow:{current,pending:[],completed:[]},
    deliveryConfirmationTarget:{orderId:"3134",displayId:"3134",...target},
    activeIfoodConfirmationRequests:new Set(),uncertainIfoodConfirmations:new Set(),confirmedIfoodDeliveries:new Set(),confirmedAnotaAiDeliveries:new Set()
  });
  vm.runInContext(escapeHtml+"\n"+html.slice(begin,end),context);
  context.$("deliveryConfirmCode").oninput=()=>context.onDeliveryCodeInput();
  const press=keys=>{for(const key of keys)context.pressDeliveryKey(key)};
  return {context,fields,messages,press,code:()=>fields.deliveryConfirmCode.value,button:()=>fields.deliveryConfirmBtn.textContent};
}

test("teclas montam um código de 4 a 8 números",()=>{
  const h=harness();
  h.context.syncDeliveryTicket();
  assert.equal(h.button(),"Digite o código");
  h.press("482");
  assert.equal(h.button(),"Digite o código");
  h.press("7");
  assert.equal(h.button(),"Confirmar entrega");
  assert.equal(h.fields.deliveryConfirmDigits.children.length,4);
  h.press("193566");
  assert.equal(h.code(),"48271935");
  assert.equal(h.fields.deliveryConfirmDigits.children.length,8);
  h.press(["back"]);
  assert.equal(h.code(),"4827193");
  h.press(["clear"]);
  assert.equal(h.code(),"");
});

test("letras coladas ou digitadas são descartadas",()=>{
  const h=harness();
  h.context.$("deliveryConfirmCode").value="4a8-27";
  h.context.onDeliveryCodeInput();
  assert.equal(h.code(),"4827");
});

test("código recusado recomeça na próxima tecla e só o repetido pede outro",()=>{
  const h=harness({target:{rejectedCode:"4872",repeatedRejections:1}});
  h.press("4872");
  assert.ok(h.fields.deliveryConfirmModal.classList.contains("recusado"));
  assert.equal(h.button(),"Confirmar entrega");
  h.context.deliveryConfirmationTarget.repeatedRejections=2;
  h.context.syncDeliveryTicket();
  assert.equal(h.button(),"Digite de novo");
  h.press("4");
  assert.equal(h.code(),"4");
  assert.equal(h.messages.at(-1),"");
});

test("teclas não mexem no código durante o envio nem na consulta",()=>{
  const h=harness();
  h.press("4827");
  h.context.activeIfoodConfirmationRequests.add("3134");
  h.press("9");
  assert.equal(h.code(),"4827");
  h.context.activeIfoodConfirmationRequests.clear();
  h.context.deliveryConfirmationTarget.statusOnly=true;
  h.press("9");
  assert.equal(h.code(),"4827");
});

test("carimbo mostra só o que falta, sem impor ordem e sem executar texto do cliente",()=>{
  const h=harness({current:[order("3134"),order("3135",{customer_name:"<img src=x onerror=alert(1)>"}),
    order("3136",{state:"CANCELLED"}),order("3137",{state:"VERIFIED"}),order("3138"),order("3139",{state:"RECONCILING"})]});
  h.context.confirmedIfoodDeliveries.add("3134").add("3138");
  h.context.showDeliveryDone({orderId:"3134",displayId:"3134"});
  assert.equal(h.fields.deliveryDoneTitle.textContent,"Faltam 2 entregas");
  assert.match(h.fields.deliveryDoneTime.textContent,/^sexta,? (?:às )?20:41$/);
  const list=h.fields.deliveryDoneList.innerHTML;
  assert.deepEqual([...list.matchAll(/data-order-id="(\d+)"/g)].map(x=>x[1]),["3135","3139"]);
  assert.ok(!list.includes("<img"));
  assert.match(list,/Aguardando o iFood/);
  assert.equal(h.fields.deliveryDoneAddress.textContent,"Rua dos Ipês, 87 · Vila Nova");
});

test("última entrega conta a saída inteira, mesmo depois que ela vai para as concluídas",()=>{
  const h=harness({current:[order("3134")]});
  const finished=["3135","3137"].map(id=>order(id,{state:"CONCLUDED",platform:"anotaai"}));
  h.context.courierDeliveriesNow.completed=[...finished,order("3001",{state:"CONCLUDED",departed_at:"2026-12-18T20:00:00.000Z"})];
  h.context.confirmedIfoodDeliveries.add("3134");
  h.context.showDeliveryDone({orderId:"3134",displayId:"3134"});
  assert.equal(h.fields.deliveryDoneText.textContent,"As 3 entregas da saída estão confirmadas.");
  h.context.courierDeliveriesNow.current=[];
  h.context.courierDeliveriesNow.completed.push(order("3134",{state:"CONCLUDED"}));
  h.context.renderDeliveryDone();
  assert.equal(h.fields.deliveryDoneTitle.textContent,"Era a última");
  assert.equal(h.fields.deliveryDoneText.textContent,"As 3 entregas da saída estão confirmadas.");
});

test("entrega cancelada na saída não é contada como confirmada",()=>{
  const h=harness({current:[order("3134"),order("3135",{state:"CANCELLED"})]});
  h.context.confirmedIfoodDeliveries.add("3134");
  h.context.showDeliveryDone({orderId:"3134",displayId:"3134"});
  assert.equal(h.fields.deliveryDoneText.textContent,"Nenhuma entrega pendente nesta saída.");
});

test("caixa avisado não recebe o carimbo de entregue",()=>{
  const h=harness();
  h.context.showDeliveryDone({orderId:"3134",displayId:"3134"},"Caixa avisado. A entrega continua pendente.");
  assert.ok(h.fields.deliveryDoneModal.classList.contains("avisado"));
  assert.equal(h.fields.deliveryDoneText.textContent,"A entrega continua pendente.");
  assert.match(css,/#deliveryDoneModal\.avisado \.comanda-area-carimbo\{display:none\}/);
});

function anotaHarness({payment=null,api}={}){
  const h=harness({current:[order("412",{platform:"anotaai",state:"WAITING_CONFIRMATION",payment}),order("3134")]});
  const calls=[];let refreshes=0;
  Object.assign(h.context,{api:async(url,options)=>{calls.push({url,options});return api?api():{ok:true,message:"Entrega Anota AI confirmada."}},
    queueCourierResourceRefresh:()=>{refreshes++},setTimeout(){},clearTimeout(){},courierDeliveryFeedbackTimer:null,
    moneyBRL:value=>"R$ "+Number(value).toFixed(2).replace(".",",")});
  const from=html.indexOf("async function confirmAnotaAiDelivery("),to=html.indexOf("// Comanda da entrega: só aparência.",from);
  assert.ok(from!==-1&&to>from);
  vm.runInContext("const anotaAiConfirmationsInFlight=new Set();let anotaAiConfirmationTarget=null;\n"+html.slice(from,to),h.context);
  return {...h,calls,refreshes:()=>refreshes};
}

test("Anota AI abre a comanda sem código e só confirma no segundo toque",async()=>{
  const h=anotaHarness();
  await h.context.confirmAnotaAiDelivery("412","412");
  assert.equal(h.calls.length,0);
  assert.equal(h.fields.anotaConfirmModal.style.display,"grid");
  assert.equal(h.fields.anotaConfirmMain.textContent,"Sem código");
  await Promise.all([h.context.sendAnotaAiConfirmation(),h.context.sendAnotaAiConfirmation()]);
  assert.deepEqual(h.calls.map(x=>x.url),["/api/courier/anotaai/orders/412/confirm-delivery"]);
  assert.equal(h.fields.anotaConfirmModal.style.display,"none");
  assert.equal(h.fields.deliveryDoneModal.style.display,"grid");
  assert.equal(h.fields.deliveryDoneTitle.textContent,"Falta 1 entrega");
  assert.equal(h.refreshes(),1);
});

test("Anota AI mostra o valor somente quando há cobrança na entrega",async()=>{
  const h=anotaHarness({payment:{collect_on_delivery:true,amount:72.5,method:"Dinheiro"}});
  await h.context.confirmAnotaAiDelivery("412","412");
  assert.equal(h.fields.anotaConfirmAsk.textContent,"Cobrar na entrega");
  assert.equal(h.fields.anotaConfirmMain.textContent,"R$ 72,50");
  assert.equal(h.fields.anotaConfirmHint.textContent,"Dinheiro");
  const paid=anotaHarness({payment:{collect_on_delivery:false,amount:0,method:"Pix"}});
  await paid.context.confirmAnotaAiDelivery("412","412");
  assert.equal(paid.fields.anotaConfirmMain.textContent,"Sem código");
});

test("falha no Anota AI mantém a comanda aberta para tentar de novo",async()=>{
  const h=anotaHarness({api:()=>{throw Error("Sem conexão com o servidor.")}});
  await h.context.confirmAnotaAiDelivery("412","412");
  await h.context.sendAnotaAiConfirmation();
  assert.equal(h.fields.anotaConfirmModal.style.display,"grid");
  assert.equal(h.fields.anotaConfirmBtn.disabled,false);
  assert.equal(h.messages.at(-1),"Sem conexão com o servidor.");
  assert.notEqual(h.fields.deliveryDoneModal?.style.display,"grid");
});

test("comanda leva a logo e não abre o teclado do celular por cima das teclas",()=>{
  for(const id of ["deliveryConfirmModal","anotaConfirmModal","deliveryDoneModal"]){
    const block=html.slice(html.indexOf(`<div id="${id}"`)).slice(0,1200);
    assert.match(block,/aria-label="DespacheFull"/);
    assert.match(block,/brand-symbol\.png[^>]*><img src="\/brand-wordmark\.png/);
    assert.match(block,/comanda-papel\.webp/);
  }
  assert.match(html,/id="deliveryConfirmCode"[^>]*inputmode="none"/);
  assert.match(css,/@media\(prefers-reduced-motion:no-preference\)\{\s*#deliveryConfirmModal\.recusado/);
});
