#!/usr/bin/env node
/*
 * alerts.js — judge the facts in signals.json against data/policy.json and APPEND to data/alerts.json.
 *
 * Phase 2 of the 11 Sep 2026 redesign. The scanner stores facts and makes no judgment; this file
 * makes the judgment and never changes the facts. alerts.json is append-only: an alert, once
 * written, is never edited or removed — it gets a `clearsWhen` so a page can grey it out. That is
 * the "home the next day's brief does not overwrite" — the second half of the Dell failure.
 *
 * Severity by EVIDENCE CLASS first, size second (policy.json). Tags say whether the issuer is
 * in-book, on the watchlist, or market-wide. Market-wide sells and market-wide 10b5-1 buys are
 * kept as facts but do NOT become alerts — ~500 a day would bury everything; they still feed the
 * cluster rule. Market-wide small buys likewise feed only the cluster rule.
 */
const fs = require('fs'), path = require('path'), https = require('https');
const D = f => path.join(__dirname, '..', 'data', f);
const J = f => { try { return JSON.parse(fs.readFileSync(D(f), 'utf8')); } catch (_) { return null; } };
const signals = J('signals.json') || { form4: [], sc13: [] };
const policy = J('policy.json'), book = J('book.json') || { holdings: [] }, watch = J('watchlist.json') || { us: [] };
const prices = J('.prices-2y.json') || J('.prices.json') || { instruments: {} };
const prior = J('alerts.json') || { alerts: [], meta: { evaluated: [] } };
if (!policy) { console.error('alerts: data/policy.json missing'); process.exit(1); }
const P = policy.insider, O = policy.ownership;
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
const ymd = s => s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s;

// ── who we care about ────────────────────────────────────────────────────────
const held = new Map();   // TICKER -> 'in-book' | 'watchlist'
book.holdings.forEach(h => { if (h.yf && !/\.(SI|HK|AX)$/.test(h.yf) && !/=F$|-USD$/.test(h.yf)) held.set(h.yf.toUpperCase(), 'in-book'); });
(watch.us || []).forEach(w => { if (!held.has(w.t.toUpperCase())) held.set(w.t.toUpperCase(), 'watchlist'); });
const tagOf = t => (t && held.get(String(t).toUpperCase())) || 'market-wide';

// CIK map for 13D/G subjects (cached 30 days; SEC asks for a UA — same one the scanner uses)
async function cikMap() {
  const C = D('.ciks.json'); try { const c = JSON.parse(fs.readFileSync(C, 'utf8')); if (Date.now() - Date.parse(c.at) < 30 * 864e5) return c.map; } catch (_) {}
  const env = (() => { const o = {}; try { fs.readFileSync(path.join(process.env.HOME || '', '.claude', 'portfolio-brief.env'), 'utf8').split('\n').forEach(l => { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()); if (m) o[m[1]] = m[2].trim(); }); } catch (_) {} return o; })();
  const UA = process.env.SEC_UA || env.SEC_UA || (env.EMAIL_FROM ? `Dominic Zhao portfolio-dashboard ${env.EMAIL_FROM}` : 'portfolio-dashboard');
  const body = await new Promise(res => https.get('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': UA } }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }).on('error', () => res('')));
  const map = {}; try { Object.values(JSON.parse(body)).forEach(x => { map[String(x.cik_str)] = String(x.ticker).toUpperCase(); }); } catch (_) {}
  if (Object.keys(map).length) fs.writeFileSync(C, JSON.stringify({ at: new Date().toISOString(), map }));
  return map;
}

// ── helpers ──────────────────────────────────────────────────────────────────
const usd = n => '$' + Math.round(n).toLocaleString();
const isSenior = title => !!title && P.seniorOfficerBuy.titles.some(t => new RegExp(t, 'i').test(title));
function below52wHigh(ticker) {
  const i = prices.instruments && prices.instruments[ticker]; if (!i) return null;
  const b = (i.bars || []).filter(x => !x.partial).slice(-252); if (b.length < 60) return null;
  const hi = Math.max(...b.map(x => x.h || x.c)), last = b[b.length - 1].c;
  return +((1 - last / hi) * 100).toFixed(1);
}
const existing = new Set(prior.alerts.map(a => a.id));
const evaluated = new Set(prior.meta.evaluated || []);
const seenEvent = new Set(prior.alerts.map(a => a.event).filter(Boolean));
const out = []; const push = a => { if (existing.has(a.id)) return; if (a.event && seenEvent.has(a.event)) return; if (a.event) seenEvent.add(a.event); out.push({ at: new Date().toISOString(), ...a }); existing.add(a.id); };

