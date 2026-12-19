# JP Overlay — aprende japonés con YouTube y Netflix

Extensión de Chromium (Manifest V3) que superpone un recuadro con los
subtítulos en **japonés tokenizado con colores** por tipo de palabra y,
debajo en pequeño, la **traducción al español**. Pensada para vídeo:
YouTube y Netflix en cualquier navegador con motor Chromium
(Chrome, Edge, Brave, Vivaldi, Helium…).

```
┌──────────────────────────────────────────────┐
│  日本語  を  勉強  する                      │
│ (azul)  (lila) (azul) (naranja)              │
│  Estudiar japonés                            │
└──────────────────────────────────────────────┘
```

## Qué hace

| Función | Detalle |
|---|---|
| Colores por POS | sustantivos (azul), verbos (naranja), adjetivos (verde), partículas (lila), adverbios (amarillo), auxiliares (rosa) |
| Tokenizador | **kuromoji** (ipadic) offline, inyectado bajo demanda |
| Diccionario ja→es | **JMdict** (EDRDG) compilado con las glosas en español (~79.000 headwords, 6 MB) — offline |
| Tooltip por palabra | lectura, tipo de palabra, forma base y significado en español |
| Furigana opcional | lectura en hiragana sobre los kanji (ruby) |
| Traducción de la frase | **Local (WebGPU, dentro de la extensión)** · Google (sin key) · **DeepL** (key gratuita) · LibreTranslate, con caché |
| YouTube | ① pista del player response (`captionTracks`, `fmt=json3`) ② **URLs espiadas por `webRequest`** cuando el reproductor pide `timedtext` (evita los tokens POT) ③ fallback a leer los CC del DOM |
| Netflix | ① **TTML completo capturado por el service worker** (`*.nflxvideo.net`) con sincronización por `video.currentTime` ② fallback `MutationObserver` sobre `.player-timedtext-text-container` |
| Subs nativos | se ocultan solos cuando hay pista propia (configurable), como Migaku/Language Reactor |

## Instalación

```bash
cd jp-subtitle-overlay
./setup.sh        # kuromoji + diccionario ja→es (~25 MB)
```

Luego: `chrome://extensions` → activa **Modo de desarrollador** →
**Cargar descomprimida** → selecciona la carpeta.

En Helium: `helium://extensions` (misma mecánica).

## Uso

1. Abre un vídeo de YouTube **con subtítulos japoneses** (cualquier
   pista; se prefiere `ja`) o algo en Netflix **con audio/subs japoneses**.
2. Aparecerá el recuadro sobre el vídeo, dentro del reproductor
   (visible también en pantalla completa).
3. Pasa el cursor por una palabra → tooltip con lectura, POS,
   forma del diccionario y significado en español.
4. Configura todo desde el popup de la extensión (tamaño, colores,
   furigana, posición, proveedor de traducción…).

### Proveedores de traducción

- **Local (recomendado)** — el motor corre DENTRO de la extensión en un
  offscreen document: transformers.js + ONNX con los modelos opus-mt
  cuantizados (ja→en→es, ~230 MB). Usa **WebGPU** (tu GPU) y cae a
  CPU/WASM si no hay. Sin red, sin cuentas, sin servidores. La primera
  traducción tarda unos segundos (carga de modelos); después ~0,1–0,4 s
  por frase.
- **Google (gtx)** — sin API key. Endpoint no oficial: funciona muy bien
  pero puede cambiar sin aviso.
- **DeepL** — 500.000 caracteres/mes gratis. Regístrate en
  <https://www.deepl.com/pro-api> y pega la key en el popup
  (las keys `…:fx` van contra `api-free.deepl.com` automáticamente).
- **LibreTranslate** — solo tiene sentido si mantienes tu propio servidor;
  recuerda que ja→es va con pivote (2 inferencias) y en CPU es lento.

### Sobre los diccionarios de Migaku

