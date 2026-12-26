#!/usr/bin/env node
/*
 * self-audit.js — the daily measurement half of the self-audit. Zero tokens. One network use: once a
 * week it refreshes price history for the model's own tickers (Yahoo, keyless), cached locally.
 *
 * WHY (26 Dec 2026): between 24 Oct and 26 Dec not one improvement was committed. The regression suite
 * went red on 24 Nov and stayed red 33 days with the pipeline reporting it every morning; the first
 * publish of the day failed on 41 of 106 days. Two one-off audits had found plenty. Finding things was
 * never the gap — remembering them, ranking them and working them was. So this keeps a BACKLOG:
 *   - every check has a stable id; a finding opens the day it is first seen and closes itself the day
 *     the check stops firing, so nothing is marked fixed on anyone's say-so;
 *   - age raises priority, so an ignored item climbs instead of becoming wallpaper;
 *   - each finding has an OWNER. 'dom' needs his money, his statement or his decision; 'claude' is a
 *     code change scripts/self-audit.sh may prepare. The two are never mixed in one list.
 *
 * It also SCORES the suggestions the system makes (scorecard.accuracy). Rules for that section: samples
 * do not overlap, n is printed beside every rate, and a comparison too small to mean anything says so.
 *
 * Writes data/.audit.json (today) and data/.audit-history.ndjson (one row per day). Both carry leverage
 * and balances-derived shares, so both are gitignored and in publish.js PRIVATE.
 *
 * CLI: node scripts/self-audit.js [--dry-run] [--top]     --top prints the item the fixer should take
 */
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib');
const ROOT = path.join(__dirname, '..'), D = f => path.join(ROOT, 'data', f);
const DAY = 864e5;
const readJSON = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const readND = f => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch (_) { return []; } };
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const r1 = x => x == null || !Number.isFinite(x) ? null : +x.toFixed(1);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// ── pure helpers (exported for fixtures/24-self-audit.js) ───────────────────────────────────────

// A gate failure with its moving parts removed, so "news[8] asserts MP at 61.2" and "news[7] asserts MP
// at 60.9" count as one recurring cause and not two one-offs.
function normaliseCause(line) {
  return String(line).replace(/^[\s│]*❌\s*/, '').replace(/\b(news|brief\.\w+)\[\d+\]/g, '$1[n]')
    .replace(/(asserts) \S+ at .*/, '$1 a price that never traded').replace(/\(\d{4}-\d\d-\d\d[^)]*\).*/, '(future date)')
    .replace(/\d{4}-\d\d-\d\d.*/, '<date>').replace(/\b\d+ day\(?s?\)?/g, 'N days').replace(/\s+/g, ' ').trim().slice(0, 110);
}

// The trend gate as technicals.js defines it, evaluated at bar i of a close series.
function gateAt(C, i, hyst) {
  if (i < 252) return null;
  const sma = k => { let s = 0; for (let j = k - 199; j <= k; j++) s += C[j]; return s / 200; };
  const mom = C[i - 21] / C[i - 252] - 1;
  if (C[i] > sma(i) && mom > 0) return true;
  for (let k = 0; k < hyst; k++) if (C[i - k] > sma(i - k)) return null;   // inside the hysteresis window
  return false;
}

// Forward return of gate-ON vs gate-OFF names, sampled every `h` sessions so samples do not overlap.
function scoreGate(series, h = 21, hyst = 5) {
  const on = [], off = [], win = {};
  for (const raw of series) {
    const C = raw.filter(x => x != null && x > 0);
    for (let i = C.length - 1 - h, w = 0; i >= 252; i -= h, w++) {
      const g = gateAt(C, i, hyst); if (g == null) continue;
      const r = (C[i + h] / C[i] - 1) * 100; (g ? on : off).push(r);
      (win[w] = win[w] || { on: [], off: [] })[g ? 'on' : 'off'].push(r);
    }
  }
  // Names inside one window move together, so 180 observations over ten months is ten observations.
  // The verdict is therefore counted in windows.
  const both = Object.values(win).filter(x => x.on.length && x.off.length);
  return { horizonSessions: h, windows: both.length, windowsOnBeatOff: both.filter(x => mean(x.on) > mean(x.off)).length, on: { n: on.length, avgPct: r1(mean(on)) }, off: { n: off.length, avgPct: r1(mean(off)) },
    edgePct: on.length && off.length ? r1(mean(on) - mean(off)) : null };
}

