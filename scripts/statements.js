#!/usr/bin/env node
/*
 * statements.js — read the two monthly statements that arrive by email with the file attached, and move
 * the marks they prove. Added 26 Dec 2026.
 *
 * WHY: the loan mark sat at its June value for 203 days and the fund mark for 208, while the statements
 * that held both numbers were in the owner's inbox. The brief asked him for the loan balance instead. He
 * found that maddening, rightly. On 26 Dec he allowed the broker and Astral statements to be opened, "only
 * for reading of information". Nothing else in the mailbox is his consent: bank mail is never opened here.
 *
 * READ-ONLY IN MAIL. The AppleScript lists mails whose subject AND sender match, then copies one attachment to
 * a private temp folder that is deleted before this process ends. A killed run cannot clean up after itself,
 * so every run first sweeps what an earlier one left. Nothing is marked, moved, answered, deleted or sent
 * (fixtures/25 fails if a verb for any of those appears).
 *
 * THE FIGURES STAY PRIVATE. index.html carries its holdings in readable text on a public repo, and he agreed
 * to reading, not to publishing. So these marks are written to data/book.json only, flagged `private`; the
 * site gets them inside the encrypted book.enc, and index.html swaps them in once the device is unlocked.
 * validate-all.js fails the publish if one of them appears in a public file.
 *
 * THE FUND PDF IS LOCKED, and its password comes in a second mail from the same administrator. The words
 * of that mail go from Mail to this process to python over stdin. They are never an argument (visible in
 * `ps`), never a file, never a log line.
 *
 * A NUMBER IS ONLY WRITTEN IF THE STATEMENT AGREES WITH ITSELF. An email can be forged and a layout can
 * change, so each of these refuses the statement whole and changes nothing:
 *   - Gmail's own check must show dkim=pass for the sender's domain (a From: line proves nothing)
 *   - the holder's name (STATEMENT_HOLDER in the private env file) must be on it, and its month must be the
 *     month in the subject
 *   - every row must foot (long + short = total, total - prior = change), and cash + metal + accruals must
 *     equal the broker's own net asset value
 *   - a line this file does not know (a stock, a bond, a dividend, other metal) → refused, not ignored
 *   - the ounces on the statement must equal the ounces in the book: a trade is the owner's to record
 *   - the fund's shares x price must equal its market value to the rounding of the price
 *   - the statement must not be older than the mark, nor in the future, and must be within 50% of it
 *
 * The loan mark is cash plus accrued interest, all currencies, in SGD, so silver minus loan equals the
 * broker's net asset value.
 *
 * Cost: none on most days. A source is looked for when a month has ended since its mark, and on the Mondays
 * of the five weeks after one was read, in case the sender issued a corrected statement.
 * State: data/.statements.json (gitignored) — dates and outcomes, never a balance. Log lines the same.
 * Usage: node scripts/statements.js [--dry-run]     Exit 0 = done or nothing due; 2 = one could not be read.
 */
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..'), STATE = path.join(ROOT, 'data', '.statements.json');
const TMP_BASE = path.join(process.env.HOME || '/tmp', 'Library', 'Caches', 'pcc-statements');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const num = s => Number(String(s).replace(/,/g, ''));
const NUMS = /-?\d[\d,]*(?:\.\d+)?(?![\d%])/g;
const round2 = n => Math.round(n * 100) / 100;
const DAY = 864e5, daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const isoOf = (y, mName, d) => { const m = MONTHS.indexOf(mName); return m < 0 ? null : `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`; };
const lastMonthEnd = today => { const [y, m] = today.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10); };
const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);          // m is 1-12
const labelOf = ln => (/^ {0,3}(\S+(?: \S+)*)/.exec(ln) || [])[1] || null;
// A label for a message: no digits, because a crushed column can pull a figure into it.
const safe = lab => String(lab || 'unlabelled').split(/[\d(]/)[0].trim().slice(0, 40) || 'unlabelled';
const nextMonthEnd = d => { const [y, m] = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().split('-').map(Number); return monthEnd(y, m); };
const isMonthEnd = d => new Date(Date.parse(d + 'T00:00:00Z') + 864e5).getUTCDate() === 1;

// ── parsers: pure, text in, figures out, throw on anything unexpected ───────
/** The broker's monthly activity statement, from `pdftotext -layout`. */
function parseBroker(text) {
  text = String(text).replace(/\f/g, '');                               // page breaks
  const per = /^\s*Activity Statement - (\w+) (\d+), (\d{4}) - (\w+) (\d+), (\d{4})/m.exec(text);
  if (!per) throw new Error('no statement period found');
  const from = isoOf(per[3], per[1], per[2]), asOf = isoOf(per[6], per[4], per[5]);
  if (!from || !asOf || from.slice(0, 7) !== asOf.slice(0, 7) || !from.endsWith('-01') || !isMonthEnd(asOf)) throw new Error('the period is not one whole month');
  if (!/^Base Currency\s+SGD\s*$/m.test(text)) throw new Error('base currency is not SGD');

  // Net Asset Value: every row label must be known, and the parts must add to the broker's own total.
  const start = text.search(/^Net Asset Value\s*$/m), endM = /^ *Total \(Combined Assets\).*$/m.exec(text.slice(Math.max(0, start)));
  if (start < 0 || !endM) throw new Error('no Net Asset Value table');
  const rows = text.slice(start, start + endM.index + endM[0].length).split('\n').slice(1);
  const dates = rows.map(ln => ln.match(/[A-Z][a-z]+ \d+, \d{4}/g)).find(Boolean) || [];
  const last = /^(\w+) (\d+), (\d{4})$/.exec(dates[1] || '');
  if (!last || isoOf(last[3], last[1], last[2]) !== asOf) throw new Error('the Net Asset Value columns are not in the expected order');
  // prior · long · short · TOTAL · change. Each row must foot, or the columns are not what this reader thinks:
  // the sum below would hold for any one column, last month's included.
  const val = (ln, label) => {
    const n = (ln.slice(ln.indexOf(label) + label.length).match(NUMS) || []).map(num);
    if (n.length < 5) throw new Error(`the ${safe(label)} row does not have five figures`);
    if (Math.abs(n[1] + n[2] - n[3]) > 0.03 || Math.abs(n[3] - n[0] - n[4]) > 0.03) throw new Error(`the ${safe(label)} row does not foot`);
    return n[3];
  };
  let cash = 0, accruals = 0, metal = 0, total = null, cashRows = 0;
  for (const ln of rows) {
    // a row's own label starts in the first columns; text further right belongs to the Change in NAV box
    const lab = labelOf(ln);
    if (!lab || /^Carried by /.test(lab) || /^[A-Z][a-z]+ \d+, \d{4}$/.test(lab)) continue;
    if (lab === 'Cash') { cash += val(ln, lab); cashRows++; }
    else if (lab === 'Interest Accruals') accruals += val(ln, lab);
    else if (lab === 'Commodities') metal += val(ln, lab);
    else if (lab === 'Total (Combined Assets)') total = val(ln, lab);
    else if (['Total', 'Broker Interest Accruals', 'Metals Financing Fee Accruals'].includes(lab)) continue;   // subtotals of the above
    else throw new Error(`a line this reader does not know: "${safe(lab)}"`);
  }
  if (!cashRows || total == null) throw new Error('cash or the combined total is missing');
  if (Math.abs(cash + accruals + metal - total) > 0.05) throw new Error('cash + metal + accruals do not equal the net asset value');

  // Open Positions: one line of silver and nothing else, up to a closing total that equals the metal above.
  // The table can continue over a page break, so page furniture is skipped and never ends it.
  const at = text.search(/^Open Positions\s*$/m);
  if (at < 0) throw new Error('no Open Positions table');
  let oz = null, closed = null;
  for (const ln of text.slice(at).split('\n')) {
    if (!ln.trim() || /^\s*(Activity Statement - |Generated: )/.test(ln)) continue;
    const lab = labelOf(ln);
    if (lab === 'Total in SGD') { closed = (ln.match(NUMS) || []).map(num); break; }
    if (lab && /^(Open Positions|Carried by .*|Symbol|Commodities|USD|Total)$/.test(lab)) continue;
    const x = /^XAGUSD\s+(-?[\d,]+(?:\.\d+)?)\s+1\s/.exec(ln);
    if (!x || oz != null) throw new Error(`a position this reader does not know: "${safe(lab)}"`);
    oz = num(x[1]);
  }
  if (!closed || !closed.some(n => Math.abs(n - metal) <= 0.05)) throw new Error('the positions do not add to the metal in the net asset value');
  if (oz == null) throw new Error('no silver position found');
  return { asOf, oz, loan: round2(cash + accruals), metal: round2(metal), nav: round2(total) };
}

/** The fund administrator's monthly holding confirmation. */
function parseFund(text) {
  text = String(text).replace(/\f/g, '');
  const d = /shareholding value in the above fund at (\d{1,2}) (\w+) (\d{4})/.exec(text);
  const asOf = d && isoOf(d[3], d[2], d[1]);
  if (!asOf || !isMonthEnd(asOf)) throw new Error('no month-end holding date found');
  const tot = /Total Value of USD Shares:\s+USD\s+([\d,]+\.\d\d)\s*$/m.exec(text);
  if (!tot || (text.match(/Total Value of/g) || []).length !== 1) throw new Error('not exactly one USD total');
  let sum = 0, n = 0;
  for (const m of text.matchAll(/^\s*(\S.*? Series)\s+([\d,]+\.\d+)\s+([\d,]+\.\d+)\s+([\d,]+\.\d+)\s+-?[\d.]+%\s+([\d,]+\.\d\d)\s*$/gm)) {
    const shares = num(m[2]), price = num(m[4]), mv = num(m[5]), dp = (m[4].split('.')[1] || '').length;
    if (Math.abs(shares * price - mv) > shares * 0.5 * 10 ** -dp + 0.01) throw new Error('shares x price does not equal the market value');
    sum += mv; n++;
  }
  if (!n) throw new Error('no share class line found');
  if (Math.abs(sum - num(tot[1])) > 0.01) throw new Error('the share classes do not add to the total');
  return { asOf, value: round2(num(tot[1])), classes: n };
}

/**
 * Did Gmail itself verify the sender's domain? Only the first Authentication-Results line counts, because
 * Gmail writes it above anything the sender supplied. Gmail also repeats sender-chosen text inside that line
 * (the envelope address, in the spf part), so a quote anywhere refuses it and nothing after spf= is read.
 */
function dkimPass(headers, domain) {
  const unfolded = String(headers).replace(/\r\n?/g, '\n').replace(/\n[ \t]+/g, ' ');
  const h = unfolded.split('\n').find(l => /^Authentication-Results:/i.test(l)) || '';
  if (!/^Authentication-Results:\s*mx\.google\.com;/i.test(h) || h.includes('"')) return false;
  const parts = h.split(';').slice(1), stop = parts.findIndex(p => /^\s*(spf|dmarc|arc)=/i.test(p));
  const ok = new RegExp(`^\\s*dkim=pass\\s+header\\.i=@${domain.replace(/\./g, '\\.')}(\\s|$)`, 'i');
  return (stop < 0 ? parts : parts.slice(0, stop)).some(p => ok.test(p));
}

/** Is every word of the holder's name on the statement? Another investor's genuine statement also verifies. */
const isHolder = (text, name) => { const w = String(name || '').toUpperCase().split(/\s+/).filter(x => x.length > 1), t = new Set(String(text).toUpperCase().split(/[^A-Z]+/)); return w.length >= 2 && w.every(x => t.has(x)); };

/** Money never reaches a log line, the state file or the brief, whatever an error message says. */
const scrub = m => String(m).replace(/-?\d[\d,]*\.\d+|-?\d{1,3}(?:,\d{3})+|-?\d{5,}/g, '#').replace(/\s+/g, ' ').slice(0, 160);

/** Why a value may not replace a mark, or null if it may. */
function refuse({ value, asOf, mark, today, revision }) {
  if (!Number.isFinite(value)) return 'the value is not a number';
  if (asOf > today) return 'the statement is dated in the future';
  if (mark && (mark.asOf > asOf || (mark.asOf === asOf && !revision))) return `the mark is already as at ${mark.asOf}`;
  if (mark && mark.value && (Math.sign(mark.value) !== Math.sign(value) || Math.abs(value / mark.value - 1) > 0.5)) return 'it differs from the current mark by more than half, so a person should look';
  return null;
}

const SOURCES = [
  { key: 'broker', name: 'Interactive Brokers', holding: b => b.ibkr.loanId, subject: 'Monthly Activity Statement for', overdueAfter: 15,
    exact: /^Monthly Activity Statement for ([A-Z][a-z]+) (\d{4})$/, period: m => (MONTHS.includes(m[1]) ? monthEnd(+m[2], MONTHS.indexOf(m[1]) + 1) : null),
    domain: 'interactivebrokers.com', parse: parseBroker, value: p => p.loan,
    check: (p, b) => { const s = b.holdings.find(h => h.id === b.ibkr.silverId); return s && s.qty === p.oz ? null : 'the ounces on the statement differ from the book: a trade needs recording by hand'; } },
  { key: 'fund', name: 'Astral', holding: b => (b.holdings.find(h => h.t === 'ASTRAL') || {}).id, subject: 'Astral Value Fund VCC', overdueAfter: 25,
    exact: /^Astral Value Fund VCC (\d\d)\/(\d\d)\/(\d\d) NAV statement$/, period: m => { const e = monthEnd(2000 + +m[3], +m[1]); return e.slice(8) === m[2] ? e : null; },
    domain: 'ascentfunds.sg', locked: true, parse: parseFund, value: p => p.value, check: () => null },
];

/** The newest statement by the month in its subject, then by arrival: a late copy of an old month never wins. */
function pick(src, mails) {
  return mails.map(m => { const x = src.exact.exec(m.subject); return x ? { ...m, period: src.period(x) } : null; }).filter(m => m && m.period)
    .sort((a, b) => (a.period !== b.period ? (a.period < b.period ? 1 : -1) : a.at < b.at ? 1 : -1))[0] || null;
}

/** Look today? A month has ended since the mark; or it is a Monday soon after one was read (a correction). */
function isDue(mark, st, today) {
  if (!mark || mark.asOf < lastMonthEnd(today)) return true;
  return !!(st && st.asOf === mark.asOf && st.appliedAt && daysBetween(st.appliedAt.slice(0, 10), today) <= 35 && new Date(today + 'T00:00:00Z').getUTCDay() === 1);
}

// ── Mail ────────────────────────────────────────────────────────────────────
// Two scripts: LIST reads subjects and headers of mails that match on subject and sender; FETCH opens one
// mail that already passed the signature check. A date bound alone walks a 96k-message inbox (130 s); with a
// subject it answers in seconds. Fields are joined with characters 30/31, stripped from every field first,
// because a sender could otherwise write a whole record, verification line included, into a subject.
const AS_HEAD = `on clean(t)
  if t is missing value then return ""
  set t to t as text
  set old to AppleScript's text item delimiters
  repeat with c in {ASCII character 30, ASCII character 31}
    set AppleScript's text item delimiters to (c as text)
    set parts to text items of t
    set AppleScript's text item delimiters to " "
    set t to parts as text
  end repeat
  set AppleScript's text item delimiters to old
  return t
end clean
on inboxOf(acctAddr)
  tell application "Mail"
    repeat with a in accounts
      if (name of a is acctAddr) or ((email addresses of a) contains acctAddr) then return mailbox "INBOX" of a
    end repeat
  end tell
  error "no Mail account for the configured address" number 1002
end inboxOf
on fileAt(p)
  return POSIX file p
end fileAt
`;
const AS_LIST = AS_HEAD + `on run argv
  set {marker, domainPart, daysBack} to {(item 2 of argv) as text, (item 3 of argv) as text, (item 4 of argv) as integer}
  set d to (current date) - (daysBack * days)
  set RS to (ASCII character 30)
  set US to (ASCII character 31)
  set res to ""
  set mbx to my inboxOf((item 1 of argv) as text)
  tell application "Mail"
    with timeout of 60 seconds
      set found to (messages of mbx whose date received > d and subject contains marker and sender contains domainPart)
    end timeout
    repeat with m in found
      try
        with timeout of 15 seconds
          set res to res & ((id of m) as text) & US & my clean(subject of m) & US & (((date received of m) as «class isot») as string) & US & my clean(all headers of m) & RS
        end timeout
      end try
    end repeat
  end tell
  return res
end run`;
// argv: address · message id · file to save to, or "" to return the words of the mail instead
const AS_FETCH = AS_HEAD + `on run argv
  set {wanted, dest} to {(item 2 of argv) as integer, (item 3 of argv) as text}
  set mbx to my inboxOf((item 1 of argv) as text)
  tell application "Mail"
    with timeout of 30 seconds
      set m to first message of mbx whose id is wanted
      if dest is "" then return (content of m) as text
      set atts to mail attachments of m
      if (count of atts) is 1 then save (item 1 of atts) in (my fileAt(dest))
      return (count of atts) as text
    end timeout
  end tell
end run`;

class MailDown extends Error {}
function osa(script, args, seconds) {
  const r = spawnSync('osascript', ['-e', script, ...args], { encoding: 'utf8', timeout: seconds * 1000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new MailDown('Mail did not answer');
  return String(r.stdout).replace(/\n$/, '');
}
/** Every record must be exactly id · subject · date · headers. One that is not refuses the whole list. */
function splitMail(out) {
  return out.split('\x1e').filter(x => x.trim()).map(x => {
    const f = x.split('\x1f');
    if (f.length !== 4 || !/^\d+$/.test(f[0].trim()) || !/^\d{4}-\d\d-\d\dT/.test(f[2])) throw new Error('the mail list came back malformed');
    return { id: f[0].trim(), subject: f[1].trim(), at: f[2], headers: f[3] };
  });
}

// -I keeps python from importing anything planted beside a downloaded file; the user site is added back by
// name because that is where pikepdf lives. The words to try arrive on stdin.
const PY = `
import sys, json, io, site, subprocess
sys.path.append(site.getusersitepackages())
q = json.load(sys.stdin)
data = open(q['file'], 'rb').read()
if q['words']:
    import pikepdf
    for w in q['words']:
        try:
            with pikepdf.open(io.BytesIO(data), password=w) as p:
                b = io.BytesIO(); p.save(b); data = b.getvalue(); break
        except pikepdf.PasswordError: pass
    else: sys.exit(3)
r = subprocess.run(['/opt/homebrew/bin/pdftotext', '-layout', '-', '-'], input=data, capture_output=True, timeout=30)
if r.returncode: sys.exit(4)
sys.stdout.buffer.write(r.stdout)
`;
/** Candidate words from the password mail: anything after "password:", then every word in it. */
function wordsOf(body) {
  const out = [], add = w => { if (w && w.length >= 3 && w.length <= 60 && !out.includes(w)) out.push(w); };
  for (const l of String(body).split(/\r?\n|\r/)) { const m = /password[^:]*:\s*(.+)$/i.exec(l); if (m) add(m[1].trim()); }
  for (const t of String(body).split(/\s+/)) { add(t); add(t.replace(/^["'“”‘’(<[]+|["'“”‘’)>\].,;:]+$/g, '')); }
  return out.slice(0, 400);
}
function pdfText(file, words) {
  const r = spawnSync('/opt/homebrew/bin/python3', ['-I', '-c', PY], { input: JSON.stringify({ file, words }), encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status === 3) throw new Error('the password mail does not open the file');
  if (r.status !== 0) throw new Error('the PDF could not be read');
  return r.stdout;
}

// ── run ─────────────────────────────────────────────────────────────────────
function readOne(src, book, st, env, dir, today) {
  const h = book.holdings.find(x => x.id === src.holding(book));
  if (!h || !h.mark) throw new Error('its line is not in the book');
  const all = splitMail(osa(AS_LIST, [env.EMAIL_FROM, src.subject, src.domain, '50'], 75));
  const good = all.filter(m => dkimPass(m.headers, src.domain)), m = pick(src, good), unverified = pick(src, all);
  if (unverified && (!m || unverified.period > m.period) && unverified.period > h.mark.asOf) throw new Error('a statement arrived but its sender could not be verified');
  const revision = !!(m && st.asOf === h.mark.asOf && m.period === h.mark.asOf && st.mailAt && m.at > st.mailAt);
  if (!m || (m.period <= h.mark.asOf && !revision)) {
    const next = nextMonthEnd(h.mark.asOf);      // the statement being waited for, so one late month is one notice
    return daysBetween(next, today) > src.overdueAfter ? { status: 'overdue', period: next } : { status: 'not here yet' };
  }
  let words = [];
  if (src.locked) {
    const pw = good.filter(x => x.subject === m.subject + ' - Password').sort((a, b) => (a.at < b.at ? 1 : -1))[0];
    if (!pw) return { status: 'waiting for the password mail' };
    words = wordsOf(osa(AS_FETCH, [env.EMAIL_FROM, pw.id, ''], 40));
  }
  const file = path.join(dir, m.id + '.pdf');
  if (osa(AS_FETCH, [env.EMAIL_FROM, m.id, file], 40).trim() !== '1') throw Object.assign(new Error('the mail does not have exactly one attachment'), { period: m.period });
  try {
    const text = pdfText(file, words);
    if (!isHolder(text, env.STATEMENT_HOLDER)) throw new Error('the holder named on it is not the owner of this book');
    const p = src.parse(text);
    if (p.asOf !== m.period) throw new Error('the month inside it is not the month in its subject');
    const why = src.check(p, book) || refuse({ value: src.value(p), asOf: p.asOf, mark: h.mark, today, revision });
    if (why) throw new Error(why);
    return { status: 'read', id: h.id, value: src.value(p), asOf: p.asOf, period: p.asOf, mailAt: m.at, revision };
  } catch (e) { e.period = m.period; throw e; }
}

const readEnv = () => { const o = {}; try { fs.readFileSync(path.join(process.env.HOME, '.claude', 'portfolio-brief.env'), 'utf8').split('\n').forEach(l => { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()); if (m) o[m[1]] = m[2].trim(); }); } catch (_) {} return o; };
/** Folders left by a run that was killed. Ten minutes old, so a run beside this one keeps its own. */
function sweep(base) {
  let names = []; try { names = fs.readdirSync(base); } catch (_) { return; }
  for (const n of names) { const f = path.join(base, n); try { if (/^run-/.test(n) && Date.now() - fs.statSync(f).mtimeMs > 600000) fs.rmSync(f, { recursive: true, force: true }); } catch (_) {} }
}

function main() {
  const DRY = process.argv.includes('--dry-run');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' }), now = new Date().toISOString();
  sweep(TMP_BASE);
  const book = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'book.json'), 'utf8'));
  let state = {}; try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (_) {}
  const due = SOURCES.filter(s => isDue((book.holdings.find(x => x.id === s.holding(book)) || {}).mark, state[s.key], today));
  if (!due.length) { console.log(`statements: nothing due — every mark is from ${lastMonthEnd(today)} or later`); return 0; }
  const env = readEnv();
  if (!env.EMAIL_FROM || !env.STATEMENT_HOLDER) { console.error('statements: EMAIL_FROM and STATEMENT_HOLDER must both be set in the private env file'); return 2; }
  fs.mkdirSync(TMP_BASE, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(TMP_BASE, 'run-')), wipe = () => fs.rmSync(dir, { recursive: true, force: true });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { wipe(); process.exit(1); });
  let bad = 0;
  try {
    for (const src of due) {
      const was = state[src.key] || {}, row = { ...was, checkedOn: today };
      try {
        const r = readOne(src, book, was, env, dir, today);
        Object.assign(row, { status: r.status, period: r.period || null, why: null });
        if (r.status === 'read') {
          // editBook's own errors can quote both copies of a figure; the reason recorded is fixed text.
          let res; try { res = require('./edit-book.js').editBook({ id: r.id, value: r.value, asOf: r.asOf, privateMark: true, source: `edit-book ${today} — ${src.name} statement as at ${r.asOf}, read from the owner's mail by statements.js`, dryRun: DRY }); }
          catch (_) { throw Object.assign(new Error('the book would not take the figure (run edit-book.js by hand to see why)'), { period: r.asOf }); }
          Object.assign(row, { asOf: r.asOf, mailAt: r.mailAt, revision: r.revision, moved: !!res.changed, appliedAt: now });
        }
        console.log(`statements: ${src.name} — ${r.status}${r.asOf ? ` (as at ${r.asOf}${r.revision ? ', a corrected statement' : ''})` : ''}${DRY ? ' · dry-run, nothing written' : ''}`);
      } catch (e) {
        bad++;
        if (e instanceof MailDown) { row.mailDownOn = today; console.error(`statements: ${src.name} — Mail did not answer; nothing was read and nothing changed`); state[src.key] = row; break; }
        Object.assign(row, { status: 'refused', period: e.period || null, why: scrub(e.message) });
        console.error(`statements: ${src.name} — NOT applied: ${row.why}`);
      }
      // The brief says a thing once: noticeAt moves only when the outcome, the reason or the month changes.
      const key = s => [s.status, s.why, s.period].join('|');
      if (['refused', 'overdue'].includes(row.status) && key(row) !== key(was)) row.noticeAt = now;
      state[src.key] = row;
    }
  } finally { wipe(); }
  if (!DRY) { fs.writeFileSync(STATE + '.tmp', JSON.stringify(state, null, 1) + '\n'); fs.renameSync(STATE + '.tmp', STATE); }
  return bad ? 2 : 0;
}

module.exports = { parseBroker, parseFund, dkimPass, isHolder, scrub, refuse, wordsOf, lastMonthEnd, nextMonthEnd, pick, isDue, splitMail, sweep, SOURCES, AS_LIST, AS_FETCH };
if (require.main === module) { try { process.exitCode = main(); } catch (e) { console.error('statements: FAILED — ' + scrub(e.message)); process.exitCode = 2; } }
