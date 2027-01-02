/**
 * 26 — the front page's net worth is the engine's net worth.
 *
 * The page took its prices from Yahoo through free relay sites. On 26 Dec 2026 every one of them refused, and the
 * page then showed the prices and exchange rates typed into it months earlier: S$320k too much, with no warning.
 * It now starts from the closes this site publishes. This runs the page's own code on those files.
 */
const fs = require('fs'), path = require('path'), vm = require('vm');
module.exports = {
  name: '26-front-page',
  async run(ctx) {
    const html = fs.readFileSync(path.join(ctx.root, 'index.html'), 'utf8'), js = /<script>\n([\s\S]*?)<\/script>/.exec(html)[1];
    const fn = name => { const a = js.search(new RegExp(`(async )?function ${name}\\(`)); if (a < 0) throw new Error(name + ' is gone from index.html'); return js.slice(a, js.indexOf('\n}', a) + 2); };
    const h0 = js.search(/^const H\s*=\s*\[/m), H = js.slice(h0, js.indexOf('\n];', h0) + 3), FX = (/^const FX\s*=\s*\{.*$/m.exec(js) || [])[0];
    if (h0 < 0 || !FX) throw new Error('the holdings or exchange-rate table is gone from index.html');
    const load = async down => {
      const box = { AbortSignal, TextEncoder, TextDecoder, console, Date, fetch: async u => { const f = u.replace(/\?.*/, ''); if (down) throw new Error('offline'); return { ok: true, json: async () => ctx.read(f.replace('data/', '')) }; } };
      box.window = box; vm.createContext(box);
      vm.runInContext(fs.readFileSync(path.join(ctx.root, 'common.js'), 'utf8'), box);
      await vm.runInContext(`${H}\n${FX}\nconst pd={}; let pricesAsOf=null;\n${fn('applyHistory')}\n${fn('primeFromSite')}\n${fn('valSGD')}\nprimeFromSite()`, box);
      return code => vm.runInContext(code, box);
    };
    ctx.run('valuate.js');
    const v = ctx.read('valuation.json'), book = ctx.read('book.json'), page = await load(false);
    const marks = book.holdings.filter(h => h.mark && h.mark.private).map(h => [h.id, h.manualNative]);
    page(`for (const [id,x] of ${JSON.stringify(marks)}) H.find(h=>h.id===id).manualNative=x`);
    const nav = page('H.reduce((s,h)=>s+valSGD(h),0)');
    ctx.check('with no live quotes, and once unlocked, the page adds up to the engine\'s net worth', Math.abs(nav - v.navSGD) < 1, `page ${nav.toFixed(2)} vs engine ${v.navSGD}`);
    ctx.check('every priced line has a dated close; none falls back to a typed-in value', page('H.filter(h=>h.yf&&!(pd[h.t]&&pd[h.t].price>0&&pd[h.t].asOf)).length') === 0 && page('pricesAsOf') === v.asOf, `${page('pricesAsOf')} vs ${v.asOf}`);
    let threw = null; try { await load(true); } catch (e) { threw = e.message; }
    ctx.check('if the site\'s own files cannot be read either, the page still opens', threw === null, threw || '');
    ctx.check('the first draw waits for these prices, so the old number never flashes up', /primeFromSite\(\)\.catch\(\(\)=>\{\}\)\.then\(\(\)=>\{renderAll\(\)/.test(js) && !/\{renderAll\(\);loadPrivateMarks\(\);setTimeout/.test(js));
  },
};