// The model's one-month probability calls against what happened. Snapshots at least 30 days apart.
// spreadPct is the honest number: did the names it liked most beat the names it liked least?
function scoreCalls(snapshots, priceOn, today) {
  const snaps = [...snapshots].filter(s => s && s.date && Array.isArray(s.calls)).sort((a, b) => a.date < b.date ? -1 : 1);
  let last = null, hit = 0, up = 0, n = 0, months = 0; const spreads = [];
  for (const s of snaps) {
    const end = addDays(s.date, 30);
    if (end > today || (last && daysBetween(last, s.date) < 30)) continue;
    const rows = s.calls.map(c => { const a = priceOn(c.t, s.date), b = priceOn(c.t, end); return a && b && Number.isFinite(c.p1) ? { p: c.p1, r: (b / a - 1) * 100 } : null; }).filter(Boolean);
    if (rows.length < 9) continue;
    last = s.date; months++;
    for (const x of rows) { n++; if (x.r > 0) up++; if ((x.p > 0.5) === (x.r > 0)) hit++; }
    rows.sort((a, b) => b.p - a.p); const k = Math.floor(rows.length / 3);
    spreads.push(mean(rows.slice(0, k).map(x => x.r)) - mean(rows.slice(-k).map(x => x.r)));
  }
  if (!n) return { n: 0, months: 0, note: 'no snapshot old enough to score' };
  return { n, months, hitPct: r1(hit / n * 100), alwaysUpPct: r1(up / n * 100), spreadPct: r1(mean(spreads)),
    monthsLikedBeatDisliked: spreads.filter(x => x > 0).length };
}

// The same score from every possible starting day. On 26 Dec 2026 it read -3.3pp a month from one start
// and +0.5pp once 27 older days were restored, and the first figure had already been given to the owner
// as a finding. A verdict is given only when at least 80% of the starting days agree on the sign.
function scoreCallsRobust(snapshots, priceOn, today) {
  const snaps = [...snapshots].filter(s => s && s.date).sort((a, b) => a.date < b.date ? -1 : 1), base = scoreCalls(snaps, priceOn, today);
  if (!base.n) return { ...base, verdict: 'not scoreable yet' };
  const runs = []; for (let k = 0; k < snaps.length && daysBetween(snaps[0].date, snaps[k].date) < 30; k++) { const r = scoreCalls(snaps.slice(k), priceOn, today); if (r.months >= 3) runs.push(r); }
  const sp = runs.map(r => r.spreadPct).sort((a, b) => a - b), neg = sp.filter(x => x < 0).length / (sp.length || 1);
  return { ...base, starts: sp.length, spreadMedian: sp.length ? sp[Math.floor(sp.length / 2)] : null, spreadLow: sp[0] ?? null, spreadHigh: sp[sp.length - 1] ?? null,
    verdict: sp.length < 10 ? 'too early to say' : neg >= 0.8 ? 'trailed' : neg <= 0.2 ? 'beat' : 'no clear edge' };
}

// Open, age and close findings. A finding closes only because its check stopped firing.
function mergeBacklog(prev, found, today) {
  const old = new Map((prev || []).map(x => [x.id, x])), seen = new Set(), out = [];
  for (const f of found) {
    if (seen.has(f.id)) continue; seen.add(f.id);
    const p = old.get(f.id), reopened = !!(p && p.closedOn);
    const firstSeen = f.since || (p && !reopened ? p.firstSeen : today);
    out.push({ ...f, firstSeen, lastSeen: today, ageDays: daysBetween(firstSeen, today), closedOn: null,
      attempts: p ? p.attempts || 0 : 0, reopened: reopened || !!(p && p.reopened) });
  }
  for (const [id, p] of old) if (!seen.has(id)) {
    const c = p.closedOn ? p : { ...p, closedOn: today };
    if (daysBetween(c.closedOn, today) <= 60) out.push(c);
  }
  return out;
}
// Severity 4 is reserved for telling him something false about money; it is worked before anything else.
// Severity dominates, age breaks ties and slowly promotes. Three failed attempts parks an item: a fixer
// that keeps choosing what it cannot fix never reaches what it can.
const priority = f => f.sev * 100 + Math.min(90, f.ageDays || 0);
const pickTop = open => open.filter(f => f.owner === 'claude' && !f.closedOn && !f.session && !f.declined && (f.attempts || 0) < 3 && !f.proposal).sort((a, b) => priority(b) - priority(a))[0] || null;

