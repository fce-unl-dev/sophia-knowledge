import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocument, parseRequest } from '../create_kb_document.mjs';

const manual = { title: 'Gestión pública', section: 'diplomaturas', creationMode: 'manual', category: 'Diplomatura' };
const auto = { ...manual, creationMode: 'auto', programCode: 'PG1',
  scrapingUrl: 'https://www.fce.unl.edu.ar/sitios/pg1/', scrapingStrategy: 'fce-microsite' };

test('reject invalid fields before touching the checkout', () => {
  for (const patch of [{ section: '../' }, { programCode: '../x' }, { title: 'x\ny' }, { slug: 'other' },
    { scrapingStrategy: 'unknown' }, { scrapingUrl: 'https://fce.unl.edu.ar.evil.org/' },
    { scrapingUrl: 'https://evil@fce.unl.edu.ar/' }, { canonicalUrl: 'javascript:bad' }]) {
    assert.throws(() => parseRequest({ ...auto, ...patch }));
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'tools/scraper/state'), { recursive: true });
  await mkdir(join(root, 'diplomaturas'));
  await writeFile(join(root, 'indice.json'), '{"version":1,"items":[]}');
  await writeFile(join(root, 'tools/scraper/sources.json'), '{"sources":[]}');
  return root;
}

test('FCE source identity ignores www and tracking but preserves routing parameters', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'tools/scraper/sources.json'), JSON.stringify({ sources: [
    { url: 'https://fce.unl.edu.ar/dap/' }, { url: 'not a URL' }, { url: 42 },
    { url: 'https://www.fce.unl.edu.ar/dap/?id=11&act=show#intro' },
  ] }));
  await assert.rejects(createDocument(root, { ...manual,
    canonicalUrl: 'https://www.fce.unl.edu.ar/dap?utm_source=web&fbclid=A' }), /duplicate/);
  await assert.rejects(createDocument(root, { ...auto,
    scrapingUrl: 'https://fce.unl.edu.ar/dap?act=show&gclid=x&id=11' }, () => assert.fail('unexpected scrape')), /duplicate/);
  await createDocument(root, { ...manual, canonicalUrl: 'https://fce.unl.edu.ar/dap?act=show&id=12' });
});

test('manual draft does not assert human review or register a source', async t => {
  const root = await fixture(t);
  const { path } = await createDocument(root, manual);
  assert.equal(path, 'diplomaturas/gestion-publica.md');
  assert.match(await readFile(join(root, path), 'utf8'), /PENDIENTE/);
  assert.equal(await readFile(join(root, 'tools/scraper/sources.json'), 'utf8'), '{"sources":[]}');
  await assert.rejects(createDocument(root, { ...manual, programCode: 'OTRO' }), /duplicate/);
});

test('auto rejects a failed scrape and accepts only a pipeline candidate', async t => {
  const root = await fixture(t);
  await assert.rejects(createDocument(root, auto, async () => ({ decision: 'rejected' })), /pipeline/);
  assert.equal(await readFile(join(root, 'indice.json'), 'utf8'), '{"version":1,"items":[]}');
  const result = await createDocument(root, auto, async (source, { stateDir, mode }) => {
    assert.equal(mode, 'force');
    assert.equal(source.slug, 'pg1');
    await writeFile(join(stateDir, 'pg1.candidate.md'), '# Gestión pública\n');
    await writeFile(join(stateDir, 'pg1.meta.json'), '{}');
    return { decision: 'requires_review' };
  });
  assert.equal(await readFile(join(root, result.path), 'utf8'), '# Gestión pública\n');
  const { sources } = JSON.parse(await readFile(join(root, 'tools/scraper/sources.json')));
  assert.equal(sources[0].indice_path, result.path);
  await assert.rejects(createDocument(root, { ...auto, title: 'Otro' }), /duplicate/);
});

test('workflow validates before publishing a draft from main only', async () => {
  const yml = await readFile(new URL('../../../.github/workflows/create-kb-document.yml', import.meta.url), 'utf8');
  assert.match(yml, /github.ref == 'refs\/heads\/main'/);
  assert.match(yml, /gh pr create --draft/);
  assert.doesNotMatch(yml, /HEAD:main|gh pr merge|push -f/);
  for (const check of ['generate_routing_metadata', 'freshness_report', 'validate_index', 'validate_links', 'check_freshness_report']) {
    assert.ok(yml.includes(check) && yml.indexOf(check) < yml.indexOf('git push'));
  }
});
