import { google } from 'googleapis';
import pdf from 'pdf-parse';
import mammoth from 'mammoth';
import { pptxToText, xlsxToMarkdown } from './office_formats.mjs';
import { parseCsv } from './scrape_sheets.mjs';
import { callGemini, stripMarkdownFence } from './generate_md.mjs';
import { checkIdentifiers, checkRestoredTables, checkTranscriptionSanity, joinTranscribedChunks, protectTables, restoreTables } from './table_preservation.mjs';
import { resolveSectorFromDrivePath, parseSectorResponse, SECTOR_NAMES } from './generate_routing_metadata.mjs';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { applyProvisionalNotice, isProvisional, stripProvisionalTag } from './provisional_notice.mjs';
import { checkFormattedComplement, checkRawFloor, checkRemovalRatio, DEFAULT_MIN_DOC_CHARS } from './guards.mjs';
import { diagnoseDriveError, writeRunReport } from './drive_quarantine.mjs';
import { checkUploadHygiene, fileSummary, personalDataWarning, scanPersonalData } from './drive_upload_checks.mjs';

export const RUN_REPORT_FILE = 'last_run_report.json';
export const REJECTED_DIR = 'rejected';

// Setup directories
const here = dirname(fileURLToPath(import.meta.url));
const defaultStateDir = resolve(here, 'state/complementos');

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const defaultKbRoot = resolve(here, '../..');

// Helper to calculate sha256 hash of a string or buffer
function getSha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

export const DRIVE_REMOVAL_SET_VERSION = 'drive-removal-set/v1';

function sortedUniqueIds(ids) {
  return [...new Set(ids)].sort();
}

/**
 * Bind a removal decision to the exact persisted inventory and vanished IDs.
 * JSON.stringify is canonical here because both keys and sorted arrays are
 * constructed in one fixed order.
 */
export function createDriveRemovalIdentity(inventoryIds, removalIds) {
  const subject = {
    version: DRIVE_REMOVAL_SET_VERSION,
    inventory_ids: sortedUniqueIds(inventoryIds),
    removal_ids: sortedUniqueIds(removalIds),
  };
  return {
    ...subject,
    digest: `sha256:${getSha256(JSON.stringify(subject))}`,
  };
}

export function validateDriveRemovalConfirmation(driveState, removalIds, inventoryIds = Object.keys(driveState.files || {})) {
  const identity = createDriveRemovalIdentity(inventoryIds, removalIds);
  const confirmation = driveState.removal_confirmation;

  if (!confirmation) {
    return { authorized: false, reason: 'Falta removal_confirmation.', identity };
  }
  if (confirmation.version !== identity.version) {
    return { authorized: false, reason: `Versión de confirmación inválida: ${confirmation.version || '(vacía)'}.`, identity };
  }
  if (confirmation.digest !== identity.digest) {
    return { authorized: false, reason: `La confirmación es obsoleta o pertenece a otro conjunto (${confirmation.digest || '(sin digest)'}).`, identity };
  }
  if (!confirmation.actor?.trim() || !confirmation.reason?.trim() || !confirmation.confirmed_at) {
    return { authorized: false, reason: 'La confirmación no tiene actor, motivo y fecha completos.', identity };
  }
  return { authorized: true, identity, confirmation };
}

export function createDriveRemovalConfirmation(driveState, { actor, reason, confirmedAt = new Date().toISOString() }) {
  const anomaly = driveState.removal_anomaly;
  if (!anomaly?.removal_ids?.length) {
    throw new Error('No hay una anomalía de bajas vigente para confirmar.');
  }
  const validation = validateStoredRemovalAnomaly(driveState);
  if (!validation.valid) throw new Error(validation.reason);
  if (!actor?.trim() || !reason?.trim()) {
    throw new Error('La confirmación requiere --actor y --reason no vacíos.');
  }
  return {
    version: validation.identity.version,
    digest: validation.identity.digest,
    actor: actor.trim(),
    reason: reason.trim(),
    confirmed_at: confirmedAt,
  };
}

export function validateStoredRemovalAnomaly(driveState) {
  const anomaly = driveState.removal_anomaly;
  if (!anomaly?.inventory_ids?.length || !anomaly?.removal_ids?.length) {
    return { valid: false, reason: 'La anomalía no contiene inventory_ids y removal_ids verificables.' };
  }
  const currentIds = sortedUniqueIds(Object.keys(driveState.files || {}));
  const boundInventoryIds = sortedUniqueIds(anomaly.inventory_ids);
  if (JSON.stringify(currentIds) !== JSON.stringify(boundInventoryIds)) {
    return {
      valid: false,
      reason: 'El inventario actual no coincide exactamente con el inventario vinculado antes de apply.',
    };
  }
  if (anomaly.removal_ids.some((id) => !anomaly.inventory_ids.includes(id))) {
    return { valid: false, reason: 'La anomalía contiene bajas fuera de su inventario vinculado.' };
  }
  const identity = createDriveRemovalIdentity(anomaly.inventory_ids, anomaly.removal_ids);
  if (anomaly.version !== identity.version || anomaly.digest !== identity.digest) {
    return { valid: false, reason: 'La anomalía persistida no coincide con el inventario actual.', identity };
  }
  return { valid: true, identity };
}

export function consumeDriveRemovalConfirmation(driveState, validation, removedFiles, appliedAt = new Date().toISOString()) {
  driveState.last_confirmed_removal = {
    version: validation.identity.version,
    digest: validation.identity.digest,
    actor: validation.confirmation.actor,
    reason: validation.confirmation.reason,
    confirmed_at: validation.confirmation.confirmed_at,
    applied_at: appliedAt,
    removal_count: removedFiles.length,
    removal_ids: validation.identity.removal_ids,
    paths: removedFiles.map((file) => file.path).sort((a, b) => a.localeCompare(b)),
  };
  delete driveState.removal_confirmation;
  delete driveState.removal_anomaly;
}

// Slugs que todavía pertenecen a un archivo vivo del estado. Un archivo
// reemplazado en Drive por otro con el mismo nombre y distinto tipo comparte
// slug con su baja (caso real 30/10/2026: "Info costos carrera para la IA.xlsx"
// → Hoja de cálculo de Google): borrar por slug borraría el reemplazo.
// Estados que se vuelven a procesar aunque Drive no informe cambios. Después de
// un apply no debería quedar ningún "candidate": si queda, nunca llegó al KB.
export const RETRY_STATUSES = new Set(['error', 'candidate']);

export function liveSlugs(files) {
  return new Set(Object.values(files || {}).filter((file) => file && file.status !== 'deleted').map((file) => file.slug));
}

export function driveRemovalConfirmationContinuation(identity, anomalyBranch = 'kb-sync/update-drive') {
  const branch = `chore/confirm-drive-removal-${identity.digest.slice('sha256:'.length, 'sha256:'.length + 12)}`;
  return [
    `git fetch origin ${anomalyBranch}`,
    `git switch -c ${branch} --track origin/${anomalyBranch}`,
    'cd tools/scraper',
    'node scrape_drive.mjs --confirm-removals --actor="TU_NOMBRE" --reason="MOTIVO_VERIFICADO"',
    'git add state/complementos/drive.meta.json',
    'git commit -m "chore(kb): confirm Drive removals"',
    `git push -u origin ${branch}`,
    'gh pr create --base main --fill',
  ];
}

