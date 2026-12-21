import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
const workflow = name => read('.github/workflows/' + name + '.yml');
for (const family of ['courses', 'students', 'sections', 'posgrado-courses']) {
  test(family + ' validates exactly one successful proposal before staging', t => {
    const source = workflow('propose-' + family + '-kb');
    const [extract, rest] = source.split('      - name: Validate proposal report');
    assert.match(extract, /id: extract/);
    assert.match(rest, /id: proposal[\s\S]+id: stage[\s\S]+if: failure\(\)/);
    const script = rest.split('run: |')[1].split('      - name:')[0].replaceAll('/tmp/', './');
    const cwd = mkdtempSync(join(tmpdir(), 'kb-validation-'));
    t.after(() => rmSync(cwd, { recursive:true, force:true }));
    const prefix = family.split('-')[0];
    writeFileSync(join(cwd, prefix + '-pr-body.md'), 'fixture');
    const run = report => {
      writeFileSync(join(cwd, prefix + '-proposal.json'), report);
      writeFileSync(join(cwd, 'outputs'), '');
      execFileSync('bash', ['-c', script], { cwd, stdio:'pipe', env:{
        PATH:process.env.PATH, GITHUB_OUTPUT:'outputs', GITHUB_STEP_SUMMARY:'summary',
      } });
      return readFileSync(join(cwd, 'outputs'), 'utf8');
    };
    for (const decision of ['auto_merge','requires_review','no_change']) {
      assert.equal(run(JSON.stringify({ok:true, decision})), 'decision=' + decision + '\n');
    }
    const report = '{"ok":true,"decision":"auto_merge"}';
    if (family === 'sections' || family === 'posgrado-courses') {
      const command = extract.slice(extract.indexOf('          node propose_')).replaceAll('/tmp/', './');
      const generate = data => {
        writeFileSync(join(cwd, prefix + '-proposal.json'), data);
        execFileSync('bash', ['-ec', 'node() { return 1; }\n' + command], { cwd, stdio:'pipe' });
      };
      const rejected = '{"ok":false,"decision":"rejected"}';
      generate(rejected);
      assert.throws(() => run(rejected));
      assert.equal(readFileSync(join(cwd, 'outputs'), 'utf8'), '');
      assert.throws(() => generate(report));
      assert.throws(() => generate('bad'));
    }
    for (const invalid of ['', 'bad', report + report, '{"ok":false,"decision":"auto_merge"}',
      '{"ok":true,"decision":"rejected"}', '{"decision":"auto_merge"}']) {
      assert.throws(() => run(invalid));
      assert.equal(readFileSync(join(cwd, 'outputs'), 'utf8'), '');
    }
  });
}
for (const name of ['sync-source', 'ingest-drive', 'mark-as-reviewed', 'preview-agenda-kb',
  'propose-students-kb', 'propose-sections-kb', 'propose-courses-kb', 'propose-posgrado-courses-kb']) {
  test(name + ' stages a PR only and keeps App key out of scraper jobs', () => {
    const [stage, publisher] = workflow(name).split('\n  publish:');
    assert.match(stage, /stage_proposal\.sh/);
    assert.doesNotMatch(stage.split('jobs:')[1], /git push .*main|^\s+gh pr (merge|create|edit)|KB_PR_APP_PRIVATE_KEY|create-github-app-token/m);
    assert.match(publisher, /uses: .\/\.github\/workflows\/kb-publish.yml/);
    assert.match(publisher, /KB_PR_APP_PRIVATE_KEY: /);
  });
}

const [validation, publication] = workflow('kb-publish').split('run: |\n').slice(1)
  .map(block => block.split('      - name:')[0]);