Migaku empaqueta su propio tokenizador (kuromoji recompilado en
Kotlin/JS, formato `.bin` interno) y léxicos morfológicos por idioma
(`es.json`, `en.json`…), pero **no almacena diccionarios ja→es en el
disco local** (su IndexedDB solo tiene ~94 KB). Esta extensión usa las
mismas fuentes abiertas de las que derivan esas herramientas:
**kuromoji/ipadic** para POS y **JMdict** para las glosas en español.

## Ingeniería: qué hace Migaku y qué replica esta extensión

Migaku resuelve sus límites así (visto en su código empaquetado):

- **YouTube**: `webRequest` para ver las URLs de `timedtext` firmadas
  que el reproductor pide, y un manifiesto DASH sintético para
  descargas.
- **Netflix**: *no lee sus subtítulos*. Captura el **audio** con
  `tabCapture`, lo descarga rápido en ventanas de 1×1 px a **16×**
  (4 en paralelo, trozos de 45 s), lo une con ffmpeg y lo transcribe
  en su nube (`ai-worker.migaku.com`).

Lo que esta extensión replica, **100% local y sin nube**:

- ✅ El espía `webRequest` para YouTube (URLs con firma válida, sin
  problema de tokens POT).
- ✅ La captura del **TTML completo** de Netflix desde `nflxvideo.net`
  (pista con timing exacto, no depende del render del reproductor) y
  el ocultado de los subs nativos.
- ❌ La transcripción por audio requiere servidores de ASR; en el
  roadmap está evaluar whisper local (WASM) como alternativa offline.

## Estructura

```
jp-subtitle-overlay/
├── manifest.json               # MV3, content scripts + SW + offscreen
├── setup.sh                    # kuromoji + JMdict + transformers.js + modelos
├── tools/build-dict.py         # JMdict.gz → ja-es.json (solo glosas 'spa')
├── vendor/
│   ├── kuromoji/               # tokenizador + ipadic (18 MB)
│   ├── dict/ja-es.json         # diccionario ja→es (6 MB)
│   ├── transformers/           # transformers.js + ONNX WASM/JSEP (30 MB)
│   └── hf/Xenova/opus-mt-*     # modelos ja→en, en→es q8 (230 MB)
└── src/
    ├── background/service-worker.js   # traducción + espía webRequest + caché
    ├── offscreen/              # motor de traducción LOCAL (WebGPU/WASM)
    ├── content/
    │   ├── youtube-page.js     # MAIN world: captionTracks del player
    │   ├── youtube.js          # timedtext json3 + sync + fallback DOM
    │   ├── netflix.js          # MutationObserver sobre timedtext
    │   ├── tokenizer.js        # kuromoji + fallback builtin (partículas)
    │   ├── dict.js             # lookup ja→es perezoso
    │   ├── translator.js       # puente de traducción con el SW
    │   ├── main.js             # orquestador + overlay + tooltips
    │   └── overlay.css
    └── popup/                  # panel de configuración
```

## Limitaciones conocidas

- **Netflix**: la pista TTML solo se descarga cuando activas los
  subtítulos en el reproductor (déjalos activados; la extensión los
  oculta y muestra los suyos). Contenido con DRM reforzado que no
  sirva texto TTML caerá al modo DOM o no tendrá captura.
- **YouTube**: si no hay pista japonesa y `timedtext` falla, activa
  los CC del reproductor: la extensión espiará la URL al vuelo.
- El endpoint no oficial de Google puede fallar esporádicamente; usa
  DeepL si quieres fiabilidad.
- Traducción palabra a palabra en el tooltip: usa el lemma del token
  (forma básica) contra JMdict; palabras conjugadas o nombres propios
  raros pueden no aparecer.

## Roadmap

- [ ] Glosas alternativas al hacer clic en el token (tarjeta completa)
- [ ] Resaltar palabras conocidas/desconocidas (SRS ligero)
- [ ] Exportar palabras a Anki (como Migaku/Yomitan)
- [ ] Soporte para más sitios (Disney+, Prime Video…)

## Licencias

- **kuromoji.js** — Apache 2.0
- **JMdict/EDICT** — CC BY-SA 4.0 (© EDRDG); usa el atributo adecuado si
  redistribuyes `ja-es.json`
- Código propio de esta extensión: MIT
