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
let gpuWanted = false; // NLLB intentará WebGPU solo si true (fusible: false)
let loadedKind = null; // motor realmente cargado (null = nada residente)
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

// publica el estado: memoria síncrona (la usan los jobs) + PUERTO
// dedicado hacia el SW, que es quien persiste en chrome.storage
// con ACK y reenvío: los puertos mueren en silencio cuando el SW
// se recicla — sin ACK no sabemos si llegó
let statusPort = null;
let statusSeq = 0;
const statusPending = new Map(); // id → {patch, timer, tries}

function flushStatus() {
  for (const [id, item] of statusPending) {
    try {
      statusPort.postMessage({ id, patch: { ...item.patch, engine: engineKind } });
    } catch (e) {
      statusPort = null; // puerto muerto: el latido lo reconecta
      return;
    }
  }
}

function ensureStatusPort() {
  if (statusPort) return statusPort;
  try {
    statusPort = chrome.runtime.connect({ name: "jpo-status" });
    statusPort.onMessage.addListener((m) => {
      if (m && m.ack && statusPending.has(m.ack)) {
        const item = statusPending.get(m.ack);
        clearTimeout(item.timer);
        statusPending.delete(m.ack);
      }
    });
    statusPort.onDisconnect.addListener(() => {
      statusPort = null;
    });
  } catch (e) {
    return null;
  }
  return statusPort;
}

// estado de captura/whisper SEPARADO: un fallo de audio no debe
// pisar el estado del motor de traducción (ni al revés)
function setCaptureStatus(patch) {
  const p = ensureStatusPort();
  if (p) {
    try {
      p.postMessage({ patch: { ...patch, capture: true } });
    } catch (e) {
      statusPort = null;
    }
  }
}

function setStatus(patch) {
  if (patch.state) engineState = patch.state;
  if ("error" in patch) engineError = patch.error ?? null;
  const p = ensureStatusPort();
  if (!p) return;
  const id = "st-" + ++statusSeq;
  const item = { patch: { ...patch, engine: engineKind }, tries: 0, timer: 0 };
  statusPending.set(id, item);
  const send = () => {
    item.tries++;
    try {
      p.postMessage({ id, patch: { ...item.patch, engine: engineKind } });
    } catch (e) {
      statusPort = null;
    }
  };
  item.timer = setTimeout(() => {
    if (statusPending.has(id)) {
      if (item.tries < 3) {
        ensureStatusPort(); // reconecta si murió
        send();
      } else {
        statusPending.delete(id); // desistimos (el estado en memoria manda)
      }
    }
  }, 1500 * item.tries);
  send();
}

// traza del lado offscreen: viaja por el mismo puerto jpo-status y
// el SW la persiste en jpo:sw-log (legible desde el diagnóstico)
function offlog(s) {
  const p = ensureStatusPort();
  if (p) {
    try {
      p.postMessage({ log: s });
    } catch (e) {
      statusPort = null;
    }
  }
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
    // beams 1 SIEMPRE para NLLB: con 2, el pico de KV cache al
    // traducir bloques con contexto mataba el proceso de GPU
    base.num_beams = 1;
    base.max_new_tokens = ctxLen ? 128 : 96;
  } else {
    base.num_beams = deviceType === "webgpu" ? 2 : 1;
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

// NLLB en GPU solo si el adaptador tiene VRAM de sobra (buffer máximo
// ≥ 1,5 GB); si no, WASM — evita el derrame VRAM→RAM que ahogaba el
// navegador. opus (pequeño) siempre puede ir en GPU.
async function detectNllbDevice() {
  if (!navigator.gpu) return "wasm";
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return "wasm";
    const maxBuf = (adapter.limits || {}).maxBufferSize || 0;
    if (maxBuf >= 1_500_000_000) return "webgpu";
    console.debug(
      "[JPO offscreen] VRAM insuficiente para NLLB en GPU (maxBufferSize",
      maxBuf,
      "→ wasm)"
    );
    return "wasm";
  } catch (e) {
    return "wasm";
  }
}