function printRemovalConfirmationContinuation(identity) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.error('Use la rama verificada del paso final de Ingest Drive, no una propuesta anterior.');
    return;
  }
  console.error('Continuación segura desde la rama que contiene esta anomalía (la confirmación queda revisada en un PR):');
  for (const command of driveRemovalConfirmationContinuation(identity)) {
    console.error(`  ${command}`);
  }
}

// Slugify string helper
function slugify(text) {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// Stop words and keywords logic
const STOP_WORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
  'de', 'del', 'y', 'e', 'o', 'u', 'en', 'para', 'por', 'con',
  'sin', 'sobre', 'bajo', 'entre', 'hacia', 'desde', 'hasta',
  'a', 'al', 'doc', 'docx', 'pdf', 'txt', 'csv', 'xls', 'xlsx',
  'que', 'se', 'su', 'sus', 'este', 'esta', 'estos', 'estas',
  'como', 'mas', 'pero', 'o', 'u', 'y', 'con'
]);

function getKeywords(text) {
  if (!text) return [];
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));
}

// Find potential duplicates
async function findPotentialDuplicates(fileName, fileFolder, indexItems, kbRoot) {
  const fileKeywords = getKeywords(`${fileFolder} ${fileName.replace(/\.[a-z0-9]+$/i, '')}`);
  if (fileKeywords.length === 0) return [];

  const candidates = [];
  for (const item of indexItems) {
    if (!item.path || !item.title) continue;
    if (item.path.startsWith('complementos/')) continue;

    const itemKeywords = getKeywords(`${item.path} ${item.title}`);
    let overlapCount = 0;
    for (const kw of fileKeywords) {
      if (itemKeywords.includes(kw)) {
        overlapCount++;
      }
    }

    if (overlapCount > 0) {
      candidates.push({
        item,
        score: overlapCount,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const topMatches = candidates.slice(0, 3).map(c => c.item);

  const results = [];
  for (const item of topMatches) {
    const fullPath = join(kbRoot, item.path);
    if (existsSync(fullPath)) {
      try {
        const content = await readFile(fullPath, 'utf8');
        results.push({
          path: item.path,
          title: item.title,
          content,
        });
      } catch (err) {
        console.warn(`[Warning] No se pudo leer el archivo duplicado candidato ${fullPath}:`, err.message);
      }
    }
  }
  return results;
}

// Gemini duplicate check
const DEDUPLICATE_SYSTEM_PROMPT = `Sos un auditor de contenido para la base de conocimientos de Luca.
Tu tarea es comparar el texto extraído de un nuevo documento recibido desde Google Drive con el contenido de documentos existentes en la base de conocimientos (KB) para determinar si la información del nuevo documento ya está completamente cubierta (es un duplicado) o si aporta información nueva y complementaria.

Responde ÚNICAMENTE en formato JSON con la siguiente estructura (sin bloques de código markdown, solo el JSON crudo):
{
  "isDuplicate": boolean,
  "similarityRatio": number,
  "explanation": "explicación en español de por qué es o no duplicado",
  "hasComplementaryInfo": boolean,
  "newKeyDetails": "detalles específicos nuevos si los hay, de lo contrario vacío"
}

Reglas:
1. "isDuplicate" debe ser true solo si TODA la información importante del nuevo documento ya existe en el documento del KB.
2. Si el nuevo documento contiene datos nuevos (como fechas específicas de este año, nuevos links, nuevos nombres de docentes, o nuevos procedimientos) que no están en el KB actual, "hasComplementaryInfo" debe ser true y "isDuplicate" debe ser false. De todos modos, si hay información complementaria útil no presente, queremos guardarlo como complemento, por lo que "isDuplicate" debería ser false.
3. Sé estricto: no queremos llenar la KB con documentos redundantes, pero tampoco queremos perder información valiosa que no esté en la web pública.
`;

async function checkIsDuplicate(apiKey, fileName, extractedText, existingDocs, model) {
  if (existingDocs.length === 0) {
    return { isDuplicate: false, similarityRatio: 0, explanation: 'No existing documents for keyword match.' };
  }

  let existingDocsText = '';
  for (const doc of existingDocs) {
    existingDocsText += `\n--- Archivo: ${doc.path} (Título: ${doc.title}) ---\n${doc.content}\n`;
  }

  const userPrompt = `
NUEVO DOCUMENTO (de Google Drive):
Nombre: ${fileName}
Texto extraído:
${extractedText}

DOCUMENTOS EXISTENTES EN LA KB (posibles duplicados):
${existingDocsText}

TAREA:
Compara el nuevo documento con los existentes y responde en el formato JSON requerido.
`;

  try {
    const { text } = await callGemini({
      apiKey,
      systemInstruction: DEDUPLICATE_SYSTEM_PROMPT,
      userPrompt,
      model,
      temperature: 0.1,
    });
    
    const cleanedJson = stripMarkdownFence(text);
    return JSON.parse(cleanedJson);
  } catch (err) {
    console.error(`[Error] Error ejecutando chequeo de duplicados para ${fileName}:`, err.message);
    return {
      isDuplicate: false,
      similarityRatio: 0,
      explanation: `Error checking duplicates: ${err.message}`,
      hasComplementaryInfo: true,
    };
  }
}

// Fallback IA: cuando la carpeta de Drive no matchea ningún alias de la
// taxonomía, le pedimos a Gemini que elija el sector canónico más apropiado.
const SECTOR_CLASSIFY_SYSTEM_PROMPT = `Sos un clasificador de contenido para la base de conocimientos de Luca, asistente virtual de la Facultad de Ciencias Económicas (FCE) de la UNL.
Un responsable de la facultad subió un documento a Google Drive. Tu tarea es elegir el SECTOR canónico al que pertenece, de la lista provista.
Respondé ÚNICAMENTE con JSON crudo (sin bloques markdown), con esta estructura:
{ "sector": "<id-del-sector>", "confidence": <número entre 0 y 1> }
Si ningún sector encaja claramente, devolvé el más cercano con confianza baja (< 0.6).`;

async function classifySectorWithGemini({ apiKey, drivePath, fileName, textSnippet, model }) {
  const sectorList = Object.entries(SECTOR_NAMES)
    .map(([id, name]) => `- ${id}: ${name}`)
    .join('\n');

  const userPrompt = `SECTORES DISPONIBLES (devolvé el id, no el nombre):
${sectorList}

DOCUMENTO A CLASIFICAR:
- Carpeta de Drive: ${drivePath}
- Nombre de archivo: ${fileName}
- Extracto del contenido:
${(textSnippet || '').slice(0, 2000)}

Elegí el sector más apropiado.`;

  try {
    const { text } = await callGemini({
      apiKey,
      systemInstruction: SECTOR_CLASSIFY_SYSTEM_PROMPT,
      userPrompt,
      model,
      temperature: 0.1,
    });
    return parseSectorResponse(text);
  } catch (err) {
    console.warn(`  [Sector] Fallback IA falló para ${fileName}: ${err.message}`);
    return undefined;
  }
}

// Colapsa runs anómalos de caracteres de relleno que algunos PDFs (vía Gemini)
// generan como separadores gigantes y que inflan la KB sin aportar contenido.
// Caso real: una fila separadora de tabla con ~214.000 guiones (~67K tokens) en
// una sola línea. Determinista y seguro: una fila separadora legítima usa 3
// guiones, así que colapsar runs de 4+ no rompe ninguna tabla ni contenido.
export function sanitizeKbMarkdown(md) {
  if (typeof md !== 'string' || !md) return md;
  return md
    .split('\n')
    .map((line) => line
      .replace(/:-{4,}/g, ':---')   // celda separadora de tabla alineada izq.
      .replace(/-{4,}/g, '---')     // runs de guiones (separadores/hr inflados)
      .replace(/={4,}/g, '===')     // runs de '='
      .replace(/_{4,}/g, '___')     // runs de '_'
      .replace(/ {80,}/g, ' '))     // relleno de espacios anómalo
    .join('\n');
}

// Convert CSV to Markdown table
export function csvToMarkdownTable(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length === 0) return '';
  // Un salto de línea o una barra dentro de una celda rompen la tabla markdown
  // (planilla de costos de posgrado, 31/10/2026: contacto en tres renglones).
  const cleanRows = rows
    .map(r => r.map(c => (c || '').trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' · ')))
    .filter(r => r.length > 0 && r.some(c => c !== ''));
  if (cleanRows.length === 0) return '';
  
  const header = cleanRows[0];
  const separator = header.map(() => ':---');
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${separator.join(' | ')} |`
  ];
  for (let i = 1; i < cleanRows.length; i++) {
    lines.push(`| ${cleanRows[i].join(' | ')} |`);
  }
  return lines.join('\n');
}

// Format CSV deterministic complement
function formatCsvAsMarkdownComplement(fileName, fileId, modifiedTime, webViewLink, mdTable) {
  const title = fileName.replace(/\.csv$/i, '').replace(/\.xlsx?$/i, '');
  return `# ${title}

Planilla de datos complementarios extraída de Google Drive.

---

## Contenido

${mdTable}

---

## Metadatos del Documento

- **Origen**: Google Drive (\`${fileName}\`)
- **ID de Archivo**: \`${fileId}\`
- **Fecha de Modificación en Drive**: \`${modifiedTime}\`
- **Categoría**: Complemento Institucional

## Fuentes consultadas

- [${fileName}](${webViewLink})
`;
}

// Gemini formatting for text documents
const FORMAT_SYSTEM_PROMPT = `Sos el redactor del Knowledge Base de Luca, asistente virtual oficial de la Facultad de Ciencias Económicas (FCE) de la UNL. Tu trabajo es formatear y estructurar un texto extraído de un documento de Google Drive en una ficha Markdown de complemento siguiendo la plantilla provista.

REGLAS DURAS:
1. Estructura: generá únicamente:
   - Título H1 al principio (debe comenzar con # {Título del Documento})
   - Párrafo introductorio de descripción corta
   - Línea divisoria '---'
   - Sección '## Contenido'
   NO incluyas las secciones de "Metadatos del Documento" ni "Fuentes consultadas" al final, ya que el sistema las agregará automáticamente de forma programática.
2. No inventes información: confórmate estrictamente al texto provisto. Si faltan datos, pon "No publicado" o similar, pero preserva todo el contenido real e importante.
3. Formato limpio: usa subtítulos (H3 o H4), listas viñetadas, negritas y tablas markdown para que el contenido sea legible.
4. Tono neutral y técnico: sin preámbulos, saludos, ni formalidades de redacción institucional.
5. Tablas: el texto trae marcadores como [[TABLA_1]], [[TABLA_2]]. Cada uno representa una tabla completa que el sistema insertará después, tal cual. Copiá cada marcador exactamente una vez, solo, en su propia línea y en el lugar que le corresponde; podés agregar antes un subtítulo o una frase que la presente. No transcribas, resumas ni recrees esas tablas, y no inventes marcadores. El resto del contenido (artículos, resoluciones, requisitos, materias, cargas horarias) transcribilo completo: Luca necesita los datos exactos, no un resumen.
6. Devuelve ÚNICAMENTE el markdown estructurado de la sección de Contenido (H1, descripción, divisor, y ## Contenido), sin bloques de código markdown envolventes (\`\`\`markdown ... \`\`\`), sin notas al principio o al final.
`;

async function formatComplementWithGemini(apiKey, fileInfo, extractedText, templateContent, model) {
  // We pass a modified template to Gemini to show it where to stop
  const templateWithoutMetadata = templateContent.split('## Metadatos del Documento')[0].trim();

  const userPrompt = `
PLANTILLA DE COMPLEMENTO (generá solo hasta la sección ## Contenido inclusive):
${templateWithoutMetadata}

INFORMACIÓN DEL ARCHIVO:
- Nombre: ${fileInfo.name}
- ID de archivo: ${fileInfo.id}
- Fecha de modificación: ${fileInfo.modifiedTime}
- URL de Drive: ${fileInfo.webViewLink}

TEXTO EXTRAÍDO DEL DOCUMENTO:
${extractedText}

TAREA:
Generá el archivo markdown estructurado según la plantilla hasta la sección "## Contenido" inclusive. No agregues "## Metadatos del Documento" ni "## Fuentes consultadas". Devuelve solo el markdown listo para escribir a archivo.
`;

  // gemini-2.5-flash descuenta el razonamiento del mismo tope de salida: con el
  // default de 16.384, un plan de estudios completo salía cortado o vacío.
  const { text, raw } = await callGemini({
    apiKey,
    systemInstruction: FORMAT_SYSTEM_PROMPT,
    userPrompt,
    model,
    temperature: 0.2,
    ...TRANSCRIPTION_CALL,
  });

  return { text: stripMarkdownFence(text), finishReason: raw?.candidates?.[0]?.finishReason ?? null };
}

// Prompt de extracción multimodal fiel. Gemini lee el PDF nativo (texto +
// tablas + imágenes), resolviendo el caso de tablas embebidas COMO IMAGEN que
// pdf-parse (solo texto) deja vacías — ej. el cuadro de correlatividades de la
// Res. 503 quedó sin filas porque venía escaneado.
export const PDF_EXTRACTION_SYSTEM = 'Sos un extractor de texto fiel de documentos institucionales. Te paso un PDF. Devolvé TODO su contenido textual en texto plano o markdown, SIN resumir, interpretar ni omitir nada. Reproducí las TABLAS completas en markdown, con TODAS sus filas y columnas (incluí celdas vacías como "—"). No agregues comentarios tuyos: solo el contenido del documento. PRIVACIDAD (IMPORTANTE): muchos manuales traen CAPTURAS DE PANTALLA o EJEMPLOS con datos personales reales de una persona física concreta. NO transcribas esos datos personales de ejemplo: si ves un nombre y apellido junto a un DNI/número de documento, legajo, email personal o teléfono particular en una captura o ejemplo, reemplazalos por un marcador genérico ("[nombre de ejemplo]", "DNI XXXXXXXX", "ejemplo@correo", "[teléfono]"). Esto aplica SOLO a datos personales de ejemplo/captura. SÍ debés conservar tal cual los datos institucionales públicos: nombres de autoridades en su cargo, emails de áreas o secretarías (ej. posgrado@...), teléfonos institucionales y números de resolución.';

// Opciones de las dos llamadas que transcriben documentos (extracción
// multimodal y formateo). Transcribir no necesita razonamiento, y con él
// activado los documentos largos superaban el plazo de 120 s: en la corrida
// del 30/10/2026 siete PDF de los planes 2027 abortaron por tiempo y la tabla
// de correlatividades de Lic. en Economía cayó a pdf-parse, que no la ve.
export const TRANSCRIPTION_CALL = Object.freeze({ timeoutMs: 300_000, maxOutputTokens: 65536, thinkingBudget: 0 });

// Extrae el texto de un PDF. Estrategia multimodal-first: si hay apiKey, Gemini
// lee el PDF completo (incluye tablas como imagen); si no hay apiKey (dev/test)
// o el modelo falla, cae a pdf-parse (solo texto). Con temperatura 0 el output
// es estable entre corridas, así que el hash incremental sigue funcionando.
// Deps inyectables para test (callGeminiImpl, pdfParseImpl, logImpl).
// Lectura multimodal por tramos de páginas. Corrida del 31/10/2026: las
// correlatividades de Lic. en Administración 2027 (LA 484) se transcribieron
// en una sola llamada como 142.374 caracteres cuando el texto real tenía
// ~6.400: el modelo entró en bucle y llegó al tope. Con tramos chicos y un tope
// acorde, un bucle se corta rápido y solo se repite ese tramo, partido en dos.
export const PDF_CHUNK_PAGES = 4;
export const PDF_CHUNK_MAX_OUTPUT_TOKENS = 16384;

// Una página sola que sigue en bucle no tiene arreglo automático: el documento
// va a la cuarentena en vez de caer a pdf-parse, que pierde las tablas.
export class TranscriptionLoopError extends Error {}

function pageRangePrompt(first, last, total) {
  const pages = first === last ? `SOLO la página ${first}` : `SOLO las páginas ${first} a ${last} (inclusive)`;
  return `Este PDF tiene ${total} páginas. Transcribí ${pages}, con texto y tablas en markdown. No incluyas contenido de otras páginas.`;
}

// Una página sola en bucle se reintenta con más temperatura: a 0 el modelo
// siempre elige el token más probable, que es justo lo que alimenta la
// repetición. Caso real: la página 3 de CP 482 se leyó bien en una corrida y
// entró en bucle en la siguiente (31/10/2026).
export const PAGE_RETRY_TEMPERATURES = [0.5, 1];

async function transcribePdfPages(first, last, total, request, logImpl, attempt = 0) {
  const temperature = attempt === 0 ? 0 : PAGE_RETRY_TEMPERATURES[attempt - 1];
  const { text, raw } = await request(first === 1 && last === total
    ? 'Extraé el contenido completo de este PDF (texto y tablas) en markdown.'
    : pageRangePrompt(first, last, total), temperature);
  const finishReason = raw?.candidates?.[0]?.finishReason;
  if (finishReason !== 'MAX_TOKENS') return [(text || '').trim()];
  if (first === last) {
    if (attempt < PAGE_RETRY_TEMPERATURES.length) {
      logImpl.warn?.(`[PDF] página ${first} terminó con MAX_TOKENS (temperatura ${temperature}): se reintenta con temperatura ${PAGE_RETRY_TEMPERATURES[attempt]}`);
      return transcribePdfPages(first, last, total, request, logImpl, attempt + 1);
    }
    throw new TranscriptionLoopError(`la página ${first} entró en un bucle de repetición al transcribirse (límite de tokens de salida)`);
  }
  logImpl.warn?.(`[PDF] páginas ${first}-${last} terminaron con MAX_TOKENS (${(text || '').length} caracteres): se reparten en tramos más chicos`);
  const middle = Math.floor((first + last) / 2);
  return [
    ...await transcribePdfPages(first, middle, total, request, logImpl),
    ...await transcribePdfPages(middle + 1, last, total, request, logImpl),
  ];
}

export async function extractPdfText(buffer, {
  apiKey = null,
  model = 'gemini-2.5-flash',
  callGeminiImpl = callGemini,
  pdfParseImpl = pdf,
  logImpl = console,
} = {}) {
  let parsedText = '';
  let totalPages = 0;
  try {
    const data = await pdfParseImpl(buffer);
    parsedText = (data?.text || '').trim();
    totalPages = Number(data?.numpages) || 0;
  } catch (err) {
    logImpl.warn?.(`[PDF] pdf-parse falló: ${err.message}`);
  }

  if (!apiKey) return parsedText; // sin credenciales (dev/test) → solo pdf-parse

  const request = (userPrompt, temperature = 0) => callGeminiImpl({
    apiKey,
    model,
    systemInstruction: PDF_EXTRACTION_SYSTEM,
    userPrompt,
    fileParts: [{ inlineData: { mimeType: 'application/pdf', data: buffer.toString('base64') } }],
    temperature,
    ...TRANSCRIPTION_CALL,
    maxOutputTokens: PDF_CHUNK_MAX_OUTPUT_TOKENS,
  });

  try {
    // Sin cantidad de páginas conocida se transcribe entero; un bucle ahí no
    // tiene cómo repartirse y va a la cuarentena.
    const total = totalPages || 1;
    const chunks = [];
    for (let first = 1; first <= total; first += PDF_CHUNK_PAGES) {
      chunks.push(...await transcribePdfPages(first, Math.min(first + PDF_CHUNK_PAGES - 1, total), total, request, logImpl));
    }
    // Une las tablas que un corte de tramo dejó partidas.
    const ocr = joinTranscribedChunks(chunks);
    // Nos quedamos con el multimodal salvo que, por alguna anomalía, venga más
    // pobre que pdf-parse (en cuyo caso preservamos el texto plano).
    return ocr.length >= parsedText.length ? ocr : parsedText;
  } catch (err) {
    if (err instanceof TranscriptionLoopError) throw err;
    logImpl.warn?.(`[PDF] extracción multimodal falló, uso pdf-parse: ${err.message}`);
    return parsedText;
  }
}

export const IMAGE_EXTRACTION_SYSTEM = PDF_EXTRACTION_SYSTEM.replace('Te paso un PDF.', 'Te paso la imagen de un documento (afiche, captura, tabla o foto de un papel).');

// Una imagen no tiene texto embebido: la lectura multimodal es la única vía.
// Sin credenciales falla, y el archivo queda en la cuarentena en vez de entrar vacío.
export async function extractImageText(buffer, mimeType, {
  apiKey = null,
  model = 'gemini-2.5-flash',
  callGeminiImpl = callGemini,
} = {}) {
  if (!apiKey) throw new Error('No se puede leer una imagen sin GEMINI_API_KEY');
  const { text } = await callGeminiImpl({
    apiKey,
    model,
    systemInstruction: IMAGE_EXTRACTION_SYSTEM,
    userPrompt: 'Extraé todo el texto de esta imagen (incluidas las tablas) en markdown.',
    fileParts: [{ inlineData: { mimeType, data: buffer.toString('base64') } }],
    temperature: 0,
    ...TRANSCRIPTION_CALL,
  });
  return (text || '').trim();
}

// Extractor function based on MIME type
async function extractTextFromFile(drive, file, { apiKey = null, model = 'gemini-2.5-flash' } = {}) {
  const mimeType = file.mimeType;
  const fileId = file.id;

  if (mimeType === 'application/vnd.google-apps.document') {
    // Export Google Docs to plain text
    const res = await drive.files.export({
      fileId,
      mimeType: 'text/plain',
    }, { responseType: 'text' });
    return res.data;
  }

  if (mimeType === 'application/vnd.google-apps.spreadsheet') {
    // Export Google Sheet to CSV
    const res = await drive.files.export({
      fileId,
      mimeType: 'text/csv',
    }, { responseType: 'text' });
    return res.data;
  }

  if (mimeType === 'application/vnd.google-apps.presentation') {
    // Google Slides se exporta a texto plano desde Drive, sin librerías.
    const res = await drive.files.export({
      fileId,
      mimeType: 'text/plain',
    }, { responseType: 'text' });
    return res.data;
  }

  // Binary files download
  const res = await drive.files.get({
    fileId,
    alt: 'media',
  }, { responseType: 'arraybuffer' });
  const buffer = Buffer.from(res.data);

  if (mimeType === 'application/pdf') {
    return extractPdfText(buffer, { apiKey, model });
  }

  if (mimeType === XLSX_MIME) {
    return xlsxToMarkdown(buffer);
  }

  if (mimeType === PPTX_MIME) {
    return pptxToText(buffer);
  }

  if (IMAGE_MIMES.has(mimeType)) {
    return extractImageText(buffer, mimeType, { apiKey, model });
  }

  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }

  if (mimeType === 'application/msword') {
    const text = buffer.toString('utf8');
    // Extract printable characters plus basic spacing
    return text.replace(/[^\x20-\x7E\xA0-\xFF\s]/g, '');
  }

  if (mimeType === 'text/plain' || mimeType === 'text/csv') {
    return buffer.toString('utf8');
  }

  throw new Error(`MIME type no soportado: ${mimeType}`);
}

// Helper to list all files recursively
async function listFilesRecursively(drive, folderId, folderPath = '') {
  let files = [];
  let pageToken;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      // Quién subió o modificó cada archivo: a esa persona le llega el aviso.
      fields: 'nextPageToken, incompleteSearch, files(id, name, mimeType, modifiedTime, md5Checksum, size, webViewLink, lastModifyingUser(displayName, emailAddress), owners(displayName, emailAddress))',
      pageToken,
    });
    if (process.env.DRIVE_DRY_RUN_COUNTS && (res.data.incompleteSearch || !Array.isArray(res.data.files))) {
      throw new Error('Incomplete Drive inventory');
    }
    const items = res.data.files || [];
    for (const item of items) {
      const fullPath = folderPath ? `${folderPath}/${item.name}` : item.name;
      // Skip "NO_INDEXAR" or "no-indexar" folders/files
      const pathLower = fullPath.toLowerCase();
      if (pathLower.includes('no_indexar') || pathLower.includes('no-indexar')) {
        continue;
      }
      if (item.mimeType === 'application/vnd.google-apps.folder') {
        const subFiles = await listFilesRecursively(drive, item.id, fullPath);
        files.push(...subFiles);
      } else {
        files.push({
          ...item,
          path: fullPath,
        });
      }
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return files;
}

// Extract H1 title from Markdown content
function extractH1Title(mdContent, fallback) {
  const match = mdContent.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : fallback;
}

// Main Runner
async function main() {
  const { values } = parseArgs({
    options: {
      'write-candidates': { type: 'boolean', default: false },
      'apply': { type: 'boolean', default: false },
      'confirm-removals': { type: 'boolean', default: false },
      'actor': { type: 'string' },
      'reason': { type: 'string' },
      'force': { type: 'boolean', default: false },
      'kb-root': { type: 'string', default: defaultKbRoot },
      'out': { type: 'string', default: defaultStateDir },
      'model': { type: 'string', default: 'gemini-2.5-flash' },
      'help': { type: 'boolean', default: false },
    }
  });

  if (values.help) {
    console.log(`Luca Google Drive Scraper
    
Uso:
  node scrape_drive.mjs --write-candidates [--force] [--kb-root=...] [--out=...] [--model=...]
  node scrape_drive.mjs --apply [--kb-root=...] [--out=...]
  node scrape_drive.mjs --confirm-removals --actor="..." --reason="..." [--out=...]

Env:
  SOPHIA_DRIVE_FOLDER_ID   ID de la carpeta raíz de Google Drive.
  GEMINI_API_KEY           API key de Google Gemini.
  GOOGLE_APPLICATION_CREDENTIALS o SOPHIA_DRIVE_SA_KEY
`);
    process.exit(0);
  }

  const folderId = process.env.SOPHIA_DRIVE_FOLDER_ID || '1Wq7CF-INKKGOMwrbuHPQDMa9ExW7AY8W';
  const apiKey = process.env.GEMINI_API_KEY;
  const kbRoot = values['kb-root'];
  const stateDir = values['out'];
  const candidatesDir = join(stateDir, 'candidates');
  const compRoot = join(kbRoot, 'complementos');

  if (!folderId) {
    console.error('ERROR: Falta env SOPHIA_DRIVE_FOLDER_ID o carpeta por defecto.');
    process.exit(1);
  }

  // Setup directories
  await mkdir(stateDir, { recursive: true });
  await mkdir(candidatesDir, { recursive: true });
  if (values['apply']) {
    await mkdir(compRoot, { recursive: true });
  }

  // Load existing state
  const statePath = join(stateDir, 'drive.meta.json');
  let driveState = { lastSynced: null, files: {} };
  if (existsSync(statePath)) {
    try {
      driveState = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (err) {
      console.warn('Advertencia: No se pudo parsear drive.meta.json, se creará uno nuevo.');
    }
  }

  if (values['confirm-removals']) {
    try {
      driveState.removal_confirmation = createDriveRemovalConfirmation(driveState, {
        actor: values.actor,
        reason: values.reason,
      });
      await writeFile(statePath, JSON.stringify(driveState, null, 2) + '\n', 'utf8');
      console.log(`Confirmación preparada para ${driveState.removal_confirmation.digest}.`);
      console.log('Revisá y mergeá este cambio mediante un PR. La próxima ingesta volverá a verificar el conjunto exacto antes de borrar.');
      process.exit(0);
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    }
  }

  // Apply phase only moves candidates and updates index
  if (values['apply']) {
    console.log('--- Iniciando fase APPLY ---');
    const candidates = Object.values(driveState.files).filter(f => f.status === 'candidate');
    const deletedFiles = Object.values(driveState.files).filter(f => f.status === 'deleted');

    if (candidates.length === 0 && deletedFiles.length === 0) {
      console.log('Sin cambios pendientes para aplicar.');
      process.exit(0);
    }

    // Validate the persisted removal intent BEFORE writing candidates, KB files,
    // index data or state. A forged/stale `deleted` status therefore fails
    // atomically instead of partially applying unrelated work first.
    const applyAnomaly = checkRemovalRatio({
      inventory: Object.keys(driveState.files).length,
      removals: deletedFiles.length,
      additions: candidates.length,
      label: 'los complementos de Drive',
    });
    let removalValidation = null;
    if (applyAnomaly) {
      const anomalyValidation = validateStoredRemovalAnomaly(driveState);
      const deletedIds = deletedFiles.map((file) => file.id).sort();
      const anomalyIds = [...(driveState.removal_anomaly?.removal_ids || [])].sort();
      if (!anomalyValidation.valid || JSON.stringify(deletedIds) !== JSON.stringify(anomalyIds)) {
        const identity = anomalyValidation.identity || createDriveRemovalIdentity(Object.keys(driveState.files), deletedIds);
        removalValidation = {
          authorized: false,
          reason: anomalyValidation.valid
            ? 'Los registros deleted no coinciden con las bajas vinculadas en removal_anomaly.'
            : anomalyValidation.reason,
          identity,
        };
      } else {
        removalValidation = validateDriveRemovalConfirmation(
          driveState,
          deletedIds,
          driveState.removal_anomaly.inventory_ids,
        );
      }
      if (!removalValidation.authorized) {
        console.error(`::error::Bajas masivas en Drive rechazadas en apply: ${removalValidation.reason}`);
        console.error(`Conjunto actual: ${deletedFiles.length} bajas; digest ${removalValidation.identity.digest}.`);
        for (const file of deletedFiles) console.error(`  - complementos/${file.slug}.md`);
        printRemovalConfirmationContinuation(removalValidation.identity);
        process.exit(1);
      }
    }

    const indexPath = join(kbRoot, 'indice.json');
    if (!existsSync(indexPath)) {
      console.error(`ERROR: No se encontró indice.json en ${kbRoot}`);
      process.exit(1);
    }
    const indexData = JSON.parse(await readFile(indexPath, 'utf8'));
    const itemsMap = new Map(indexData.items.map(item => [item.path, item]));

    // 1. Move candidates to complementos/ and update index
    for (const file of candidates) {
      const slug = file.slug;
      const candPath = join(candidatesDir, `${slug}.md`);
      const targetPath = join(compRoot, `${slug}.md`);
      const relPath = `complementos/${slug}.md`;

      if (existsSync(candPath)) {
        const content = await readFile(candPath, 'utf8');
        await writeFile(targetPath, content, 'utf8');
        console.log(`Copiado candidate a KB: ${relPath}`);

        const title = extractH1Title(content, file.name.replace(/\.[^/.]+$/, ""));
        itemsMap.set(relPath, {
          path: relPath,
          title,
          category: 'Complementario',
          sector: file.sector || undefined,
          canonicalUrl: file.webViewLink || undefined
        });

        // Update file status in state
        file.status = 'synchronized';
        file.lastProcessed = new Date().toISOString();
        // Remove candidate file to clean up
        try {
          await unlink(candPath);
        } catch {}
      } else {
        // Queda en error para que la próxima corrida lo vuelva a procesar; como
        // "candidate" se saltearía para siempre por no tener cambios en Drive.
        console.error(`ERROR: No se encontró el archivo candidato: ${candPath}`);
        file.status = 'error';
        file.error = 'candidato ausente al aplicar';
      }
    }

    // 2. Handle deleted files. Massive removals reached here only after the
    // state-bound confirmation was independently recomputed above.
    const keepSlugs = liveSlugs(driveState.files);
    for (const file of deletedFiles) {
      const slug = file.slug;
      const targetPath = join(compRoot, `${slug}.md`);
      const relPath = `complementos/${slug}.md`;

      if (keepSlugs.has(slug)) {
        console.log(`Baja sin borrar ${relPath}: el slug pertenece a un archivo vigente.`);
      } else {
        if (existsSync(targetPath)) {
          await unlink(targetPath);
          console.log(`Eliminado del KB: ${relPath}`);
        }
        itemsMap.delete(relPath);
      }

      // Remove from state entirely
      delete driveState.files[file.id];
    }

    if (removalValidation?.authorized) {
      consumeDriveRemovalConfirmation(driveState, removalValidation, deletedFiles);
    }

    // 3. Save index
    indexData.version = (indexData.version || 0) + 1;
    indexData.lastUpdated = new Date().toISOString().slice(0, 10);
    indexData.items = Array.from(itemsMap.values());
    await writeFile(indexPath, JSON.stringify(indexData, null, 2) + '\n', 'utf8');
    console.log(`Actualizado indice.json (versión ${indexData.version})`);

    // Regenerate routing metadata to include new files
    try {
      console.log('Regenerando routing_metadata.json por cambios en el índice (Drive sync)...');
      const { execSync } = await import('node:child_process');
      execSync(`node "${join(here, 'generate_routing_metadata.mjs')}"`, { stdio: 'inherit' });
    } catch (err) {
      console.error('Error al regenerar routing_metadata.json:', err.message);
    }

    // Save state
    driveState.lastSynced = new Date().toISOString();
    await writeFile(statePath, JSON.stringify(driveState, null, 2) + '\n', 'utf8');
    console.log('drive.meta.json actualizado.');
    console.log('Fase APPLY completada con éxito.');
    process.exit(0);
  }

  // Default: Scrape and generate candidates
  console.log('--- Iniciando fase SCRAPE ---');
  if (!apiKey) {
    console.error('ERROR: Falta env GEMINI_API_KEY');
    process.exit(1);
  }

  // Auth setup
  const authOpts = {
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  };
  if (process.env.SOPHIA_DRIVE_SA_KEY) {
    try {
      authOpts.credentials = JSON.parse(process.env.SOPHIA_DRIVE_SA_KEY);
    } catch (err) {
      console.error('Error al parsear SOPHIA_DRIVE_SA_KEY JSON:', err.message);
      process.exit(1);
    }
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    authOpts.keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  const auth = new google.auth.GoogleAuth(authOpts);
  const drive = google.drive({ version: 'v3', auth });

  console.log(`Conectando con Google Drive... Folder ID: ${folderId}`);
  let driveFiles = [];
  try {
    driveFiles = await listFilesRecursively(drive, folderId);
    console.log(`Listado completo. Encontrados ${driveFiles.length} archivos válidos (excluyendo NO_INDEXAR).`);
  } catch (err) {
    console.error('Error al listar archivos de Google Drive:', err.message);
    process.exit(1);
  }

  // Read template
  const templatePath = join(here, 'template_complemento.md');
  if (!existsSync(templatePath)) {
    console.error(`ERROR: No se encontró la plantilla de complementos en: ${templatePath}`);
    process.exit(1);
  }
  const templateContent = await readFile(templatePath, 'utf8');

  // Read index to search for duplicates
  const indexPath = join(kbRoot, 'indice.json');
  let indexItems = [];
  if (existsSync(indexPath)) {
    try {
      const idx = JSON.parse(await readFile(indexPath, 'utf8'));
      indexItems = idx.items || [];
    } catch (err) {
      console.warn('Advertencia: No se pudo leer el índice para el chequeo de duplicados:', err.message);
    }
  }

  const listedIds = new Set(driveFiles.map(f => f.id));
  const newFilesState = {};

  // Track summary stats
  let processedCount = 0;
  let skippedUnchanged = 0;
  let skippedDuplicate = 0;
  let errorCount = 0;
  const runErrors = [];
  const runProcessed = [];
  // Avisos de higiene sobre el inventario completo (no bloquean la ingesta).
  const runWarnings = checkUploadHygiene(driveFiles);

  for (const file of driveFiles) {
    // La marca [PROVISORIO] no cuenta para el slug: al quitarla se regenera el mismo documento.
    const slug = slugify(stripProvisionalTag(file.path).replace(/\.[^/.]+$/, ""));
    const provisional = isProvisional(file);
    let sector = resolveSectorFromDrivePath(file.path) || undefined;
    const prevFile = driveState.files[file.id];
    
    // Check if unchanged. Un archivo que falló, o un candidato que nunca llegó
    // al KB, se reintenta aunque Drive no lo haya modificado: su estado guarda
    // el mismo modifiedTime y, sin esta condición, quedaría salteado para siempre.
    // Poner o quitar la marca [PROVISORIO] obliga a regenerar el documento.
    const hasChanged = values['force'] || !prevFile || RETRY_STATUSES.has(prevFile.status)
      || Boolean(prevFile.provisional) !== provisional
      || prevFile.modifiedTime !== file.modifiedTime || prevFile.slug !== slug;

    if (!hasChanged) {
      console.log(`[Skip] ${file.path} sin cambios desde ${file.modifiedTime}`);
      newFilesState[file.id] = prevFile;
      skippedUnchanged++;
      continue;
    }

    console.log(`[Procesando] ${file.path} (${file.mimeType})...`);
    try {
      // 1. Extract text (PDFs: multimodal-first con Gemini para captar tablas como imagen)
      const extractedText = await extractTextFromFile(drive, file, { apiKey, model: values['model'] });
      // Piso de texto útil: un PDF que no se pudo leer (escaneado sin OCR,
      // descarga truncada) devuelve unos pocos caracteres de ruido. Si eso
      // llegara al modelo con la plantilla de complemento, la completaría
      // inventando. Cae al catch de abajo, que preserva el estado previo del
      // archivo y NO lo marca como borrado.
      const floorHit = checkRawFloor(extractedText, {
        minRawChars: DEFAULT_MIN_DOC_CHARS,
        label: `el documento "${file.path}"`,
        hint: 'Revisá si el PDF es una imagen escaneada sin texto embebido o si la descarga vino truncada.',
      });
      if (floorHit) throw new Error(floorHit.reason);

      // Tablas inventadas o con materias faltantes en la transcripción (LA 484).
      const sanityHit = checkTranscriptionSanity(extractedText, { label: `el documento "${file.path}"` });
      if (sanityHit) throw new Error(sanityHit.reason);

      const personalData = scanPersonalData(extractedText);
      if (personalData.length) runWarnings.push(personalDataWarning(file, personalData));

      // La carpeta no matcheó ningún alias: resolvemos el sector con IA.
      if (!sector) {
        sector = await classifySectorWithGemini({
          apiKey,
          drivePath: file.path,
          fileName: file.name,
          textSnippet: extractedText,
          model: values['model'],
        });
        if (sector) {
          console.log(`  [Sector] Resuelto por IA: ${sector} (carpeta sin alias en taxonomía)`);
        }
      }

      // 2. Hash check. Solo saltea lo que ya está sincronizado: un reintento
      // (error o candidato que nunca llegó al KB) tiene el mismo hash y, si se
      // salteara acá, no generaría candidato y quedaría trabado para siempre
      // (planilla de costos de posgrado, 31/10/2026).
      const textHash = getSha256(extractedText);
      if (prevFile && prevFile.hash === textHash && !values['force'] && !RETRY_STATUSES.has(prevFile.status)
        && Boolean(prevFile.provisional) === provisional) {
        console.log(`  [Skip] ${file.path} tiene el mismo contenido hash.`);
        newFilesState[file.id] = {
          ...prevFile,
          modifiedTime: file.modifiedTime,
          path: file.path,
          slug,
          lastProcessed: new Date().toISOString()
        };
        skippedUnchanged++;
        continue;
      }

      // 3. Deduplication Check
      const pathSegments = file.path.split('/');
      const folderName = pathSegments.length > 1 ? pathSegments[pathSegments.length - 2] : '';
      const existingDocs = await findPotentialDuplicates(file.name, folderName, indexItems, kbRoot);
      
      const dupCheck = await checkIsDuplicate(apiKey, file.name, extractedText, existingDocs, values['model']);
      if (dupCheck.isDuplicate) {
        console.log(`  [Skipped] Duplicado detectado por Gemini (similitud: ${dupCheck.similarityRatio}). Explicación: ${dupCheck.explanation}`);
        newFilesState[file.id] = {
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          modifiedTime: file.modifiedTime,
          path: file.path,
          slug,
          status: 'skipped (duplicate)',
          hash: textHash,
          explanation: dupCheck.explanation,
          lastProcessed: new Date().toISOString()
        };
        skippedDuplicate++;
        
        // Remove any old candidate file if it exists
        const candPath = join(candidatesDir, `${slug}.md`);
        if (existsSync(candPath)) {
          await unlink(candPath);
        }
        continue;
      }

      // 4. Formatting and Candidate Generation
      let mdContent = '';
      const isCsv = file.mimeType === 'application/vnd.google-apps.spreadsheet' || file.mimeType === 'text/csv';

      if (isCsv) {
        const mdTable = csvToMarkdownTable(extractedText);
        mdContent = formatCsvAsMarkdownComplement(file.name, file.id, file.modifiedTime, file.webViewLink, mdTable);
      } else if (file.mimeType === XLSX_MIME) {
        // Las tablas de Excel ya salen en markdown: copiarlas sin modelo.
        mdContent = formatCsvAsMarkdownComplement(file.name, file.id, file.modifiedTime, file.webViewLink, extractedText);
      } else {
        // Las tablas no pasan por el modelo: van como marcadores y vuelven intactas.
        const { text: protectedText, tables } = protectTables(extractedText, { sanitize: sanitizeKbMarkdown });
        const { text: geminiContent, finishReason } = await formatComplementWithGemini(apiKey, file, protectedText, templateContent, values['model']);

        let cleanedGeminiContent = sanitizeKbMarkdown(geminiContent.trim());
        // Remove any trailing lines like "---" or "## Metadatos del Documento" / "## Fuentes consultadas" if Gemini generated them anyway
        const metadataIdx = cleanedGeminiContent.search(/^##\s+Metadatos del Documento/mi);
        if (metadataIdx !== -1) {
          cleanedGeminiContent = cleanedGeminiContent.slice(0, metadataIdx).trim();
        }
        
        // Remove trailing divider if exists at the end of the cleaned text
        if (cleanedGeminiContent.endsWith('---')) {
          cleanedGeminiContent = cleanedGeminiContent.slice(0, -3).trim();
        }

        // Cae al catch: el archivo queda en error y se reintenta en la próxima corrida.
        const label = `el documento "${file.path}"`;
        const restored = restoreTables(cleanedGeminiContent, tables);
        cleanedGeminiContent = restored.text;
        const formatHit = checkRestoredTables(restored, { label })
          || checkFormattedComplement(cleanedGeminiContent, { finishReason, label })
          || checkIdentifiers(extractedText, cleanedGeminiContent, { label });
        if (formatHit) {
          console.log(`  [Formateo] ${formatHit.status}: texto extraído ${extractedText.length} caracteres, salida ${cleanedGeminiContent.length}`);
          // Se guarda lo rechazado para poder inspeccionarlo (artefacto del run, no se commitea).
          await mkdir(join(stateDir, REJECTED_DIR), { recursive: true });
          await writeFile(join(stateDir, REJECTED_DIR, `${slug}.md`),
            `<!-- ${formatHit.status}: ${formatHit.reason.replace(/--+/g, '-')} -->\n\n${cleanedGeminiContent}\n`, 'utf8');
          throw new Error(formatHit.reason);
        }

        mdContent = `${cleanedGeminiContent}

---

## Metadatos del Documento

- **Origen**: Google Drive (\`${file.name}\`)
- **ID de Archivo**: \`${file.id}\`
- **Fecha de Modificación en Drive**: \`${file.modifiedTime}\`
- **Categoría**: Complemento Institucional

## Fuentes consultadas

- [${file.name}](${file.webViewLink})
`;
      }

      if (!mdContent.endsWith('\n')) {
        mdContent += '\n';
      }

      if (provisional) mdContent = applyProvisionalNotice(mdContent);

      // 5. Save candidate file
      if (values['write-candidates']) {
        const candPath = join(candidatesDir, `${slug}.md`);
        await mkdir(dirname(candPath), { recursive: true });
        await writeFile(candPath, mdContent, 'utf8');
        console.log(`  [Candidate] Guardado candidate en: state/complementos/candidates/${slug}.md`);
        
        newFilesState[file.id] = {
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          modifiedTime: file.modifiedTime,
          path: file.path,
          slug,
          sector,
          provisional,
          status: 'candidate',
          hash: textHash,
          webViewLink: file.webViewLink,
          lastProcessed: new Date().toISOString()
        };
      } else {
        console.log(`  [Dry-run] Procesado con éxito (no --write-candidates)`);
        newFilesState[file.id] = {
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          modifiedTime: file.modifiedTime,
          path: file.path,
          slug,
          sector,
          status: 'pending-write',
          hash: textHash,
          webViewLink: file.webViewLink,
          lastProcessed: new Date().toISOString()
        };
      }

      processedCount++;
      runProcessed.push(fileSummary(file));

    } catch (err) {
      console.error(`  [Error] No se pudo procesar ${file.path}:`, err.message);
      errorCount++;
      runErrors.push(diagnoseDriveError(file, err.message));
      newFilesState[file.id] = prevFile || {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        modifiedTime: file.modifiedTime,
        path: file.path,
        slug,
        status: 'error',
        error: err.message,
        lastProcessed: new Date().toISOString()
      };
    }
  }

  // 6. Reconciliation of deletions
  //
  // Todo lo que estaba en el estado y no aparece en el listado de esta corrida
  // se marca como borrado, y la fase --apply después lo saca del KB. Eso es
  // correcto para una baja real y catastrófico para un listado degradado: el
  // 14/08/2026 la carpeta 04-Posgrado pasó de 18 a 5 archivos en una sola
  // corrida, con 0 errores, y el pipeline propuso borrar 12 fichas de trámites.
  //
  // Antes de marcar nada, se mide cuánto del inventario se estaría llevando.
  const previouslyKnown = Object.values(driveState.files).filter((f) => f.status !== 'deleted');
  const vanished = Object.keys(driveState.files).filter((prevId) => {
    return !listedIds.has(prevId) && driveState.files[prevId].status !== 'deleted';
  });
  const additions = driveFiles.filter((f) => !driveState.files[f.id]).length;

  const removalAnomaly = checkRemovalRatio({
    inventory: previouslyKnown.length,
    removals: vanished.length,
    additions,
    label: 'los complementos de Drive',
  });

  if (removalAnomaly) {
    const removalIdentity = createDriveRemovalIdentity(Object.keys(driveState.files), vanished);
    const confirmationValidation = validateDriveRemovalConfirmation(driveState, vanished);
    console.error(`::error::Bajas masivas en Drive: ${removalAnomaly.reason}`);
    console.error(`Conjunto detectado: ${vanished.length} bajas sobre ${previouslyKnown.length}; digest ${removalIdentity.digest}.`);
    console.error('Archivos detectados:');
    for (const prevId of vanished) console.error(`  - ${driveState.files[prevId].path}`);
    driveState.removal_anomaly = {
      ...removalAnomaly,
      version: removalIdentity.version,
      digest: removalIdentity.digest,
      detected_at: new Date().toISOString(),
      inventory_ids: removalIdentity.inventory_ids,
      removal_ids: removalIdentity.removal_ids,
      paths: vanished.map((id) => driveState.files[id].path).sort((a, b) => a.localeCompare(b)),
    };

    if (confirmationValidation.authorized) {
      console.log(`[Confirmación válida] ${removalIdentity.digest} fue confirmado por ${confirmationValidation.confirmation.actor}.`);
      for (const prevId of vanished) {
        const prevFile = driveState.files[prevId];
        newFilesState[prevId] = {
          ...prevFile,
          status: 'deleted',
          lastProcessed: new Date().toISOString(),
        };
      }
    } else {
      console.error(`No se borrará contenido: ${confirmationValidation.reason}`);
      for (const prevId of Object.keys(driveState.files)) {
        if (!listedIds.has(prevId)) newFilesState[prevId] = driveState.files[prevId];
      }
      printRemovalConfirmationContinuation(removalIdentity);
    }
  } else {
    delete driveState.removal_anomaly;
    const keepSlugs = liveSlugs(newFilesState);
    for (const prevId of Object.keys(driveState.files)) {
      if (!listedIds.has(prevId)) {
        const prevFile = driveState.files[prevId];
        if (prevFile.status !== 'deleted') {
          console.log(`[Detectada Eliminación] El archivo ${prevFile.path} ya no existe en Drive. Marcando como eliminado.`);
          newFilesState[prevId] = {
            ...prevFile,
            status: 'deleted',
            lastProcessed: new Date().toISOString()
          };

          const candPath = join(candidatesDir, `${prevFile.slug}.md`);
          if (!keepSlugs.has(prevFile.slug) && existsSync(candPath)) {
            try {
              await unlink(candPath);
            } catch {}
          }
        } else {
          newFilesState[prevId] = prevFile;
        }
      }
    }
  }

  // 7. Write updated state
  driveState.files = newFilesState;
  await writeFile(statePath, JSON.stringify(driveState, null, 2) + '\n', 'utf8');
  console.log(`drive.meta.json actualizado en ${statePath}`);

  // Reporte de la corrida para la cuarentena visible (resumen, PR e issue).
  // No se commitea: describe esta corrida, no el estado del KB.
  await writeRunReport(join(stateDir, RUN_REPORT_FILE), runErrors, undefined, { processed: runProcessed, warnings: runWarnings });

  // A public dry-run must never forward raw names, URLs or exception messages.
  if (process.env.DRIVE_DRY_RUN_COUNTS) {
    await writeFile(process.env.DRIVE_DRY_RUN_COUNTS, JSON.stringify({
      listed: driveFiles.length, processed: processedCount, unchanged: skippedUnchanged,
      duplicates: skippedDuplicate, errors: errorCount, anomalousRemovals: removalAnomaly ? vanished.length : 0,
    }), { mode: 0o600, flag: 'wx' });
  }

  // Summary Report
  console.log('\n--- Resumen de Ingesta ---');
  console.log(`Nuevos / Modificados procesados: ${processedCount}`);
  console.log(`Saltados sin cambios: ${skippedUnchanged}`);
  console.log(`Saltados por duplicación: ${skippedDuplicate}`);
  console.log(`Errores: ${errorCount}`);
  if (driveState.removal_anomaly) {
    const confirmed = Object.values(driveState.files).filter((file) => (
      driveState.removal_anomaly.removal_ids?.includes(file.id) && file.status === 'deleted'
    )).length === driveState.removal_anomaly.removals;
    console.log(confirmed
      ? `BAJAS CONFIRMADAS: ${driveState.removal_anomaly.removals} archivos quedaron listos para apply (${driveState.removal_anomaly.digest}).`
      : `ANOMALÍA DE BAJAS: ${driveState.removal_anomaly.removals} archivos desaparecieron del listado y NO se borraron (${driveState.removal_anomaly.digest}).`);
  }
  console.log(`Sincronización terminada.`);
}

const invokedDirectly = import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
