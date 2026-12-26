#!/usr/bin/env node
/**
 * private-figures.js — keep figures read from the owner's statements out of every public file.
 *
 * data/book.json marks them `private` (statements.js writes them; index.html never gets them). They could
 * still get out two ways, and this file covers both:
 *   1. the exact number appears in a file publish.js may ship              → leaks(), blocks the publish
 *   2. a number that gives the loan away: the ounces of silver are public, so the leverage, or the price or
 *      distance of the margin call, is the loan by arithmetic. The morning research writes brief.json in its
 *      own words, so this is repaired (--fix) rather than left to block a 07:02 run nobody is watching.
 *
 * Usage: node scripts/private-figures.js --fix     repairs data/brief.json; prints how many figures it took out
 */
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), SAID = '(figure in your email)';

/** One sentence at a time, and only about his silver loan: news of other people's margin calls is left alone. */
function redact(text) {
  let n = 0;
  const out = String(text).split(/(?<=[.;!?])(?=\s)/).map(s => {
    if (!/silver|\bloan\b|IBKR|Interactive Brokers/i.test(s)) return s;
    if (/leverag|borrow/i.test(s)) s = s.replace(/(?<![\d.])(\d+(?:\.\d+)?)x(?![a-z])/gi, (m, v) => (['1.4', '1.40', '1.6', '1.60', '1.5'].includes(v) ? m : (n++, SAID)));
    if (/\bcall\b/i.test(s)) s = s.replace(/(\bcall\b[^%$;]{0,40}?)((?:US)?\$\s?\d+(?:\.\d+)?|[-−]?\d+(?:\.\d+)?%)/gi, (m, a) => (n++, a + SAID));
    return s;
  }).join('');
  return { text: out, n };
}
function walk(o, fn) { if (typeof o === 'string') return fn(o); if (Array.isArray(o)) return o.map(x => walk(x, fn)); if (o && typeof o === 'object') { for (const k of Object.keys(o)) o[k] = walk(o[k], fn); } return o; }

/** Where a private figure can be read, by file and line id. The number itself is never in the message. */
function leaks(book, files, read) {
  const secret = book.holdings.filter(h => h.mark && h.mark.private && Math.abs(h.manualNative) >= 1000), hits = [];
  if (secret.length) for (const f of files) {
    const t = read(f); if (!t) continue;
    for (const h of secret) {
      const v = Math.abs(h.manualNative), forms = [String(v), v.toFixed(2), v.toLocaleString('en-US', { minimumFractionDigits: 2 })].map(s => s.replace(/\./g, '\\.'));
      if (new RegExp(`(?<![\\d.])(${forms.join('|')})(?!\\d)`).test(t)) hits.push(`${f} carries the private figure of id ${h.id}`);
    }
    if (f === 'data/brief.json') { let n = 0; try { walk(JSON.parse(t), s => { n += redact(s).n; return s; }); } catch (_) {} if (n) hits.push(`${f} carries ${n} figure(s) that give the loan away (run private-figures.js --fix)`); }
  }
  return { count: secret.length, hits };
}

module.exports = { redact, leaks };
if (require.main === module && process.argv.includes('--fix')) {
  const f = path.join(ROOT, 'data', 'brief.json');
  try {
    const book = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'book.json'), 'utf8')), brief = JSON.parse(fs.readFileSync(f, 'utf8'));
    let n = 0; if (book.holdings.some(h => h.mark && h.mark.private)) walk(brief, s => { const r = redact(s); n += r.n; return r.text; });
    if (n) { fs.writeFileSync(f + '.tmp', JSON.stringify(brief, null, 1) + '\n'); fs.renameSync(f + '.tmp', f); }
    console.log(`private-figures: ${n} figure(s) taken out of brief.json`);
  } catch (e) { console.error('private-figures: brief.json could not be checked — ' + String(e.message).slice(0, 80)); process.exitCode = 1; }
}