function engineReadyFor(P, target) {
  if (P.kind === "nllb") return !!P.main;
  return !!P.ja2en && ((target || "es") === "en" || !!P.en2es);
}

// estados en los que las peticiones urgentes esperan (motor cargando)
function engineBusy() {
  return (
    engineState === "idle" ||
    engineState === "starting" ||
    engineState === "loading-import" ||
    engineState === "loading"
  );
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
    offlog("nllb → " + JSON.stringify(res.map((t) => String(t).slice(0, 50))));
    return res;
  }

  // opus: pivote ja→en (+ en→es)
  const mid = await P.ja2en(texts, genOpts("opus", 0));
  if ((target || "es") === "en") return mid.map(pick);
  const out = await P.en2es(mid.map(pick), genOpts("opus", 0));
  const fin = out.map(pick);
  offlog("opus → " + JSON.stringify(fin.map((t) => String(t).slice(0, 50))));
  return fin;
}

async function runJobs() {
  if (running) return;
  running = true;
  while (jobs.length) {
    // prioridad: la frase visible (urgent) por delante de la precarga
    jobs.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0));
    const job = jobs.shift();

    // mientras el motor carga —o aún no se ha cargado nada (idle)—,
    // la petición urgente (frase visible o «Probar traducción») ESPERA
    // en cola: el final de init() relanza runJobs(). La precarga falla
    // sin más: el translator la re-encola.
    if (engineBusy()) {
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

// ---- jobs vía sendMessage (PATRÓN OFICIAL para offscreen: los
// runtime.connect desde el SW NO disparan onConnect aquí) ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "jpo-capture-start") {
    startAudioCapture(msg.streamId, msg.tabId)
      .then((ok) => sendResponse({ ok, }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg && msg.type === "jpo-capture-stop") {
    stopAudioCapture();
    sendResponse({ ok: true });
    return;
  }
  if (msg && msg.type === "jpo-local-job") {
    offlog("job " + String((msg.texts || [])[0]).slice(0, 12) + " engine=" + msg.engine);
    // arranque perezoso ('nllb-gpu' = NLLB intentando WebGPU;
    // 'nllb' = NLLB FORZADO A WASM — fusible tras cuelgues de GPU)
    let wanted;
    if (msg.engine === "nllb" || msg.engine === "nllb-gpu") {
      wanted = "nllb";
      gpuWanted = msg.engine === "nllb-gpu";
    } else {
      wanted = "opus";
      gpuWanted = false;
    }
    const switching = loadedKind !== null && wanted !== loadedKind;
    if (engineState === "idle" || switching) {
      requestEngine(wanted, gpuWanted);
    }
    jobs.push({
      texts: msg.texts || [],
      target: msg.target || "es",
      urgent: !!msg.urgent,
      ctx: Array.isArray(msg.ctx)
        ? msg.ctx.slice(-2).map((s) => String(s).slice(0, 80))
        : null,
      res: (resp) => {
        try {
          sendResponse({ id: msg.id, ...resp });
        } catch (e) {}
      },
    });
    runJobs();
    return true; // respuesta asíncrona
  }
});

