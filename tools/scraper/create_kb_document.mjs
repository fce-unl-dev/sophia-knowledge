import { existsSync } from 'node:fs';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipelineForSource } from './run_pipeline.mjs';

const sections = ['posgrados', 'diplomaturas', 'cursos', 'operativos', 'posgrado-general', 'compartidos'];
const strategies = ['fce-microsite', 'fce-wordpress', 'wordpress-homepage'];
const fields = ['title', 'category', 'programCode', 'canonicalUrl', 'section', 'creationMode', 'scrapingUrl', 'scrapingStrategy'];
const slugify = value => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Comparison only: never change the URL used for scraping or displayed to users.
function documentUrlKey(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.hostname === 'www.fce.unl.edu.ar') url.hostname = 'fce.unl.edu.ar';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  for (const name of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|fbclid|gclid|dclid|msclkid|gbraid|wbraid|mc_cid|mc_eid)$/i.test(name)) {
      url.searchParams.delete(name);
    }
  }
  url.searchParams.sort();
  return url.href;
}

function officialUrl(value, scrape = false) {
  const url = new URL(value);
  const trusted = scrape ? /^(www\.)?fce\.unl\.edu\.ar$/ : /(^|\.)unl\.edu\.ar$/;
  if (url.protocol !== 'https:' || !trusted.test(url.hostname) || url.username || url.password ||
      url.port || url.hash || /[\s\\<>]/.test(value)) throw new Error('invalid official URL');
  return url.href;
}

export function parseRequest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.entries(data).some(([k, v]) => !fields.includes(k) || typeof v !== 'string' ||
        /[\p{Cc}\p{Cf}]/u.test(v) || v.length > 2048)) throw new Error('invalid request');
  const { section, creationMode, scrapingStrategy, scrapingUrl } = data;
  const title = data.title?.trim();
  const category = data.category?.trim();
  const programCode = data.programCode?.trim();
  if (!sections.includes(section) || !['manual', 'auto'].includes(creationMode) ||
      !title || !category || title.length > 240 || category.length > 120 ||
      /[<>{}]/.test(title + category) || (programCode && !/^[\p{L}\d _-]+$/u.test(programCode))) {
    throw new Error('invalid document fields');
  }
  const slug = slugify(programCode || title);
  if (!slug || slug.length > 100) throw new Error('invalid slug');
  const item = { path: section + '/' + slug + '.md', title, category };
  if (programCode) item.programCode = programCode;
  if (data.canonicalUrl) item.canonicalUrl = officialUrl(data.canonicalUrl);
  if (creationMode === 'manual') {
    if (scrapingUrl || scrapingStrategy) throw new Error('unexpected scraping fields');
    return { slug, item };
  }
  if (!strategies.includes(scrapingStrategy)) throw new Error('invalid strategy');
  const url = officialUrl(scrapingUrl, true);
  return { slug, item, source: { slug, title, indice_path: item.path, url, strategy: scrapingStrategy } };
}

// Do not forward scraper headers to another origin through an HTTP redirect.
async function restrictedFetch(input, options) {
  const url = new URL(input);
  if (options.method === 'POST') {
    if (url.origin !== 'https://generativelanguage.googleapis.com') throw new Error('invalid model origin');
  } else {
    officialUrl(input, options.method !== 'HEAD');
  }
  return fetch(input, { ...options, redirect: 'error' });
}

export async function createDocument(root, data, pipeline = runPipelineForSource) {
  const { slug, item, source } = parseRequest(data);
  const indexPath = join(root, 'indice.json');
  const sourcesPath = join(root, 'tools/scraper/sources.json');
  const stateDir = join(root, 'tools/scraper/state');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  const sourcesData = JSON.parse(await readFile(sourcesPath, 'utf8'));
  const urls = [item.canonicalUrl, source?.url].map(documentUrlKey).filter(Boolean);
  const duplicateUrl = url => urls.includes(documentUrlKey(url));
  if (existsSync(join(root, item.path)) || existsSync(join(stateDir, slug + '.meta.json')) ||
      index.items.some(i => i.path === item.path || slugify(i.title) === slugify(item.title) ||
        (i.programCode && slugify(i.programCode) === slug) || duplicateUrl(i.canonicalUrl)) ||
      sourcesData.sources.some(s => s.slug === slug || s.indice_path === item.path || duplicateUrl(s.url))) {
    throw new Error('duplicate document or source');
  }

  let markdown = ['# ' + item.title, '', '**Tipo**: ' + item.category,
    item.canonicalUrl ? 'Fuente: ' + item.canonicalUrl : '', '',
    '**Última revisión humana**: PENDIENTE — completar el contenido antes de publicar.', ''].join('\n');
  if (source) {
    sourcesData.sources.push(source);
    const report = await pipeline(source, { sourcesData, stateDir, kbRoot: root, mode: 'force',
      apiKey: process.env.GEMINI_API_KEY, fetchImpl: restrictedFetch });
    if (!['auto_merge', 'requires_review'].includes(report.decision)) throw new Error('pipeline rejected candidate');
    markdown = await readFile(join(stateDir, slug + '.candidate.md'), 'utf8');
    if (!markdown.trim() || !existsSync(join(stateDir, slug + '.meta.json'))) throw new Error('incomplete candidate');
  }
  await writeFile(join(root, item.path), markdown, { flag: 'wx' });
  index.items.push(item);
  index.items.sort((a, b) => a.path.localeCompare(b.path));
  index.lastUpdated = new Date().toISOString().slice(0, 10);
  if (source) await writeFile(sourcesPath, JSON.stringify(sourcesData, null, 2));
  await writeFile(indexPath, JSON.stringify(index, null, 2));
  return { slug, path: item.path, mode: data.creationMode };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await createDocument(process.cwd(), JSON.parse(process.env.KB_REQUEST));
  for (const [key, value] of Object.entries(result)) {
    await appendFile(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
  }
}
