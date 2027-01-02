/*
 * 25-statements — the monthly statements are read by code, and a statement that is forged, changed in
 * layout or inconsistent moves nothing.
 *
 * INCIDENT, 26 Dec 2026: the loan mark was 203 days old and the fund mark 208, both numbers were in the
 * owner's inbox every month, and the brief kept asking him for one of them. The mark was thousands short,
 * which put the margin-call estimate in the wrong place. The first version of the reader was then reviewed by
 * three independent agents before it ran live; the checks marked (review) are the holes they demonstrated.
 *
 * Every figure below is INVENTED (this repo is public). The layout copies `pdftotext -layout` output.
 */
const path = require('path');
module.exports = {
  name: '25-statements',
  incident: 'two marks were seven months stale while the statements that held them arrived by email every month',
  requires: ['scripts/statements.js'],
  run(ctx) {
    const T = require(path.join(ctx.root, 'scripts', 'statements.js')), fs = require('fs');
    const throws = (label, fn, re) => { let m = null; try { fn(); } catch (e) { m = e.message; } ctx.check(label, m != null && re.test(m), m == null ? 'accepted it' : m); };
    const eq = (label, got, want) => ctx.check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

    // ── the broker statement: 1,000 oz, cash 100.00 and -20,000.00, accruals -10.00 and -90.00 ──
    const broker = `
                                                                Activity Statement
Base Currency                                   SGD
Net Asset Value
                                 February 28, 2026                 March 31, 2026                                Change in NAV
                                             Total          Long          Short        Total        Change       Starting Value     31,000.00
Carried by Interactive Brokers LLC                                                                               Mark-to-Market     -1,000.00
Cash                                        120.00        300.00        -200.00       100.00        -20.00       Interest             -120.00
Interest Accruals                           -11.00          0.00         -10.00       -10.00          1.00
 Total                                      109.00        300.00        -210.00        90.00        -19.00
Carried by Interactive Brokers (U.K.) Limited
Cash                                    -19,900.00      4,000.00     -24,000.00   -20,000.00       -100.00
Commodities                              50,900.00     50,000.00           0.00    50,000.00       -900.00
Interest Accruals                           -91.00          0.00         -90.00       -90.00          1.00
 Broker Interest Accruals                   -85.00          0.00         -84.00       -84.00          1.00
 Metals Financing Fee Accruals               -6.00          0.00          -6.00        -6.00          0.00
 Total                                   30,909.00     54,000.00     -24,090.00    29,910.00       -999.00

 Total (Combined Assets)                 31,018.00     54,300.00     -24,300.00    30,000.00     -1,018.00

Open Positions
Carried by Interactive Brokers (U.K.) Limited
Symbol                    Quantity   Mult     Cost Price      Cost Basis   Close Price        Value    Unrealized P/L
Commodities
USD
XAGUSD                       1,000      1    20.00000000       20,000.00       40.0000    40,000.00         20,000.00
 Total                                                         20,000.00                  40,000.00         20,000.00

 Total in SGD                                                  25,000.00                  50,000.00         25,000.00

Activity Statement - March 1, 2026 - March 31, 2026                                                          Page: 4
Interest Accruals                                                     Fees
`;
    eq('the loan is cash plus accrued interest, so silver minus loan is the net asset value', T.parseBroker(broker), { asOf: '2026-03-31', oz: 1000, loan: -20000, metal: 50000, nav: 30000 });
    throws('a row that does not foot is refused', () => T.parseBroker(broker.replace('-20,000.00       -100.00', '-10,000.00       -100.00')), /Cash row does not foot/);
    throws('rows that foot but do not add to the broker\'s own total are refused', () => T.parseBroker(broker.replace('4,000.00     -24,000.00   -20,000.00       -100.00', '4,000.00     -14,000.00   -10,000.00      9,900.00')), /do not equal the net asset value/);
    throws('(review) last month\'s column under this month\'s date is refused', () => T.parseBroker(broker.replace('February 28, 2026                 March 31, 2026', 'March 31, 2026                 February 28, 2026')), /not in the expected order/);
    const split = extra => broker.replace(' Total                                                         20,000.00', 'Activity Statement - March 1, 2026 - March 31, 2026                             Page: 3\n\f\nOpen Positions\nSymbol                    Quantity   Mult\n' + extra + ' Total                                                         20,000.00');
    eq('a page break inside the positions table is read through', T.parseBroker(split('')).oz, 1000);
    throws('(review) a second metal after a page break is refused', () => T.parseBroker(split('XAUUSD                           5      1    20.0       100.0   40.0   200.00   100.00\n')), /position this reader does not know/);
    throws('(review) a position row pushed out of its column is refused, not skipped', () => T.parseBroker(broker.replace(' Total                                                         20,000.00', '        XAUUSD                   5      1    20.0       100.0   40.0\n Total                                                         20,000.00')), /unlabelled/);
    throws('(review) positions that do not add to the metal line are refused', () => T.parseBroker(broker.replace('25,000.00                  50,000.00         25,000.00', '25,000.00                  44,000.00         19,000.00')), /do not add to the metal/);
    throws('an asset class this reader does not know is refused, not skipped', () => T.parseBroker(broker.replace('Commodities                              50,900', 'Stock 1,234.56 1,300.00 0.00\nCommodities                              50,900')), /does not know: "Stock"$/);
    throws('a second open position is refused', () => T.parseBroker(broker.replace(' Total                                                         20,000.00', 'XAUUSD                           5      1    20.0       100.0   40.0   200.00   100.00\n Total                                                         20,000.00')), /position this reader does not know/);
    throws('a statement for part of a month is refused', () => T.parseBroker(broker.replace('March 1, 2026 - March 31, 2026', 'March 1, 2026 - March 20, 2026')), /not one whole month/);
    throws('another base currency is refused', () => T.parseBroker(broker.replace('SGD\nNet', 'USD\nNet')), /base currency/);
    throws('an empty or unreadable file is refused', () => T.parseBroker(''), /no statement period/);

    // ── the fund confirmation ──
    const fund = `
We confirm the shareholding value in the above fund at 31 March 2026 to be as follows:
Share Series                                                 Shares         Prev NAV        NAV per share      Performance       Market Value
Astral Value Fund - Class A - Lead Series                    500.00           101.00               100.00           -0.99%          50,001.50
                                                                              Total Value of USD Shares:                       USD 50,001.50
`;
    eq('the fund value and its date come from the statement', T.parseFund(fund), { asOf: '2026-03-31', value: 50001.5, classes: 1 });
    throws('shares times price must equal the market value', () => T.parseFund(fund.replace(/50,001\.50/g, '60,001.50')), /shares x price/);
    throws('the total must equal the share classes', () => T.parseFund(fund.replace('USD 50,001.50', 'USD 50,101.50')), /do not add/);
    throws('a second currency total is refused', () => T.parseFund(fund + 'Total Value of EUR Shares:   EUR 1.00\n'), /exactly one USD total/);
    throws('a date that is not a month end is refused', () => T.parseFund(fund.replace('31 March', '30 March')), /month-end/);

    // ── who really sent it ──
    const ar = s => `Received: x\r\nAuthentication-Results: mx.google.com;\r\n       ${s}\r\nFrom: a@example.invalid\r\n`;
    ctx.check('a verified sender passes, folded header and all', T.dkimPass(ar('dkim=pass header.i=@interactivebrokers.com header.s=k; spf=pass'), 'interactivebrokers.com'));
    ctx.check('a failed signature is refused', !T.dkimPass(ar('dkim=fail header.i=@interactivebrokers.com; spf=pass'), 'interactivebrokers.com'));
    ctx.check('a pass for somebody else\'s domain is refused', !T.dkimPass(ar('dkim=pass header.i=@evil.example; dkim=fail header.i=@interactivebrokers.com'), 'interactivebrokers.com'));
    ctx.check('a look-alike domain is refused', !T.dkimPass(ar('dkim=pass header.i=@interactivebrokers.com.evil.example'), 'interactivebrokers.com') && !T.dkimPass(ar('dkim=pass header.i=@interactivebrokersXcom'), 'interactivebrokers.com'));
    ctx.check('a forged result written lower down by the sender is ignored', !T.dkimPass(ar('dkim=none') + 'Authentication-Results: mx.google.com; dkim=pass header.i=@interactivebrokers.com\r\n', 'interactivebrokers.com'));
    ctx.check('(review) a pass hidden in the envelope address is refused, quoted or not',
      !T.dkimPass(ar('dkim=pass header.i=@evil.example header.s=s1; spf=pass (google.com: domain of "a; dkim=pass header.i=@interactivebrokers.com "@evil.example)'), 'interactivebrokers.com')
      && !T.dkimPass(ar('dkim=pass header.i=@evil.example; spf=pass (domain of a; dkim=pass header.i=@interactivebrokers.com b)'), 'interactivebrokers.com')
      && !T.dkimPass(ar('dkim=pass header.i=x header.i=@interactivebrokers.com'), 'interactivebrokers.com'));
    const rec = f => f.join('\x1f') + '\x1e';
    eq('the mail list splits into its four fields', T.splitMail(rec(['7', 'S', '2026-04-03T00:00:00', 'H'])), [{ id: '7', subject: 'S', at: '2026-04-03T00:00:00', headers: 'H' }]);
    throws('(review) a subject carrying separators cannot supply its own verification line', () => T.splitMail(rec(['7', 'S', '2026-04-03T00:00:00', 'Authentication-Results: mx.google.com; dkim=pass header.i=@interactivebrokers.com', '2026-04-01T00:00:00', 'real'])), /malformed/);
    ctx.check('(review) and the Mail script strips them from every field it did not write', ['subject of m', 'all headers of m'].every(x => T.AS_LIST.includes(`my clean(${x})`)));
    ctx.check('(review) mail from anyone else is never opened: the sender is part of the lookup, and opening comes after the check',
      /whose date received > d and subject contains marker and sender contains domainPart/.test(T.AS_LIST) && !/save |content of|mail attachments/.test(T.AS_LIST.split('on run argv')[1]));
    ctx.check('(review) another investor\'s genuine statement is refused', T.isHolder('Zed Quill Example\nblk 1', 'EXAMPLE ZED QUILL') && !T.isHolder('Dear Another Investor Pte Ltd', 'EXAMPLE ZED QUILL') && !T.isHolder('EXAMPLE', '') && !T.isHolder('Zedquill Example', 'EXAMPLE ZED QUILL'));
    ctx.check('a From: line on its own proves nothing', !T.dkimPass('From: donotreply@interactivebrokers.com\r\n', 'interactivebrokers.com'));

    // ── when a proven number may still not be written ──
    const mark = { value: -100, asOf: '2026-02-28' }, r = o => T.refuse({ value: -110, asOf: '2026-03-31', mark, today: '2026-04-05', ...o });
    eq('a newer statement in range is allowed', r({}), null);
    ctx.check('an older or equal date never replaces a newer mark', /already as at/.test(r({ asOf: '2026-02-28' })) && /already as at/.test(r({ asOf: '2026-01-31' })));
    ctx.check('a future date is refused', /future/.test(r({ asOf: '2026-04-30' })));
    ctx.check('a jump of more than half, or a change of sign, waits for a person', /person should look/.test(r({ value: -200 })) && /person should look/.test(r({ value: 110 })));
    eq('(review) a corrected statement for the same month is allowed, an older month never is', [r({ asOf: '2026-02-28', revision: true }), /already as at/.test(r({ asOf: '2026-01-31', revision: true }))], [null, true]);
    const B = T.SOURCES[0], F = T.SOURCES[1], ml = (subject, at) => ({ subject, at });
    eq('(review) the newest MONTH is read, not the newest mail', T.pick(F, [ml('Astral Value Fund VCC 02/28/26 NAV statement', '2026-04-02T05:30'), ml('Astral Value Fund VCC 03/31/26 NAV statement', '2026-04-02T05:00')]).period, '2026-03-31');
    eq('across a year end too, and the later copy of one month wins', [T.pick(B, [ml('Monthly Activity Statement for December 2026', 'a'), ml('Monthly Activity Statement for January 2027', 'a')]).period, T.pick(B, [ml('Monthly Activity Statement for March 2026', '1'), ml('Monthly Activity Statement for March 2026', '2')]).at], ['2027-01-31', '2']);
    const applied = { asOf: '2026-03-31', appliedAt: '2026-04-04T00:00:00Z' }, m3 = { asOf: '2026-03-31' };
    eq('looked for when a month has ended, on Mondays after a reading, and otherwise not at all',
      [T.isDue({ asOf: '2026-02-28' }, null, '2026-04-02'), T.isDue(m3, applied, '2026-04-13'), T.isDue(m3, applied, '2026-04-14'), T.isDue(m3, null, '2026-04-13')], [true, true, false, false]);
    eq('the statement being waited for is the one after the mark', [T.nextMonthEnd('2026-11-30'), T.nextMonthEnd('2026-12-31'), T.nextMonthEnd('2026-06-06')], ['2026-12-31', '2027-01-31', '2026-06-30']);
    ctx.check('(review) an error message cannot carry a figure into a log', !/\d{4}\.|22,?222|54321/.test(T.scrub('drift: book.json=-22222.22 html=-54321 and 22,222 as at 2026-03-31')) && /2026-03-31/.test(T.scrub('as at 2026-03-31')), T.scrub('drift: book.json=-22222.22 html=-54321 and 22,222 as at 2026-03-31'));
    const src = T.SOURCES.find(s => s.key === 'broker'), bk = { ibkr: { silverId: 1, loanId: 2 }, holdings: [{ id: 1, qty: 1000 }, { id: 2 }] };
    ctx.check('ounces that differ from the book stop the update', src.check({ oz: 1000 }, bk) === null && /recording by hand/.test(src.check({ oz: 900 }, bk)));
    eq('nothing is due until a month has ended', [T.lastMonthEnd('2026-12-31'), T.lastMonthEnd('2027-01-01'), T.lastMonthEnd('2028-03-01')], ['2026-11-30', '2026-12-31', '2028-02-29']);
    ctx.check('an exact subject is required: replies, forwards and the password mail are not the statement',
      T.SOURCES[1].exact.test('Astral Value Fund VCC 03/31/26 NAV statement') && !['RE: Astral Value Fund VCC 03/31/26 NAV statement', 'Astral Value Fund VCC 03/31/26 NAV statement - Password'].some(s => T.SOURCES[1].exact.test(s)));

    // ── reading only, and the password stays in memory ──
    const code = fs.readFileSync(path.join(ctx.root, 'scripts', 'statements.js'), 'utf8');
    const verb = /\b(delete|move|duplicate|forward|reply|redirect|send|make new|set (read|flagged|junk|deleted|subject|mailbox|status|content|background))\b/i.exec(T.AS_LIST + T.AS_FETCH);
    ctx.check('the Mail script holds no verb that changes the mailbox', !verb, verb && verb[0]);
    ctx.check('the words that open the fund file travel on stdin only', /input: JSON\.stringify\(\{ file, words \}\)/.test(code) && !/console\.[a-z]+\([^\n]*(words|pw\b|body)/.test(code) && !/writeFileSync\([^\n]*(words|pw\b|body)/.test(code));
    const old = path.join(ctx.home, 'Library', 'Caches', 'pcc-statements'), k = path.join(old, 'run-killed'), live = path.join(old, 'run-live');
    fs.mkdirSync(k, { recursive: true }); fs.mkdirSync(live); fs.writeFileSync(path.join(k, 'x.pdf'), 'x'); fs.utimesSync(k, new Date(Date.now() - 36e5), new Date(Date.now() - 36e5));
    T.sweep(old);
    ctx.check('(review) files left by a killed run are removed by the next one, and a run beside this one is left alone', !fs.existsSync(k) && fs.existsSync(live) && /finally \{ wipe\(\); \}/.test(code));
    eq('a password is found after its label, spaces and punctuation included', T.wordsOf('Hello\nPassword: ab c12.\nThanks').slice(0, 1), ['ab c12.']);

    // ── a figure from his mail stays out of the public page ──
    const FIG = 123456.78, html = () => fs.readFileSync(path.join(ctx.root, 'index.html'), 'utf8'), bk0 = ctx.read('book.json'), h = bk0.holdings.find(x => x.t === 'ASTRAL');
    const before = html(), line = () => ctx.read('book.json').holdings.find(x => x.id === h.id);
    const EB = (args) => ctx.run('edit-book.js', ['--id', String(h.id), ...args]);
    ctx.edit('book.json', b => { const x = b.holdings.find(y => y.id === h.id); x.manualNative = +new RegExp(`\\{id:${h.id},.*?manualNative:(-?[\\d.]+)`).exec(before)[1]; x.mark = { value: x.manualNative, asOf: ctx.daysAgo(40), source: 'FIXTURE-25' }; });   // as it was before its first statement
    ctx.expect('a statement figure goes to the book with the statement\'s date', EB(['--value', String(FIG), '--as-of', ctx.daysAgo(5), '--source', 'edit-book FIXTURE-25', '--private']), { exit: [0], stdoutMatch: [/data\/book\.json only/] });
    eq('value, date and the private flag are on the mark; index.html is byte for byte what it was', [line().manualNative, line().mark.asOf, line().mark.private, html() === before], [FIG, ctx.daysAgo(5), true, true]);
    ctx.expect('the publish check accepts the difference and says so', ctx.validateAll('private mark'), { passed: [/^book: \d+ holdings match index\.html exactly, apart from the marks kept private/, /^private: \d+ statement figure\(s\) are in no public file/], notProblems: [/DRIFT/] });
    EB(['--value', String(FIG + 1), '--as-of', ctx.daysAgo(4)]);
    eq('once private, a later edit stays private without being told', [line().manualNative, line().mark.private, html() === before], [FIG + 1, true, true]);
    ctx.edit('news.json', n => { (Array.isArray(n) ? n : n.items || n.news)[0].headline = 'FIXTURE-25 worth 123,457.78 today'; });
    ctx.expect('the same figure in any public file blocks the publish, and the message does not repeat it', ctx.validateAll('leaked'), { exit: [1], problems: [new RegExp(`^private marks: data/news\\.json carries the private figure of id ${h.id}$`)] });
    // The ounces are public, so the leverage or the margin-call distance is the loan by arithmetic.
    const PF = require(path.join(ctx.root, 'scripts', 'private-figures.js'));
    eq('leverage and call distance are taken out of a sentence about the silver loan', PF.redact('The silver loan leverage is 9.876x against the 1.4x ceiling, with the margin call 12.3% away.').text, 'The silver loan leverage is (figure in your email) against the 1.4x ceiling, with the margin call (figure in your email) away.');
    eq('and nothing else is touched', ['Trump Media hit with a $25M margin call, shares fall 12%.', 'Silver fell 3.2% to $42.10.', 'Prime-book leverage 2.9x. Silver rose 1%.'].map(x => PF.redact(x).n), [0, 0, 0]);
    ctx.edit('brief.json', b => { b.tldr[0] = 'FIXTURE-25 silver loan leverage is 9.876x.'; });
    ctx.expect('the publish check sees it in the brief', ctx.validateAll('derived'), { problems: [/data\/brief\.json carries 1 figure\(s\) that give the loan away/] });
    ctx.run('private-figures.js', ['--fix']);
    eq('and the morning run repairs it instead of going dark', ctx.read('brief.json').tldr[0], 'FIXTURE-25 silver loan leverage is (figure in your email).');
    ctx.run('extract-book.js');
    eq('rebuilding the book from the page keeps the private figure', [line().manualNative, line().mark.private], [FIG + 1, true]);
    ctx.expect('(review) a mark never moves backwards', EB(['--value', '5', '--as-of', ctx.daysAgo(30)]), { exit: [1], stderrMatch: [/move it backwards/] });
    ctx.expect('(review) nor to a date that does not exist', EB(['--value', '5', '--as-of', '2026-02-30']), { exit: [1], stderrMatch: [/past or present/] });
    ctx.expect('(review) nor to no date at all', EB(['--value', '5', '--as-of']), { exit: [1], stderrMatch: [/needs a date/] });
    ctx.expect('(review) moving only the date is reported as a change', EB(['--value', String(FIG + 1), '--as-of', ctx.daysAgo(2)]), { exit: [0], stdoutMatch: [/mark date moved to/] });

    // ── the brief says each outcome once ──
    ctx.write('.last-brief-at', new Date(Date.now() - 864e5).toISOString());
    const soon = new Date(Date.now() - 36e5).toISOString(), long = new Date(Date.now() - 3 * 864e5).toISOString();
    ctx.write('.statements.json', { broker: { status: 'read', asOf: ctx.daysAgo(5), moved: true, appliedAt: soon }, fund: { status: 'refused', why: 'FIXTURE-25 reason', noticeAt: soon } });
    ctx.expect('a fresh outcome is in the brief', ctx.dailyBrief('fresh'), { stdoutMatch: [/Interactive Brokers figure updated from your/, /Astral statement was not used: FIXTURE-25 reason/] });
    ctx.write('.statements.json', { broker: { status: 'read', asOf: ctx.daysAgo(5), moved: true, appliedAt: long }, fund: { status: 'refused', why: 'FIXTURE-25 reason', noticeAt: long } });
    const again = ctx.dailyBrief('again');
    ctx.check('(review) and not in the one after', !/figure updated from your|FIXTURE-25 reason/.test(again.stdout || ''));
  },
};
