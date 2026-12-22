// Run with the site served on port 8765 and axe-core resolvable: node check.js OUTPUT_DIR
const {chromium}=require('playwright'), fs=require('fs');
const base='http://127.0.0.1:8765/', S=process.argv[2];
const axe=fs.readFileSync(require.resolve('axe-core/axe.min.js',{paths:[process.cwd()]}),'utf8');
(async()=>{
 const b=await chromium.launch(), R={};
 const open=async(o={},page='index.html')=>{const c=await b.newContext(o);const p=await c.newPage();await p.goto(base+page,{waitUntil:'networkidle'});return p};
 const vp=(w,h=800,x={})=>({viewport:{width:w,height:h},reducedMotion:'reduce',...x});
 const openAll=p=>p.$$eval('details',d=>d.forEach(e=>e.open=true));
 const big=p=>p.addStyleTag({content:'html{font-size:32px}'});
 const shot=(p,n)=>p.screenshot({path:`${S}/${n}.png`,fullPage:true});

 R.axe={};
 for(const [pg,exp,w] of [['index.html',false,1280],['index.html',false,320],['index.html',true,1280],['index.html',true,320],['privacy.html',false,1280],['wordburner-privacy.html',false,320]]){
  const p=await open(vp(w),pg); if(exp) await openAll(p);
  await p.addScriptTag({content:axe});
  R.axe[`${pg} ${w}${exp?' expanded':''}`]=await p.evaluate(async()=>{const r=await axe.run(document,{runOnly:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']});return {violations:r.violations.map(v=>v.id+': '+v.nodes.map(n=>n.target.join(' ')).join(', ')),passes:r.passes.length,incomplete:r.incomplete.map(v=>v.id+' x'+v.nodes.length)}});
 }

 // Widths, text size and text spacing: overflow, clipping, overlaps, split words
 R.layout=[];
 const spacingCss='*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}p{margin-bottom:2em!important}';
 for(const w of [280,320,390,768,1280]) for(const text of [16,32]) for(const spacing of [false,true]) for(const exp of [false,true]){
  const p=await open(vp(w,w<400?568:800));
  await p.addStyleTag({content:`html{font-size:${text}px}`+(spacing?spacingCss:'')});
  if(exp) await openAll(p);
  R.layout.push(await p.evaluate(a=>{
   const box=e=>e.getBoundingClientRect(), hit=(x,y)=>x.left<y.right-1&&y.left<x.right-1&&x.top<y.bottom-1&&y.top<x.bottom-1;
   const split=[];const tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;
   while(n=tw.nextNode()){if(n.parentElement.closest('script,.sr'))continue;for(const m of n.data.matchAll(/[^\s\-–—]+/g)){const r=document.createRange();r.setStart(n,m.index);r.setEnd(n,m.index+m[0].length);if(new Set([...r.getClientRects()].filter(x=>x.width>0).map(x=>Math.round(x.top))).size>1)split.push(m[0])}}
   let outside=0,overlaps=[];
   for(const art of document.querySelectorAll('.offering')){
    const P=box(art), s=box(art.querySelector('summary')), more=art.querySelector('.more');
    for(const e of art.querySelectorAll('a,summary,button,p,h2,li,img')){const r=box(e);if(e.checkVisibility()&&r.width&&(r.left<P.left-1||r.right>P.right+1||r.top<P.top-1||r.bottom>P.bottom+1))outside++}
    for(const e of art.querySelectorAll('.art,h2 a,.tag')) if(hit(box(e),s)) overlaps.push('arrow/'+e.className+e.tagName);
    if(art.querySelector('details').open && box(more).top<s.bottom-1) overlaps.push('arrow/content');
   }
   const sm=[...document.querySelectorAll('summary')].map(e=>[Math.round(box(e).width),Math.round(box(e).height)]);
   return {...a,overflowX:document.documentElement.scrollWidth-innerWidth,outside,overlaps,splitWords:split,arrowSizes:sm,rowHeights:[...document.querySelectorAll('.offering')].map(e=>Math.round(box(e).height)),pageHeight:document.documentElement.scrollHeight,leadTitleBottom:Math.round(box(document.querySelector('.lead h2')).bottom),viewportH:innerHeight}},{w,text,spacing,exp}));
 }

 // Keyboard
 {const p=await open(vp(1280)); const order=[];
  for(let i=0;i<30;i++){await p.keyboard.press('Tab');const x=await p.evaluate(()=>{const e=document.activeElement;if(e===document.body)return null;const s=getComputedStyle(e);return `${e.tagName.toLowerCase()} "${e.textContent.trim()}" outline=${s.outlineStyle} ${s.outlineWidth}`});if(!x)break;order.push(x)}
  R.tabOrderCollapsed=order; const before=p.url(); R.toggle=[];
  for(const key of ['Enter','Space']) for(const s of await p.$$('summary')){await s.focus();await p.keyboard.press(key);const o=await s.evaluate(e=>e.parentElement.open);await p.keyboard.press(key);const c=await s.evaluate(e=>e.parentElement.open);R.toggle.push(`${key} ${await s.textContent()}: open=${o} then open=${c}`)}
  R.urlUnchanged=p.url()===before;
  await (await p.$$('summary'))[1].focus();await p.keyboard.press('Enter');await p.keyboard.press('Tab');
  R.tabAfterExpandLDL=await p.evaluate(()=>document.activeElement.textContent.trim());
  await (await p.$$('summary'))[1].focus(); await shot(p,'focus-arrow-1280');
  await (await p.$$('h2 a'))[1].focus(); await shot(p,'focus-title-1280');
 }
 // Pointer and keyboard: title navigates from collapsed; arrow only toggles
 {R.titleClick=[];R.arrowClick=[];
  for(const w of [1280,320]) for(let i=0;i<4;i++) for(const how of ['click-text','click-mark','Enter']){
   const p=await open(vp(w)); await p.context().route(/^https:\/\//,r=>r.fulfill({body:'stub',contentType:'text/html'}));
   const a=(await p.$$('h2 a'))[i];
   if(how==='Enter'){await a.focus();await Promise.all([p.waitForURL(/^https/),p.keyboard.press('Enter')])}
   else{const rects=await a.evaluate(e=>[...e.getClientRects()].map(r=>({x:r.x,y:r.y,w:r.width,h:r.height})));const r=rects[0];
    const at=how==='click-mark'?await a.evaluate(e=>{const r=document.createRange();r.selectNodeContents(e);const l=[...r.getClientRects()].pop();const fs=parseFloat(getComputedStyle(e).fontSize);return {x:l.right-fs*0.4,y:l.y+l.height/2}}):{x:r.x+8,y:r.y+r.h/2};
    await Promise.all([p.waitForURL(/^https/),p.mouse.click(at.x,at.y)])}
   R.titleClick.push(`${w} ${how}: ${p.url()}`); await p.context().close();
  }
  for(const w of [1280,320]){const p=await open(vp(w)); const u=p.url();
   for(let i=0;i<4;i++){const s=(await p.$$('summary'))[i];await s.click();const st=await p.$$eval('details',d=>d.map(e=>+e.open).join(''));await s.click();R.arrowClick.push(`${w} arrow ${i}: ${st}, closed again=${!(await s.evaluate(e=>e.parentElement.open))}, url unchanged=${p.url()===u}`)}
  }
 }
 // Accessibility tree
 {const p=await open(vp(1280));R.ariaCollapsed=await p.locator('body').ariaSnapshot();
  const c=await p.context().newCDPSession(p);
  const get=()=>c.send('Accessibility.getFullAXTree').then(t=>t.nodes.filter(n=>n.role?.value==='DisclosureTriangle').map(n=>`${n.name.value} expanded=${n.properties.find(q=>q.name==='expanded')?.value.value}`));
  R.axCollapsed=await get();await p.click('.lead summary');R.axAfterClick=await get();}
 for(const m of ['reduce','no-preference']){const p=await open({reducedMotion:m});R['animations '+m]=await p.evaluate(()=>document.getAnimations().length)}
 {const c=await b.newContext();const p=await c.newPage();const q=[],bad=[];p.on('request',r=>q.push(r.url().replace(base,'')));p.on('response',r=>r.status()>=400&&bad.push(r.url()));await p.goto(base,{waitUntil:'networkidle'});R.requests=q;R.failed=bad}
 {const p=await open({javaScriptEnabled:false});await p.click('.lead summary');R.noScriptDisclosureOpens=await p.$eval('.lead details',d=>d.open);R.noScriptButtons=await p.$$eval('button',x=>x.length)}
 // Video: nothing before the button; focus kept; closing the row removes the player
 {const p=await open();const q=[];await p.context().route(/youtube/,r=>{q.push(1);r.fulfill({body:'x',contentType:'text/html'})});
  const s=(await p.$$('summary'))[2];await s.click();const before=q.length;await p.focus('#wb-video button');await p.keyboard.press('Enter');
  const focus=await p.evaluate(()=>document.activeElement.tagName+' '+document.activeElement.title);await s.click();await p.waitForTimeout(100);
  R.video={requestsBeforeButton:before,focus,framesAfterClose:await p.$$eval('iframe',x=>x.length),buttonsAfterClose:await p.$$eval('button',x=>x.length)}}

 // Evidence
 for(const w of [1280,390,320]){const p=await open(vp(w,w<400?568:800));await shot(p,`collapsed-${w}`);await p.screenshot({path:`${S}/first-screen-${w}.png`});await openAll(p);await shot(p,`expanded-${w}`)}
 for(const [i,n] of ['exercise','loop-dee-loup','wordburner','media'].entries()){const p=await open(vp(390));await (await p.$$('summary'))[i].click();await p.mouse.move(0,0);await p.locator('main').screenshot({path:`${S}/one-${n}-390.png`})}
 for(const w of [320,1280]){const p=await open(vp(w,800));await big(p);await shot(p,`text32-${w}`);await openAll(p);await shot(p,`text32-expanded-${w}`)}
 for(const s of ['light','dark']){const p=await open(vp(1280,800,{forcedColors:'active',colorScheme:s}));await shot(p,`forced-colors-${s}`);await openAll(p);await shot(p,`forced-colors-${s}-expanded`)}
 await b.close(); fs.writeFileSync(S+'/results.json',JSON.stringify(R,null,1));
 console.log(JSON.stringify({axe:R.axe,bad:R.layout.filter(l=>l.overflowX>0||l.outside||l.overlaps.length||l.splitWords.length).map(({arrowSizes,rowHeights,...l})=>l),minArrow:Math.min(...R.layout.flatMap(l=>l.arrowSizes.flat())),sample:R.layout.filter(l=>!l.spacing&&!l.exp),rest:{...R,axe:0,layout:0,ariaCollapsed:0}},null,0));
})();
