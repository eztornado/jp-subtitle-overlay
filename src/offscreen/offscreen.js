/* ============================================================
   JP Overlay — motor de traducción LOCAL (offscreen document)
   Corre transformers.js + ONNX dentro de la propia extensión.

   IMPORTANTE (API surface de offscreen documents):
     · chrome.storage NO existe aquí → el estado se publica vía
       chrome.runtime.sendMessage y el service worker lo persiste.
     · El modelo local ('opus'|'nllb') lo pasa el SW en cada
       mensaje/port; si cambia, el motor se recarga en caliente.

   Dos motores:
     · opus  — pivote ja→en + en→es (opus-mt q8, ~230 MB, rápido)
     · nllb  — NLLB-200-distilled-600M q8 (~600 MB): ja→es y ja→en
               DIRECTOS, mejor calidad

   Calidad de generación: beam search (WebGPU), repetition_penalty
   y no_repeat_ngram_size — sin repeticiones ni atascos.

   Contexto: la petición urgente puede llevar frases previas (ctx);
   con NLLB se traduce el bloque y se extrae la última oración.
   ============================================================ */

let engineState = "starting";
let engineError = null;
let engineKind = "opus"; // 'opus' | 'nllb'
let deviceType = "wasm";

let pipeline = null;
let env = null;
let mainPipe = null; // nllb: traductor directo
let ja2en = null; // opus: pivote 1
let en2es = null; // opus: pivote 2

const jobs = [];
let running = false;

const NLLB_MODEL = "Xenova/nllb-200-distilled-600M";
const NLLB_SRC = "jpn_Jpan";
const NLLB_TGT = { es: "spa_Latn", en: "eng_Latn" };

// publica el estado: memoria síncrona (la usan los jobs) + mensaje
// al service worker, que es quien persiste en chrome.storage
function setStatus(patch) {
  if (patch.state) engineState = patch.state;
  if ("error" in patch) engineError = patch.error ?? null;
  try {
    chrome.runtime
      .sendMessage({ type: "jpo:local-status", patch: { ...patch, engine: engineKind } })
      .catch(() => {});
  } catch (e) {}
}

// opciones de generación anti-repetición / anti-atasco.
// Coste acotado: con contexto menos beams y menos tokens (Kody: el
// decoder multiplica ×4–8 con beams altos + bloques largos)
function genOpts(kind, ctxLen) {
  const base = {
    repetition_penalty: 1.15,
    no_repeat_ngram_size: 4,
  };
  if (kind === "nllb") {
    if (ctxLen) {
      base.num_beams = deviceType === "webgpu" ? 2 : 1;
      base.max_new_tokens = 128;
    } else {
      base.num_beams = deviceType === "webgpu" ? 4 : 1;
      base.max_new_tokens = 96;
    }
  } else {
    base.max_new_tokens = 96;
  }
  return base;
}

function pick(o) {
  if (!o) return "";
  if (typeof o === "string") return o;
  return o.translation_text ?? o.text ?? "";
}

// extrae la traducción de la última oración de un bloque con contexto.
// Si la puntuación no permite separar con fiabilidad (NLLB a veces
// concatena), devolvemos el bloque COMPLETO: preferimos texto de más
// a perder la frase objetivo.
function extractWithCtx(fullTranslation, ctxLen) {
  const parts = String(fullTranslation)
    .trim()
    .split(/(?<=[.!?。！？…])\s*/)
    .filter(Boolean);
  if (parts.length >= ctxLen + 1) return parts[parts.length - 1];
  return String(fullTranslation).trim();
}

async function detectDevice() {
  if (!navigator.gpu) return "wasm";
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return adapter ? "webgpu" : "wasm";
  } catch (e) {
    return "wasm";
  }
}

function engineReadyFor(P, target) {
  if (P.kind === "nllb") return !!P.main;
  return !!P.ja2en && ((target || "es") === "en" || !!P.en2es);
}

// ja→en→es con pivote (opus) o directo (nllb). Usa la INSTANTÁNEA de
// pipelines del job (P): si el motor se recarga a mitad, el job en
// vuelo termina con sus modelos ya cargados, sin pisarse con nulls.
async function translateTexts(P, texts, target, ctx) {
  if (P.kind === "nllb") {
    const useCtx = texts.length === 1 && ctx && ctx.length > 0;
    const input = useCtx ? [...ctx, texts[0]].join(" ") : texts;
    const out = await P.main(input, {
      src_lang: NLLB_SRC,
      tgt_lang: NLLB_TGT[target || "es"] || NLLB_TGT.es,
      ...genOpts("nllb", useCtx ? ctx.length : 0),
    });
    let res = out.map(pick);
    if (useCtx) res = res.map((s) => extractWithCtx(s, ctx.length));
    return res;
  }

  // opus: pivote ja→en (+ en→es)
  const mid = await P.ja2en(texts, genOpts("opus", 0));
  if ((target || "es") === "en") return mid.map(pick);
  const out = await P.en2es(mid.map(pick), genOpts("opus", 0));
  return out.map(pick);
}

