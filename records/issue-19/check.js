const { chromium } = require('playwright');
const out=__dirname; // run from the repository root
(async()=>{
 const b=await chromium.launch();
 for (const [name,w,h] of [['desktop',1280,900],['mobile',320,700]]) {
  const p=await b.newPage({viewport:{width:w,height:h},deviceScaleFactor:2});
  await p.goto('file://'+process.cwd()+'/index.html');
  const d=p.locator('details').filter({hasText:/About (Build It How You Want It|Loop-Dee-Loup)/});
  const n=await d.count(); const r={name,n,checks:[]};
  for(let i=0;i<n;i++){
   const e=d.nth(i),s=e.locator('summary'); const open=()=>e.evaluate(x=>x.open);
   const c=[];
   await s.click(); c.push(await open()); await s.click(); c.push(!(await open()));
   await s.focus(); await p.keyboard.press('Enter'); c.push(await open()); await p.keyboard.press('Space'); c.push(!(await open()));
   r.checks.push(c);
  }
  for(let i=0;i<n;i++) await d.nth(i).locator('summary').click();
  r.overflow=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  const t=await p.evaluate(()=>document.body.textContent);
  r.gone=!/An interactive exercise that helps|Start at the end you want/.test(t);
  await p.screenshot({path:`${out}/expanded-${w}.png`,fullPage:true});
  console.log(JSON.stringify(r)); await p.close();
 }
 await b.close();
})();
