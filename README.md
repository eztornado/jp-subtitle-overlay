# JP Overlay — aprende japonés con Netflix y YouTube

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg) ![Manifest V3](https://img.shields.io/badge/Chromium-Manifest%20V3-34a853.svg)

**Español** | [English](README.en.md) | [日本語](README.ja.md)

Extensión de Chromium (Manifest V3) que superpone un recuadro con los
subtítulos en **japonés tokenizado con colores por tipo de palabra** y,
debajo en pequeño, la **traducción al español**. Pensada para vídeo:
YouTube y Netflix en cualquier navegador con motor Chromium
(Chrome, Edge, Brave, Vivaldi, Helium…).

```
┌───────────────────────────────────────────────┐
│ 昨日 友達 と 映画 を 見た        ← azul (anterior)
│ 昨日 友達 と 映画 を 見た       ← blanco + colores POS (actual)
│ 今日 は 雨日 だ
│ 明日 も 雨 だろう        ← gris (siguiente)
└───────────────────────────────────────────────┘
```

## Características

| Función | Detalle |
|---|---|
| Colores por POS | sustantivos (azul), verbos (naranja), adjetivos (verde), partículas (lila), adverbios (amarillo), auxiliares (rosa) |
| Tokenizador | **kuromoji** (ipadic) offline, cargado bajo demanda |
| Diccionario ja→es | **JMdict** (EDRDG) compilado con las glosas en español (~79.000 headwords, 6 MB) — offline |
| Tooltip por palabra | lectura, tipo de palabra, forma base y significado en español |
| Furigana opcional | lectura en hiragana sobre los kanji (ruby) |
| Contexto | 1–2 frases anteriores (azul) y la siguiente (gris), mismo tamaño, con traducción |
| Traducción de la frase | **Local (WASM, dentro de la extensión)** · Google (sin key) · **DeepL** (key gratuita) · LibreTranslate, con caché — **idioma configurable: español o inglés**, **modelo local: opus-mt (compacto) o NLLB-600M (calidad)** |
| **Sin subtítulos** | 🎙 **transcripción local**: captura el audio de la pestaña + whisper-small (WASM) → traduce al español |
| Sincronía | calibración automática en Netflix + ajuste manual (±5 s); retención inteligente de frases |
| YouTube | pista `timedtext` (json3) + URLs firmadas espiadas por `webRequest`; fallback a los CC del reproductor. **Emisiones en directo**: el json3 crece → re-descarga cada 4 s con cues nuevas |
| Retención | «Retener frase (s)» configurable (5 s): el recuadro mantiene la frase en los huecos para leerla; si el diálogo sigue, no espera |
| Netflix | pista **TTML completa** capturada desde `*.nflxvideo.net`; fallback al DOM de `player-timedtext` |
| **Crunchyroll · Abema TV** | soportados por defecto (proveedor genérico) |
| **Cualquier sitio** | dominios editables en el popup (registro dinámico + selector CSS opcional por sitio) |
| Subs nativos | se ocultan solos cuando hay pista propia (configurable) |

## Instalación

```bash
git clone https://github.com/eztornado/jp-subtitle-overlay.git
cd jp-subtitle-overlay
./setup.sh   # descarga kuromoji + JMdict + motor local (~285 MB en vendor/)
```

Luego: `chrome://extensions` → activa **Modo de desarrollador** →
**Cargar descomprimida** → selecciona la carpeta.

### ¿Qué se descarga y qué pasa si falta algo?

El repo **no incluye** los diccionarios ni los modelos (~285 MB, y el
JMdict exige atribución al redistribuirlo): los instala `setup.sh` desde
fuentes públicas. Nada hay que conseguir a mano. Cada pieza es opcional
y la extensión se degrada con elegancia:

| Pieza | Para qué | Si falta… |
|---|---|---|
| kuromoji + ipadic (18 MB) | colores por POS | fallback builtin: solo partículas comunes |
| ja-es.json de JMdict (6 MB) | significados ES en el tooltip | tooltips sin significado (lectura, POS y forma base) |
| transformers.js + ONNX (30 MB) | runtime del motor local | no hay motor local: usa Google/DeepL |
| opus-mt ja→en/en→es (230 MB) | traducción offline con WebGPU | traducción vía proveedor de red |

Puedes actualizar el diccionario cuando quieras: descarga el `JMdict.gz`
más reciente de [EDRDG](http://www.edrdg.org/) y recompila con
`python3 tools/build-dict.py JMdict.gz vendor/dict/ja-es.json`.

## Uso

1. Abre un vídeo de YouTube **con subtítulos japoneses** o algo en Netflix
   **con audio/subs japoneses** (en Netflix, deja los subs activados: la
   extensión los oculta y los usa como reloj de calibración).
2. Aparecerá el recuadro sobre el vídeo, también en pantalla completa.
3. Pasa el cursor por una palabra → tooltip con lectura, POS y significado.
4. Configura todo desde el popup: tamaño, colores, furigana, contexto,
   proveedor de traducción, sincronía con el audio…

> 💡 **Sugerencia**: en «Sincronía con audio», un valor de **+2800 ms**
> suele compensar bien el desfase del pipeline como punto de partida
> (Netflix se autocalibra solo; el ajuste manual aplica en ambos sitios).

### Proveedores de traducción

- **Local (recomendado)** — el motor corre DENTRO de la extensión en un
  offscreen document: transformers.js + ONNX con opus-mt cuantizados
  (ja→en y en→es; con destino inglés solo se ejecuta el primer modelo,
  todavía más rápido). Usa **WebGPU** y cae a CPU/WASM si no hay. Sin
  red, sin cuentas. La primera traducción tarda unos segundos (carga
  de modelos).
- **Google (gtx)** — sin API key. Endpoint no oficial.
- **DeepL** — 500.000 caracteres/mes gratis ([regístrate aquí](https://www.deepl.com/pro-api)).
- **LibreTranslate** — para tu propio servidor (ojo: ja→es va con pivote
  y en CPU es lento).

## Arquitectura

```
jp-subtitle-overlay/
├── manifest.json               # MV3: content scripts + SW + offscreen
├── setup.sh                    # instala todas las dependencias offline
├── tools/build-dict.py         # JMdict.gz → ja-es.json (solo glosas 'spa')
├── vendor/                     # (no está en el repo: lo genera setup.sh)
│   ├── kuromoji/               # tokenizador + ipadic (18 MB)
│   ├── dict/ja-es.json         # diccionario ja→es (6 MB)
│   ├── transformers/           # transformers.js + ONNX WASM/JSEP (30 MB)
│   └── hf/Xenova/opus-mt-*     # modelos ja→en, en→es q8 (230 MB)
└── src/
    ├── background/service-worker.js   # traducción, espía webRequest, caché
    ├── offscreen/              # motor de traducción LOCAL (WebGPU/WASM)
    ├── content/
    │   ├── youtube-page.js     # MAIN world: captionTracks del player
    │   ├── youtube.js          # timedtext json3 + sync + fallback DOM
    │   ├── netflix.js          # TTML + calibración + fallback DOM
    │   ├── tokenizer.js        # kuromoji + fallback builtin (partículas)
    │   ├── dict.js             # lookup ja→es perezoso
    │   ├── translator.js       # cola con prioridad + precarga batch
    │   ├── main.js             # orquestador + overlay + tooltips
    │   └── overlay.css
    └── popup/                  # panel de configuración
```

### Cómo sigue el ritmo del vídeo

- **Precarga**: al cargar la pista se traducen por adelantado las frases
  siguientes en batches; cuando una frase llega a pantalla, su traducción
  ya está en caché.
- **Prioridad**: la frase visible aborta/salta por delante de la
  precarga en todos los proveedores.
- **Retención inteligente**: si la traducción tarda, la frase se retiene
  hasta ~4 s antes de ocultarse; si llega tarde, se lee en el historial.

## Transcripción local (vídeos sin subtítulos)

Para anime en directo, vídeos sin CC o cualquier contenido **sin
subtítulos** (lo que Migaku hace con su nube, aquí 100 % local):

1. Popup → **🎙 Transcribir el audio** (permiso «capturar audio de la
   pestaña»)
2. El offscreen consume el audio (AudioContext 16 kHz, ventanas de 12 s)
   y lo transcribe con **whisper-small** (242 MB, WASM, una sola vez)
3. Filtro de alucinaciones conocidas (「ご視聴ありがとうございました」 etc.)
4. La frase se traduce con el motor residente → **japonés + español en
   el overlay**, con ~15–30 s de retraso (latencia propia del ASR en vivo)

> Los directos de **Abema en anime no llevan subtítulos** (verificado:
> su HLS solo tiene vídeo) — ahí la transcripción es la única vía.

## Limitaciones conocidas

- **Netflix**: la pista TTML solo se captura cuando los subtítulos están
  activados en el reproductor. Para contenido con DRM reforzado que
  renderiza los subs como imagen, usa la **🎙 transcripción local**.
- **YouTube**: si la pista no baja por `timedtext`, activa los CC y la
  extensión espiará la URL firmada al vuelo.
- **GPU**: los contextos de extensión de Chromium (offscreen, páginas de
  extensión) **no exponen WebGPU** (verificado en Chrome y Helium) — el
  motor corre en WASM. La casilla «NLLB en GPU» queda preparada por si
  Chromium lo habilita en el futuro.
- El endpoint de Google es no oficial y puede fallar esporádicamente.

## Roadmap

- [x] Transcripción local (whisper WASM) para vídeos sin subtítulos
- [ ] Tarjetas Anki al hacer clic en una palabra
- [ ] Resaltar palabras conocidas/desconocidas (SRS ligero)
- [ ] Más sitios: Disney+, Prime Video…

## Licencias y créditos

- Código de la extensión: **MIT**
- **kuromoji.js** — Apache 2.0
- **JMdict/EDICT** — © EDRDG, CC BY-SA 4.0 (usa el atributo adecuado si
  redistribuyes `ja-es.json`)
- Modelos **opus-mt** — CC BY 4.0 (Helsinki-NLP/OPUS), servidos vía ONNX
  (transformers.js)
