import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

const repo = 'fce-unl-dev/sophia-knowledge';
const branch = 'kb-sync/agenda-institucional';
const agendaBranch = /^kb-sync\/agenda-institucional(?:--run-\d+-\d+)?$/;
const file = 'agenda/institucional.json';
const bot = 'github-actions[bot]';
const app = 'luca-fce-unl-bot[bot]';
const filter = 'base=main&head=fce-unl-dev:' + branch;
const shaPattern = /^[a-f0-9]{40}$/;

function github(path, close = false) {
  const args = ['api', 'repos/' + repo + '/' + path];
  if (close) args.push('--method', 'PATCH', '-f', 'state=closed');
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 15000, stdio: 'pipe' }));
}

function eligible(pr, sha, expectedBranch = branch) {
  return shaPattern.test(sha) && pr.head?.sha === sha && pr.head.ref === expectedBranch && agendaBranch.test(expectedBranch) && pr.base?.ref === 'main' &&
    pr.head.repo?.full_name === repo && pr.base.repo?.full_name === repo &&
    [bot, app].includes(pr.user?.login) && pr.user.type === 'Bot' && pr.draft === false && pr.merged === false &&
    pr.commits === 1 && pr.changed_files === 1 && pr.comments === 0 && pr.review_comments === 0 &&
    [pr.requested_reviewers, pr.requested_teams, pr.assignees].every(a => Array.isArray(a) && !a.length);
}

function generated(api, number, sha, closing) {
  const path = 'pulls/' + number;
  const commits = api(path + '/commits');
  const files = api(path + '/files');
  const reviews = api(path + '/reviews');
  const timeline = api('issues/' + number + '/timeline?per_page=100');
  const c = commits[0];
  return Array.isArray(commits) && Array.isArray(files) && Array.isArray(timeline) &&
    commits.length === 1 && c.sha === sha && c.parents?.length === 1 &&
    ['author', 'committer'].every(key => (c[key] === null || c[key]?.login === bot) &&
      c.commit[key]?.name === 'sophia-kb-bot' && c.commit[key].email === 'bot@fce.unl.edu.ar') &&
    /^chore\(agenda\): refresh institutional agenda snapshot \((auto_merge|requires_review)\)$/.test(c.commit.message) &&
    (!closing || c.commit.message.endsWith('(auto_merge)')) &&
    files.length === 1 && files[0].filename === file && files[0].status === 'modified' &&
    Array.isArray(reviews) && !reviews.length && timeline.length > 0 && timeline.length < 100 &&
    timeline.every(e => e.event === 'committed' || [bot, app].includes(e.actor?.login) || (!closing && e.event === 'closed'));
}

function readSnapshot(api, sha) {
  const data = api('contents/' + file + '?ref=' + sha);
  if (data.encoding !== 'base64') throw new Error('snapshot unavailable');
  const { refreshedAt, ...content } = JSON.parse(Buffer.from(data.content, 'base64').toString());
  const time = Date.parse(refreshedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== refreshedAt ||
      content.schemaVersion !== 1 || !Array.isArray(content.events)) throw new Error('invalid snapshot');
  return { time, content };
}

function preserve(number) {
  console.warn('::warning::Agenda PR #' + number + ' preserved. Review the author, activity and snapshot before resolving.');
}

export function reconcile(main, api = github) {
  if (!shaPattern.test(main)) throw new Error('invalid main SHA');
  // Collect before closing: mutations during pagination could skip entries.
  const proposals = [];
  for (let page = 1; ; page++) {
    const prs = api('pulls?state=open&base=main&per_page=100&page=' + page);
    if (!Array.isArray(prs) || prs.length > 100) throw new Error('unexpected agenda PR list');
    proposals.push(...prs.filter(pr => agendaBranch.test(pr.head?.ref) && pr.head?.repo?.full_name === repo));
    if (prs.length < 100) break;
    if (page >= 20) throw new Error('too many PRs to reconcile safely');
  }
  for (const proposal of proposals) reconcileOne(main, api, proposal);
}

function reconcileOne(main, api, { number, head }) {
  if (!Number.isSafeInteger(number)) throw new Error('invalid agenda PR number');
  const { sha, ref } = head;
  const path = 'pulls/' + number;
  const current = () => {
    const pr = api(path);
    return pr.state === 'open' && eligible(pr, sha, ref);
  };
  if (!current()) return preserve(number);
  const published = readSnapshot(api, main);
  const candidate = readSnapshot(api, sha);
  if (published.time < candidate.time || !isDeepStrictEqual(published.content, candidate.content) ||
      !generated(api, number, sha, true) || api('git/ref/heads/main').object.sha !== main ||
      !current()) return preserve(number);
  // GitHub does not provide an expected-head parameter for closing a PR.
  const closed = api(path, true);
  if (closed.state !== 'closed' || closed.head?.sha !== sha || closed.merged !== false) {
    throw new Error('unexpected close result');
  }
  console.log('Closed superseded agenda PR #' + number);
}

export function verifyFallback(sha, api = github) {
  if (!shaPattern.test(sha)) throw new Error('invalid previous SHA');
  const [latest] = api('pulls?state=all&' + filter + '&sort=created&direction=desc&per_page=1');
  if (!Number.isSafeInteger(latest?.number) || !eligible(api('pulls/' + latest.number), sha) ||
      !generated(api, latest.number, sha, false)) throw new Error('unverified fallback branch');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [, , action, sha] = process.argv;
    if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== 'refs/heads/main') {
      throw new Error('unexpected workflow origin');
    }
    if (action === 'reconcile') reconcile(sha);
    else if (action === 'verify-fallback') verifyFallback(sha);
    else throw new Error('unexpected action');
  } catch {
    console.error('::error::Could not verify agenda PR state. Inspect kb-sync/agenda-institucional, main and GitHub API access before retrying.');
    process.exitCode = 1;
  }
}
