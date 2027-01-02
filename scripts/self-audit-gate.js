#!/usr/bin/env node
/*
 * self-audit-gate.js — decides whether a change the nightly fixer wrote may be offered to the owner.
 *
 * The fixer is a language model with Read and Edit on a throwaway worktree: no shell, no network, no
 * git. It cannot run the tests, so it cannot claim they passed. Everything that turns its edits into a
 * proposal happens HERE, in code it is not allowed to touch:
 *   1. only allow-listed files changed, within a size a person can read in a minute;
 *   2. nothing added that opens a network host, a shell, or an environment variable;
 *   3. no fixture lost an assertion — the easy way to turn a red test green is to delete the check;
 *   4. the suite run with the change is no worse, fixture by fixture, than the suite run without it.
 * A pass is committed to a LOCAL branch audit/<date> and recorded as 'ready'. Nothing is merged and
 * nothing is pushed: the repository is public and this code drives real money decisions.
 *
 * CLI: node scripts/self-audit-gate.js <worktree> <item-id>    ·    --sync (mark shipped/declined)
 */
const fs = require('fs'), path = require('path'), os = require('os'), { spawn, spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..'), PROPS = path.join(ROOT, 'data', '.audit-proposals.ndjson');
const MAX_FILES = 6, MAX_LINES = 250;
const PROTECTED = /^scripts\/(self-audit|publish|encrypt-publish|credentials|edit-book|extract-book|journal|send-smtp|statements)[\w-]*\.js$/;
const ALLOWED = [/^scripts\/[\w-]+\.js$/, /^scripts\/lib\/[\w-]+\.js$/, /^fixtures\/\d\d-[\w-]+\.js$/, /^fixtures\/README\.md$/, /^(today|book|inbox)\.html$/, /^(common|funds)\.js$/, /^pcc\.css$/];
const DANGER = [[/child_process|execSync|spawnSync|\beval\(|new Function\(/, 'runs a shell or evaluates code'], [/process\.env/, 'reads an environment variable'],
  [/https?:\/\/(?!efts\.sec\.gov|www\.sec\.gov|di\.hkex\.com\.hk|query1\.finance\.yahoo\.com)[a-z0-9]/i, 'adds a web address'], [/gh[opsu]_[A-Za-z0-9]{20}|sk-ant-|BEGIN [A-Z ]*PRIVATE KEY/, 'contains something shaped like a secret']];

const allowed = f => !PROTECTED.test(f) && ALLOWED.some(r => r.test(f));
// Pure: files changed, added lines, and the two suite results → the reasons to refuse (empty = offer it).
function judge({ files, changedLines, added, before, after }) {
  const no = [];
  if (!files.length) return ['it changed nothing'];
  files.filter(f => !allowed(f)).forEach(f => no.push(`${f} is outside what the fixer may touch`));
  if (files.length > MAX_FILES) no.push(`${files.length} files is more than ${MAX_FILES}`);
  if (changedLines > MAX_LINES) no.push(`${changedLines} changed lines is more than ${MAX_LINES}`);
  DANGER.forEach(([re, why]) => { const hit = added.find(l => re.test(l)); if (hit) no.push(`${why}: ${hit.trim().slice(0, 80)}`); });
  const good = s => s === 'PASS' || s === 'GREEN';
  for (const [n, b] of Object.entries(before || {})) {
    const a = (after || {})[n];
    if (!a) { no.push(`fixture ${n} no longer runs`); continue; }
    if (good(b.status) && !good(a.status)) no.push(`fixture ${n} was green and is now ${a.status}`);
    if (a.total < b.total && a.status !== 'SKIPPED') no.push(`fixture ${n} went from ${b.total} assertions to ${a.total}`);
    // Counted as failures, not passes: a check ADDED to an already-red fixture could otherwise fail unseen.
    if (!good(b.status) && a.total - a.ok > b.total - b.ok) no.push(`fixture ${n} fails more assertions than before (${b.total - b.ok} → ${a.total - a.ok})`);
  }
  return no;
}

const GIT = { encoding: 'utf8', env: { ...process.env, DEVELOPER_DIR: '/Library/Developer/CommandLineTools' } };
const git = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], GIT); if (r.status !== 0) throw new Error(`git ${a[0]} exited ${r.status}: ${(r.stderr || '').trim().split('\n')[0]}`); return r.stdout; };
// The suite in four parts side by side. Each part has its own sandbox and its own ledger file.
async function suite(overlay, tag) {
  const names = fs.readdirSync(path.join(ROOT, 'fixtures')).concat(overlay && fs.existsSync(path.join(overlay, 'fixtures')) ? fs.readdirSync(path.join(overlay, 'fixtures')) : [])
    .filter((f, i, A) => /^\d\d-.*\.js$/.test(f) && f !== '00-baseline.js' && A.indexOf(f) === i).map(f => f.replace('.js', '')).sort();
  const parts = [0, 1, 2, 3].map(k => names.filter((_, i) => i % 4 === k)), out = {};
  await Promise.all(parts.map((p, k) => new Promise(done => {
    const led = path.join(os.tmpdir(), `pcc-audit-${process.pid}-${tag}-${k}.json`);
    const c = spawn(process.execPath, [path.join(ROOT, 'scripts', 'test-fixtures.js'), ...p, '--ledger', led, ...(overlay ? ['--overlay', overlay] : [])], { cwd: ROOT, stdio: 'ignore', env: GIT.env });
    c.on('close', () => { try { Object.assign(out, JSON.parse(fs.readFileSync(led, 'utf8')).checks); fs.unlinkSync(led); } catch (_) {} done(); });
  })));
  return out;
}
const append = row => fs.appendFileSync(PROPS, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');

// What became of earlier proposals: merged into main, or their branch deleted.
function sync() {
  const { latestProposals } = require('./self-audit.js'); let rows = []; try { rows = fs.readFileSync(PROPS, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch (_) {}
  let waiting = 0;
  for (const p of latestProposals(rows).filter(x => x.status === 'ready')) {
    const has = spawnSync('git', ['-C', ROOT, 'rev-parse', '--verify', '-q', p.branch], GIT).status === 0;
    if (!has) { append({ ...p, status: 'declined' }); continue; }
    const cherry = git(ROOT, 'cherry', 'main', p.branch).trim().split('\n').filter(Boolean);
    if (cherry.every(l => l.startsWith('-'))) append({ ...p, status: 'shipped' }); else waiting++;
  }
  console.log(waiting);
}

async function main() {
  if (process.argv.includes('--sync')) return sync();
  const [wt, item] = process.argv.slice(2), today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  let said = {}; const note = path.join(wt, '.audit-out.json');
  try { said = JSON.parse(fs.readFileSync(note, 'utf8')); fs.unlinkSync(note); } catch (_) {}
  // Up to two new findings a night, and only ones that point at a line that exists.
  const A = path.join(ROOT, 'data', '.audit.json'), audit = JSON.parse(fs.readFileSync(A, 'utf8'));
  const fresh = (said.newFindings || []).filter(f => { try { return f.title && f.evidence && fs.readFileSync(path.join(ROOT, f.file), 'utf8').split('\n').length >= f.line && !String(f.file).includes('..'); } catch (_) { return false; } }).slice(0, 2)
    .map(f => ({ id: 'review:' + String(f.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50), sev: Math.min(2, Math.max(1, +f.sev || 1)), owner: f.owner === 'dom' ? 'dom' : 'claude', title: String(f.title).slice(0, 160),
      evidence: `${f.file}:${f.line} ${String(f.evidence).slice(0, 200)}`, hint: f.hint ? String(f.hint).slice(0, 300) : null, source: 'reviewer', firstSeen: today, lastSeen: today, ageDays: 0, closedOn: null, attempts: 0 }))
    .filter(f => !audit.backlog.some(b => b.id === f.id));
  if (fresh.length) { audit.backlog.push(...fresh); fs.writeFileSync(A, JSON.stringify(audit, null, 1) + '\n'); }
  const done = (status, extra) => { const row = { date: today, item, status, title: said.title || item, summary: String(said.summary || '').slice(0, 400), risk: String(said.risk || '').slice(0, 300), newFindings: fresh.map(f => f.title), ...extra }; append(row); console.log(`${status}: ${row.title}${extra.reasons ? ' — ' + extra.reasons.join('; ') : ''}`); };
  git(wt, 'add', '-A');
  const files = git(wt, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean), diff = git(wt, 'diff', '--cached', '-U0');
  const ch = diff.split('\n').filter(l => /^[-+](?![-+]{2} )/.test(l)), added = ch.filter(l => l[0] === '+').map(l => l.slice(1));
  const pre = judge({ files, changedLines: ch.length, added, before: {}, after: {} });
  if (pre.length) return done('failed', { reasons: pre });
  for (const f of files.filter(f => f.endsWith('.js') && fs.existsSync(path.join(wt, f)))) if (spawnSync(process.execPath, ['--check', path.join(wt, f)]).status !== 0) return done('failed', { reasons: [`${f} does not parse`] });
  const ov = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-audit-ov-'));
  files.filter(f => fs.existsSync(path.join(wt, f))).forEach(f => { fs.mkdirSync(path.dirname(path.join(ov, f)), { recursive: true }); fs.copyFileSync(path.join(wt, f), path.join(ov, f)); });
  const before = await suite(null, 'before'), after = await suite(ov, 'after');
  if (Object.keys(before).length < 10) return done('failed', { reasons: ['the regression suite did not run, so nothing can be said about this change'] });
  const no = judge({ files, changedLines: ch.length, added, before, after });
  if (no.length) return done('failed', { reasons: no });
  const n = o => Object.values(o).filter(x => x.status === 'PASS' || x.status === 'GREEN').length, branch = `audit/${today}-${String(item).replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}`;
  git(wt, 'checkout', '-q', '-B', branch);
  git(wt, 'commit', '-q', '-m', `${said.title || item}\n\n${said.summary || ''}\n\nRisk: ${said.risk || 'not stated'}\nPrepared by the nightly self-audit; suite ${n(before)}/${Object.keys(before).length} before, ${n(after)}/${Object.keys(after).length} after.\nNot merged and not pushed until the owner says so.`);
  done('ready', { branch, files, lines: ch.length, suiteBefore: `${n(before)}/${Object.keys(before).length}`, suiteAfter: `${n(after)}/${Object.keys(after).length}`, testsOnly: files.every(f => f.startsWith('fixtures/')) });
}
if (require.main === module) main().catch(e => { console.error('gate error: ' + e.message); process.exit(1); });
module.exports = { judge, allowed, suite };
