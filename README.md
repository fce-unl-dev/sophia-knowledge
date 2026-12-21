# Luca — Base de Conocimiento (FCE-UNL)

Este repositorio contiene la **base de conocimiento oficial** de **Luca**, el asistente virtual de la Facultad de Ciencias Económicas de la Universidad Nacional del Litoral (FCE-UNL).

El nombre técnico del repositorio sigue siendo `sophia-knowledge`; el cambio de marca no modifica sus URLs ni contratos de integración.

Aquí reside la **única fuente de verdad** que Luca consulta en tiempo real para responder a los usuarios por chat web y WhatsApp. Cada archivo aquí guardado ha sido redactado, verificado y aprobado por personas de la institución.

---

## 📖 Sección 1: Para Editores y Personal de la Facultad (No Técnicos)

Si sos coordinador, administrativo o responsable de un área en la FCE y necesitás actualizar la información que Luca utiliza para responder (por ejemplo, corregir la fecha de un trámite, agregar un nuevo curso o cambiar un número de contacto), esta sección es para vos.

### ¿Cómo funciona la base de conocimiento?
A diferencia de otros sistemas que leen directamente la web (lo que a veces genera que Luca responda con información vieja o confusa de años anteriores), Luca lee **exclusivamente** los archivos de este repositorio. Si la información no está escrita aquí de forma clara, Luca dirá honestamente que no la sabe y derivará la consulta a un operador humano.

### ¿Cómo se mantiene actualizada la información? (4 vías)

La base de conocimiento de Luca se actualiza combinando **sincronización automática** y **control humano**, según el origen de cada dato:

1. **Sincronización automática con el CRM de Posgrado (cada 15 minutos):**
   - El sistema consulta automáticamente los endpoints oficiales del CRM (`propuestas` y `cursos`).
   - Propone actualizar por PR en los archivos de `posgrados/`, `diplomaturas/`, `compartidos/` y `cursos-posgrado/` el estado de inscripción (*Abierta* / *Cerrada*), la fecha límite y la respuesta frecuente oficial (FAQ) cargada en el CRM.
   - Mientras haya un PR del CRM abierto, las siguientes aplicaciones quedan en pausa. Aprobar la ejecución de `Validate KB` si está pendiente, comprobar los resultados y fusionar o cerrar el PR. La vista previa sigue disponible.
   - Si en el CRM se da de alta una carrera o curso nuevo que todavía no tiene archivo o ruta asignada en Luca, el sistema frena preventivamente y avisa al equipo técnico para vincularlo.

2. **Agenda Institucional diaria (todos los días a las 07:17):**
   - El sistema lee la agenda oficial de la FCE y actualiza `agenda/institucional.json` de forma automática cuando los cambios son normales (altas, actualizaciones o eventos que ya pasaron). Si detecta algo extraño (por ejemplo, que la agenda quedó vacía de golpe), frena y pide revisión humana.

3. **Carpeta institucional de Google Drive (1 vez por día, con revisión humana):**
   - Las áreas de la facultad suben o actualizan documentos y planillas (por ejemplo, la planilla `Info costos carrera para la IA` con los aranceles de posgrado, reglamentos o resoluciones de planes de estudio) en la carpeta compartida de Google Drive.
   - Todos los días el sistema lee Drive, transcribe las novedades a la carpeta `complementos/` y abre una **Propuesta de Cambio (Pull Request)** con la etiqueta `needs-review`.
   - **Importante:** Por seguridad institucional, los cambios de Drive **nunca se publican solos**. Requieren que un responsable apruebe la propuesta (desde el panel `/admin/` de Luca en la pestaña *Inicio y Pendientes*, o desde GitHub). Para saber cómo subir o actualizar archivos en Drive sin errores, consultá la 👉 **[Guía de Carga en Google Drive](docs/GUIA_CARGA_DRIVE.md)**.

4. **Edición directa de páginas y fichas (con revisión según impacto):**
   - Los scrapers del sitio web oficial (`fce.unl.edu.ar`) detectan cambios en páginas de carreras, cursos o estudiantes y proponen la actualización automáticamente.
   - Si sos responsable de un área y querés editar un texto directamente en GitHub, o ver qué preguntas no pudo responder Luca en el portal **`/operador/`** (*Qué le falta saber*), seguí la 👉 **[Guía de Operación y Redacción para Editores](docs/GUIA_EDITORES.md)**.
   - Una vez aprobado cualquier cambio en la rama principal (`main`), Luca actualiza su memoria automáticamente en menos de **1 hora** (o en el acto si se fuerza el refresco desde `/admin/`).

