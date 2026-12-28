import fs from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";
import { chromium, webkit, devices } from "playwright";

const html=fs.readFileSync(new URL("../public/index.html",import.meta.url));
const types={css:"text/css",png:"image/png",webp:"image/webp",svg:"image/svg+xml",js:"application/javascript"};
const shots=process.env.SMOKE_SHOTS;
const server=http.createServer((req,res)=>{
  if(req.url==="/"){
    res.writeHead(200,{"content-type":"text/html"});
    return res.end(html);
  }
  if(req.url==="/socket.io/socket.io.js"){
    res.writeHead(200,{"content-type":"application/javascript"});
    return res.end("window.io=()=>({on(){},connect(){},disconnect(){},connected:false});");
  }
  const name=new URL(req.url,"http://local").pathname.slice(1),type=types[name.split(".").pop()];
  if(type&&/^[\w-]+\.\w+$/.test(name)&&fs.existsSync(new URL("../public/"+name,import.meta.url))){
    res.writeHead(200,{"content-type":type});
    return res.end(fs.readFileSync(new URL("../public/"+name,import.meta.url)));
  }
  res.writeHead(req.url==="/api/public/config"?200:401,{"content-type":"application/json"});
  res.end(req.url==="/api/public/config"?'{"environment":"test"}':'{"code":"SESSION_EXPIRED"}');
});