const check = `
  set -e
  export GITHUB_OUTPUT=$(mktemp)
  export GITHUB_STEP_SUMMARY=$(mktemp)
  trap 'rm -f "$GITHUB_OUTPUT" "$GITHUB_STEP_SUMMARY"' EXIT
  ( ${validation} )
  eligible=$(cat "$GITHUB_OUTPUT")
  if [[ "$eligible" == 'eligible=true' ]]; then
    ${publication}
  fi
  cat "$GITHUB_STEP_SUMMARY"
`;
function run(overrides = {}) {
  const mock = `
    gh() {
      case "$*" in
        *labels*) cat >/dev/null ;;
        *actions/workflows*) echo "$RUNS" ;;
        *PUT*) echo "$MERGE_RESULT" ;;
        *pulls/42) echo "$PR" ;;
        *) exit 3 ;;
      esac
    }
    sleep() { exit 4; }
  `;
  const repo = 'owner/name', branch = 'kb-sync/update-mba', sha = 'a'.repeat(40);
  const run = {actor:{login:'luca-fce-unl-bot[bot]'},head_branch:branch,head_repository:{full_name:repo},pull_requests:[{number:42}],
    status:'completed',conclusion:'success',run_attempt:1,...overrides.run};
  const pr = {state:'open',draft:false,head:{sha,ref:branch,repo:{full_name:repo}},
    base:{ref:'main',repo:{full_name:repo}},user:{login:'luca-fce-unl-bot[bot]'},labels:[{name:'auto-update'}],
    ...overrides.pr};
  return execFileSync('bash', ['-c', mock + check.replace('gh api --method PUT','echo MERGE; gh api --method PUT')], {
    stdio:'pipe', encoding:'utf8', env: {PATH:process.env.PATH, GITHUB_REPOSITORY:repo,
      NUMBER:'42', SHA:sha, BRANCH:branch, LABEL:overrides.label || 'auto-update',
      MERGE_RESULT:JSON.stringify({merged:overrides.merged ?? true}), RUNS:JSON.stringify({workflow_runs:[run]}), PR:JSON.stringify(pr)},
  });
}

test('only an automatic first-pass validation on the same PR can merge', () => {
  assert.match(run(), /MERGE[\s\S]*published to main/);
  assert.match(run({label:'needs-review'}), /pending human review \(not published\)/);
  assert.throws(() => run({merged:false}));
  assert.doesNotMatch(run({label:'needs-review'}), /MERGE/);
  for (const invalid of [{run:{conclusion:'failure'}}, {run:{run_attempt:2}}, {run:{pull_requests:[]}}, {run:{actor:{login:'other'}}},
    {pr:{draft:true}}, {pr:{head:{sha:'changed'}}}, {pr:{labels:[{name:'needs-review'}]}}]) {
    assert.throws(() => run(invalid), err => !err.stdout.includes('MERGE'));
  }
});

test('a retained branch gets a new ref; open proposals and unexpected targets are never pushed', () => {
  const mock = `
    gh() { echo "$OPEN"; }
    git() {
      case "$1" in
        branch) echo "$BRANCH" ;;
        rev-parse) echo "$GITHUB_SHA" ;;
        ls-remote) echo "$RETAINED" ;;
        push) echo "push $*" ;;
        *) exit 3 ;;
      esac
    }
    set -- "$BRANCH" subject "$BODY" needs-review
  `;
  const stage = (overrides = {}) => execFileSync('bash', ['-c', mock + read('tools/scraper/stage_proposal.sh')], {
    stdio:'pipe', encoding:'utf8', env: {PATH:process.env.PATH, GITHUB_REPOSITORY:'fce-unl-dev/sophia-knowledge',
      GITHUB_SHA:'a'.repeat(40), BRANCH:'kb-sync/agenda-institucional', BODY:new URL('./kb_publish.test.mjs', import.meta.url).pathname,
      GITHUB_REF:'refs/heads/main', GITHUB_RUN_ID:'123', GITHUB_RUN_ATTEMPT:'1', GITHUB_OUTPUT:'/dev/null',
      OPEN:'', RETAINED:'old', ...overrides},
  });
  assert.match(stage(), /--force-with-lease=refs\/heads\/kb-sync\/agenda-institucional--run-123-1: /);
  assert.doesNotMatch(stage({OPEN:'kb-sync/agenda-institucional--run-122-1'}), /push /);
  assert.doesNotMatch(stage({OPEN:'kb-sync/agenda-institucional'}), /push /);
  assert.throws(() => stage({BRANCH:'main'}));
  assert.throws(() => stage({GITHUB_REF:'refs/heads/fork'}));
});

