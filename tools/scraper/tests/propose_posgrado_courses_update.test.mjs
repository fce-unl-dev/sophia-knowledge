import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import crmRoutes from '../posgrado_crm_routes.json' with { type: 'json' };
import { proposePosgradoCoursesUpdate } from '../propose_posgrado_courses_update.mjs';

test('the legacy course listing cannot remove closed CRM courses but still removes eligible non-CRM courses', async t => {
  const root = await mkdtemp(join(tmpdir(), 'posgrado-catalog-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cursos-posgrado'));

  const crmPath = crmRoutes.cursos['1417'];
  const legacyPath = 'cursos-posgrado/legacy-course.md';
  const activePath = 'cursos-posgrado/curso-activo.md';
  const entries = [crmPath, legacyPath, activePath]
    .map(path => ({ path, title: path, category: 'Curso de posgrado' }));
  await writeFile(join(root, 'indice.json'), JSON.stringify({ version: 1, items: entries }));
  const expired = '# Curso\n\n- **Fecha de inicio publicada**: 01/06/2025\n';
  await writeFile(join(root, crmPath), expired);
  await writeFile(join(root, legacyPath), expired);
  await writeFile(join(root, activePath), '# Curso activo\n');

  const html = `<div class='curso'><p><b>CURSO ACTIVO</b></p>
    Inicio:<b>01/11/2026</b>
    <a href='https://fce.unl.edu.ar/posgrados/index.php?act=showLogin&id_posgrado=999'>PRE-INSCRIPCIÓN</a>
    </div></div>`;
  const result = await proposePosgradoCoursesUpdate({
    kbRoot: root,
    stateDir: join(root, 'state'),
    today: '2026-10-06',
    dryRun: true,
    fetchImpl: async () => new Response(html),
  });

  assert.equal(result.decision, 'auto_merge');
  assert.deepEqual(result.missing_from_source.map(item => item.path), [legacyPath]);
  assert.deepEqual(result.removed_docs, [legacyPath]);
  assert.ok(!result.missing_from_source.some(item => item.path === crmPath));
  assert.equal(await readFile(join(root, crmPath), 'utf8'), expired);
  assert.equal(await readFile(join(root, legacyPath), 'utf8'), expired, 'dry-run does not mutate files');
});

test('new posgrado courses omit legacy dynamic claims and auto-register in CRM routes on apply', async t => {
  const root = await mkdtemp(join(tmpdir(), 'posgrado-new-course-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cursos-posgrado'));
  const customRoutesPath = join(root, 'posgrado_crm_routes.json');
  await writeFile(customRoutesPath, JSON.stringify(crmRoutes, null, 2));
  await writeFile(join(root, 'indice.json'), JSON.stringify({ version: 1, items: [] }));

  const html = `<div class='curso'><p><b>CURSO NUEVO CRM 2026</b></p>
    Inicio:<b>01/12/2026</b>
    <a href='https://fce.unl.edu.ar/posgrados/index.php?act=showLogin&id_posgrado=1999'>PRE-INSCRIPCIÓN</a>
    </div></div>`;
  const result = await proposePosgradoCoursesUpdate({
    kbRoot: root,
    stateDir: join(root, 'state'),
    crmRoutesPath: customRoutesPath,
    today: '2026-10-06',
    dryRun: false,
    fetchImpl: async () => new Response(html),
  });

  assert.equal(result.decision, 'auto_merge');
  const createdPath = 'cursos-posgrado/curso-nuevo-crm.md';
  assert.deepEqual(result.created_docs, [createdPath]);
  const content = await readFile(join(root, createdPath), 'utf8');
  assert.doesNotMatch(content, /## Aranceles e inscripción/);
  const updatedRoutes = JSON.parse(await readFile(customRoutesPath, 'utf8'));
  assert.equal(updatedRoutes.cursos['1999'], createdPath);
});

test('only the explicit closed enrollment marker is a normal empty listing; never delete courses', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-catalog-empty-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file = join(root, 'indice.json');
  await writeFile(file, '{"items":[]}');
  const run = (html, status=200) => proposePosgradoCoursesUpdate({
    kbRoot:root,stateDir:join(root,'state'),fetchImpl:async () => new Response(html,{status}),
  });
  const marker = '<p>NO HAY INSCRIPCIONES ABIERTAS</p>';
  const closed = await run(marker);
  assert.equal(closed.decision,'no_change');
  assert.deepEqual(closed.removed_docs,[]);
  for (const html of ['', '<p>NO HAY INSCRIPCIONES ABIERTAS AHORA</p>', '<!--'+marker+'-->', '<script>'+marker+'</script>']) {
    assert.equal((await run(html)).decision,'rejected');
  }
  await assert.rejects(run(marker,503), /HTTP 503/);
  await assert.rejects(run(marker+"<div class='curso'>broken</div>"), /markup/);
  assert.equal(await readFile(file,'utf8'),'{"items":[]}');
});

test('only the fixed posgrado listing receives the configured institutional header', async t => {
  const original = process.env.SOPHIA_SCRAPER_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.SOPHIA_SCRAPER_TOKEN;
    else process.env.SOPHIA_SCRAPER_TOKEN = original;
  });
  process.env.SOPHIA_SCRAPER_TOKEN = ' fixture ';
  const marker = '<p><b>NO HAY INSCRIPCIONES ABIERTAS</b>:</p>';
  const run = html => proposePosgradoCoursesUpdate({
    dryRun:true, fetchImpl:async (url, options) => {
      assert.equal(url, 'https://www.fce.unl.edu.ar/cursos_posgrado/index.php?act=showCursos');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers['X-Sophia-Token'], 'fixture');
      return new Response(html, {headers:{'content-type':'text/html'}});
    },
  });
  assert.equal((await run(marker)).decision, 'no_change');
  await assert.rejects(run('<title>BunkerWeb</title>' + marker), /anti-bot challenge/);
});