// ---- recarga serializada del motor ----
let initChain = Promise.resolve();
function requestEngine(kind, gpu) {
  engineKind = kind;
  gpuWanted = kind === "nllb" ? !!gpu : false;
  // libera el motor residente: solo UNA familia de modelos en memoria
  mainPipe = null;
  ja2en = null;
  en2es = null;
  loadedKind = null;
  offlog("requestEngine " + kind);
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

    // MEMORIA: residencia exclusiva — requestEngine ya liberó la otra
    // familia. DTYPES canónicos: WebGPU → fp16 (los q8/int8 son
    // problemáticos en el EP de WebGPU: ops sin soporte → cuelgues);
    // WASM → q8. NLLB SOLO va a WebGPU si gpuWanted (casilla activa Y
    // fusible sin saltar) y VRAM suficiente; si no, WASM.
    deviceType =
      engineKind === "nllb"
        ? gpuWanted
          ? await detectNllbDevice()
          : "wasm"
        : await detectDevice();
    const dtype = deviceType === "webgpu" ? "fp16" : "q8";
    offlog("init: device=" + deviceType + " dtype=" + dtype + " kind=" + engineKind);
    setStatus({ state: "loading", device: deviceType, error: null });
    console.debug("[JPO offscreen] dispositivo:", deviceType, "· dtype:", dtype, "· motor:", engineKind);

    const opts = {
      dtype,
      device: deviceType,
      progress_callback: (() => {
        // throttle: publica solo si cambia el fichero o el pct ≥ 2
        let lastFile = "";
        let lastPct = -100;
        return (p) => {
          if (!p || p.status !== "progress" || !p.total) return;
          const pct = Math.round((p.loaded / p.total) * 100);
          const file = p.file || "";
          if (file === lastFile && Math.abs(pct - lastPct) < 2) return;
          lastFile = file;
          lastPct = pct;
          setStatus({ state: "loading", device: deviceType, file, pct });
        };
      })(),
    };

    if (engineKind === "nllb") {
      // NLLB: un solo modelo, ja→es / ja→en directos.
      // Fallback: si WebGPU falla al crear el pipeline (OOM de VRAM),
      // reintenta en WASM y publica el cambio.
      try {
        mainPipe = await pipeline("translation", NLLB_MODEL, opts);
      } catch (e) {
        if (deviceType === "webgpu") {
          setStatus({
            state: "loading",
            device: "wasm",
            error: "GPU falló (" + String(e?.message || e).slice(0, 80) + ") → WASM",
          });
          deviceType = "wasm";
          opts.device = "wasm";
          opts.dtype = "q8"; // los fp16 no aplican en WASM
          mainPipe = await pipeline("translation", NLLB_MODEL, opts);
        } else {
          throw e;
        }
      }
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
    loadedKind = engineKind;
    offlog("init: LISTO (" + engineKind + " " + deviceType + ")");
    console.debug("[JPO offscreen] motor listo");
  } catch (e) {
    offlog("init: ERROR " + String(e?.message || e).slice(0, 100));
    setStatus({ state: "error", error: String(e?.message || e) });
    console.debug("[JPO offscreen] error de carga:", e);
  }
  // el motor terminó (listo o roto): procesa las urgentes en espera
  runJobs();
}

// heartbeat: mientras haya trabajo (motor cargando o jobs en cola),
// emitimos un latido por el puerto jpo-status. Cada mensaje cuenta
// como ACTIVIDAD para el SW de MV3 → no muere a los 30 s → los
// canales de los jobs permanecen abiertos hasta que llega la
// respuesta (la causa raíz del '…' eterno: respuestas llegando a
// canales ya cerrados)
setInterval(() => {
  if (engineBusy() || jobs.length > 0) {
    const p = ensureStatusPort();
    if (p) {
      try {
        p.postMessage({ hb: true });
      } catch (e) {
        statusPort = null;
      }
    }
  }
}, 8000);



// ---------- TRANSCRIPCIÓN DE AUDIO (whisper, 100% local) ----------
// Captura el audio de la pestaña (tabCapture → streamId del SW),
// lo trocea en ventanas de 12 s a 16 kHz, transcribe con whisper
// small y traduce con el motor residente (NLLB/opus). La frase
// (jp + es) viaja al content vía SW → tabs.sendMessage.
let whisperPipe = null;
let audioCtx = null;
let mediaStream = null;
let processorNode = null;
let captureTabId = null;
let audioBuffer = [];
let audioSamples = 0;
let whisperProcessing = false;
let lastJpCaption = "";