// The proposal ledger is append-only; the newest row for a branch is its state.
const latestProposals = rows => { const m = new Map(); rows.forEach(r => m.set(r.branch || r.date + r.item, r)); return [...m.values()]; };

// ── inputs from outside data/ ───────────────────────────────────────────────────────────────────
const LOG = path.join(os.homedir(), 'Library', 'Logs', 'portfolio-research.log');
function readRuns(text) {
  const days = {}; let d = null;
  for (const l of text.split('\n')) {
    let m;
    if ((m = /^=== (\d{4}-\d\d-\d\d) (\d\d:\d\d):\d\d research start/.exec(l))) { d = m[1]; (days[d] = days[d] || { start: m[2], causes: new Set() }); continue; }
    if (!d) continue;
    if (/❌/.test(l)) days[d].causes.add(normaliseCause(l));
    if ((m = /^\d{4}-\d\d-\d\d (\d\d:\d\d):\d\d publish: pushed/.exec(l)) && !days[d].pushed) days[d].pushed = m[1];
    if ((m = /^\d{4}-\d\d-\d\d \S+ fixtures: (RED)?/.exec(l))) days[d].suite = m[1] ? 'red' : 'green';
  }
  return days;
}
// Tokens per research run, from the CLI's own transcripts. One assistant message spans several lines
// that repeat the same usage, so it is counted once per message id; subagents live in <session>/.
function tokenRuns(sinceMs) {
  const dir = path.join(os.homedir(), '.claude', 'projects', '-Users-dominiczhao-portfolio-dashboard'), runs = {};
  const add = (file, t) => { const ids = new Set();
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l.includes('"usage"')) continue;
      let o; try { o = JSON.parse(l); } catch (_) { continue; }
      const m = o.message; if (!m || !m.usage || ids.has(m.id)) continue; ids.add(m.id);
      const u = m.usage; t.output += u.output_tokens || 0;
      t.total += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0); } };
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : []);
  try {
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.jsonl'))) {
      const p = path.join(dir, f), st = fs.statSync(p); if (st.mtimeMs < sinceMs) continue;
      if (!fs.readFileSync(p, 'utf8').slice(0, 20000).includes('portfolio-intel-refresh/SKILL.md')) continue;
      const day = new Date(st.mtimeMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
      const t = runs[day] = runs[day] || { total: 0, output: 0, agents: 0 };
      add(p, t); const sub = p.replace(/\.jsonl$/, '');
      if (fs.existsSync(sub)) for (const s of walk(sub)) { t.agents++; add(s, t); }
    }
  } catch (_) {}
  return runs;
}

