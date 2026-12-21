import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const workflow = name => readFile(new URL('../../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');

for (const name of ['create-kb-document', 'sync-posgrado-crm-kb']) {
  test(name + ' retains default PR author but never falls back after App opt-in', async () => {
    const source = await workflow(name);
    assert.match(source, /APP_CLIENT_ID: \$\{\{ vars\.KB_PR_APP_CLIENT_ID \}\}/);
    assert.doesNotMatch(source, /environment:|create-github-app-token/);
    const [build, caller] = source.split('\n  open-with-app:\n');
    assert.doesNotMatch(build, /PRIVATE_KEY/);
    const mapping = '      KB_PR_APP_PRIVATE_KEY: ${{ secrets.KB_PR_APP_PRIVATE_KEY }}';
    assert.ok(caller.includes('    secrets:\n' + mapping + '\n    with:'));
    assert.doesNotMatch(caller.replace(mapping, ''), /PRIVATE_KEY|secrets\./);
    assert.match(source, /if \[ -n "\$APP_CLIENT_ID" \]; then[\s\S]+echo "sha=\$\(git rev-parse HEAD\)"[\s\S]+exit 0\s+fi\s+url=\$\(gh pr create/);
    assert.match(source, /if: needs\.\w+\.outputs\.branch != ''/);
    assert.match(source, /uses: \.\/\.github\/workflows\/kb-pr-bot\.yml/);
    assert.doesNotMatch(source, /secrets: inherit|push --force/);
  });
}

test('App job isolates the key, checks candidate identity, and grants minimal scope', async () => {
  const source = await workflow('kb-pr-bot');
  assert.match(source, /workflow_call:\n    secrets:\n      KB_PR_APP_PRIVATE_KEY:\n        required: true/);
  assert.match(source, /environment: kb-pr-bot/);
  assert.match(source, /github.ref == 'refs\/heads\/main'/);
  assert.match(source, /actions\/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e/);
  assert.match(source, /permission-pull-requests: write/);
  assert.match(source, /permission-contents: read/);
  assert.match(source, /repositories: \$\{\{ github\.event\.repository\.name \}\}/);
  assert.doesNotMatch(source, /checkout|github\.token|id-token|gh pr merge|continue-on-error/);
  assert.ok(source.indexOf('test -n "$APP_KEY"') >= 0 && source.indexOf('test -n "$APP_KEY"') < source.indexOf('uses: actions/'));
  assert.match(source, /test "\$actual" = "\$EXPECTED_SHA"/);
  const guard = source.split('run: |\n')[1].split('\n      - ')[0];
  const check = (branch, key = 'fixture') => execFileSync('bash', ['-c', guard],
    { env: { APP_KEY: key, APP_CLIENT_ID: 'fixture', BRANCH: branch, EXPECTED_SHA: 'a'.repeat(40) }, stdio: 'pipe' });
  check('kb-create/pg1');
  check('kb-crm/official-json-111-1');
  for (const name of ['main', 'kb-create/../bad', 'kb-crm/other']) assert.throws(() => check(name));
  assert.throws(() => check('kb-create/pg1', ''));
});

test('App publication verifies the SHA and CRM overlap before requesting a PR', async () => {
  const script = (await workflow('kb-pr-bot')).split('run: |\n')[2].split('      - name:')[0];
  const mock = `
    gh() {
      case "$*" in
        *git/ref/heads/*) echo "$REMOTE_SHA" ;;
        *state=open*) echo "$OPEN_CRM" ;;
        *"POST "*) echo "$*" >&2; printf '{"head":{"sha":"%s"},"html_url":"fixture"}' "$REMOTE_SHA" ;;
        *) exit 2 ;;
      esac
    }
  `;
  const sha = 'b'.repeat(40);
  function run(branch, remote = sha, existing = '') {
    try {
      execFileSync('bash', ['-c', mock + script], {
        stdio: 'pipe', env: { PATH: process.env.PATH, GH_TOKEN: 'fixture', GITHUB_REPOSITORY: 'owner/name',
          EXPECTED_SHA: sha, REMOTE_SHA: remote, BRANCH: branch, OPEN_CRM: existing,
          SUMMARY: 'Review', GITHUB_STEP_SUMMARY: '/dev/null' },
      });
    } catch (err) {
      assert.doesNotMatch(err.stderr.toString(), /POST /);
      throw err;
    }
  }
  run('kb-create/pg1');
  run('kb-crm/official-json-111-1');
  assert.throws(() => run('kb-create/pg1', 'c'.repeat(40)), /Command failed/);
  assert.throws(() => run('kb-crm/official-json-111-1', sha, 'existing'), /Command failed/);
});