async function ensureWhisper() {
  if (whisperPipe) return whisperPipe;
  if (!pipeline) {
    const mod = await import("../../vendor/transformers/transformers.min.js");
    pipeline = mod.pipeline;
    env = mod.env;
    env.allowLocalModels = true;
    env.allowRemoteModels = true;
    env.localModelPath = chrome.runtime.getURL("vendor/hf/");
    env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("vendor/transformers/");
    env.backends.onnx.wasm.numThreads = 1; // determinista (sin SAB en offscreen)
  }
  setCaptureStatus({ state: "whisper-loading" });
  offlog("whisper: cargando modelo…");
  whisperPipe = await pipeline("automatic-speech-recognition", "Xenova/whisper-small", {
    dtype: "q8",
    device: "wasm",
    progress_callback: (p) => {
      if (p && p.status === "progress" && p.total) {
        setCaptureStatus({
          state: "whisper-loading",
          file: p.file || "",
          pct: Math.round((p.loaded / p.total) * 100),
        });
      }
    },
  });
  setCaptureStatus({ state: "whisper-ready" });
  offlog("whisper: listo");
  return whisperPipe;
}

async function startAudioCapture(streamId, tabId) {
  captureTabId = tabId ?? null;
  try {
    // "tab" (no "user"): el streamId viene de chrome.tabCapture —
    // "user" capturaría el MICRÓFONO
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
      },
    });
  } catch (e) {
    offlog("capture ERR: " + e.message);
    setCaptureStatus({ state: "error", error: "captura: " + e.message });
    return false;
  }
  audioCtx = new AudioContext({ sampleRate: 16000 });
  const source = audioCtx.createMediaStreamSource(mediaStream);
  processorNode = audioCtx.createScriptProcessor(8192, 1, 1);
  processorNode.onaudioprocess = (ev2) => {
    const input = ev2.inputBuffer.getChannelData(0);
    audioBuffer.push(new Float32Array(input));
    audioSamples += input.length;
    const NEED = 16000 * 12; // ventanas de 12 s
    if (audioSamples >= NEED && !whisperProcessing) {
      const data = new Float32Array(audioSamples);
      let off = 0;
      for (const c of audioBuffer) { data.set(c, off); off += c.length; }
      audioBuffer = [];
      audioSamples = 0;
      transcribeChunk(data).catch((e) => offlog("whisper chunk ERR: " + e.message));
    }
  };
  const mute = audioCtx.createGain();
  mute.gain.value = 0;
  processorNode.connect(mute);
  mute.connect(audioCtx.destination);
  setCaptureStatus({ state: "capturing" });
  offlog("captura de audio activa (pestaña)");
  return true;
}

function stopAudioCapture() {
  try { mediaStream && mediaStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  try { processorNode && processorNode.disconnect(); } catch (e) {}
  try { audioCtx && audioCtx.close(); } catch (e) {}
  mediaStream = null;
  processorNode = null;
  audioCtx = null;
  audioBuffer = [];
  audioSamples = 0;
  setCaptureStatus({ state: "idle" });
  offlog("captura de audio detenida");
}

const HALLU = /^(ご視聴|チャンネル登録|提供は|字幕by|いい_subs)/i;

async function transcribeChunk(data) {
  whisperProcessing = true;
  try {
    const pipe = await ensureWhisper();
    setCaptureStatus({ state: "whisper-transcribing" });
    const out = await pipe(data, {
      language: "japanese",
      task: "transcribe",
      chunk_length_s: 30,
      max_new_tokens: 128,
    });
    const pickT = (o) => (Array.isArray(o) ? o[0] : o);
    const jp = String(pickT(out)?.text || "").replace(/\s+/g, " ").trim();
    if (!jp || jp.length < 2 || HALLU.test(jp) || jp === lastJpCaption) return;
    lastJpCaption = jp;
    offlog("whisper → " + jp.slice(0, 40));
    // traducir con el motor residente (nllb/opus ya cargado)
    let es = "";
    try {
      const P = { kind: loadedKind || engineKind, main: mainPipe, ja2en, en2es };
      if (engineReadyFor(P, "es")) {
        const texts = await translateTexts(P, [jp], "es", null);
        es = texts[0] || "";
      }
    } catch (e) {
      offlog("trad ERR: " + e.message);
    }
    try {
      chrome.runtime.sendMessage({ type: "jpo:caption", tabId: captureTabId, jp, es });
    } catch (e) {}
  } finally {
    whisperProcessing = false;
  }
}

// arranque perezoso: sin modelo residente hasta la primera traducción
setStatus({ state: "idle", error: null });