async function runJobs() {
  if (running) return;
  running = true;
  while (jobs.length) {
    // prioridad: la frase visible (urgent) por delante de la precarga
    jobs.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0));
    const job = jobs.shift();

    // mientras el motor carga, la petición urgente (frase visible o
    // «Probar traducción») ESPERA en cola — el final de init() relanza
    // runJobs(). La precarga falla sin más: el translator la re-encola.
    if (
      engineState === "starting" ||
      engineState === "loading-import" ||
      engineState === "loading"
    ) {
      if (job.urgent) {
        jobs.unshift(job);
        break;
      }
      job.res({ ok: false, error: "motor local cargando (" + engineState + ")" });
      continue;
    }

    // exige solo los modelos que la ruta del destino realmente usa;
    // fotograma de pipelines del job: inmune a recargas concurrentes
    const P = { kind: engineKind, main: mainPipe, ja2en, en2es };
    if (!engineReadyFor(P, job.target)) {
      job.res({
        ok: false,
        error:
          "motor local no listo (" +
          engineState +
          (engineError ? ": " + engineError : "") +
          ")",
      });
      continue;
    }
    try {
      const texts = await translateTexts(P, job.texts, job.target, job.ctx);
      job.res({ ok: true, texts });
    } catch (e) {
      job.res({ ok: false, error: String(e?.message || e) });
    }
  }
  running = false;
}

// ---- el puerto se registra PRIMERO: garantiza respuesta siempre ----
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "jpo-local") return;
  port.onMessage.addListener((msg) => {
    // cambio de modelo en caliente (lo comunica el SW con cada job)
    const wanted = msg.engine === "nllb" ? "nllb" : "opus";
    if (wanted !== engineKind && engineState !== "starting" &&
        engineState !== "loading-import" && engineState !== "loading") {
      requestEngine(wanted);
    }
    jobs.push({
      texts: msg.texts || [],
      target: msg.target || "es",
      urgent: !!msg.urgent,
      ctx: Array.isArray(msg.ctx) ? msg.ctx.slice(-2) : null,
      res: (resp) => {
        try {
          port.postMessage({ id: msg.id, ...resp });
        } catch (e) {}
      },
    });
    runJobs();
  });
});

// ---- recarga serializada del motor ----
let initChain = Promise.resolve();
function requestEngine(kind) {
  engineKind = kind;
  mainPipe = null;
  ja2en = null;
  en2es = null;
  setStatus({ state: "starting", error: null });
  initChain = initChain.then(() => init()).catch(() => {});
}

// ---- carga del motor (dinámica, con diagnóstico) ----
async function init() {
  try {
    setStatus({ state: "loading-import" });
    const mod = await import("../../vendor/transformers/transformers.min.js");
    pipeline = mod.pipeline;
    env = mod.env;

    // modelos: primero los locales (vendor/hf, instalados por setup.sh);
    // si falta algo, descarga remota desde HuggingFace (y caché del
    // navegador para las siguientes veces)
    env.allowLocalModels = true;
    env.allowRemoteModels = true;
    env.localModelPath = chrome.runtime.getURL("vendor/hf/");
    env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL(
      "vendor/transformers/"
    );

    deviceType = await detectDevice();
    setStatus({ state: "loading", device: deviceType, error: null });
    console.debug("[JPO offscreen] dispositivo:", deviceType, "· motor:", engineKind);

    const opts = {
      dtype: "q8",
      device: deviceType,
      progress_callback: (p) => {
        if (p && p.status === "progress" && p.total) {
          setStatus({
            state: "loading",
            device: deviceType,
            file: p.file || "",
            pct: Math.round((p.loaded / p.total) * 100),
          });
        }
      },
    };

    if (engineKind === "nllb") {
      // NLLB: un solo modelo, ja→es / ja→en directos
      mainPipe = await pipeline("translation", NLLB_MODEL, opts);
      ja2en = null;
      en2es = null;
      setStatus({ state: "ready", device: deviceType, error: null, pct: 100 });
    } else {
      mainPipe = null;
      ja2en = await pipeline("translation", "Xenova/opus-mt-ja-en", opts);
      try {
        en2es = await pipeline("translation", "Xenova/opus-mt-en-es", opts);
        setStatus({ state: "ready", device: deviceType, error: null, pct: 100 });
      } catch (e) {
        // en→es opcional: la ruta a inglés sigue funcionando
        setStatus({
          state: "ready-en",
          device: deviceType,
          error: "en→es no cargó: " + String(e?.message || e),
        });
      }
    }
    console.debug("[JPO offscreen] motor listo");
  } catch (e) {
    setStatus({ state: "error", error: String(e?.message || e) });
    console.debug("[JPO offscreen] error de carga:", e);
  }
  // el motor terminó (listo o roto): procesa las urgentes en espera
  runJobs();
}

setStatus({ state: "starting", error: null });
initChain = initChain.then(() => init()).catch(() => {});
