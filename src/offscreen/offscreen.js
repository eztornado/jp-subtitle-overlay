/* ============================================================
   JP Overlay — motor de traducción LOCAL (offscreen document)
   Corre transformers.js + ONNX dentro de la propia extensión.

   Dos motores seleccionables (ajuste «Modelo local»):
     · opus  — pivote ja→en + en→es (opus-mt q8, ~230 MB, rápido)
     · nllb  — NLLB-200-distilled-600M q8 (~600 MB): ja→es y ja→en
               DIRECTOS, mejor calidad

   Calidad de generación (anti-repetición / anti-atasco):
     · beam search (4 en WebGPU), repetition_penalty y
       no_repeat_ngram_size

   Contexto: la petición urgente puede llevar las frases previas
   (job.ctx) — se concatenan al input y se extrae la última oración
   de la salida (solo NLLB, que tolera multi-frase).

   Robustez (PR #3): puerto registrado antes de cargar nada,
   errores publicados en jpo:local-status, estados loading
   retienen las urgentes en cola.
   ============================================================ */

const STORE = "jpo:local-status";

let engineState = "starting";
let engineError = null;
let statusChain = Promise.resolve();

function setStatus(patch) {
  // memoria síncrona (la usan los jobs): nunca queda desfasada
  if (patch.state) engineState = patch.state;
  if ("error" in patch) engineError = patch.error ?? null;
  // storage serializado: conserva el orden entre escrituras
  statusChain = statusChain
    .then(() => chrome.storage.local.get(STORE))
    .then((o) => {
      const cur = o[STORE] || {};
      return chrome.storage.local.set({
        [STORE]: { ...cur, ...patch, ts: Date.now() },
      });
    })
    .catch(() => {});
}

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

// opciones de generación anti-repetición / anti-atasco
function genOpts(kind, ctxLen) {
  const beams = deviceType === "webgpu" ? 4 : 1;
  const base = {
    max_new_tokens: 96 + 48 * (ctxLen || 0),
    repetition_penalty: 1.15,
    no_repeat_ngram_size: 4,
  };
  if (kind === "nllb") base.num_beams = beams;
  return base;
}

function pick(o) {
  if (!o) return "";
  if (typeof o === "string") return o;
  return o.translation_text ?? o.text ?? "";
}

// extrae la última oración (para traducción con contexto previo)
function lastSentence(s) {
  const parts = String(s)
    .trim()
    .split(/(?<=[.!?。！？…])\s*/)
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(s).trim();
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

function engineReadyFor(target) {
  if (engineKind === "nllb") return !!mainPipe;
  return !!ja2en && ((target || "es") === "en" || !!en2es);
}

// ja→en→es con pivote (opus) o directo (nllb). Con contexto previo
// (solo frases urgentes y NLLB) se traduce el bloque y se toma la
// última oración.
async function translateTexts(texts, target, ctx) {
  if (engineKind === "nllb") {
    const useCtx = texts.length === 1 && ctx && ctx.length > 0;
    const input = useCtx ? [...ctx, texts[0]].join(" ") : texts;
    const out = await mainPipe(input, {
      src_lang: NLLB_SRC,
      tgt_lang: NLLB_TGT[target || "es"] || NLLB_TGT.es,
      ...genOpts("nllb", useCtx ? ctx.length : 0),
    });
    let res = out.map(pick);
    if (useCtx) res = res.map(lastSentence);
    return res;
  }

  // opus: pivote ja→en (+ en→es)
  const mid = await ja2en(texts, genOpts("opus", 0));
  if ((target || "es") === "en") return mid.map(pick);
  const out = await en2es(
    mid.map(pick),
    genOpts("opus", 0)
  );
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
    // «Probar traducción») ESPERA en cola — init() relanza runJobs()
    // al terminar. La precarga falla sin más: el translator la
    // re-encola. El SW corta con su timeout de 30 s si tarda demasiado.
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

    // exige solo los modelos que la ruta del destino realmente usa
    if (!engineReadyFor(job.target)) {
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
      const texts = await translateTexts(job.texts, job.target, job.ctx);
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

// recarga serializada: una sola init() a la vez y la última
// selección gana (cada init() relee el ajuste vigente en storage)
let initChain = Promise.resolve();
function scheduleInit() {
  initChain = initChain
    .then(() => init())
    .catch(() => {});
}

// recarga del motor al cambiar «Modelo local» en el popup
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes["jpo:settings"]) return;
  const ns = changes["jpo:settings"].newValue || {};
  const kind = ns.localModel === "nllb" ? "nllb" : "opus";
  if (kind === engineKind) return;
  mainPipe = null;
  ja2en = null;
  en2es = null;
  setStatus({ state: "starting", error: null, engine: kind });
  scheduleInit();
});

setStatus({ state: "starting", error: null });
scheduleInit();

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

    const got = await chrome.storage.local.get("jpo:settings");
    engineKind =
      (got["jpo:settings"] || {}).localModel === "nllb" ? "nllb" : "opus";

    deviceType = await detectDevice();
    setStatus({ state: "loading", device: deviceType, engine: engineKind, error: null });
    console.debug("[JPO offscreen] dispositivo:", deviceType, "· motor:", engineKind);

    const opts = {
      dtype: "q8",
      device: deviceType,
      progress_callback: (p) => {
        if (p && p.status === "progress" && p.total) {
          setStatus({
            state: "loading",
            device: deviceType,
            engine: engineKind,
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
      setStatus({
        state: "ready",
        device: deviceType,
        engine: "nllb",
        error: null,
        pct: 100,
      });
    } else {
      mainPipe = null;
      ja2en = await pipeline("translation", "Xenova/opus-mt-ja-en", opts);
      try {
        en2es = await pipeline("translation", "Xenova/opus-mt-en-es", opts);
        setStatus({
          state: "ready",
          device: deviceType,
          engine: "opus",
          error: null,
          pct: 100,
        });
      } catch (e) {
        // en→es opcional: la ruta a inglés sigue funcionando
        setStatus({
          state: "ready-en",
          device: deviceType,
          engine: "opus",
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