// Price history for tickers the model calls but the book does not hold. Without it 35 of the 40 daily
// calls could not be scored at all. Weekly, cached, non-fatal: a failed fetch leaves the old cache.
async function modelPrices(tickers, today) {
  const F = D('.audit-prices.json'), old = readJSON(F) || { on: null, px: {} };
  if (old.on && daysBetween(old.on, today) < 7) return old.px;
  const px = { ...old.px }; let got = 0;
  const queue = [...tickers];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let t; (t = queue.shift());) {
    try {
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 12000);
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?interval=1d&range=1y`, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      clearTimeout(tm); if (!r.ok) continue;
      const x = (await r.json()).chart.result[0], q = x.indicators.quote[0].close, o = {};
      x.timestamp.forEach((s, i) => { if (q[i] > 0) o[new Date(s * 1000).toISOString().slice(0, 10)] = +q[i].toFixed(4); });
      if (Object.keys(o).length > 30) { px[t] = o; got++; }
    } catch (_) {}
  } }));
  if (got >= tickers.length / 2 && !process.argv.includes('--dry-run')) fs.writeFileSync(F, JSON.stringify({ on: today, px }) + '\n');
  return px;
}

async function main() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  const prev = readJSON(D('.audit.json')) || {}, found = [], notes = [];
  const add = (id, sev, owner, title, evidence, hint, since, session) => found.push({ id, sev, owner, title, evidence, hint: hint || null, since: since || null, session: !!session });
  const val = readJSON(D('valuation.json')) || {}, book = readJSON(D('book.json')) || { holdings: [] }, oa = readJSON(D('oneaction.json')) || {};
  const pol = readJSON(D('policy.json')) || {}, closes = readJSON(D('closes.json')) || { instruments: {}, exchanges: {} };

  // ── reliability ──
  let days = {}; try { days = readRuns(fs.readFileSync(LOG, 'utf8')); } catch (_) { notes.push('research log unreadable — reliability not measured'); }
  const pub = {}; readND(D('.publish-history.ndjson')).filter(r => r.status !== 'dry-run').forEach(r => (pub[r.date] = pub[r.date] || []).push(r));
  const window = n => Object.keys(pub).filter(d => daysBetween(d, today) < n && d <= today).sort();
  const rate = n => { const w = window(n); return { days: w.length, firstTryGreenPct: w.length ? r1(w.filter(d => pub[d][0].status === 'green').length / w.length * 100) : null, neverPublished: w.filter(d => !pub[d].some(r => r.status === 'green')).length }; };
  const causes = {}; Object.keys(days).filter(d => daysBetween(d, today) < 30).forEach(d => days[d].causes.forEach(c => (causes[c] = causes[c] || []).push(d)));
  const topCauses = Object.entries(causes).map(([c, ds]) => ({ cause: c, days: ds.length, dates: ds.sort() })).sort((a, b) => b.days - a.days);
  topCauses.filter(c => c.days >= 3).slice(0, 4).forEach(c => add('gate:' + slug(c.cause), c.days >= 4 ? 3 : 2, 'claude',
    `Publish blocked on ${c.days} of the last 30 days by one cause: ${c.cause}`,
    `dates ${c.dates.map(d => d.slice(5) + ' ' + ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(d + 'T00:00:00Z').getUTCDay()]).join(', ')}`,
    'Decide first whether the gate is RIGHT (bad data reached it: fix the producer) or WRONG (healthy data was refused: fix the rule in scripts/validate-all.js). Never loosen a gate that was right.', c.dates[0],
    /^track\.json/.test(c.cause)));   // the producer is the agent's SKILL, which lives outside this repo

  // ── the regression suite ──
  const FX = readJSON(D('.fixtures.json')); const suiteDays = Object.keys(days).filter(d => days[d].suite).sort();
  let redSince = null; for (let i = suiteDays.length - 1; i >= 0 && days[suiteDays[i]].suite === 'red'; i--) redSince = suiteDays[i];
  if (FX && FX.failed) FX.failedNames.forEach(n => add('fixture:' + n, 2, 'claude', `Regression fixture ${n} is red`,
    (FX.failedChecks || []).filter(c => c.startsWith(n)).slice(0, 3).join(' ‖ ') || 'see node scripts/test-fixtures.js ' + n,
    'Is the CODE wrong or is the fixture reading live data? If the fixture, isolate it from live state as 20/21/22 do — never delete or weaken an assertion to go green.', redSince));

  // A scan day that only ever errored is a hole in the record, not a quiet day: 7-10 Dec 2026 were lost
  // to HTTP 403 while the workflow reported success, because a failed index is logged and not raised.
  const scans = (readJSON(D('signals.json')) || {}).scans || [], byDay = {}; scans.forEach(s => (byDay[s.date] = byDay[s.date] || []).push(!s.error));
  const lost = Object.keys(byDay).filter(d => !byDay[d].some(Boolean) && daysBetween(d, today) >= 4).sort();
  if (lost.length) add('data:insider-gap', 2, 'claude', `${lost.length} trading day(s) of insider filings were never read`, `every scan of ${lost.join(', ')} failed: ${(scans.find(s => s.date === lost[0] && s.error) || {}).error}`,
    'scripts/form4-scan.js: a day whose scans all failed must be retried on later runs until it succeeds, and a run that read nothing must exit non-zero so the workflow goes red.', lost[0]);

  // ── accuracy of what it tells him ──
  const snaps = (readJSON(D('track.json')) || {}).snapshots || [];
  const called = [...new Set(snaps.flatMap(s => (s.calls || []).map(c => c.t)))].filter(t => ![t, t + '.SI', t + '.HK'].some(x => closes.instruments[x]));
  const PX = await modelPrices(called, today);
  const priceOn = (t, d) => { if (PX[t]) { for (let k = 0; k <= 6; k++) { const p = PX[t][addDays(d, -k)]; if (p) return p; } return null; }
    const I = closes.instruments, k = [t, t + '.SI', t + '.HK'].find(x => I[x]); if (!k) return null; const X = closes.exchanges[I[k].ex] || []; let i = X.length - 1; while (i >= 0 && (X[i] > d || I[k].c[i] == null)) i--; return i >= 0 && daysBetween(X[i], d) <= 6 ? I[k].c[i] : null; };
  const live = book.holdings.filter(h => h.yf && closes.instruments[h.yf]).map(h => closes.instruments[h.yf].c);
  const gate = scoreGate(live, 21, (pol.trend && pol.trend.offAfterConsecutiveClosesBelow) || 5);
  const calls = scoreCallsRobust(snaps, priceOn, today);
  if (calls.verdict === 'trailed') add('accuracy:model-calls', 2, 'claude',
    `The daily model calls do not rank: names it liked most trailed names it liked least by ${Math.abs(calls.spreadMedian)}pp a month`,
    `${calls.months} non-overlapping months, ${calls.n} calls; direction right ${calls.hitPct}% vs ${calls.alwaysUpPct}% for always saying "up"`,
    'The brief still prints these as MODEL SIGNALS / POSSIBLE TRADES (scripts/daily-brief.js). The July post-mortem reached the same verdict.');
  const hist = readND(D('.oneaction-history.ndjson')); let ask = null;
  if (hist.length) { const L = hist[hist.length - 1], fam = L.key.split(/[.:]/)[0]; let i = hist.length - 1; while (i > 0 && hist[i - 1].key.split(/[.:]/)[0] === fam) i--;
    const amt = t => { const m = /S\$([\d,]+)/.exec(t || ''); return m ? +m[1].replace(/,/g, '') : null; };
    ask = { key: L.key, family: fam, firstAsked: hist[i].date, mornings: hist.length - i, amountThen: amt(hist[i].text), amountNow: amt(L.text) };
    if (ask.mornings >= 7 && fam !== 'none') add('ask:' + fam, 3, 'dom', `The same ${fam} ask has gone ${ask.mornings} mornings without a DONE or DEFER`,
      `first asked ${ask.firstAsked}${ask.amountThen && ask.amountNow ? `; the amount has gone from S$${ask.amountThen.toLocaleString()} to S$${ask.amountNow.toLocaleString()}` : ''}`, 'Act, or say DEFER and why.', ask.firstAsked); }
  const text = (oa.action && oa.action.text) || '';
  if (/-\d[\d.]*% (below|above|away)/.test(text)) add('text:one-action-negative-distance', 4, 'claude',
    'The One Action misstates a breached level: a negative distance is printed as if there were still room', text.slice(0, 190),
    'scripts/one-action.js, silver.margin-distance: when distanceToCallPctStressed is negative the price is already THROUGH the stressed call. Say so in text and short, and cover it in fixtures/12-one-action.js.');

  // ── decay: things that went stale while nobody looked ──
  const line = {}; (val.lines || []).forEach(l => line[l.id] = l); const nav = val.navSGD || 0; let staleSGD = 0, staleN = 0;
  book.holdings.filter(h => h.mark).forEach(h => {
    const age = daysBetween(h.mark.asOf, today);
    if (age > 90) { staleN++; staleSGD += Math.abs((line[h.id] || {}).valueSGD || 0); }
    const due = [...String(h.mark.source || '').matchAll(/mat(?:ures)? (\d{4}-\d\d-\d\d)/g)].map(m => m[1]).filter(d => d <= today && d > h.mark.asOf);
    if (due.length) add('matured:' + h.id, 3, 'dom', `${due.length} holding(s) inside "${h.n}" have matured and the book still carries them`,
      `matured ${due.join(', ')}; mark last touched ${h.mark.asOf} at ${Number(h.manualNative).toLocaleString()} ${h.cur}`, 'Send the current balances and the mark can be corrected.', due[0]);
    if (/margin loan/i.test(h.n) && age > 30) add('mark:loan', 3, 'dom', `The IBKR loan balance is ${age} days old and every leverage figure divides by it`, `mark ${h.mark.asOf}`, 'Read the balance off the IBKR app.', h.mark.asOf);
  });
  const staleShare = nav ? r1(staleSGD / nav * 100) : null;
  if (staleShare > 25) add('mark:stale-share', 2, 'dom', `${staleShare}% of net worth rests on ${staleN} hand-typed figures older than 90 days`, 'property, CNY and USD cash, private equity, Astral', 'Statements or screenshots, whichever is easier.');
  const sh = pol.sizing || {}; if (sh.shadowStart && addDays(sh.shadowStart, sh.shadowDays || 90) <= today && !sh.ratifiedOn && ((hist[hist.length - 1] || {}).candidates || []).some(c => /^cluster\.trim/.test(c)))
    add('policy:shadow-promoted', 2, 'claude', 'The untested sizing model started asking for trades by calendar date, not by ratification', `shadow ended ${addDays(sh.shadowStart, sh.shadowDays || 90)}; candidates today: ${((hist[hist.length - 1] || {}).candidates || []).join(', ')}`,
      'scripts/one-action.js afterShadow. targets.js and policy.json both say ratification is the owner\'s. Require an explicit policy decision instead of a date.', addDays(sh.shadowStart, sh.shadowDays || 90));
  try { const n = (fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').match(/manualNative:/g) || []).length;
    if (n > 2) add('privacy:index-plaintext', 3, 'dom', 'The public page still carries your balances in plaintext', `${n} balance literals in index.html, on a public repository`, 'Your decision since 10 Oct: retire the old page, make the repo private, or both.', '2026-10-10'); } catch (_) {}

  // ── efficiency and responsiveness ──
  const tr = tokenRuns(Date.now() - 15 * DAY), tk = Object.keys(tr).sort(), avg = ks => ks.length ? Math.round(mean(ks.map(k => tr[k].total))) : null;
  const tokens = { runs: tk.length, avg7: avg(tk.slice(-7)), avgPrior7: avg(tk.slice(-14, -7)), lastRun: tk.length ? { date: tk[tk.length - 1], ...tr[tk[tk.length - 1]] } : null };
  const mins = d => days[d] && days[d].pushed ? (+days[d].pushed.slice(0, 2) * 60 + +days[d].pushed.slice(3)) - (+days[d].start.slice(0, 2) * 60 + +days[d].start.slice(3)) : null;
  const m14 = Object.keys(days).filter(d => daysBetween(d, today) < 14).map(mins).filter(x => x != null && x >= 0).sort((a, b) => a - b);
  let page = null; try { const html = fs.readFileSync(path.join(ROOT, 'today.html'), 'utf8');
    const files = ['today.html', ...new Set([...html.matchAll(/(?:data\/[\w.-]+\.(?:json|enc|ndjson)|(?:common|funds)\.js|pcc\.css)/g)].map(m => m[0]))].filter(f => fs.existsSync(path.join(ROOT, f)));
    const gz = files.map(f => ({ f, kb: zlib.gzipSync(fs.readFileSync(path.join(ROOT, f))).length / 1024 })).sort((a, b) => b.kb - a.kb);
    page = { totalKB: Math.round(gz.reduce((s, x) => s + x.kb, 0)), heaviest: gz.slice(0, 3).map(x => `${x.f} ${Math.round(x.kb)}KB`) };
    if (page.totalKB > 700) add('speed:today-weight', 2, 'claude', `today.html pulls ${page.totalKB}KB compressed before it can draw`, page.heaviest.join(', '), 'He reads this on a phone. Load what is above the fold first, and split any file only partly used.'); } catch (_) {}

  // ── backlog, and what the fixer has already prepared ──
  const proposals = latestProposals(readND(D('.audit-proposals.ndjson')));
  // A reviewer's finding has no check to stop firing, so it closes when the fix for it ships.
  const shippedItems = new Set(proposals.filter(x => x.status === 'shipped').map(x => x.item));
  const extra = (prev.backlog || []).filter(x => x.source === 'reviewer' && !x.closedOn && !shippedItems.has(x.id));
  const muted = new Set((pol.audit && pol.audit.muted) || []), keep = x => !muted.has(x.id);
  const backlog = mergeBacklog((prev.backlog || []).filter(keep), [...found.filter(keep), ...extra.map(({ firstSeen, ...x }) => ({ ...x, since: firstSeen }))], today);
  // A shipped fix whose finding is still open did not work, and counts as an attempt like a failed one.
  backlog.forEach(b => { const p = proposals.filter(x => x.item === b.id && x.status === 'ready').pop(); b.proposal = p ? p.branch : null;
    b.attempts = proposals.filter(x => x.item === b.id && ['failed', 'shipped'].includes(x.status)).length;
    b.declined = proposals.some(x => x.item === b.id && x.status === 'declined'); });
  const open = backlog.filter(x => !x.closedOn).sort((a, b) => priority(b) - priority(a));
  const out = { date: today, generatedAt: new Date().toISOString(),
    scorecard: { reliability: { last14: rate(14), last30: rate(30), topCauses: topCauses.slice(0, 5), suite: FX ? { passed: FX.passed, total: FX.total, redSince, redDays: redSince ? daysBetween(redSince, today) : 0 } : null },
      accuracy: { trendGate: gate, modelCalls: calls, ask }, efficiency: { tokens },
      responsiveness: { medianMinutesToPublish: m14.length ? m14[Math.floor(m14.length / 2)] : null, page, oldestOpenDays: open.length ? Math.max(...open.map(o => o.ageDays)) : 0 }, staleSharePct: staleShare },
    open: { dom: open.filter(o => o.owner === 'dom').length, claude: open.filter(o => o.owner === 'claude').length },
    closedToday: backlog.filter(x => x.closedOn === today && !x.proposal).map(x => x.title)   // a fix still waiting for him has not cleared anything
   , backlog, notes };
  const top = pickTop(open);
  if (process.argv.includes('--top')) { console.log(JSON.stringify(top)); return; }
  if (!process.argv.includes('--dry-run')) {
    fs.writeFileSync(D('.audit.json'), JSON.stringify(out, null, 1) + '\n');
    const H = D('.audit-history.ndjson'), rows = readND(H).filter(r => r.date !== today);
    rows.push({ date: today, green30: out.scorecard.reliability.last30.firstTryGreenPct, suite: FX ? `${FX.passed}/${FX.total}` : null, tokens7: tokens.avg7, callSpread: calls.spreadMedian ?? null, callVerdict: calls.verdict, gateEdge: gate.edgePct, staleShare, openDom: out.open.dom, openClaude: out.open.claude, closed: out.closedToday.length });
    fs.writeFileSync(H, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  const S = out.scorecard; const M = x => x == null ? '?' : (x / 1e6).toFixed(1) + 'M';
  console.log(`self-audit ${today}: ${out.open.dom} open for Dom · ${out.open.claude} open for Claude · ${out.closedToday.length} closed today`);
  console.log(`  reliability  first-try publish ${S.reliability.last14.firstTryGreenPct}% (14d) / ${S.reliability.last30.firstTryGreenPct}% (30d) · suite ${FX ? FX.passed + '/' + FX.total : '?'}${redSince ? ` red since ${redSince}` : ''}`);
  console.log(`  accuracy     trend gate ON ${gate.on.avgPct}% (n=${gate.on.n}) vs OFF ${gate.off.avgPct}% (n=${gate.off.n}) per 21 sessions, ON ahead in ${gate.windowsOnBeatOff} of ${gate.windows} windows · model calls: ${calls.n ? `${calls.verdict}: liked minus disliked ${calls.spreadMedian}pp/month (${calls.spreadLow} to ${calls.spreadHigh} across ${calls.starts} start days, ${calls.months} months), direction ${calls.hitPct}% vs ${calls.alwaysUpPct}% always-up` : calls.note}`);
  console.log(`  efficiency   ${M(tokens.avg7)} tokens/run (7d) vs ${M(tokens.avgPrior7)} prior · ${tokens.runs} runs seen`);
  console.log(`  speed        ${S.responsiveness.medianMinutesToPublish} min to publish (median 14d) · today.html ${page ? page.totalKB : '?'}KB gz`);
  open.forEach(o => console.log(`  [${o.owner === 'dom' ? 'DOM   ' : 'CLAUDE'} s${o.sev} ${String(o.ageDays).padStart(3)}d] ${o.title}`));
  if (top) console.log(`  next for the fixer: ${top.id}`);
}
if (require.main === module) main().catch(e => { console.error('self-audit failed: ' + e.message); process.exit(1); });
module.exports = { normaliseCause, gateAt, scoreGate, scoreCalls, scoreCallsRobust, mergeBacklog, priority, pickTop, readRuns, latestProposals };
