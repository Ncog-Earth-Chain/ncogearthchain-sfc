// QUAL-15 (NEC-197). The CI gate on how this repository's workflows reference actions. Fails (exit 1)
// unless, for every workflow file under .github/workflows/:
//
//  1. every `uses:` naming a third-party action is pinned to a 40-hex COMMIT, not to a tag. A tag --
//     including an exact one -- can be re-pointed by its publisher, and a floating major is re-pointed
//     as routine maintenance. Measured 2026-11-21 on actions/attest-build-provenance: the tag `v3`
//     resolved to commit 977bb373 while the newest release inside that major, v3.2.0, resolved to
//     96278af6. Two different commits, either of which could run on a given day, with nothing in a diff
//     here to say which did.
//  2. every pin carries a trailing `# vX.Y.Z` comment. The sha is what runs; the comment is the only
//     thing that tells a reviewer which release it is, and it is what rule 3 reads.
//  3. that version is at or above the measured runtime floor for that action (RUNTIME_FLOOR below), so
//     no workflow runs an action on a Node runtime GitHub has deprecated. Run 44919152116 warned
//     "Node.js 20 is deprecated ... being forced to run on Node.js 24: actions/checkout@v4"; that is a
//     warning on GitHub's schedule today and a failure on GitHub's schedule later.
//  4. the floor table still has teeth: a SELF-TEST runs the same checker over synthetic workflows that
//     are deliberately wrong (a floating major, an exact tag, a sha with no version comment, a version
//     below the floor, an action absent from the table) and requires it to refuse each one, and over a
//     correct one and requires it to be accepted. A checker that has gone blind fails this gate.
//
// Why this lives here and not in the node repository's Go tests: those enumerate the node repository's
// own .github/workflows/ and cannot see this one. The same two actions are pinned in both, so both need
// a guard, and neither guard can cover the other.
//
//   node scripts/check-workflow-pins.js
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');

// The lowest MAJOR version of each action whose runtime GitHub still supports.
//
// Every row was MEASURED on 2026-11-21 by reading that action's own action.yml at the tag -- the
// `runs.using` field -- not inferred from release notes. Keep it that way: raise a floor only after
// reading the new version's action.yml, and never lower one to make a pin pass.
const RUNTIME_FLOOR = {
    'actions/checkout': { major: 5, why: 'v4 is node20; v5.0.0 is the first release on node24' },
    'actions/setup-node': { major: 5, why: 'v4 is node20; v5 is node24' },
};

