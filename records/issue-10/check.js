const {chromium}=require('playwright'), fs=require('fs');
const base='http://127.0.0.1:8765/', S=process.argv[2];
const axe=fs.readFileSync(__dirname+'/node_modules/axe-core/axe.min.js','utf8');
(async()=>{
 const b=await chromium.launch(), R={};
 const open=async(o={},page='index.html')=>{const c=await b.newContext(o);const p=await c.newPage();await p.goto(base+page);return p};
 // axe
 R.axe={};
 for(const [pg,exp,w] of [['index.html',false,1280],['index.html',true,1280],['index.html',true,320],['privacy.html',false,1280],['wordburner-privacy.html',false,320]]){
  const p=await open({viewport:{width:w,height:800},reducedMotion:'reduce'},pg);
  if(exp) await p.$$eval('details',d=>d.forEach(e=>e.open=true));
  await p.addScriptTag({content:axe});
  const r=await p.evaluate(async()=>{const r=await axe.run(document,{runOnly:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']});return {violations:r.violations.map(v=>v.id+': '+v.nodes.map(n=>n.target.join(' ')).join(', ')),passes:r.passes.length,incomplete:r.incomplete.map(v=>v.id+' x'+v.nodes.length)}});
  R.axe[`${pg} ${w}${exp?' expanded':''}`]=r;
 }
 // contrast
 const L=h=>{const c=[1,3,5].map(i=>parseInt(h.substr(i,2),16)/255).map(v=>v<=.03928?v/12.92:((v+.055)/1.055)**2.4);return .2126*c[0]+.7152*c[1]+.0722*c[2]};
 const cr=(a,b)=>+((Math.max(L(a),L(b))+.05)/(Math.min(L(a),L(b))+.05)).toFixed(2);
 R.contrast={'text on panel':cr('#e7edf2','#15191e'),'muted on panel':cr('#9caab5','#15191e'),'cyan link on panel':cr('#00d9e8','#15191e'),'cyan control edge/focus on panel':cr('#00d9e8','#15191e'),'cyan focus on page':cr('#00d9e8','#090b0d'),'decorative panel edge on page':cr('#303d46','#090b0d')};
 // overflow and split words
 R.layout=[];
 for(const w of [320,390,768,1280]) for(const fs_ of [16,32]) for(const spacing of [false,true]){
  const p=await open({viewport:{width:w,height:w==320?568:800},reducedMotion:'reduce'});
  await p.addStyleTag({content:`html{font-size:${fs_}px}`+(spacing?'*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}p{margin-bottom:2em!important}':'')});
  await p.$$eval('details',d=>d.forEach(e=>e.open=true));
  R.layout.push(await p.evaluate(({w,fs_,spacing})=>{
   const split=[];const tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;
   while(n=tw.nextNode()){if(n.parentElement.closest('script'))continue;for(const m of n.data.matchAll(/[^\s\-–—]+/g)){const r=document.createRange();r.setStart(n,m.index);r.setEnd(n,m.index+m[0].length);if(new Set([...r.getClientRects()].filter(x=>x.width>0).map(x=>Math.round(x.top))).size>1)split.push(m[0])}}
   const clipped=[...document.querySelectorAll('.panel a,.panel summary,.panel button,.panel p,.panel h2,.panel li')].filter(e=>{const r=e.getBoundingClientRect(),P=e.closest('.panel').getBoundingClientRect();return r.width&&(r.left<P.left-1||r.right>P.right+1)}).length;
   return {w,text:fs_,spacing,overflowX:document.documentElement.scrollWidth-innerWidth,outsidePanel:clipped,splitWords:split,titleBottom:Math.round(document.querySelector('.lead h2').getBoundingClientRect().bottom),viewportH:innerHeight}},{w,fs_,spacing}));
 }
 // keyboard and disclosure
 {const p=await open({viewport:{width:1280,height:800}});
  const order=[];
  for(let i=0;i<30;i++){await p.keyboard.press('Tab');const x=await p.evaluate(()=>{const e=document.activeElement;if(e===document.body)return null;const s=getComputedStyle(e);return `${e.tagName.toLowerCase()} "${e.textContent.trim()}" outline=${s.outlineStyle} ${s.outlineWidth}`});if(!x)break;order.push(x)}
  R.tabOrderCollapsed=order;
  const before=p.url(); R.toggle=[];
  for(const key of ['Enter','Space']){
   for(const s of await p.$$('summary')){await s.focus();await p.keyboard.press(key);const o=await s.evaluate(e=>e.parentElement.open);await p.keyboard.press(key);const c=await s.evaluate(e=>e.parentElement.open);R.toggle.push(`${key} ${await s.textContent()}: open=${o} then open=${c}`)}
  }
  R.urlUnchanged=p.url()===before;
  await (await p.$$('summary'))[1].focus();await p.keyboard.press('Enter');await p.keyboard.press('Tab');
  R.tabAfterExpandLDL=await p.evaluate(()=>document.activeElement.textContent.trim());
  await p.screenshot({path:S+'/focus-1280.png'});
  R.titleLinks=[];
  await p.context().route(/^https:\/\//,r=>r.fulfill({body:'stub',contentType:'text/html'}));
  for(let i=0;i<4;i++){await p.goto(base+'index.html');const a=(await p.$$('.offering h2 a'))[i];await a.focus();await Promise.all([p.waitForURL(/^https/),p.keyboard.press('Enter')]);R.titleLinks.push(p.url())}
 }
 // accessibility tree
 {const p=await open({viewport:{width:1280,height:800}});R.ariaCollapsed=await p.locator('body').ariaSnapshot();
  const c=await p.context().newCDPSession(p);const t=await c.send('Accessibility.getFullAXTree');
  const get=()=>c.send('Accessibility.getFullAXTree').then(t=>t.nodes.filter(n=>n.role?.value==='DisclosureTriangle').map(n=>`${n.name.value} expanded=${n.properties.find(q=>q.name==='expanded')?.value.value}`));
  R.axCollapsed=await get();await p.click('.lead summary');R.axAfterClick=await get();}
 // motion, network, no script
 for(const m of ['reduce','no-preference']){const p=await open({reducedMotion:m});R['animations '+m]=await p.evaluate(()=>document.getAnimations().length)}
 {const c=await b.newContext();const p=await c.newPage();const q=[],bad=[];p.on('request',r=>q.push(r.url().replace(base,'')));p.on('response',r=>r.status()>=400&&bad.push(r.url()));await p.goto(base,{waitUntil:'networkidle'});R.requests=q;R.failed=bad}
 {const p=await open({javaScriptEnabled:false});await p.click('.lead summary');R.noScriptDisclosureOpens=await p.$eval('.lead details',d=>d.open);R.noScriptButtons=await p.$$eval('button',x=>x.length)}
 // video button keeps focus
 {const p=await open();await p.context().route(/youtube/,r=>r.fulfill({body:'x',contentType:'text/html'}));await p.focus('#wb-video button');await p.keyboard.press('Enter');R.videoFocus=await p.evaluate(()=>document.activeElement.tagName+' '+document.activeElement.title)}
 // forced colors, more contrast
 for(const s of ['light','dark']){const p=await open({viewport:{width:1280,height:800},forcedColors:'active',colorScheme:s,reducedMotion:'reduce'});await p.$eval('.lead details',d=>d.open=true);await p.screenshot({path:`${S}/forced-colors-${s}.png`,fullPage:true})}
 await b.close(); console.log(JSON.stringify(R,null,1));
})();
