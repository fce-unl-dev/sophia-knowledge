import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { reconcile, verifyFallback } from '../agenda_pr.mjs';

const head = '1aaa1c509ff112138994e7ed1a4ec5e6a93d74b2';
const main = 'a'.repeat(40);
const repo = { full_name: 'fce-unl-dev/sophia-knowledge' };
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const identity = { name: 'sophia-kb-bot', email: 'bot@fce.unl.edu.ar' };
const snapshot = { schemaVersion: 1, refreshedAt: '2026-12-19T15:00:00.000Z',
  events: [{ date: '2026-12-22', title: 'Event', url: 'https://www.fce.unl.edu.ar/' }] };

function fixture() {
  const pr = { number: 438, user: bot, head: { ref: 'kb-sync/agenda-institucional', repo, sha: head },
    base: { repo, ref: 'main' }, commits: 1, changed_files: 1, comments: 0, review_comments: 0,
    state: 'open', draft: false, merged: false, requested_reviewers: [], requested_teams: [], assignees: [] };
  const commit = { sha: head, author: null, committer: null, parents: [{ sha: 'c'.repeat(40) }],
    commit: { author: identity, committer: identity, message: 'chore(agenda): refresh institutional agenda snapshot (auto_merge)' } };
  const data = {
    'pulls/438': pr, 'pulls/438/commits': [commit], 'pulls/438/reviews': [],
    'pulls/438/files': [{ status: 'modified', filename: 'agenda/institucional.json' }],
    'git/ref/heads/main': { object: { sha: main } },
    'issues/438/timeline?per_page=100': [{ event: 'committed' }, { event: 'head_ref_force_pushed', actor: bot }],
  };
  const published = { ...structuredClone(snapshot), refreshedAt: '2026-12-20T15:00:00.000Z' };
  const writes = [];
  function api(path, close) {
    if (path.startsWith('pulls?')) return [pr];
    if (path.startsWith('contents/agenda/institucional.json?ref=')) {
      const json = path.endsWith(main) ? published : path.endsWith(head) ? snapshot : null;
      return { encoding: 'base64', content: Buffer.from(JSON.stringify(json)).toString('base64') };
    }
    if (close) {
      writes.push(path);
      return { ...pr, state: 'closed' };
    }
    if (!Object.hasOwn(data, path)) throw new Error('unexpected request: ' + path);
    return data[path];
  }
  return { api, pr, data, commit, writes, published };
}

test('closes #438-shaped fallback only after its content is published', () => {
  const { api, writes } = fixture();
  reconcile(main, api);
  assert.deepEqual(writes, ['pulls/438']);
});

test('preserves different or newer snapshots and human work', () => {
  for (const mutate of [
    f => { f.published.events[0].title = 'Other'; },
    f => { f.published.extra = true; },
    f => { f.published.refreshedAt = '2026-12-18T15:00:00.000Z'; },
    f => { f.pr.user = { login: 'human' }; },
    f => { f.pr.head.repo = { full_name: 'fork/repo' }; },
    f => { f.pr.comments++; },
    f => { f.pr.commits++; },
    f => { f.commit.author = { login: 'human' }; },
    f => { f.commit.commit.message = 'chore(agenda): refresh institutional agenda snapshot (requires_review)'; },
    f => { f.data['pulls/438/reviews'].push({}); },
    f => { f.data['pulls/438/files'][0].filename = 'other.md'; },
    f => { f.data['issues/438/timeline?per_page=100'].push({ event: 'head_ref_force_pushed', actor: { login: 'human' } }); },
    f => { f.data['git/ref/heads/main'].object.sha = head; },
  ]) {
    const f = fixture();
    mutate(f);
    reconcile(main, f.api);
    assert.deepEqual(f.writes, []);
  }
});

test('fallback only reuses the verified bot branch', () => {
  const { api, pr, data } = fixture();
  pr.state = 'closed';
  data['issues/438/timeline?per_page=100'].push({ event: 'closed', actor: { login: 'maintainer' } });
  verifyFallback(head, api);
  pr.comments++;
  assert.throws(() => verifyFallback(head, api));
});

test('fails closed on API errors, changed heads and unsafe fallback pushes', () => {
  const { api, writes, pr } = fixture();
  assert.throws(() => reconcile(main, () => { throw new Error('unavailable'); }), /unavailable/);
  let reads = 0;
  reconcile(main, (path, close) => {
    if (path === 'pulls/438' && ++reads === 2) pr.head.sha = main;
    return api(path, close);
  });
  assert.deepEqual(writes, []);
  assert.throws(() => verifyFallback(head, api));
});

test('workflow cleanup only follows validated main publication or unchanged safe snapshot', async () => {
  const source = await readFile(new URL('../../../.github/workflows/preview-agenda-kb.yml', import.meta.url), 'utf8');
  assert.match(source, /if: inputs\.dry_run != true && github\.ref == 'refs\/heads\/main'/);
  assert.match(source, /if git push origin HEAD:main; then\s+.*\s+node tools\/scraper\/agenda_pr.mjs reconcile/);
  assert.match(source, /if git diff --cached --quiet; then[\s\S]*?auto_merge[\s\S]*?validate_agenda_repo[\s\S]*?agenda_pr.mjs reconcile[\s\S]*?exit 0/);
  assert.doesNotMatch(source, /git push -f /);
  assert.match(source, /--force-with-lease=/);
});
