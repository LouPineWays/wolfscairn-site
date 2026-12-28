// Email Me and contact address checks. Serve the repository on port 8765, then:
//   node check.js OUTPUT_DIR AXE_DIR   (AXE_DIR: a directory where axe-core is installed)
const {chromium} = require('playwright'), fs = require('fs');
const base = 'http://127.0.0.1:8765/', S = process.argv[2];
const axe = fs.readFileSync(require.resolve('axe-core/axe.min.js', {paths: [process.argv[3]]}), 'utf8');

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
      const box = s => document.querySelector(s).getBoundingClientRect();
      const r = s => ({bottom: Math.round(box(s).bottom), height: Math.round(box(s).height)});
      return {w, h, workLink: r('.work .linkedin'), email: r('.work .email'), leadTitle: r('.lead h2 a'),
        titleLefts: [...document.querySelectorAll('.work h2, .email span, .lead h2')].map(e => Math.round(e.getBoundingClientRect().left))};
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
      const outside = [...cta.querySelectorAll('a,h2,p,span,img')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.left < P.left - 1 || r.right > P.right + 1 || r.top < P.top - 1 || r.bottom > P.bottom + 1 || e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0;
      }).map(e => e.tagName);
      return {...a, overflowX: document.documentElement.scrollWidth - innerWidth, outside};
    }, {w, text}));
    if (text === 32 && w === 320) await p.screenshot({path: `${S}/text32-320.png`, fullPage: true});
  }

  // Words broken across lines inside the panel, at widths around the point
  // where the two links sit side by side.
  R.splitWords = [];
  for (const w of [320, 390, 640, 700, 768, 800, 1024, 1280]) for (const text of [16, 32]) {
    const p = await open(vp(w));
    await p.addStyleTag({content: `html{font-size:${text}px}`});
    R.splitWords.push(await p.evaluate(a => {
      const cta = document.querySelector('.work'), split = [];
      const walk = document.createTreeWalker(cta, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) for (const m of n.data.matchAll(/\S+/g)) {
        const r = document.createRange();
        r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        if (new Set([...r.getClientRects()].map(c => Math.round(c.top))).size > 1) split.push(m[0]);
      }
      return {...a, layout: getComputedStyle(cta).display === 'flex' ? 'beside' : 'stacked', height: Math.round(cta.getBoundingClientRect().height), split};
    }, {w, text}));
  }

  R.axe = {};
  for (const [page, w] of [['index.html', 1280], ['index.html', 320], ['privacy.html', 390], ['wordburner-privacy.html', 390]]) {
    const p = await open(vp(w), page);
    await p.addScriptTag({content: axe});
    R.axe[`${page}@${w}`] = await p.evaluate(async () => (await window.axe.run(document, {runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']})).violations.map(v => v.id + ': ' + v.nodes.map(n => n.target.join(' ')).join(', ')));
  }

  R.tab = {};
  for (const w of [1280, 320]) {
    const p = await open(vp(w));
    R.tab[w] = [];
    for (let i = 0; i < 3; i++) {
      await p.keyboard.press('Tab');
      R.tab[w].push(await p.evaluate(() => {
        const e = document.activeElement, s = getComputedStyle(e);
        return `${e.textContent.replace(/\s+/g, ' ').trim()} | ${e.getAttribute('href')} | outline ${s.outlineStyle} ${s.outlineWidth} offset ${s.outlineOffset}`;
      }));
      if (i < 2) await p.locator('.work').screenshot({path: `${S}/focus-${['work', 'email'][i]}-${w}.png`});
    }
    R.aria = await p.locator('.work').ariaSnapshot();
  }

  // Pointer and keyboard activation. The LinkedIn page is stubbed. A mailto
  // link opens no page here, so what is observed is the click reaching it.
  R.activate = [];
  for (const sel of ['.work .linkedin', '.work .email']) for (const how of ['click', 'Enter']) {
    const p = await open(vp(390));
    await p.context().route(/^https:/, r => r.fulfill({body: 'stub', contentType: 'text/html'}));
    await p.evaluate(() => document.addEventListener('click', e => {
      window.hit = e.target.closest('a')?.getAttribute('href');
      e.preventDefault();
    }));
    if (how === 'Enter') { await p.focus(sel); await p.keyboard.press('Enter'); }
    else await p.click(sel);
    R.activate.push(`${sel} ${how}: ${await p.evaluate(() => window.hit)}`);
  }

  for (const scheme of ['light', 'dark']) {
    const p = await open(vp(1280, 800, {forcedColors: 'active', colorScheme: scheme}));
    await p.screenshot({path: `${S}/forced-colors-${scheme}.png`});
  }

  R.addresses = {};
  for (const pg of ['index.html', 'privacy.html', 'wordburner-privacy.html']) {
    const p = await open(vp(390), pg);
    R.addresses[pg] = await p.evaluate(() => ({
      mail: [...document.querySelectorAll('a[href^="mailto:"]')].map(a => `${a.textContent.trim()} -> ${a.getAttribute('href')}`),
      oldAddress: document.documentElement.outerHTML.replace(/<wbr>/g, '').includes('wolfscairn@gmail')}));
  }

  {
    const c = await b.newContext(), p = await c.newPage(), q = [];
    p.on('request', r => q.push(r.url().replace(base, '')));
    await p.goto(base, {waitUntil: 'networkidle'});
    R.requests = q;
  }
  {
    const p = await open();
    for (const x of await p.$$('summary')) await x.click();
    R.disclosuresOpen = await p.$$eval('details', d => d.filter(e => e.open).length);
    R.videoButton = await p.locator('#wb-video button').count();
    R.footerLinks = await p.$$eval('footer a', x => x.map(a => a.getAttribute('href')));
  }

  await b.close();
  fs.writeFileSync(`${S}/results.json`, JSON.stringify(R, null, 1));
  console.log(JSON.stringify(R, null, 1));
})();