---

## 🛠️ Sección 2: Para Desarrolladores y Colaboradores Técnicos (Technical Reference)

Esta sección describe la arquitectura de la base de conocimiento, su integración con el agente y los mecanismos de validación automatizados.

### Consumo en Runtime
El agente de producción (`agente-sophia-v2`) consume este repositorio de manera dinámica mediante **enrutamiento por sectores** (`KB_ROUTING_ENABLED=true`) y **selección determinística por documento** (`KB_DOC_PRUNING_ENABLED=true`):
1. Al iniciar o expirar el TTL de la caché (1 hora por defecto), el agente descarga [indice.json](indice.json) y [routing_metadata.json](routing_metadata.json) y calcula un `contentHash`. Si el `contentHash` cambió respecto de la carga anterior, limpia automáticamente la caché de respuestas (`response_cache`).
2. `indice.json` actúa como el manifiesto canónico de la base de conocimiento, listando los archivos Markdown (`.md`) habilitados, su categoría y descripción.
3. `routing_metadata.json` agrupa los documentos por sectores temáticos (`grado`, `posgrados_graduados`, `academica`, `tramites_bedelia`, `institucional`, etc.) y marca los documentos `core` (autoridades, contactos) que viajan siempre.
4. Para cada consulta, el agente selecciona 1–3 sectores pertinentes y, en sectores grandes que superan el presupuesto objetivo (`KB_TARGET_CHARS`, ~30K tokens), prioriza los documentos más relevantes por título, ruta y contenido preservando siempre los documentos `core`, las planillas oficiales requeridas (`examenes.md`, `inscripciones-cursado.md`, `indice-por-docente.md`) y los archivos resumen (`*-overview.md`, `<sector>/<sector>.md`).

### Estructura de Directorios

```
├── README.md               # Bienvenida, guía para áreas de la FCE y referencia técnica.
├── indice.json             # Manifiesto dinámico de todos los archivos consumidos por Luca.
├── routing_metadata.json   # Metadatos de sectores temáticos y derivación por área.
├── template.md             # Plantilla canónica para documentos académicos.
├── freshness.md            # Registro automático de frescura por archivo.
├── docs/                   # Documentación para personal de la FCE y contratos técnicos.
│   ├── GUIA_EDITORES.md    # Guía paso a paso para editores no técnicos (con glosario).
│   ├── GUIA_CARGA_DRIVE.md # Reglas para subir/actualizar planillas y documentos en Drive.
│   └── automation/         # Contratos y diseño de los pipelines de sincronización.
├── academica/              # Carreras de grado, planes de estudio 2027, correlatividades y cátedras.
├── agenda/                 # Agenda institucional de eventos y actividades de la FCE.
├── ciencia/                # Investigación, proyectos CAI+D, institutos y publicaciones.
├── compartidos/            # Posgrados interinstitucionales / compartidos con otras unidades.
├── complementos/           # Transcripciones automáticas de documentos y planillas de Google Drive.
├── cursos/                 # Cursos de formación profesional y capacitación (1 .md por curso).
├── cursos-posgrado/        # Cursos de posgrado y seminarios (sincronizados con CRM).
├── diplomaturas/           # Diplomaturas universitarias de la FCE.
├── docentes/               # Plantel docente, horarios de consulta y asignaciones por comisión.
├── estudiantes/            # Trámites de bedelía, calendario académico, becas y bienestar.
├── extension/              # Programas, proyectos y actividades de extensión universitaria.
├── institucional/          # Autoridades, historia, sedes, biblioteca y contactos generales.
├── internacionales/        # Movilidad estudiantil, convenios e intercambios.
├── operativos/             # Aulas virtuales (e-fich), SIU Guaraní y guías operativas.
├── posgrado-general/       # Normativa, admisión e información transversal de posgrado.
├── posgrados/              # Carreras de posgrado (maestrías, especializaciones y doctorados).
└── tools/                  # Scripts, scrapers, sincronizador CRM y validadores de CI.
    └── scraper/            # Pipelines de ingesta, tests unitarios y contratos JSON/MD.
```

### Reglas Críticas del Repositorio

