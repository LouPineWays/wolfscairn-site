// Work With Me CTA checks. Serve the repository on port 8765, then:
//   node check.js OUTPUT_DIR AXE_DIR   (AXE_DIR: a directory where axe-core is installed)
const {chromium} = require('playwright'), fs = require('fs');
const base = 'http://127.0.0.1:8765/', S = process.argv[2];
const axe = fs.readFileSync(require.resolve('axe-core/axe.min.js', {paths: [process.argv[3]]}), 'utf8');
const URL_ = 'https://www.linkedin.com/services/page/5945a1349575993b87/';

(async () => {
  const b = await chromium.launch(), R = {};
  const open = async (o = {}, page = 'index.html') => {
    const c = await b.newContext({reducedMotion: 'reduce', ...o});
    const p = await c.newPage();
    await p.goto(base + page, {waitUntil: 'networkidle'});
    return p;
  };
  const vp = (w, h = 800, x = {}) => ({viewport: {width: w, height: h}, ...x});

  R.firstScreen = [];
  for (const [w, h] of [[320, 568], [390, 844], [1280, 800]]) {
    const p = await open(vp(w, h, w < 400 ? {deviceScaleFactor: 2} : {}));
    R.firstScreen.push(await p.evaluate(([w, h]) => {
      const bottom = s => Math.round(document.querySelector(s).getBoundingClientRect().bottom);
      const height = s => Math.round(document.querySelector(s).getBoundingClientRect().height);
      return {w, h, ctaBottom: bottom('.work'), leadTitleBottom: bottom('.lead h2'), ctaHeight: height('.work'), leadHeight: height('.lead')};
    }, [w, h]));
    await p.screenshot({path: `${S}/first-screen-${w}.png`});
    await p.screenshot({path: `${S}/full-${w}.png`, fullPage: true});
  }

  R.layout = [];
  for (const w of [320, 390, 768, 1280]) for (const text of [16, 32]) {
    const p = await open(vp(w));
    await p.addStyleTag({content: `html{font-size:${text}px}`});
    R.layout.push(await p.evaluate(a => {
      const cta = document.querySelector('.work'), P = cta.getBoundingClientRect();
      const outside = [...cta.querySelectorAll('a,h2,p,svg')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.left < P.left - 1 || r.right > P.right + 1 || r.top < P.top - 1 || r.bottom > P.bottom + 1 || e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0;
      }).map(e => e.tagName);
      return {...a, overflowX: document.documentElement.scrollWidth - innerWidth, outside};
    }, {w, text}));
    if (text === 32 && w === 320) await p.screenshot({path: `${S}/text32-320.png`, fullPage: true});
  }

  R.axe = {};
  for (const w of [1280, 320]) {
    const p = await open(vp(w));
    await p.addScriptTag({content: axe});
    R.axe[w] = await p.evaluate(async () => (await window.axe.run(document, {runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']})).violations.map(v => v.id + ': ' + v.nodes.map(n => n.target.join(' ')).join(', ')));
  }

  {
    const p = await open(vp(1280));
    R.href = await p.getAttribute('.work a', 'href');
    R.hrefExact = R.href === URL_;
    R.tab = [];
    for (let i = 0; i < 3; i++) {
      await p.keyboard.press('Tab');
      R.tab.push(await p.evaluate(() => {
        const e = document.activeElement, s = getComputedStyle(e);
        return `${e.textContent.replace(/\s+/g, ' ').trim()} | outline ${s.outlineStyle} ${s.outlineWidth} offset ${s.outlineOffset}`;
      }));
      if (i === 0) await p.locator('.work').screenshot({path: `${S}/focus-1280.png`});
    }
    R.aria = await p.locator('.work').ariaSnapshot();
    R.orderOfTitles = await p.$$eval('h2', x => x.map(e => e.textContent.trim()));
    R.footerProfileLink = await p.$$eval('footer a', x => x.map(a => a.href).filter(h => h.includes('linkedin')));
  }

  // Pointer and keyboard activation, with the external page stubbed.
  R.activate = [];
  for (const how of ['click-left', 'click-right', 'Enter']) {
    const p = await open(vp(390));
    await p.context().route(/^https:/, r => r.fulfill({body: 'stub', contentType: 'text/html'}));
    if (how === 'Enter') {
      await p.focus('.work a');
      await Promise.all([p.waitForURL(/^https/), p.keyboard.press('Enter')]);
    } else {
      const r = await p.locator('.work a').boundingBox();
      await Promise.all([p.waitForURL(/^https/), p.mouse.click(how === 'click-left' ? r.x + 20 : r.x + r.width - 20, r.y + r.height / 2)]);
    }
    R.activate.push(`${how}: ${p.url()}`);
  }

  for (const scheme of ['light', 'dark']) {
    const p = await open(vp(1280, 800, {forcedColors: 'active', colorScheme: scheme}));
    await p.screenshot({path: `${S}/forced-colors-${scheme}.png`});
  }

  {
    const c = await b.newContext(), p = await c.newPage(), q = [];
    p.on('request', r => q.push(r.url().replace(base, '')));
    await p.goto(base, {waitUntil: 'networkidle'});
    R.requests = q;
  }
  {
    const p = await open();
    const s = await p.$$('summary');
    for (const x of s) await x.click();
    R.disclosuresOpen = await p.$$eval('details', d => d.filter(e => e.open).length);
    R.videoButton = await p.locator('#wb-video button').count();
  }
  R.privacy = [];
  for (const pg of ['privacy.html', 'wordburner-privacy.html']) {
    const p = await open(vp(390), pg);
    R.privacy.push(`${pg}: ${await p.title()}`);
  }

  await b.close();
  fs.writeFileSync(`${S}/results.json`, JSON.stringify(R, null, 1));
  console.log(JSON.stringify(R));
})();
