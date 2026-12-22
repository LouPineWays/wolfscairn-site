const {chromium}=require('playwright');
(async()=>{const b=await chromium.launch(),p=await b.newPage({reducedMotion:'reduce'}),bad=[];
await p.goto('http://127.0.0.1:8765/');
for(const fs of [16,24,32]) for(const open of [false,true]){await p.evaluate(([fs,o])=>{document.documentElement.style.fontSize=fs+'px';document.querySelectorAll('details').forEach(d=>d.open=o)},[fs,open]);
for(let w=280;w<=1400;w++){await p.setViewportSize({width:w,height:800});const n=await p.evaluate(()=>{const o=document.documentElement.scrollWidth-innerWidth;let hit=0;for(const a of document.querySelectorAll('.offering')){const s=a.querySelector('summary').getBoundingClientRect();for(const e of a.querySelectorAll('.art,h2 a,.tag')){const r=e.getBoundingClientRect();if(r.left<s.right-1&&s.left<r.right-1&&r.top<s.bottom-1&&s.top<r.bottom-1)hit++}}return [o,hit]});if(n[0]>0||n[1])bad.push([fs,open,w,...n])}}
console.log('sweep failures',bad.length,JSON.stringify(bad.slice(0,8)));await b.close()})();