- **Un archivo por curso**: Tanto en `cursos/` (formación) como en `cursos-posgrado/`, debe mantenerse estrictamente **un archivo Markdown por curso**. No se deben crear resúmenes agrupados con aranceles o fechas duplicadas.
- **Bloques sincronizados por CRM (`<!-- posgrado-crm:begin -->`)**: En las fichas de `posgrados/`, `diplomaturas/`, `compartidos/` y `cursos-posgrado/`, el estado de inscripción y la FAQ oficial se inyectan automáticamente desde el CRM entre marcadores `posgrado-crm`. No editar manualmente el interior de esos bloques ni agregar secciones estáticas de aranceles en los cursos de posgrado.
- **Declaración de Fuentes**: Todo documento curado debe declarar sus fuentes oficiales (URLs de `fce.unl.edu.ar` o documento de Drive) y la fecha de última revisión.
- **Formato de nombres**: Todos los archivos `.md` de contenido deben ir en minúsculas y separados por guiones medios (`kebab-case`, sin tildes ni espacios).

### Automatización y Pipelines (GitHub Actions)

| Workflow | Frecuencia / Disparo | Comportamiento y Regla de Publicación |
|---|---|---|
| `sync-posgrado-crm-kb.yml` | Cada 15 minutos + manual | Sincroniza estados de inscripción y FAQs desde el CRM (`/posgradosCRM/index.php?act=DatosParaCrawler.*`). Propone por PR solo cambios de contenido o inventario (incluido el snapshot sin cambios de fichas) si pasa las validaciones de contrato (`posgrado_crm_routes.json`); falla cerrado ante propuestas desconocidas o errores de red/WAF. |
| `preview-agenda-kb.yml` | Diario (07:17 ART) + manual | Actualiza `agenda/institucional.json` desde la agenda oficial de la FCE. Propone un PR `auto-update` que solo se fusiona tras `Validate KB`; abre PR `needs-review` ante anomalías, vaciamientos o fallas de validación. |
| `ingest-drive.yml` | Diario (06:00 ART) + manual | Ingiere documentos y planillas de la carpeta institucional de Google Drive hacia `complementos/`. **Siempre abre un PR con etiqueta `needs-review`** (nunca auto-mergea). |
| `propose-posgrado-courses-kb.yml` | Semanal / manual | Detecta cursos nuevos de posgrado en la web oficial, genera su ficha `.md`, los registra en `posgrado_crm_routes.json` y propone el alta por PR (o auto-mergea si no tiene señales de revisión). |
| `propose-sections-kb.yml` | 2 veces/semana + manual | Detecta cambios en secciones institucionales de `fce.unl.edu.ar`. Si `auto_merge` y pasa `Validate KB` (incluido `freshness.md`), fusiona el PR; ante anomalías o señales de revisión abre PR `needs-review`. |
| `propose-courses-kb.yml`, `propose-students-kb.yml` | Programado / manual | Detectan cambios en páginas oficiales de cursos de formación y estudiantes. Publican cambios mecánicos limpios o abren PR `needs-review` si detectan anomalías o pérdidas de datos. |
| `validate-kb.yml` | En cada push y PR | Valida integridad de `indice.json`, `routing_metadata.json`, enlaces, formato y suite de tests (`npm test`). |

### Alta de fichas desde el panel

`create-kb-document.yml` recibe en `main` un único parámetro `request` (texto JSON).
Ejemplo manual: `{"title":"Programa de ejemplo","section":"diplomaturas","category":"Diplomatura universitaria","creationMode":"manual"}`.
Se admiten `programCode` y `canonicalUrl` (HTTPS institucional UNL). En modo `auto` se requieren además
`scrapingUrl` (HTTPS de fce.unl.edu.ar o www.fce.unl.edu.ar, URL final sin redirecciones)
y `scrapingStrategy` (`fce-microsite`, `fce-wordpress` o `wordpress-homepage`).
El alta automática ejecuta el pipeline antes de crear el PR; si falla, no publica la ficha.
Ambos modos abren un PR borrador en `kb-create/<slug>`. Completar la ficha manual, verificar fuentes
y regenerar el reporte con `node tools/scraper/check_freshness_report.mjs --kb-root=. --write`
tras editar. Aprobar la ejecución de Validate KB si está pendiente y exigir controles en verde.
Antes de reintentar, revisar si ya existe la rama: el flujo nunca fuerza su reemplazo.

