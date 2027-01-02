#!/bin/bash
# The daily self-audit (launchd, 22:30 SGT). Measure → remember → prepare ONE tested fix → tell him.
#
#   self-audit.sh             the nightly run
#   self-audit.sh --measure   the measuring half only: no tokens, no fixer
#
# 22:30 on purpose. The subscription's usage window is five hours and the 07:02 research run needs a
# full one; anything started after 02:00 would eat into it. Results reach him in the 08:15 brief.
#
# The fixer is `claude -p` with Read/Grep/Glob/Edit/Write and nothing else: no shell, no web, no
# connectors, no user settings, writes confined to a throwaway worktree. It proposes; it never ships.
ROOT=/Users/dominiczhao/portfolio-dashboard
WORK="$HOME/Library/Caches/pcc-self-audit"; WT="$WORK/worktree"
NODE=/opt/homebrew/bin/node; CLAUDE=/opt/homebrew/bin/claude
MAX_WAITING=3          # unreviewed proposals after which it stops preparing more
MAX_SECONDS=1500
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
exec >>"$HOME/Library/Logs/portfolio-self-audit.log" 2>&1
mkdir -p "$WORK"; cd "$ROOT" || exit 1
say() { echo "$(date '+%F %T') $*"; }
echo "=== $(date '+%F %T') self-audit start ${1:-} ==="
if ! mkdir "$WORK/lock" 2>/dev/null; then
  # a lock older than two hours belongs to a run that died
  [ -n "$(find "$WORK/lock" -maxdepth 0 -mmin +120)" ] || { say "another run holds the lock"; exit 0; }
fi
trap 'rmdir "$WORK/lock" 2>/dev/null' EXIT
finish() { echo "{\"date\":\"$(TZ=Asia/Singapore date +%F)\",\"outcome\":\"$1\",\"cost\":${2:-null}}" > data/.audit-lastrun.json; say "$1"; echo "=== $(date '+%F %T') self-audit end ==="; exit 0; }

git pull --rebase --autostash -q origin main || say "git pull failed — auditing local state"
WAITING=$($NODE scripts/self-audit-gate.js --sync) || WAITING=0
$NODE scripts/self-audit.js || finish "the measurement failed — see portfolio-self-audit.log"
[ "$1" = "--measure" ] && finish "measured only"
[ "${WAITING:-0}" -ge "$MAX_WAITING" ] && finish "paused: $WAITING tested fixes are waiting for your OK, so no more were prepared"
ITEM=$($NODE scripts/self-audit.js --top)
[ "$ITEM" = "null" ] || [ -z "$ITEM" ] && finish "nothing left that I can fix alone"
ITEM_ID=$(echo "$ITEM" | $NODE -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>console.log(JSON.parse(s).id))')

[ -f "$HOME/.claude/claude-token.env" ] && . "$HOME/.claude/claude-token.env"
export CLAUDE_CODE_OAUTH_TOKEN
./scripts/auth-check.sh >/dev/null || finish "skipped the fix: Claude is logged out on this Mac"

# A clean copy of main. Only tracked files, so no balances are in it.
git worktree remove --force "$WT" 2>/dev/null; git worktree prune
git worktree add -q --detach "$WT" main || finish "could not create the working copy"
$NODE - "$ITEM" "$ROOT" > "$WORK/prompt.md" <<'JS'
const fs = require('fs'), path = require('path'), [item, root] = [JSON.parse(process.argv[2]), process.argv[3]];
const LENS = ['ACCURACY of suggestions: does each number and ask the owner reads follow from the data behind it?',
  'EFFICIENCY: work, tokens or requests spent on something no page and no email uses.',
  'RESPONSIVENESS: what makes the pages slow on a phone, or makes news reach the owner later than it could.',
  'SILENT FAILURE: a step that can fail while reporting success.',
  'RISK: an exposure in the book that nothing measures, or a rule applied to the wrong thing.',
  'CLARITY: a sentence in the email or pages a busy person would misread.',
  'STALENESS: something true when written that the calendar or the market has since made false.'];
const audit = JSON.parse(fs.readFileSync(path.join(root, 'data/.audit.json'), 'utf8'));
const now = new Date(), day = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Singapore' })).getDay();
const f = { TODAY: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' }), LENS: LENS[day], DATA: path.join(root, 'data'),
  ITEM: `Problem: ${item.title}\nEvidence: ${item.evidence}\nWhere to start: ${item.hint || 'unknown'}\nOpen for ${item.ageDays} days.`,
  KNOWN: audit.backlog.filter(b => !b.closedOn).map(b => '- ' + b.title).join('\n') };
process.stdout.write(fs.readFileSync(path.join(root, 'scripts/self-audit-prompt.md'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => f[k]));
JS
say "fixing: $ITEM_ID"
( cd "$WT" && "$CLAUDE" -p "$(cat "$WORK/prompt.md")" --model sonnet --output-format json --max-turns 60 \
    --tools "Read,Grep,Glob,Edit,Write" --strict-mcp-config --setting-sources "" \
    --allowedTools "Read(/$WT/**)" "Read(/$ROOT/data/**)" "Edit(/$WT/**)" "Write(/$WT/**)" "Grep" "Glob" \
    --disallowedTools "Read(/$HOME/.claude/**)" "Read(/$HOME/.ssh/**)" "Read(/$HOME/.config/**)" \
    --add-dir "$ROOT/data" > "$WORK/run.json" 2> "$WORK/run.err" ) &
PID=$!; ( sleep $MAX_SECONDS; pkill -P "$PID"; kill "$PID" ) 2>/dev/null & W=$!
wait "$PID"; EC=$?; pkill -P "$W" 2>/dev/null; kill "$W" 2>/dev/null; wait "$W" 2>/dev/null
COST=$($NODE -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")),u=r.usage||{};console.log(JSON.stringify({tokens:(u.input_tokens||0)+(u.cache_creation_input_tokens||0)+(u.cache_read_input_tokens||0)+(u.output_tokens||0),turns:r.num_turns,minutes:+((r.duration_ms||0)/6e4).toFixed(1),error:!!r.is_error}))}catch(e){console.log("null")}' "$WORK/run.json")
say "fixer exit $EC cost $COST"
if [ $EC != 0 ] || echo "$COST" | grep -q '"error":true'; then
  head -c 300 "$WORK/run.err"; head -c 300 "$WORK/run.json"; git worktree remove --force "$WT"
  finish "the fixer did not finish (usage limit, timeout or login); it will retry tomorrow" "$COST"
fi
RESULT=$($NODE scripts/self-audit-gate.js "$WT" "$ITEM_ID" 2>&1 | tail -1); say "$RESULT"
$NODE scripts/self-audit.js >/dev/null          # fold tonight's proposal and findings into the backlog
git worktree remove --force "$WT" 2>/dev/null   # the branch keeps the commit
case "$RESULT" in ready:*) finish "prepared and tested a fix" "$COST";; *) finish "tried a fix and rejected it" "$COST";; esac
