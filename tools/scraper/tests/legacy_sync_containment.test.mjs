import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPipelineForSource } from '../run_pipeline.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('generic sync excludes the CRM aggregate and postgraduate course catalog', async () => {
  const sources = JSON.parse(await readFile(join(repoRoot, 'tools/scraper/sources.json'), 'utf8'));
  const genericSlugs = sources.sources
    .filter((source) => source.strategy !== 'TBD' && source.strategy !== 'fce-wordpress-section')
    .map((source) => source.slug);

  assert.ok(!genericSlugs.includes('crawler'));
  assert.ok(!genericSlugs.includes('cursos-posgrado'));
  assert.ok(!sources.sources.some((source) => source.indice_path === 'posgrado-general/crawler.md'));

  const index = JSON.parse(await readFile(join(repoRoot, 'indice.json'), 'utf8'));
  const routing = JSON.parse(await readFile(join(repoRoot, 'routing_metadata.json'), 'utf8'));
  assert.ok(!index.items.some((item) => item.path === 'posgrado-general/crawler.md'));
  assert.ok(!Object.hasOwn(routing.mappings, 'posgrado-general/crawler.md'));

  const catalogWorkflow = await readFile(join(repoRoot, '.github/workflows/propose-posgrado-courses-kb.yml'), 'utf8');
  assert.match(catalogWorkflow, /node propose_posgrado_courses_update\.mjs/);
});

test('generic pipeline rejects a CRM overlay before scraping or classifying', async (t) => {
  const kbRoot = await mkdtemp(join(tmpdir(), 'sophia-overlay-'));
  t.after(() => rm(kbRoot, { recursive: true, force: true }));
  const source = {
    slug: 'sample',
    indice_path: 'sample.md',
    url: 'https://example.invalid/sample',
    strategy: 'wordpress-homepage',
  };
  let fetchCalls = 0;
  const staleCandidate = join(kbRoot, 'sample.candidate.md');
  await writeFile(staleCandidate, '# Stale candidate without CRM data\n');

  for (const overlay of [
    '<!-- posgrado-crm:begin -->\nCRM data\n<!-- posgrado-crm:end -->',
    '<!-- posgrado-crm:begin -->\nIncomplete CRM data',
    '<!-- posgrado-crm:end -->',
  ]) {
    await writeFile(join(kbRoot, source.indice_path), `# Existing\n\n${overlay}\n`);
    const report = await runPipelineForSource(source, {
      kbRoot,
      stateDir: kbRoot,
      sourcesData: { sensitive_sections: [] },
      fetchImpl: async () => { fetchCalls += 1; throw new Error('should not fetch'); },
    });

    assert.equal(report.decision, 'rejected');
    assert.equal(report.reason, 'protected_crm_overlay');
    assert.equal(report.kb_path, source.indice_path);
    assert.deepEqual(report.steps, {});
    assert.equal(await readFile(staleCandidate, 'utf8'), '# Stale candidate without CRM data\n');
  }
  assert.equal(fetchCalls, 0);
});

test('source workflow requires a single matching report and exact exit status', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'kb-sync-status-'));
  t.after(() => rm(cwd, { recursive:true, force:true }));
  const workflow = name => readFile(join(repoRoot, '.github/workflows/' + name + '.yml'), 'utf8');
  assert.match(await workflow('sync-kb'), /fail-fast: false/);
  const source = await workflow('sync-source');
  const step = ['extract', 'pipeline'].map(id => source.split('id: ' + id)[1].split('run: |')[1]
    .split('      - name:')[0].replaceAll('/tmp/report.json', 'report.json')).join('\n');
  const overlay = {decision:'rejected', reason:'protected_crm_overlay', steps:{}, kb_path:'test.md', slug:'test', mode:'refresh'};
  const run = (data, code) => spawnSync('bash', ['-c', 'node() { echo "$REPORT"; return "$CODE"; }\n' + step + '\ncat "$GITHUB_OUTPUT"'], {
    cwd, encoding:'utf8', env:{PATH:process.env.PATH, GITHUB_OUTPUT:'step.out', SLUG:'test', MODE:'refresh',
      REPORT:typeof data === 'string' ? data : JSON.stringify(data), CODE:String(code)},
  });
  const result = run(overlay, 1);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=skipped/);
  const clean = {...overlay, decision:'no_change',reason:'scrape_unchanged',steps:{scrape:{status:'unchanged'}}};
  assert.match(run(clean, 0).stdout, /decision=no_change/);
  for (const [report, code] of [[overlay,0], [overlay,2], [clean,1], [{...clean,slug:'other'},0],
    [{...overlay,reason:'validation_failed'},1], [{...overlay,decision:'error'},1],
    [{...overlay,decision:'auto_merge'},0], ['{}',0], ['bad',0], ['',0], [JSON.stringify(clean)+' {}',0]]) {
    assert.notEqual(run(report, code).status, 0);
  }
});

test('synthetic review fixture remains valid before and after Mark as Reviewed', async () => {
  const path = 'tools/scraper/tests/fixtures/review-probe.md';
  const probe = await readFile(join(repoRoot,path), 'utf8');
  assert.match(probe, /^\*\*Última revisión humana\*\*: (?:PENDIENTE.*draft autogenerado.*|\d{4}-\d{2}-\d{2})$/m);
  const index = JSON.parse(await readFile(join(repoRoot,'indice.json'), 'utf8'));
  assert.ok(!index.items.some(item => item.path === path));
});

test('shared programs use institutional authentication and fail closed on a challenge', async t => {
  const sourcesData = JSON.parse(await readFile(join(repoRoot, 'tools/scraper/sources.json'), 'utf8'));
  const previous = process.env.SOPHIA_SCRAPER_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.SOPHIA_SCRAPER_TOKEN;
    else process.env.SOPHIA_SCRAPER_TOKEN = previous;
  });
  process.env.SOPHIA_SCRAPER_TOKEN = 'fixture';
  for (const slug of ['doctorado-estudios-sociales', 'negocios-agroalimentarios']) {
    const source = sourcesData.sources.find(s => s.slug === slug);
    let authenticated = false;
    const result = await runPipelineForSource(source, {
      kbRoot: repoRoot, sourcesData, fetchImpl: async (url, options) => {
        authenticated = url === source.url && options.headers['X-Sophia-Token'] === 'fixture';
        return new Response('Bot Detection- BUNKERWEB');
      },
    });
    assert.equal(authenticated, true);
    assert.equal(result.decision, 'error');
    assert.equal(result.reason, 'anti_bot_challenge');
  }
});
