/* ============================================================
   JP Overlay — motor de traducción LOCAL (offscreen document)
   Corre transformers.js + ONNX dentro de la propia extensión:
     · ja→en y en→es con opus-mt cuantizado (q8)
     · device: WebGPU (tu GPU) con fallback a WASM/CPU

   Robustez:
     · El puerto (jpo-local) se registra ANTES de cargar el motor:
       nunca hay mensajes al vacío — los jobs se responden con el
       estado real del motor aunque este aún cargue o haya fallado.
     · El import de transformers.js es dinámico y captura el error
       exacto, que se publica en jpo:local-status (visible en popup).
     · El service worker aplica un timeout a cada job (30 s).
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

let pipeline = null;
let env = null;
let ja2en = null;
let en2es = null;

const jobs = [];
let running = false;

function pick(o) {
  if (!o) return "";
  if (typeof o === "string") return o;
  return o.translation_text ?? o.text ?? "";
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

// ja→en→es (Argos/LibreTranslate también hace pivote: no existe
// par directo pequeño ja→es). Con destino inglés solo se ejecuta el
// primer modelo: ja→en directo, más rápido.
async function translateTexts(texts, target) {
  const mid = await ja2en(texts, { max_new_tokens: 96 });
  if ((target || "es") === "en") return mid.map(pick);
  const enTexts = mid.map(pick);
  const out = await en2es(enTexts, { max_new_tokens: 128 });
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

    // exige solo los modelos que la ruta del destino realmente usa:
    // inglés nunca necesita en→es
    if (!ja2en || (job.target !== "en" && !en2es)) {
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
      const texts = await translateTexts(job.texts, job.target);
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
      res: (resp) => {
        try {
          port.postMessage({ id: msg.id, ...resp });
        } catch (e) {}
      },
    });
    runJobs();
  });
});

setStatus({ state: "starting", error: null });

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

    const device = await detectDevice();
    setStatus({ state: "loading", device, error: null });
    console.debug("[JPO offscreen] dispositivo:", device);

    const opts = {
      dtype: "q8",
      device,
      progress_callback: (p) => {
        if (p && p.status === "progress" && p.total) {
          setStatus({
            state: "loading",
            device,
            file: p.file || "",
            pct: Math.round((p.loaded / p.total) * 100),
          });
        }
      },
    };

    ja2en = await pipeline("translation", "Xenova/opus-mt-ja-en", opts);

    try {
      en2es = await pipeline("translation", "Xenova/opus-mt-en-es", opts);
      setStatus({ state: "ready", device, error: null, pct: 100 });
    } catch (e) {
      // en→es opcional: la ruta a inglés sigue funcionando
      setStatus({
        state: "ready-en",
        device,
        error: "en→es no cargó: " + String(e?.message || e),
      });
    }
    console.debug("[JPO offscreen] motor listo");
  } catch (e) {
    setStatus({ state: "error", error: String(e?.message || e) });
    console.debug("[JPO offscreen] error de carga:", e);
  }
  // el motor terminó (listo o roto): procesa las urgentes en espera
  runJobs();
}

init();