test('review metadata includes all rebase commits and rejects incomplete PR file lists', () => {
  const source = workflow('mark-as-reviewed');
  assert.match(source, /gh api --paginate --slurp/);
  assert.match(source, /git diff --quiet "\$MERGED" HEAD -- "\$file"/);
  assert.doesNotMatch(source, /\$MERGED\^/);
  const query = source.split('jq -j --argjson expected "$EXPECTED" \'')[1].split("' >")[0];
  const pages = [[{filename:'first file.md', status:'added'}],
    [{filename:'next\nfile.md', status:'renamed'}, {filename:'old.md', status:'removed'}]];
  const inspect = input => execFileSync('jq', ['-j','--argjson','expected','3',query],
    {input:JSON.stringify(input), encoding:'utf8', stdio:'pipe'});
  assert.equal(inspect(pages), 'first file.md\0next\nfile.md\0');
  assert.throws(() => inspect(pages.slice(1)));
  assert.throws(() => inspect([[...pages[0], ...pages[0], pages[1][0]]]));
});

test('review job does not disable the actual git pending Markdown guard', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-pathspecs-'));
  t.after(() => rmSync(cwd, { recursive:true, force:true }));
  const source = workflow('mark-as-reviewed');
  const prefix = source.slice(source.indexOf('          gh api --paginate'), source.indexOf('          bash tools/scraper/stage_proposal.sh'));
  const exports = prefix.split('\n').filter(line => line.includes('export GIT_LITERAL_PATHSPECS'));
  const script = read('tools/scraper/stage_proposal.sh');
  const guard = script.slice(script.indexOf('if [[ "$label" == auto-update'), script.indexOf('payload='));
  const git = (...args) => execFileSync('git', args, {cwd, stdio:'pipe'});
  git('init', '-q');
  git('config','user.name','fixture');
  git('config','user.email','fixture@example.invalid');
  git('commit','--allow-empty','-qm','initial');
  writeFileSync(join(cwd, 'pending [1].md'), '**Última revisión humana**: PENDIENTE — draft autogenerado\n');
  git('add','--all');
  git('commit','-qm','propose');
  const label = execFileSync('bash', ['-c', [
    'set -euo pipefail', ...exports, 'branch=kb-reviewed/42 label=auto-update body=body.txt',
    guard, 'echo "$label"',
  ].join('\n')], {cwd, env:{PATH:process.env.PATH, RUNNER_TEMP:cwd}, encoding:'utf8'});
  assert.equal(label.trim(), 'needs-review');
});

test('review requires a matching same-repository merged sync PR on a main push', t => {
  const source = workflow('mark-as-reviewed');
  assert.match(source, /on:\n  push:\n    branches: \[main\]/);
  assert.doesNotMatch(source, /pull_request_target|github\.event\.pull_request/);
  assert.equal(source.match(/if: steps\.source\.outputs\.number != ''/g).length, 2);
  const step = source.split('id: source')[1].split('run: |')[1].split('      - uses:')[0];
  const cwd = mkdtempSync(join(tmpdir(),'kb-review-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const repo = {full_name:'owner/kb'}, sha = 'b'.repeat(40);
  const pr = {number:456,merged_at:'2026-12-21T00:00:00Z',merge_commit_sha:sha,
    head:{ref:'kb-sync/p1-review-context',repo},base:{ref:'main',repo}};
  const mock = `
    gh() {
      case "$*" in
        *commits/*/pulls*) echo "$PAGES" ;;
        *pulls/456) echo "$DETAIL" ;;
        *) exit 3 ;;
      esac
    }
  `;
  function run(list, overrides={}) {
    const output = join(cwd,'outputs');
    writeFileSync(output,'');
    execFileSync('bash',['-c',mock+step],{cwd,stdio:'pipe',env:{
      PATH:process.env.PATH,GITHUB_REPOSITORY:repo.full_name,GITHUB_SHA:sha,GITHUB_OUTPUT:output,
      PAGES:JSON.stringify([[],list]),DETAIL:JSON.stringify({...pr,merged:true,changed_files:3,...overrides}),
    }});
    return readFileSync(output,'utf8');
  }
  assert.equal(run([pr]),'number=456\nexpected=3\n');
  assert.equal(run([]),'');
  for (const change of [{merge_commit_sha:'other'}, {head:{ref:'kb-reviewed/456',repo}},
    {base:{ref:'other',repo}}, {head:{...pr.head,repo:{full_name:'fork/kb'}}}]) {
    assert.equal(run([{...pr,...change}]),'');
    assert.throws(() => run([pr],change));
  }
  assert.throws(() => run([pr,pr]));
  assert.throws(() => run([pr],{merged:false}));
  assert.throws(() => run([pr],{changed_files:null}));
});