El CRM valida las fechas contra la última versión publicada antes de comparar el contenido
por ID. Si solo avanza la fecha de un registro idéntico, se conserva la fecha publicada
en la ficha y el snapshot, incluso cuando otros registros sí cambian. Las fechas omitidas
no pasan a ser nuevas referencias de orden. Un retroceso respecto del snapshot o un
cambio de contenido sin nueva fecha sigue sujeto a las validaciones del contrato.

En Sync KB, una fuente con bloque protegido del CRM (`protected_crm_overlay`) se
omite sin modificar datos. Los fallos técnicos o informes inválidos fallan solo
la fuente afectada; el resto de la matriz continúa. En el catálogo de posgrado,
solo el aviso explícito `NO HAY INSCRIPCIONES ABIERTAS` permite un listado vacío
sin error ni bajas.

Agenda conserva la actualización diaria: el panel descarta datos con 48 horas de
antigüedad. Si solo cambia `refreshedAt` y han pasado menos de 18 horas, no se
abre otro PR. También entonces se comprueban las propuestas obsoletas del bot,
incluidas las ramas con sufijo de ejecución, sin descartar aportes humanos.

### GitHub App para propuestas y sincronizaciones

Sin `KB_PR_APP_CLIENT_ID`, solo el alta y el CRM conservan compatibilidad con `GITHUB_TOKEN` y pueden requerir autorización
manual para ejecutar Validate KB. Para que el evento de apertura provenga de una GitHub App:

1. Crear una GitHub App privada en la cuenta propietaria. Instalarla **solo** en
   `fce-unl-dev/sophia-knowledge` con Contents: Read y Pull requests: Read and write.
2. Crear primero el entorno `kb-pr-bot`, restringir despliegues a la rama `main` (sin etiquetas)
   y guardar la clave PEM únicamente como secreto de entorno `KB_PR_APP_PRIVATE_KEY`.
   No usar un secreto de repositorio. Si el entorno exige revisores, su aprobación seguirá siendo necesaria.
3. Definir la variable de repositorio `KB_PR_APP_CLIENT_ID` con el Client ID, no el App ID.
   En la siguiente propuesta, verificar el autor del PR y que Validate KB ejecute sus controles.
   El push de la rama usa `GITHUB_TOKEN`. El trabajo de la App solo verifica el SHA y abre el PR.
   Se requieren las etiquetas `needs-review` y `auto-update`.

Drive, Sync (un flujo reutilizable por fuente), cursos, posgrado, estudiantes, secciones,
Agenda y Mark as Reviewed requieren la App. No se reescribe una rama con PR pendiente:
resolver la propuesta y repetir la sincronización. Si se conserva una rama anterior, se usa el sufijo
`--run-<id>-<intento>` sin sobrescribirla. No borrar aportes humanos.

`kb-publish.yml` verifica que `Validate KB` pase en el primer intento para el PR y
SHA propuestos. Solo puede fusionar cambios de bajo riesgo con la etiqueta exclusiva
`auto-update`, nunca Drive. Las fichas pendientes requieren intervención humana;
tras fusionarlas, Mark as Reviewed identifica en el push a `main` el PR `kb-sync/` del mismo repositorio y verifica el SHA exacto de la fusión. Así mantiene la restricción del entorno a `main` y propone las fechas y el reporte por un PR separado
en `kb-reviewed/<número>`, sin recursión.

**Comprobación antes de exigir CI:** ejecutar Preview Institutional Agenda desde
`main` con `dry_run=false` y `review_only=true`. Comprobar que el PR de la App
tiene etiqueta `needs-review` y que el evento `pull_request` dispara `validate`
sin aprobación. Si no hay cambios o existe un PR abierto, la ejecución no prueba el CI.
Cerrar la prueba sin fusionar y eliminar solo la rama verificada, si corresponde.

Si falla la apertura, comprobar en el resumen la rama y el SHA, buscar un PR existente y
revisar si la rama cambió. Si el SHA coincide y no hay PR, corregir la configuración y
**reejecutar solo los trabajos fallidos** de la App, no el alta completa. Si no se puede
recuperar el trabajo, abrir manualmente el PR desde la rama verificada hacia `main`
(borrador para `kb-create/`). No sobrescribir la rama. La clave no está disponible durante
el push: una configuración inválida puede dejar una rama sin PR, nunca un cambio publicado.