(async () => {
  // ── Form 4 ────────────────────────────────────────────────────────────────
  for (const f of signals.form4) {
    if (evaluated.has(f.id)) continue; evaluated.add(f.id);
    const t = f.issuer.ticker, tag = tagOf(t), name = f.issuer.name || f.indexName;
    const owner = f.owners[0] || {}, who = owner.name || 'insider', role = [owner.isOff ? (owner.title || 'Officer') : null, owner.isDir ? 'Director' : null, owner.is10 ? '10% owner' : null].filter(Boolean).join(' · ') || 'reporting owner';
    const buys = f.txns.filter(x => x.code === 'P'), sells = f.txns.filter(x => x.code === 'S');
    const sumUSD = a => a.reduce((s, x) => s + (x.shares || 0) * (x.price || 0), 0), sumSh = a => a.reduce((s, x) => s + (x.shares || 0), 0);
    if (sells.length && tag !== 'market-wide') {
      push({ id: `f4:${f.id}:S`, date: ymd(f.filed), severity: P.sells.severity, family: 'insider', ticker: t, issuer: name, tags: [tag, f.aff10b5 ? '10b5-1' : 'discretionary'],
        headline: `${t} · insider sell · ${usd(sumUSD(sells))} · ${f.aff10b5 ? '10b5-1 plan' : 'not a plan'}`,
        detail: `${who} (${role}) sold ${sumSh(sells).toLocaleString()} sh${sells[0].price ? ' at ~$' + sells[0].price : ''}`, url: f.url, clearsWhen: 'read' });
    }
    if (!buys.length) continue;
    const total = sumUSD(buys), sh = sumSh(buys), after = buys[buys.length - 1].after;
    const incPct = after && after > sh ? +((sh / (after - sh)) * 100).toFixed(0) : null;
    const dd = t ? below52wHigh(t) : null;
    if (f.aff10b5) { if (tag !== 'market-wide') push({ id: `f4:${f.id}:P10b5`, date: ymd(f.filed), severity: P.tenB5OneBuy.severity, family: 'insider', ticker: t, issuer: name, tags: [tag, '10b5-1'],
      headline: `${t} · scheduled (10b5-1) buy · ${usd(total)}`, detail: `${who} (${role}) — pre-scheduled plan purchase; carries no decision made today`, url: f.url, clearsWhen: 'read' }); continue; }
    const reasons = [];
    if (isSenior(owner.title) && total >= P.seniorOfficerBuy.minUSD) reasons.push(`senior officer buy ≥ ${usd(P.seniorOfficerBuy.minUSD)}`);
    if (incPct != null && incPct >= P.stakeIncreaseBuy.minIncreasePct && total >= (P.stakeIncreaseBuy.minUSD || 0)) reasons.push(`raises own stake ${incPct}%`);
    if (dd != null && dd >= P.drawdownBuy.minBelow52wHighPct) reasons.push(`name is ${dd}% below its 52-week high`);
    if (owner.is10 && total >= P.tenPercentOwnerBuy.minUSD) reasons.push(`10% owner buy ≥ ${usd(P.tenPercentOwnerBuy.minUSD)}`);
    if (!reasons.length && total >= P.otherInsiderBuy.minUSD) reasons.push(`insider buy ≥ ${usd(P.otherInsiderBuy.minUSD)}`);
    const event = `${t}|${who}|${buys[0].date || f.filed}|${sh}`;
    if (reasons.length) push({ id: `f4:${f.id}:P`, event, usd: Math.round(total), date: ymd(f.filed), severity: 'Notable', family: 'insider', ticker: t, issuer: name, tags: [tag, 'open-market'],
      headline: `${t} · ${who} (${role}) bought ${usd(total)}`, detail: `${sh.toLocaleString()} sh${buys[0].price ? ' at ~$' + buys[0].price : ''}${after ? ' · now holds ' + after.toLocaleString() : ''} · ${reasons.join('; ')}`, url: f.url, clearsWhen: 'read' });
    else if (tag !== 'market-wide') push({ id: `f4:${f.id}:Psmall`, event, usd: Math.round(total), date: ymd(f.filed), severity: 'Log', family: 'insider', ticker: t, issuer: name, tags: [tag, 'open-market'],
      headline: `${t} · ${who} bought ${usd(total)}`, detail: `${sh.toLocaleString()} sh — below Notable thresholds`, url: f.url, clearsWhen: 'read' });
  }
  // ── large market-wide sells: ONE Log line per issuer-day (the Dell case) ───
  // Per-filing sells market-wide would be ~500 lines a day; a sponsor distributing $60M in 200
  // lots is still one event. Aggregate by issuer and filing date; alert once above the floor.
  const MW = P.marketWideSellAggregate;
  if (MW) {
    const agg = {};
    signals.form4.filter(f => tagOf(f.issuer.ticker) === 'market-wide' && f.txns.some(x => x.code === 'S')).forEach(f => {
      const k = `${f.issuer.cik || f.indexCik}:${f.filed}`; const a = agg[k] = agg[k] || { f, usd: 0, sh: 0, owners: new Set(), plan: true };
      f.txns.filter(x => x.code === 'S').forEach(x => { a.usd += (x.shares || 0) * (x.price || 0); a.sh += (x.shares || 0); });
      a.owners.add((f.owners[0] && f.owners[0].name) || f.id); if (!f.aff10b5) a.plan = false;
    });
    for (const [k, a] of Object.entries(agg)) {
      if (a.usd < MW.minUSDPerIssuerDay) continue;
      const t = a.f.issuer.ticker, id = `mwsell:${k}`;
      push({ id, usd: Math.round(a.usd), date: ymd(a.f.filed), severity: MW.severity, family: 'insider', ticker: t, issuer: a.f.issuer.name || a.f.indexName, tags: ['market-wide', a.plan ? '10b5-1' : 'discretionary', 'aggregate'],
        headline: `${t} · ${a.owners.size} insider${a.owners.size > 1 ? 's' : ''} sold ${usd(a.usd)} · ${a.plan ? '10b5-1 plan' : 'discretionary'} · not in book`,
        detail: `${a.sh.toLocaleString()} sh across ${[...a.owners].slice(0, 3).join(', ')}${a.owners.size > 3 ? ' +' + (a.owners.size - 3) : ''} — sells carry little return information; logged so the question "did those trades mean anything" has an answer`, url: a.f.url, clearsWhen: 'read' });
    }
  }
  // ── clusters (any tag, any size) ──────────────────────────────────────────
  const win = P.cluster.windowDays * 864e5;
  const byIssuer = {};
  signals.form4.filter(f => !f.aff10b5 && f.txns.some(x => x.code === 'P')).forEach(f => { (byIssuer[f.issuer.cik || f.indexCik] = byIssuer[f.issuer.cik || f.indexCik] || []).push(f); });
  for (const [cik, fs4] of Object.entries(byIssuer)) {
    fs4.sort((a, b) => a.filed.localeCompare(b.filed));
    for (let i = 0; i < fs4.length; i++) {
      const end = fs4[i], endT = Date.parse(ymd(end.filed));
      const inWin = fs4.filter(f => Date.parse(ymd(f.filed)) >= endT - win && Date.parse(ymd(f.filed)) <= endT);
      const owners = new Set(inWin.map(f => (f.owners[0] && f.owners[0].name) || f.id));
      if (owners.size < P.cluster.minDistinctInsiders) continue;
      const id = `cluster:${cik}:${end.filed}`;
      if ([...existing].some(x => x.startsWith(`cluster:${cik}:`) && Math.abs(Date.parse(ymd(x.split(':')[2])) - endT) < win)) continue;
      const t = end.issuer.ticker, total = inWin.reduce((s, f) => s + f.txns.filter(x => x.code === 'P').reduce((q, x) => q + (x.shares || 0) * (x.price || 0), 0), 0);
      push({ id, date: ymd(end.filed), severity: P.cluster.severity, family: 'insider', ticker: t, issuer: end.issuer.name || end.indexName, tags: [tagOf(t), 'cluster'],
        headline: `${t} · CLUSTER · ${owners.size} insiders bought · ${usd(total)} · ${P.cluster.windowDays}d`,
        detail: [...owners].slice(0, 5).join(', ') + (owners.size > 5 ? ` +${owners.size - 5}` : '') + ' — independent open-market buys, no 10b5-1 plans' + (tagOf(t) === 'market-wide' ? ' · not in book — reply WATCH ' + t + ' to promote' : ''),
        url: end.url, clearsWhen: `${P.cluster.windowDays}d after ${ymd(end.filed)}` });
      break;
    }
  }
  // ── 13D / 13G ─────────────────────────────────────────────────────────────
  const ciks = await cikMap();
  for (const s of signals.sc13) {
    if (evaluated.has(s.id)) continue; evaluated.add(s.id);
    const subjT = s.subject && ciks[s.subject.cik], tag = tagOf(subjT), filer = (s.filer && s.filer.name) || s.indexName;
    const activist = O.activists.find(a => new RegExp(a, 'i').test(filer || ''));
    const is13D = /13D/.test(s.form);
    let sev = 'ignore';
    if (is13D && tag !== 'market-wide') sev = O.sc13dOnHeldOrWatch.severity; else if (is13D && activist) sev = O.sc13dByActivist.severity; else if (!is13D && tag !== 'market-wide') sev = O.sc13gOnHeldOrWatch.severity;
    if (sev === 'ignore') continue;
    push({ id: `13:${s.id}`, date: ymd(s.filed), severity: sev, family: 'ownership', ticker: subjT || null, issuer: (s.subject && s.subject.name) || s.indexName, tags: [tag, s.form, ...(activist ? ['activist:' + activist] : [])],
      headline: `${subjT || (s.subject && s.subject.name) || '?'} · ${s.form} by ${filer}${s.percent != null ? ' · ' + s.percent + '%' : ''}`,
      detail: is13D ? (tag !== 'market-wide' ? 'a 5% holder with intent to influence, in a name you hold or watch — re-underwrite by a date' : `activist filer (${activist})`) : 'passive 5% crossing', url: s.url, clearsWhen: is13D ? 'until re-underwritten' : 'read' });
  }
  // ── 13F: tracked funds (phase 6, 13 Sep 2026) ─────────────────────────────
  // data/13f.json is EDGAR primary data parsed by scripts/13f-scan.js on GitHub Actions; this block
  // only judges it, against policy.funds. A 13F is a quarter-end snapshot filed up to 45 days after
  // the quarter — never a trade today — so nothing here is a push or the One Action: a filing is a
  // Log, a tracked fund opening, exiting or moving ≥25% in a name he holds or watches is a Notable,
  // a name ≥3 funds opened is a Log. The FIRST scan backfilled every fund's latest quarter weeks
  // after it was filed (events[].bootstrap). Announcing a mid-August filing as news on 14 Sep would
  // be the 18 Aug failure turned round — an old table under a fresh date — so a hit whose filing
  // was backfilled (or has no ingest event at all) is written at policy.funds.backfill.severity and
  // tagged 'backfill'. Ids are per fund+period(+name+action): a quarter alerts once, like every
  // other family. No 13f.json (or no policy.funds) → nothing, silently.
  const F13 = J('13f.json'), PF = policy.funds;
  const n13 = { filing: 0, hit: 0, consensus: 0 };
  if (F13 && PF) {
    const FUNDS = F13.funds || {}, skipKind = new Set(PF.excludeKinds || []);
    const tracked = id => !!FUNDS[id] && !skipKind.has(FUNDS[id].kind);
    const events = (F13.events || []).filter(e => e && tracked(e.fund));
    const eventOf = new Map(events.map(e => [`${e.fund}|${e.period}`, e]));
    const isBackfill = (fund, period) => { const e = eventOf.get(`${fund}|${period}`); return !e || e.bootstrap === true; };
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dm = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${+m[3]} ${MON[+m[2] - 1]}` : '?'; };
    const big = n => { const a = Math.abs(n || 0), s = (n || 0) < 0 ? '−' : ''; return a >= 1e9 ? `${s}$${(a / 1e9).toFixed(2)}bn` : a >= 1e6 ? `${s}$${(a / 1e6).toFixed(1)}M` : `${s}${usd(a)}`; };
    const sgn = n => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(Math.round(n || 0)).toLocaleString();
    const SNAP = 'a quarter-end snapshot filed weeks later, not a trade today';
    for (const e of events) {
      const id = `13f:${e.fund}:${e.period}`;
      if (existing.has(id)) continue;
      const hits = (e.bookHits || []).map(h => tagOf(h.ticker)), tag = hits.includes('in-book') ? 'in-book' : hits.includes('watchlist') ? 'watchlist' : 'market-wide';
      const f = FUNDS[e.fund] || {}, L = f.latest && f.latest.period === e.period ? f.latest : null;
      push({ id, what: 'filing', fund: e.fund, period: e.period, quarter: e.quarter, date: e.filed, severity: PF.newQuarter.severity, family: 'fund', ticker: null, issuer: e.name,
        tags: [tag, 'SC 13F', ...(e.bootstrap ? ['backfill'] : [])],
        headline: `${e.name} · 13F ${e.quarter} · ${Number(e.positions || 0).toLocaleString()} positions · ${e.new} new, ${e.added} added, ${e.reduced} reduced, ${e.exited} exited`,
        detail: [`${big(e.valueUSD)} reported`, `filed ${dm(e.filed)}`, e.via === 'notice' ? `via 13F-NT notice → CIK ${e.cik}` : null, L && L.units === 'thousands' ? 'filer reports in thousands (×1000 applied)' : null,
          (e.bookHits || []).length ? `book/watch: ${e.bookHits.slice(0, 6).map(h => `${h.ticker} ${h.action}`).join(', ')}${e.bookHits.length > 6 ? ` +${e.bookHits.length - 6}` : ''}` : 'no book or watchlist names',
          e.bootstrap ? 'backfill — first ingest by the 13F scan, not a new filing' : null].filter(Boolean).join(' · '),
        url: e.url || null, clearsWhen: 'read' });
      n13.filing++;
    }
    const BH = PF.bookHit;
    for (const h of (F13.bookHits || [])) {
      if (!h || !h.ticker || !tracked(h.fund) || !BH) continue;
      const pc = h.pctChg == null ? null : Math.abs(h.pctChg);
      if (!((BH.actions || []).includes(h.action) || (pc != null && pc >= BH.minPctChg))) continue;
      // policy.funds.bookHit.excludeKinds: a fund of that kind is logged but never escalated (Bridgewater,
      // kind 'macro', rebalances ~1,000 lines a quarter and moved 11 of Q2's 14 watchlist names).
      const live = tagOf(h.ticker), tag = live !== 'market-wide' ? live : (h.tag || 'market-wide'), old = isBackfill(h.fund, h.period),
        macroScale = (BH.excludeKinds || []).includes((FUNDS[h.fund] || {}).kind);
      const verb = h.action === 'New' ? 'opened a position' : h.action === 'Exited' ? 'exited' : `${h.action === 'Added' ? 'added' : 'reduced'} ${pc == null ? '' : pc + '% '}`.trim();
      const id = `13f:${h.fund}:${h.period}:${h.key || h.ticker}:${h.action}`;
      if (existing.has(id)) continue;
      push({ id, what: 'book-hit', fund: h.fund, period: h.period, quarter: h.quarter, usd: Math.round(Math.abs(h.valueChgUSD || 0)), date: h.filed, severity: old ? ((PF.backfill && PF.backfill.severity) || 'Log') : macroScale ? 'Log' : BH.severity, family: 'fund', ticker: h.ticker,
        issuer: h.name, tags: [tag, 'SC 13F', ...(old ? ['backfill'] : []), ...(macroScale ? ['macro-scale'] : [])],
        headline: `${h.ticker} · ${h.name} ${verb}${h.putCall ? ` (${h.putCall} options)` : ''} · 13F ${h.quarter}`,
        detail: [`${sgn(h.sharesChg)} sh`, `position now ${big(h.valueUSD)} (${h.valueChgUSD >= 0 ? '+' : ''}${big(h.valueChgUSD)})`, `filed ${dm(h.filed)}`, SNAP, old ? 'backfill — first ingest by the 13F scan' : null].filter(Boolean).join(' · '),
        url: h.url || null, clearsWhen: 'read' });
      n13.hit++;
    }
    const C = F13.consensus, CS = PF.consensus;
    if (C && CS) for (const r of (C.New || [])) {
      if (!r || (r.count || 0) < CS.minFunds) continue;
      const id = `13f:consensus:${C.period}:${r.key}:New`;
      if (existing.has(id)) continue;
      const filed = (r.funds || []).map(x => FUNDS[x] && FUNDS[x].latest && FUNDS[x].latest.period === C.period ? FUNDS[x].latest.filed : null).filter(Boolean).sort().pop() || null;
      push({ id, what: 'consensus', period: C.period, quarter: C.quarter, usd: Math.round(Math.abs(r.valueUSD || 0)), date: filed, severity: CS.severity, family: 'fund', ticker: r.ticker || null, issuer: r.name,
        tags: [tagOf(r.ticker), 'SC 13F'],
        headline: `${r.ticker || r.key}${r.putCall ? ` ${r.putCall}` : ''} · ${r.count} of ${C.funds} tracked funds opened new positions · 13F ${C.quarter}`,
        detail: `${(r.names || r.funds || []).join(', ')} · ${big(r.valueUSD)} combined · ${SNAP}`, url: null, clearsWhen: 'read' });
      n13.consensus++;
    }
  }
  // ── PHASE 7: HKEX disclosure of interests (19 Sep 2026) ───────────────────
  // data/hkex.json is di.hkex.com.hk's own notices table parsed by scripts/hkex-di.js on GitHub
  // Actions; this block only judges it, against policy.hkex. Four things decided here, each one a
  // way this feed could have lied:
  //
  //  1. THE TIER KEYS OFF direction + role, NEVER OFF WORDS. hkex-di.js derives direction from an
  //     allow-list of HKEX's own standard codes, because the "Reason for disclosure" column is a
  //     number whose wording includes "you acquired a security interest" (a pledge against a
  //     stock-lending book — not a purchase) and "the percentage level of your interest has reduced
  //     because: any other event" (SMIC's 24 Jun crossing, caused by SMIC issuing 547m new shares —
  //     not a sale). Matching prose here would turn both into trades. Only direction 'buy'/'sell'
  //     can reach the buy/sell tiers; everything else is policy.hkex.other, at Log, and its line
  //     says NOT A TRADE in HKEX's own wording rather than inventing a verb.
  //  2. THE DATE ON THE ROW IS THE FILING DATE. A notice carries two: `date` is the relevant event
  //     and `filed` comes from the form serial, three business days later at most. The Inbox sorts
  //     by date and a row must never claim to be newer than the moment the fact became public, so
  //     `date` here is `filed` and the detail line names the dealing date out loud.
  //  3. MONEY IS QUOTED IN HKD, WHICH IS WHAT THE FILING SAYS. `usd` exists only so this family
  //     sorts against the others; it is derived through fx.json (SGD per unit), and when either the
  //     price, the share count or the rate is missing there is no number at all — never a zero.
  //  4. TAGS COME FROM THE BOOK, NOT FROM tagOf(). tagOf's map deliberately drops .HK/.SI/.AX
  //     symbols (EDGAR cannot see them), so asking it about 0700 would answer 'market-wide' about a
  //     name that is 3.0% of the book. The HK codes are read from book.json here instead.
  //
  // policy.hkex.substantialShareholder.minPctChange is NOT applied: a notice records the percentage
  // AFTER the event and hkex.json carries no before, so the change is unknown. Deriving it from the
  // share count would assume the class size did not move — the exact assumption SMIC's crossing
  // breaks. The key stays in policy.json for the day hkex.json carries pctBefore; until then every
  // substantial-shareholder row is Log on its own merits, which is where the tier puts it anyway.
  // No hkex.json (or no policy.hkex) → nothing, silently.
  const HK = J('hkex.json'), PH = policy.hkex;
  const nhk = { rows: 0, notable: 0 };
  if (HK && PH) {
    const fx = (J('fx.json') || {}).rates || {};
    const hkCode = yf => { const m = /^(\d{3,5})\.HK$/i.exec(String(yf || '').trim()); return m ? (m[1].length < 4 ? m[1].padStart(4, '0') : m[1]) : null; };
    const hkHeld = new Map();
    book.holdings.forEach(h => { const c = hkCode(h.yf); if (c) hkHeld.set(c, 'in-book'); });
    Object.values(watch).forEach(arr => { if (!Array.isArray(arr)) return; arr.forEach(e => {
      if (!e || typeof e !== 'object') return;
      const c = hkCode(e.yf) || hkCode(e.t) || hkCode(e.symbol) || (/^\d{4,5}$/.test(String(e.hk || '')) ? String(e.hk) : null);
      if (c && !hkHeld.has(c)) hkHeld.set(c, 'watchlist');
    }); });
    const hkTag = c => hkHeld.get(String(c)) || 'market-wide';
    const money = (n, cur) => { const a = Math.abs(n);
      return `${cur} ${a >= 1e9 ? (a / 1e9).toFixed(2) + 'bn' : a >= 1e6 ? (a / 1e6).toFixed(1) + 'M' : Math.round(a).toLocaleString()}`; };
    const sg = n => `S$${Math.abs(n) >= 1e6 ? (Math.abs(n) / 1e6).toFixed(1) + 'M' : Math.round(Math.abs(n)).toLocaleString()}`;
    const dm = iso => { const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${+m[3]} ${M[+m[2] - 1]}` : '?'; };
    for (const f of (HK.filings || [])) {
      if (!f || !f.serial || !f.code) continue;
      const id = `hk:${f.code}:${f.serial}`;
      if (existing.has(id)) continue;
      const director = f.role === 'director-or-ceo';
      const tier = director && f.direction === 'buy' ? PH.directorBuy
        : director && f.direction === 'sell' ? PH.directorSell
        : f.role === 'substantial-shareholder' && (f.direction === 'buy' || f.direction === 'sell') ? PH.substantialShareholder
        : PH.other;
      const sev = (tier && tier.severity) || 'Log';
      if (sev === 'ignore') continue;
      const roleLabel = director ? 'director or chief executive' : f.role === 'substantial-shareholder' ? 'substantial shareholder' : 'filer';
      const cur = f.currency || 'HKD';
      const native = f.sharesInvolved != null && f.avgPrice != null ? f.sharesInvolved * f.avgPrice : null;
      const sgd = native != null && fx[cur] ? native * fx[cur] : null;
      const usdEq = sgd != null && fx.USD ? sgd / fx.USD : null;
      const verb = f.direction === 'buy' ? 'bought' : f.direction === 'sell' ? 'sold' : null;
      const size = native != null ? money(native, cur) : f.sharesInvolved != null ? `${f.sharesInvolved.toLocaleString()} sh` : 'shares';
      const why = f.reasonText ? `“${f.reasonText}”` : f.reason ? `reason code ${f.reason}` : 'no reason code on the row';
      const stake = f.sharesAfter != null
        ? `now holds ${f.sharesAfter.toLocaleString()} sh${f.pctAfter != null ? ` (${f.pctAfter}% of that share class${f.position ? ', ' + f.position : ''})` : ''}`
        : null;
      const when = `dealt ${dm(f.date)}, filed ${dm(f.filed)}${f.filedLagDays != null ? ` (${f.filedLagDays}d)` : ''}`;
      push({ id, date: f.filed || f.date, ...(usdEq != null ? { usd: Math.round(usdEq) } : {}),
        severity: sev, family: 'insider', ticker: f.code, issuer: f.name || f.yf,
        tags: [hkTag(f.code), 'HKEX', f.role || 'unclassified-form'],
        headline: verb
          ? `${f.yf} · ${f.filer || 'a filer'} (${roleLabel}) ${verb} ${size}`
          : `${f.yf} · ${f.filer || 'a filer'} (${roleLabel}) · NOT A TRADE · HKEX code ${f.reason || '?'}`,
        detail: [
          f.sharesInvolved != null ? `${f.sharesInvolved.toLocaleString()} sh${f.avgPrice != null ? ` at ${cur} ${f.avgPrice}` : ' · no price on the notice'}` : 'no share figure on the notice',
          sgd != null ? `≈ ${sg(sgd)}` : null,
          stake, when,
          verb ? `HKEX code ${f.reason}: ${why}` : `HKEX's own wording: ${why} — a code that is neither a purchase nor a sale, so no trade is claimed`,
          tier && tier.why ? `why ${sev}: ${tier.why}` : null,
        ].filter(Boolean).join(' · '),
        url: f.url || null, clearsWhen: 'read' });
      nhk.rows++;
      if (sev === 'Notable') nhk.notable++;
    }
  }
  // ── PHASE 8: the theme radar (20 Sep 2026) ────────────────────────────────
  // data/themes.json is EDGAR full-text search COUNTED by scripts/themes.js (GitHub Actions, 06:20
  // SGT on Mondays); this block only judges it, against policy.themes. Four decisions, each one a
  // way this feed could contradict itself in the Inbox:
  //
  //  1. TWO AXES, TWO ROWS. `stage` is the DISCOVERY ladder (Watching → Candidate → Evidenced →
  //     Priced) and `crowding` is a separate axis (none / proposed / packaged / crowded). A theme
  //     can be crowded having never been a Candidate — humanoid robot is exactly that today: its
  //     distinct filers peaked at 9 and four trusts already have an effective prospectus. Product
  //     without breadth is a real state, not a contradiction, so it gets its own row with its own
  //     id, and a stage row never names a crowding level as though it were a rung.
  //  2. THE LADDER IS POLICY, NOT CODE (policy.themes.ladder). A history row whose `to` is not on
  //     it belongs to the superseded shape of the file — the radar's first run folded 'Crowded' in
  //     as a top rung and produced a file that said stage Crowded three lines under the sentence
  //     explaining why the theme was not even a Candidate. Those rows are counted on stdout and
  //     never alerted: announcing a stage that no longer exists is the contradiction this phase
  //     was fixed to remove. A row whose `from` is off the ladder is the same theme RE-DERIVED
  //     under the new contract, so it is written as the first reading of the rung — never as a
  //     demotion, because nothing about the theme fell.
  //  3. A FIRST READING IS NOT NEWS. The rung is the highest ever attained, so a theme found at
  //     Evidenced was Evidenced months before the radar existed (physical AI's candidateOn is
  //     2026-03-31). policy.themes.newTheme puts that at Log — the same rule the 13F backfill got
  //     on 13 Sep. Only a move between two rungs on the ladder is Notable.
  //  4. CROWDING IS DIFFED AGAINST THIS LOG. themes.json's history[] records stage transitions
  //     only, so the previous crowding level is read back from the newest theme:…:crowding: row
  //     already in alerts.json — itself an append-only history, and the only durable record of
  //     what was last said. Each row carries its level in a `crowding` field so the next run does
  //     not have to parse an id. When themes.js starts writing crowding into history[], read it
  //     from there instead and delete the fallback.
  //
  // Nothing here pushes (this file has no push channel at all) and nothing here sizes. Every figure
  // in a row is one themes.json carries, or arithmetic on the numbers it carries; the entry rule is
  // quoted as the file's own guidance line, attributed, never issued as an instruction. No
  // themes.json (or no policy.themes) → nothing, silently.
  const TH = J('themes.json'), PT = policy.themes;
  const nth = { stage: 0, crowding: 0, offLadder: 0 };
  let thLog = null;
  if (TH && PT) {
    const LADDER = Array.isArray(PT.ladder) && PT.ladder.length ? PT.ladder : ['Watching', 'Candidate', 'Evidenced', 'Priced'];
    const RUNG = LADDER.join(' → ');
    const onLadder = s => LADDER.indexOf(s) >= 0;
    const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const themeOf = new Map((TH.themes || []).map(t => [t.term, t]));
    const nOf = v => v == null ? '?' : Number(v).toLocaleString();
    const GUIDE = TH.guidance ? `themes.json’s own guidance line, quoted: “${TH.guidance}”` : null;
    const NOTE = PT.note ? `policy.themes: ${PT.note}` : null;
    // Which of the theme's filers the owner actually owns or watches. Zero is the normal answer and
    // is said out loud — the tag would otherwise imply a book connection that does not exist.
    function bookOverlap(t) {
      const seen = new Set(), hits = [];
      for (const f of (t && t.filersNewest) || []) {
        const k = f && f.ticker ? String(f.ticker).toUpperCase() : null;
        if (!k || seen.has(k)) continue;
        seen.add(k);
        const g = held.get(k);
        if (g) hits.push({ ticker: k, where: g });
      }
      return { tag: hits.some(h => h.where === 'in-book') ? 'in-book' : hits.some(h => h.where === 'watchlist') ? 'watchlist' : 'market-wide', hits };
    }
    // Every fragment is a number themes.json carries, or arithmetic over the numbers it carries.
    function numbers(t) {
      const L = [];
      const comp = (t.quarters || []).filter(q => q && !q.partial && q.filers != null);
      const open = (t.quarters || []).filter(q => q && q.partial).pop() || null;
      const a = comp[comp.length - 2] || null, b = comp[comp.length - 1] || null;
      if (a && b) L.push(`distinct filers ${a.q} ${nOf(a.filers)} → ${b.q} ${nOf(b.filers)}${a.truncated || b.truncated ? ' — a quarter at the paging ceiling carries a floor, not a count, so that pair is set aside unscored' : ''}`);
      else if (b) L.push(`distinct filers ${b.q} ${nOf(b.filers)} — only one complete quarter carries a count`);
      else L.push('no complete quarter carries a filer count');
      if (open) L.push(`${open.q} is still open (${nOf(open.filings)} filings, ${nOf(open.filers)} filers through ${open.to}) — reported, never compared`);
      const peak = comp.reduce((m, q) => (m && m.filers >= q.filers ? m : q), null);
      if (peak) L.push(`highest in any complete quarter: ${nOf(peak.filers)} filers (${peak.q})`);
      L.push(t.candidateOn ? `first doubled its distinct filers from a base above ten on ${t.candidateOn}` : 'has never doubled its distinct filers from a base above ten, so it has never been a Candidate');
      const c = t.crowding || {};
      L.push(`crowding ${c.level || '?'} — ${nOf(c.effectiveTrusts)} distinct trust(s) with an EFFECTIVE (485BPOS) prospectus across ${nOf(c.effectiveFilings)} filing(s), ${nOf(c.proposedFilings)} proposed (485APOS/N-1A), ${nOf(c.initiations)} fund-launch headline(s)`);
      if ((c.trusts || []).length) L.push(`trusts: ${c.trusts.slice(0, 4).map(x => `${x.trust} ${x.form} ${x.date}`).join('; ')}${c.trusts.length > 4 ? ` +${c.trusts.length - 4} more` : ''}`);
      const cl = (t.insiderOverlap || []).filter(o => o && o.cluster);
      L.push(cl.length
        ? `insider cluster among the theme’s own filers: ${cl.map(o => `${o.ticker || o.cik} (${nOf(o.insiders)} insiders by ${o.clusterOn})`).join(', ')}`
        : `no insider cluster among the ${(t.insiderOverlap || []).length} theme filer(s) that also appear in signals.json`);
      L.push(`${(t.pricedNames || []).length} of the theme’s names are in closes.json${(t.pricedNames || []).length ? ` (${t.pricedNames.join(', ')})` : ''} — co-movement needs 3, so the price leg is refused rather than invented`);
      L.push(`entry window ${t.entryWindow ? 'OPEN' : 'closed'} — themes.json computes it as stage Priced AND crowding not crowded`);
      const bo = bookOverlap(t);
      L.push(bo.hits.length
        ? `book/watchlist overlap: ${bo.hits.map(h => `${h.ticker} (${h.where})`).join(', ')}`
        : 'none of the theme’s filers is in the book or on the watchlist');
      return L;
    }

    // ── stage rows, straight from history[] ────────────────────────────────
    const hist = (TH.history || []).slice().sort((x, y) => String(x.at || '').localeCompare(String(y.at || '')));
    for (const h of hist) {
      if (!h || !h.term || !h.to) continue;
      if (!onLadder(h.to)) { nth.offLadder++; continue; }
      const at = String(h.at || TH.asOf || today).slice(0, 10);
      const id = `theme:${slug(h.term)}:stage:${h.from || 'none'}->${h.to}:${at}`;
      if (existing.has(id)) continue;
      const first = !h.from || !onLadder(h.from);
      const tier = first ? PT.newTheme : PT.stageChange;
      const sev = (tier && tier.severity) || (first ? 'Log' : 'Notable');
      if (sev === 'ignore') continue;
      const t = themeOf.get(h.term) || null;
      const bo = bookOverlap(t);
      const lead = first
        ? (h.from
          ? `history records this row as ‘${h.from}’ → ‘${h.to}’. ‘${h.from}’ is not on the discovery ladder (${RUNG}): crowding became a separate axis on ${PT.addedOn || '2026-09-20'}, so this is the FIRST READING of the rung and nothing about the theme fell`
          : `the first time the radar placed this theme on the discovery ladder (${RUNG}) — the rung is the highest ever attained, not this quarter’s reading`)
        : `moved ${h.from} → ${h.to} on the discovery ladder (${RUNG}) — the rung is the highest ever attained, so it never falls back on a quiet quarter`;
      push({ id, date: at, severity: sev, family: 'theme', ticker: null, issuer: h.term,
        term: h.term, axis: 'stage', stage: h.to,
        tags: [bo.tag, 'theme', 'stage', h.to, ...(first ? ['first-reading'] : [])],
        headline: first
          ? `${h.term} · theme stage ${h.to} · first reading`
          : `${h.term} · theme stage ${h.from} → ${h.to}`,
        detail: [lead,
          ...(t ? numbers(t) : ['this term is no longer carried in themes.json.themes[], so no count can be quoted for it']),
          (h.why || []).length ? `themes.json why[]: ${h.why.join(' | ')}` : null,
          t && (t.entryWindow || (t.crowding && t.crowding.level === 'crowded')) ? GUIDE : null,
          tier && tier.why ? `why ${sev}: ${tier.why}` : null, NOTE].filter(Boolean).join(' · '),
        url: null, clearsWhen: 'read' });
      nth.stage++;
    }

    // ── crowding rows, diffed against the newest crowding row in this log ──
    const levelOf = a => (a && a.crowding) || (/->([a-z]+):\d{4}-\d{2}-\d{2}$/.exec(String((a && a.id) || '')) || [])[1] || null;
    for (const t of (TH.themes || [])) {
      if (!t || !t.term || !t.crowding || !t.crowding.level) continue;
      const level = t.crowding.level;
      const pre = prior.alerts.filter(a => a && typeof a.id === 'string' && a.id.indexOf(`theme:${slug(t.term)}:crowding:`) === 0)
        .sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')))[0] || null;
      const prev = levelOf(pre);
      if (prev === level) continue;
      // The ABSENCE of product is not an event. A term seeded this week with no ETF at all would
      // otherwise open its life with a row announcing that nobody has filed a prospectus about it.
      if (!prev && level === 'none') continue;
      const at = String(TH.asOf || today).slice(0, 10);
      const id = `theme:${slug(t.term)}:crowding:${prev || 'none'}->${level}:${at}`;
      if (existing.has(id)) continue;
      const tier = PT.crowdingChange || {};
      const sev = tier.severity || 'Log';
      if (sev === 'ignore') continue;
      const c = t.crowding, bo = bookOverlap(t);
      const newest = (t.etfs || []).filter(e => e && e.effective && e.url)
        .sort((x, y) => String(y.date).localeCompare(String(x.date)))[0] || null;
      const lead = prev
        ? `crowding moved ${prev} → ${level}; the discovery rung is unchanged at ${t.stage}`
        : `the first crowding reading the radar has recorded for this term; the discovery rung is ${t.stage}`;
      const split = level === 'crowded' && !t.candidateOn
        ? `this theme is crowded while its rung is ${t.stage} and it has never been a Candidate — product without breadth: the prospectuses exist, the filer base never doubled. Both readings are true at once and neither cancels the other`
        : null;
      push({ id, date: at, severity: sev, family: 'theme', ticker: null, issuer: t.term,
        term: t.term, axis: 'crowding', crowding: level, stage: t.stage,
        tags: [bo.tag, 'theme', 'crowding', level, ...(prev ? [] : ['first-reading'])],
        headline: `${t.term} · theme crowding ${prev ? `${prev} → ${level}` : `${level} · first reading`} · ${nOf(c.effectiveTrusts)} trust(s) with an effective prospectus`,
        detail: [lead, split, ...numbers(t),
          level === 'crowded' || t.entryWindow ? GUIDE : null,
          tier.why ? `why ${sev}: ${tier.why}` : null, NOTE].filter(Boolean).join(' · '),
        url: newest ? newest.url : null, clearsWhen: 'read' });
      nth.crowding++;
    }
    thLog = `  themes: +${nth.stage} stage · +${nth.crowding} crowding`
      + (nth.offLadder ? ` · ${nth.offLadder} history row(s) name a stage that is not on the ladder (${RUNG}) — the superseded shape of the file, not alerted` : '')
      + ` · ${(TH.themes || []).length} theme(s) (scan checked ${(TH.scan && TH.scan.checkedAt) || 'never'})`;
  }
  // ── PHASE 9: the drawdown monitor (2 Oct 2026) ────────────────────────────
  // data/drawdown.json is written by scripts/drawdown.js from COMPLETED closes — each instrument on
  // its own exchange calendar — immediately before this file runs. It stores facts and band
  // crossings and makes no judgment; this block only judges them, against policy.drawdown. Five
  // decisions, each one a way this feed could have become the thing it was built to replace:
  //
  //  1. NO ROW HERE MAY ASK FOR A TRIM, EVER. policy.json regime.notRules records two things this
  //     book TESTED AND REJECTED: "P&L-triggered de-grossing (tested: harmful, return/drawdown 0.67
  //     vs 0.80)" and "volatility ceiling (tested: harmful)". Selling into a drawdown is the one
  //     response the owner's own backtest measured as destructive, so the only actions a row may
  //     request are REPAY (margin — and one-action.js, not this file, sizes it) or a written NOTE
  //     (thesis). policy.drawdown.purpose is QUOTED on every row rather than paraphrased, because a
  //     paraphrase is how "information" turns into "consider reducing" three edits from now.
  //  2. A FIRST READING IS NOT NEWS, AND THE EVENT'S OWN FLAG IS WHAT SAYS SO. drawdown.js marks
  //     every event of a bootstrap run `bootstrap: true`. Those states are months old — Xiaomi
  //     passed 40% below its peak on a 2025 bar — so they collapse into ONE Log summary row and
  //     produce no per-event rows at all. That is the rule the 13F backfill and the theme radar
  //     both learned the hard way. The gate is the EVENT's flag and not only drawdown.json's
  //     top-level `bootstrap`: that top-level field is `!prev`, so it is already false on the
  //     second run while the carried events are still bootstrap readings. Keying on it alone would
  //     fire thirteen Notables about nothing on the morning after the first one.
  //  3. SEVERITY IS BY SCOPE, NOT BY SIZE OF FALL. margin is the only scope where a price move
  //     compels a response, so it is always Notable. regime at band 80 and thesis at band 40 are
  //     Notable; the shallower bands are Log. An anomaly carries drawdown.js's own tier, which
  //     already required sigma AND materiality to BOTH bind (policy.drawdown.anomaly.bothMustBind).
  //  4. THE ids ARE drawdown.json's. They are stable by construction and already deduped there —
  //     the band is in the id, so re-crossing 40% after recovering to 30% is the same fact and
  //     cannot alert twice. This block never invents one.
  //  5. TAGS COME FROM THE BOOK, NOT FROM tagOf() — the phase-7 lesson. tagOf's map deliberately
  //     drops .HK/.SI/.AX symbols, so asking it about 0700 would answer 'market-wide' about a name
  //     that is 75bp of this NAV. Every drawdown position IS a book position by construction, so
  //     the yf symbols are read from book.json and tagOf is the fallback for the US lines.
  //
  // Every figure in a row is one drawdown.json carries, and every one of them wears the bar date it
  // came from. No drawdown.json (or no policy.drawdown) → nothing, silently.
  const DD = J('drawdown.json'), PD = policy.drawdown;
  const nrisk = { rows: 0, notable: 0, held: 0, boot: 0 };
  let riskLog = null;
  if (DD && PD) {
    const ddHeld = new Map();
    book.holdings.forEach(h => { if (h.yf) ddHeld.set(String(h.yf).toUpperCase(), 'in-book'); });
    const riskTag = yf => (yf && ddHeld.get(String(yf).toUpperCase())) || tagOf(yf);
    const PURPOSE = PD.purpose ? `policy.drawdown.purpose, quoted: “${PD.purpose}”` : null;
    const r2 = x => x == null || !Number.isFinite(Number(x)) ? '?' : String(+Number(x).toFixed(2));
    const asOf = String(DD.asOf || today).slice(0, 10);
    const SC = DD.scopes || {};
    const NW = SC.netWorth || null, RS = SC.riskSleeve || null, LV = SC.levered || null;
    // The two portfolio-level sentences every risk row is read against. Both carry their own
    // as-of, and the net-worth one carries its window: 21 sessions is not a max drawdown.
    const sleeveLine = RS ? `risk sleeve ${r2(RS.drawdownPct)}% below its peak (${RS.peak && RS.peak.on}) — ${r2(RS.usedOfTolerancePct)}% of the ${r2(RS.tolerancePct)}% tolerance, on ${RS.historySessions} session(s) from ${RS.historyFrom}` : null;
    // alerts.json is PUBLIC and so is the ounce count, so leverage or a call distance here would give the loan
    // away to within a few dollars (26 Dec 2026). The figures are in the email and behind the passphrase.
    const marginLine = LV ? `levered silver ${r2(LV.fromPeakPct)}% below its peak (${LV.peakOn}), borrowing ${LV.overCeilingBy > 0 ? 'above' : 'within'} the signed ${LV.ceiling}x ceiling, survivability ${LV.survivability && LV.survivability.pass === false ? 'FAIL' : 'pass'} · price ${LV.priceAsOf}${LV.priceTrust === 'low' ? ' (low-trust)' : ''}` : null;
    const nwLine = NW ? `net worth ${r2(NW.drawdownPct)}% below its peak (${NW.peak && NW.peak.on}) — ${r2(NW.usedOfTolerancePct)}% of the ${r2(NW.tolerancePct)}% tolerance, over ${NW.historySessions} session(s) from ${NW.historyFrom}, which is NOT a 1-year or max drawdown` : null;
    const events = (DD.events || []).filter(e => e && e.id && e.reason);
    const boot = events.filter(e => e.bootstrap === true);
    const live = events.filter(e => e.bootstrap !== true);
    // One summary row for the whole bootstrap cohort, keyed to the date it was FIRST recorded —
    // not to today — so it dedupes for the rest of the retention window instead of reprinting
    // every morning. On a genuine first run the two dates are the same day.
    if (boot.length) {
      const cohort = boot.map(e => String(e.firstSeen || '')).filter(Boolean).sort()[0] || asOf;
      const id = `risk:bootstrap:${cohort}`;
      const byReason = ['thesis', 'anomaly', 'regime', 'margin']
        .map(k => ({ k, n: boot.filter(e => e.reason === k).length })).filter(x => x.n);
      const worst = boot.filter(e => e.reason === 'thesis')
        .sort((a, b) => (a.fromPeakPct || 0) - (b.fromPeakPct || 0)).slice(0, 3);
      if (!existing.has(id)) {
        push({ id, date: cohort, severity: 'Log', family: 'risk', ticker: null, issuer: 'drawdown monitor',
          reason: 'bootstrap', bootstrap: true, scope: 'portfolio',
          tags: ['in-book', 'risk', 'bootstrap', 'first-reading'],
          headline: `drawdown monitor · first reading of ${boot.length} standing state(s) · nothing here crossed today`,
          detail: [
            `THESE ARE FIRST READINGS OF STATES THAT ALREADY EXISTED, NOT TODAY'S MOVES. ${boot.length} event(s) were recorded on the monitor's first run (${cohort}): ${byReason.map(x => `${x.n} ${x.k}`).join(', ')}. Every one of them had already crossed its band before the monitor existed — Xiaomi passed 40% below its peak on a 2025 bar — so none of them is news and none gets a line of its own.`,
            sleeveLine, marginLine, nwLine,
            worst.length ? `furthest below peak: ${worst.map(e => `${e.t} ${r2(e.fromPeakPct)}% (peak ${e.peakOn}, ${r2(e.navBp)}bp of NAV, close ${e.barOn})`).join('; ')}` : null,
            DD.bootstrapNote ? `drawdown.json's own note, quoted: “${DD.bootstrapNote}”` : null,
            `from here each of these bands is silent unless it WORSENS, and a recovery lowers it with no row at all (policy.drawdown.bandsNotStates). Per-event rows resume on the next run.`,
            `every figure is a COMPLETED close on the instrument's own exchange calendar · drawdown.json asOf ${asOf}, scan checked ${(DD.scan && DD.scan.checkedAt) || 'never'}`,
            PURPOSE,
          ].filter(Boolean).join(' · '),
          url: null, clearsWhen: 'read' });
        nrisk.rows++; nrisk.boot = boot.length;
      }
    }
    // Per-event rows. On a true bootstrap run there are none at all; otherwise only the events that
    // are NOT bootstrap readings, because a carried bootstrap event is the same non-news tomorrow.
    for (const e of (DD.bootstrap === true ? [] : live)) {
      if (existing.has(e.id)) { nrisk.held++; continue; }
      const band = e.band == null ? null : Number(e.band);
      const sev = e.reason === 'margin' ? 'Notable'
        : e.reason === 'regime' ? (band != null && band >= 80 ? 'Notable' : 'Log')
        : e.reason === 'thesis' ? (band != null && band >= 40 ? 'Notable' : 'Log')
        : e.reason === 'anomaly' ? (e.tier === 'notable' ? 'Notable' : 'Log')
        : 'Log';
      // The row's date is the COMPLETED BAR the figure came from, never the run time: a scope-level
      // row has no single bar, so it carries drawdown.json's asOf and says which it is.
      const date = String(e.barOn || asOf).slice(0, 10);
      const tag = e.yf ? riskTag(e.yf) : 'in-book';
      const stamp = e.barOn ? `close ${e.barOn}` : `drawdown.json asOf ${asOf}`;
      // An anomaly carries no band at all — it is a single session, not a standing state — so it
      // gets no band sentence. drawdown.js stores the MARGIN band negated (bands tighten as the
      // distance to the call SHRINKS, so a smaller number is the worse state); printing it raw
      // would read "band -40 → 30" about a band that got tighter, so it is said in distance.
      const bandMove = e.reason === 'anomaly' || band == null ? null
        : e.bandWas == null ? `band ${band}${e.reason === 'margin' ? '% of stressed distance remaining' : '%'} recorded for the first time`
        : e.reason === 'margin' ? `the stressed-distance band tightened from ${Math.abs(Number(e.bandWas))}% remaining to ${band}% remaining — it WORSENED, which is the only thing that emits a row`
        : `band ${e.bandWas}% → ${band}% — it WORSENED, which is the only thing that emits a row`;
      let headline, numbers, ask;
      if (e.reason === 'thesis') {
        headline = `${e.t} · ${r2(e.fromPeakPct)}% below its 2-year peak · band ${band}% · ${r2(e.navBp)}bp of NAV`;
        numbers = [`peak on ${e.peakOn}`, `${r2(e.navBp)}bp of NAV`,
          `materiality gate: policy.drawdown.thesis.minNavBp is ${e.minNavBp}bp, and a fall on a position smaller than that is not a risk fact however deep it is`];
        ask = `the ask is a NOTE reply naming the reason this is still held — it is NOT a request to trim, and trimming on drawdown tested harmful in this book`;
      } else if (e.reason === 'anomaly') {
        headline = `${e.t} · ${r2(e.dayPct)}% on ${e.barOn} · ${r2(e.sigma)} sigma · ${r2(e.navBp)}bp of NAV`;
        numbers = [`vol60 ${r2(e.vol60)}% annualised, so one session is ${r2(e.vol60 == null ? null : e.vol60 / Math.sqrt(252))}%`,
          `${r2(e.navBp)}bp of NAV${e.navSGD != null ? ` (S$${Math.round(Math.abs(e.navSGD)).toLocaleString()})` : ''}`,
          `tier ${e.tier || '?'} — sigma AND materiality both had to bind (policy.drawdown.anomaly.bothMustBind)`];
        ask = `${PD.anomaly && PD.anomaly.purposeOfTheLine ? `the purpose of this line, quoted: “${PD.anomaly.purposeOfTheLine}”` : 'this line asks whether news.json carried the story'} — it is not a reason to trade the move`;
      } else if (e.reason === 'regime') {
        headline = `${e.scope} · ${r2(e.drawdownPct)}% below peak · ${r2(e.usedPct)}% of the ${r2(e.tolerancePct)}% tolerance · band ${band}`;
        numbers = [sleeveLine, nwLine].filter(Boolean);
        ask = `this tests the ASSUMPTION the regime block states, not the holdings in it — calibration, the same logic as regime.killSwitch. Nothing here asks for a trade`;
      } else if (e.reason === 'margin') {
        headline = `silver · borrowing ${e.leverage > e.ceiling ? 'above' : 'within'} the signed ${e.ceiling}x ceiling · survivability ${e.survivabilityPass === false ? 'FAIL' : 'pass'}`;
        numbers = [marginLine, LV && LV.maintenanceRateSource ? `maintenance rate: ${LV.maintenanceRateSource}` : null].filter(Boolean);
        ask = `the response under the signed Rule 1 is REPAY, never sell, and one-action.js — not this row — sizes it. Reply DONE or DEFER there`;
      } else {
        headline = `${e.scope || e.t || 'risk'} · ${e.reason}`;
        numbers = [];
        ask = null;
      }
      push({ id: e.id, date, severity: sev, family: 'risk', ticker: e.t || null,
        issuer: e.n || e.scope || 'portfolio', reason: e.reason, scope: e.scope || null,
        band: band, bandWas: e.bandWas == null ? null : Number(e.bandWas),
        ...(e.navBp != null ? { navBp: e.navBp } : {}),
        tags: [tag, 'risk', e.reason, ...(band == null ? [] : ['band-' + band])],
        headline,
        detail: [
          e.why && e.reason !== 'margin' ? `drawdown.json's own sentence, quoted: “${e.why}”` : null,
          ...numbers, bandMove, ask,
          `COMPLETED BAR ONLY — ${stamp}; a session still trading has no close and no opinion here · first seen ${e.firstSeen || asOf}`,
          PURPOSE,
        ].filter(Boolean).join(' · '),
        url: null,
        clearsWhen: e.reason === 'thesis' ? 'you reply NOTE with the reason this is still held'
          : e.reason === 'margin' ? 'the repay in The One Action is reported DONE, or deferred'
          : 'read' });
      nrisk.rows++;
      if (sev === 'Notable') nrisk.notable++;
    }
    riskLog = `  risk: +${nrisk.rows} row(s) (${nrisk.notable} Notable) of ${events.length} retained event(s)`
      + (nrisk.boot ? ` · ${nrisk.boot} bootstrap reading(s) collapsed into ONE Log summary, no per-event rows (a first reading is not news)` : '')
      + (nrisk.held ? ` · ${nrisk.held} already in the log` : '')
      + (DD.bootstrap === true ? ' · drawdown.json reports bootstrap: true, so every per-event row is suppressed this run' : '')
      + ` · ${(DD.positions || []).length} priced position(s) (scan checked ${(DD.scan && DD.scan.checkedAt) || 'never'})`;
  }
  // ── write, append-only ────────────────────────────────────────────────────
  const alerts = out.concat(prior.alerts).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.at || '').localeCompare(a.at || '')).slice(0, policy.retention.alertsMax);
  fs.writeFileSync(D('alerts.json'), JSON.stringify({ generatedAt: new Date().toISOString(), policyVersion: policy.version, meta: { evaluated: [...evaluated].slice(-8000) }, alerts }, null, 1) + '\n');
  const n = out.filter(a => a.severity === 'Notable');
  console.log(`alerts.json: +${out.length} (${n.length} Notable) · ${alerts.length} total · evaluated ${evaluated.size} filings`);
  n.slice(0, 8).forEach(a => console.log(`  ! ${a.date} ${a.headline} [${a.tags.join(' ')}]`));
  if (F13 && PF) console.log(`  13F: +${n13.filing} filing · +${n13.hit} book/watch hit · +${n13.consensus} consensus (scan checked ${(F13.scan && F13.scan.checkedAt) || 'never'})`);
  if (thLog) console.log(thLog);
  if (riskLog) console.log(riskLog);
  if (HK && PH) console.log(`  HKEX: +${nhk.rows} notice(s) (${nhk.notable} Notable) of ${(HK.filings || []).length} retained · ${(HK.universe || []).length} code(s) (scan checked ${(HK.scan && HK.scan.checkedAt) || 'never'})`);
})();