const USES_RE = /^\s*(?:-\s+)?uses:\s*(\S+)\s*(#.*)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const VER_CMT_RE = /^#\s*v(\d+)\.(\d+)\.(\d+)\s*$/;

// A local action (./...) already lives in this commit; a container action (docker://) carries its own
// tag or digest. Neither is version-pinned the way a repository action is.
function pinnable(ref) {
    return !ref.startsWith('./') && !ref.startsWith('docker://');
}

// checkBody returns the list of reasons one workflow body is unacceptable. Empty means acceptable.
// It is a pure function of the text so the self-test can drive it without writing files.
function checkBody(label, body) {
    const errs = [];
    body.split('\n').forEach((line, i) => {
        const m = USES_RE.exec(line.replace(/\r$/, ''));
        if (!m) return;
        const where = `${label}:${i + 1}`;
        const ref = m[1].replace(/^["']|["']$/g, '');
        const cmt = (m[2] || '').trim();
        if (!pinnable(ref)) return;

        const at = ref.lastIndexOf('@');
        if (at < 0) {
            errs.push(`${where}: "uses: ${ref}" names no version, so the run is whatever that repository's default branch is when the job starts`);
            return;
        }
        const name = ref.slice(0, at);
        const rev = ref.slice(at + 1);

        if (!SHA_RE.test(rev)) {
            errs.push(`${where}: "uses: ${ref}" is pinned to "${rev}", not to a commit -- use ${name}@<40-hex sha> # vX.Y.Z`);
            return;
        }
        const floor = RUNTIME_FLOOR[name];
        if (!floor) {
            errs.push(`${where}: ${name} has no row in RUNTIME_FLOOR -- read its action.yml "runs.using" at the pinned tag (and, if it is composite, that of whatever it wraps) and record the measurement; do not delete this check`);
            return;
        }
        const v = VER_CMT_RE.exec(cmt);
        if (!v) {
            errs.push(`${where}: ${name} is pinned to a commit but carries no "# vX.Y.Z" comment, so nothing states which release the sha is`);
            return;
        }
        if (Number(v[1]) < floor.major) {
            errs.push(`${where}: ${name} is pinned at v${v[1]}.${v[2]}.${v[3]}, below the measured runtime floor v${floor.major}.x -- ${floor.why}`);
        }
    });
    return errs;
}

// The workflow DIRECTORY is enumerated rather than a list being typed here, so a workflow added
// tomorrow is covered without anyone remembering to add it.
function workflowFiles() {
    const names = fs
        .readdirSync(WORKFLOW_DIR, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.ya?ml$/.test(e.name))
        .map((e) => e.name)
        .sort();
    if (!names.length) {
        throw new Error(`no workflow files under ${WORKFLOW_DIR} -- this gate would then assert nothing`);
    }
    return names;
}

let failed = false;
function fail(msg) {
    console.error('FAIL ' + msg);
    failed = true;
}

// 1..3: the real workflows.
const files = workflowFiles();
let uses = 0;
for (const name of files) {
    const rel = `.github/workflows/${name}`;
    const body = fs.readFileSync(path.join(WORKFLOW_DIR, name), 'utf8');
    uses += body.split('\n').filter((l) => USES_RE.test(l.replace(/\r$/, ''))).length;
    const errs = checkBody(rel, body);
    if (errs.length) errs.forEach(fail);
    else console.log(`ok   ${rel}`);
}
console.log(`--   ${files.length} workflow file(s), ${uses} "uses:" line(s)`);

// 4: the self-test. Each case is a minimal workflow body; `refuse` is a substring the rejection must
// contain, so a case cannot pass by being refused for an unrelated reason.
const GOOD = 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0';
const SELF_TEST = [
    { name: 'a correct commit pin with its version comment', body: `      - uses: ${GOOD}`, refuse: null },
    { name: 'a local action, which is not version-pinnable', body: '      - uses: ./.github/actions/thing', refuse: null },
    { name: 'a floating major', body: '      - uses: actions/checkout@v5', refuse: 'not to a commit' },
    { name: 'an exact tag, which the publisher can still move', body: '      - uses: actions/checkout@v5.1.0', refuse: 'not to a commit' },
    { name: 'no version at all', body: '      - uses: actions/checkout', refuse: 'names no version' },
    {
        name: 'a commit pin with no version comment',
        body: '      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
        refuse: 'no "# vX.Y.Z" comment',
    },
    {
        name: 'a version below the measured runtime floor',
        body: '      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v4.2.2',
        refuse: 'below the measured runtime floor',
    },
    {
        name: 'an action with no measured floor recorded',
        body: '      - uses: some/other-action@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v1.0.0',
        refuse: 'no row in RUNTIME_FLOOR',
    },
];

let refused = 0;
let accepted = 0;
for (const c of SELF_TEST) {
    const errs = checkBody('self-test', c.body);
    if (c.refuse === null) {
        if (errs.length) fail(`self-test "${c.name}": a legal pin was refused: ${errs.join('; ')}`);
        else {
            accepted += 1;
            console.log(`ok   self-test: accepted ${c.name}`);
        }
        continue;
    }
    const hit = errs.find((e) => e.includes(c.refuse));
    if (!hit) {
        fail(`self-test "${c.name}": the pin gate did not refuse it with ${JSON.stringify(c.refuse)} (it reported ${JSON.stringify(errs)})`);
    } else {
        refused += 1;
        console.log(`ok   self-test: refused ${c.name}`);
    }
}
console.log(`--   self-test: ${refused} refused and ${accepted} accepted, of ${SELF_TEST.length} cases`);

if (failed) {
    console.error('');
    console.error('Workflow action pins are not acceptable. Pin the commit, record the release in a');
    console.error('trailing comment, and keep every action at or above its measured runtime floor.');
    process.exit(1);
}
console.log('OK: every workflow action is pinned to a commit on a supported runtime.');