async function smoke(engine,device){
  const browser=await engine.launch();
  try {
    const context=await browser.newContext({...devices[device],serviceWorkers:"block"});
    const page=await context.newPage();
    const errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await context.route("https://**",route=>route.abort());
    const requests=new Map();
    await page.route("**/api/courier/**",async route=>{
      const path=new URL(route.request().url()).pathname;
      requests.set(path,(requests.get(path)||0)+1);
      if(path.endsWith("/verify-delivery")){
        if(path.includes("/valid/"))return route.fulfill({json:{verified:true}});
        if(path.includes("/network/"))return route.abort("failed");
        return route.fulfill({status:422,json:{code:"DELIVERY_CODE_INVALID",error:"Código incorreto."}});
      }
      if(path.endsWith("/confirmation")){
        if(path.includes("/network/"))return route.fulfill({json:{verified:true,state:"CONCLUDED"}});
        return route.fulfill({json:{verified:false,state:"FAILED",retry_allowed:true}});
      }
      return route.fulfill({status:503,json:{error:"Painel indisponível"}});
    });

    await page.goto("http://127.0.0.1:"+server.address().port,{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.querySelector("#deliveryConfirmForm")?.onsubmit&&
      document.querySelector("#sessionBoot").classList.contains("hidden"));
    await page.evaluate(()=>{me={role:"courier",id:1}});
    async function open(order,display){
      await page.evaluate(([order,display])=>openDeliveryConfirmModal(order,display),[order,display]);
      await page.locator("#deliveryConfirmCode").fill("1234");
    }
    const modal=page.locator("#deliveryConfirmModal");
    const button=page.locator("#deliveryConfirmBtn");
    const feedback=page.locator("#courierDeliveryFeedback");

    await open("valid","101");
    const dashboard=page.waitForResponse(response=>response.url().endsWith("/api/courier/dashboard"));
    assert.equal(await page.evaluate(()=>{
      const form=document.querySelector("#deliveryConfirmForm");
      for(let i=0;i<5;i++)form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));
      return document.querySelector("#deliveryConfirmBtn").disabled;
    }),true);
    await modal.waitFor({state:"hidden"});
    assert.match(await feedback.textContent(),/Entrega #101 confirmada/);
    assert.equal(requests.get("/api/courier/ifood/orders/valid/verify-delivery"),1);
    assert.equal((await dashboard).status(),503);

    await open("invalid","102");
    await button.click();
    await page.waitForFunction(()=>document.querySelector("#deliveryConfirmMsg").textContent.includes("Código incorreto."));
    assert.equal(await button.isEnabled(),true);
    await page.evaluate(()=>closeDeliveryConfirmModal());

    await open("network","103");
    await button.click();
    await modal.waitFor({state:"hidden"});
    assert.match(await feedback.textContent(),/Entrega #103 confirmada/);
    assert.equal(requests.get("/api/courier/ifood/orders/network/verify-delivery"),1);
    assert.equal(requests.get("/api/courier/ifood/orders/network/confirmation"),1);
    assert.deepEqual(errors,[]);
    console.log("IFOOD_CONFIRMATION_MOBILE_PASS",JSON.stringify({engine:engine.name(),device,scenarios:3}));
  } finally {
    await browser.close();
  }
}

// A comanda precisa caber e ser tocável em cada aparelho, com papel, logo e botão principal na tela.
async function ticket(engine,device,viewport){
  const browser=await engine.launch();
  try {
    const context=await browser.newContext({...devices[device],...(viewport?{viewport}:{}),serviceWorkers:"block",locale:"pt-BR"});
    const page=await context.newPage();
    const errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await context.route("https://**",route=>route.abort());
    let rejected=true;
    await page.route("**/api/courier/**",async route=>{
      const path=new URL(route.request().url()).pathname;
      if(path.endsWith("/confirm-delivery"))return route.fulfill({json:{ok:true,message:"Entrega Anota AI confirmada."}});
      if(path.endsWith("/verify-delivery")){
        if(rejected){rejected=false;return route.fulfill({status:422,json:{code:"DELIVERY_CODE_INVALID",error:"Código incorreto. Confira com o cliente e tente novamente."}})}
        return route.fulfill({json:{verified:true}});
      }
      return route.fulfill({status:503,json:{error:"Painel indisponível"}});
    });
    await page.goto("http://127.0.0.1:"+server.address().port,{waitUntil:"load"});
    await page.waitForFunction(()=>document.querySelector("#sessionBoot").classList.contains("hidden"));
    await page.evaluate(()=>{
      me={role:"courier",id:1};
      const order=(order_id,customer_name,street,number,extra={})=>({order_id,display_id:order_id,customer_name,departed_at:"2026-12-18T22:55:06.000Z",
        platform:"ifood",state:"WAITING_CODE",address_parts:{street,number,neighborhood:"Vila Nova"},...extra});
      courierDeliveriesNow={pending:[],completed:[],current:[order("3134","Pedro","Rua dos Ipês","87"),
        order("412","Marina","Rua das Orquídeas","76",{platform:"anotaai",state:"WAITING_CONFIRMATION",payment:{collect_on_delivery:true,amount:72.5,method:"Dinheiro"}}),
        order("3137","Lucas","Rua do Sol","32")]};
    });
    const label=[engine.name(),device.replace(/\W+/g,"-"),viewport?viewport.width+"x"+viewport.height:""].filter(Boolean).join("_");
    let step=0;
    // Lê a foto da tela: papel amarelado, serrilha recortada, furos, botão vermelho e carimbo de fato desenhados.
    async function look(id,name,{button,stamp}={}){
      const shot=await page.screenshot(shots?{path:`${shots}/${label}_${++step}_${name}.png`}:{});
      const seen=await page.evaluate(async([id,button,data])=>{
        const img=new Image();img.src="data:image/png;base64,"+data;await img.decode();
        const k=img.width/innerWidth,c=document.createElement("canvas");c.width=img.width;c.height=img.height;
        const g=c.getContext("2d");g.drawImage(img,0,0);
        const at=(x,y)=>[...g.getImageData(Math.round(x*k),Math.round(y*k),1,1).data].slice(0,3);
        const box=document.querySelector(id+" .modal-box"),s=box.querySelector(".comanda-folha").getBoundingClientRect();
        const dark=p=>p[0]+p[1]+p[2]<120,top=box.querySelector(".comanda-topo").getBoundingClientRect();
        let teeth=0,last=null;
        for(let x=s.left+4;x<s.right-4;x+=1/k){const d=dark(at(x,s.bottom-3));if(last!==null&&d!==last)teeth++;last=d}
        const area=box.querySelector(".comanda-area-carimbo")?.getBoundingClientRect();let ink=0;
        if(area)for(let y=area.top;y<area.bottom;y+=2)for(let x=area.left;x<area.right;x+=2){const p=at(x,y);if(p[0]>110&&p[1]<60&&p[2]<60)ink++}
        const b=button&&[...box.querySelectorAll("button")].find(e=>e.textContent.trim()===button).getBoundingClientRect();
        return {paper:at(s.left+s.width*.62,top.top+top.height*.5),outside:at(s.left/2,s.top+40),hole:at(s.left+4,top.bottom),teeth,ink,button:b&&at(b.left+14,b.top+b.height/2)};
      },[id,button,shot.toString("base64")]);
      const text=label+" "+name+" "+JSON.stringify(seen),[r,gr,bl]=seen.paper;
      assert.ok(r>190&&gr>155&&bl>85&&r-bl>45,"papel amarelado: "+text);
      assert.ok(seen.outside.every(v=>v<20),"fundo preto: "+text);
      assert.ok(seen.hole.every(v=>v<40),"furo da comanda: "+text);
      assert.ok(seen.teeth>=30,"serrilha do rodapé: "+text);
      if(button)assert.ok(seen.button[0]>200&&seen.button[1]<60&&seen.button[2]<75,"botão vermelho: "+text);
      if(stamp)assert.ok(seen.ink>400,"carimbo: "+text);
      console.log("COMANDA_VISTA",text);
    }
    async function check(id,name,buttons,colors){
      await page.waitForTimeout(500);
      await look(id,name,colors);
      const problems=await page.evaluate(([id,buttons])=>{
        const box=document.querySelector(id+" .modal-box"),out=[];
        for(const img of box.querySelectorAll("img"))if(!img.naturalWidth||!img.getBoundingClientRect().height)out.push("imagem "+img.src);
        const sheet=box.querySelector(".comanda-folha").getBoundingClientRect();
        if(sheet.width<280||sheet.height<120||sheet.right>innerWidth)out.push("papel "+Math.round(sheet.width)+"x"+Math.round(sheet.height));
        if(getComputedStyle(box).backgroundColor!=="rgb(5, 6, 8)")out.push("fundo "+getComputedStyle(box).backgroundColor);
        for(const text of buttons){
          const button=[...box.querySelectorAll("button")].find(x=>x.textContent.trim()===text&&x.getClientRects().length);
          const r=button?.getBoundingClientRect();
          if(!r||r.height<44||r.bottom>innerHeight+1||r.top<0||r.right>innerWidth+1)out.push("botão "+text+" "+JSON.stringify(r));
          else if(!button.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)))out.push("botão coberto "+text);
        }
        if(document.documentElement.scrollWidth>innerWidth)out.push("rolagem lateral");
        return out;
      },[id,buttons]);
      assert.deepEqual(problems,[],label+" "+name);
    }
    const key=async digits=>{for(const digit of digits)await page.locator(".comanda-teclado button",{hasText:digit}).first().tap()};
    const keys=["1","2","3","4","5","6","7","8","9","0","Limpar"];
    await page.evaluate(()=>openDeliveryConfirmModal("3134","3134"));
    await check("#deliveryConfirmModal","vazia",[...keys,"Digite o código"]);
    await key("4872");
    assert.equal(await page.locator("#deliveryConfirmCode").inputValue(),"4872");
    await check("#deliveryConfirmModal","digitada",[...keys,"Confirmar entrega"],{button:"Confirmar entrega"});
    await page.locator("#deliveryConfirmBtn").tap();
    await page.waitForFunction(()=>document.querySelector("#deliveryConfirmModal").classList.contains("recusado"));
    await check("#deliveryConfirmModal","recusada",[...keys,"Acionar caixa","Digite de novo"]);
    await key("4827");
    assert.equal(await page.locator("#deliveryConfirmCode").inputValue(),"4827");
    await page.locator("#deliveryConfirmBtn").tap();
    await page.locator("#deliveryDoneModal").waitFor({state:"visible"});
    assert.equal(await page.locator("#deliveryDoneTitle").textContent(),"Faltam 2 entregas");
    await check("#deliveryDoneModal","entregue",["Voltar para a rota"],{stamp:true});
    await page.getByRole("button",{name:"Voltar para a rota"}).tap();
    await page.evaluate(()=>confirmAnotaAiDelivery("412","412"));
    await check("#anotaConfirmModal","anotaai",["Confirmar entrega","Ainda não entreguei"],{button:"Confirmar entrega"});
    assert.match(await page.locator("#anotaConfirmMain").textContent(),/R\$\s72,50/);
    await page.locator("#anotaConfirmBtn").tap();
    await page.locator("#deliveryDoneModal").waitFor({state:"visible"});
    assert.equal(await page.locator("#deliveryDoneTitle").textContent(),"Falta 1 entrega");
    assert.deepEqual(errors,[]);
    console.log("COMANDA_MOBILE_PASS",label);
  } finally {
    await browser.close();
  }
}

await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
try {
  await smoke(chromium,"Pixel 7");
  await smoke(webkit,"iPhone 14");
  await ticket(chromium,"Pixel 7");
  await ticket(chromium,"Pixel 7",{width:360,height:640});
  await ticket(webkit,"iPhone 14");
  await ticket(webkit,"iPhone 14",{width:390,height:844});
  await ticket(webkit,"iPhone 14",{width:375,height:667});
  await ticket(webkit,"iPhone 14 Pro Max");
} finally {
  server.close();
}
