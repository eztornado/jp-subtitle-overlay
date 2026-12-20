/* ============================================================
   JP Overlay — service worker (MV3)
   · Traduce ja→es con Google (no oficial, sin key), DeepL o
     LibreTranslate, con caché en chrome.storage.local.
     Soporta batches (una petición para N frases) — DeepL y
     LibreTranslate traducen el array de golpe; Google usa un
     pool de concurrencia.
   · Inyecta kuromoji.js en la pestaña bajo demanda.
   · Espía la red (webRequest) para reenviar URLs de subtítulos.
   ============================================================ */

const CACHE_PREFIX = "t:";
const CACHE_MAX = 1200;

// ---------- utilidades ----------
function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function cacheKey(msg) {
  return (
    CACHE_PREFIX +
    (msg.provider || "google") +
    ":" +
    (msg.target || "es") +
    ":" +
    // el motor local tiene variantes (opus/nllb): sus traducciones no
    // deben mezclarse en la misma clave
    ((msg.provider || "google").toLowerCase() === "local"
      ? (msg.localModel || "opus") + ":"
      : "") +
    fnv1a(msg.text || "")
  );
}

async function cacheGet(msg) {
  const key = cacheKey(msg);
  const got = await chrome.storage.local.get(key);
  const hit = got[key];
  return hit && hit.text === msg.text ? hit.tr : null;
}

async function cacheSet(msg, tr) {
  const key = cacheKey(msg);
  await chrome.storage.local.set({
    [key]: { text: msg.text, tr, ts: Date.now() },
  });
  // limpieza ocasional (LRU aproximado)
  if (Math.random() < 0.05) {
    const all = await chrome.storage.local.get(null);
    const entries = Object.entries(all)
      .filter(([k]) => k.startsWith(CACHE_PREFIX))
      .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    const extra = entries.length - CACHE_MAX;
    for (let i = 0; i < extra; i++)
      await chrome.storage.local.remove(entries[i][0]);
  }
}

// ---------- proveedores (todos devuelven arrays de N traducciones) ----------
async function googleTexts(texts, target, signal) {
  const out = new Array(texts.length).fill("");
  const CONCURRENCY = 3;
  let i = 0;
  async function worker() {
    while (i < texts.length) {
      const idx = i++;
      try {
        const url =
          "https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=" +
          target +
          "&dt=t&q=" +
          encodeURIComponent(texts[idx]);
        const r = await fetch(url, { signal });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const d = await r.json();
        if (Array.isArray(d) && Array.isArray(d[0]))
          out[idx] = d[0].map((seg) => seg && seg[0]).join("") || "";
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        JPOlog("google[" + idx + "]: " + (e?.message || e));
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, texts.length) }, worker)
  );
  return out;
}

function JPOlog(s) {
  console.debug("[JPO SW]", s);
}

async function deepLTexts(texts, target, key, signal) {
  if (!key) throw new Error("falta la DeepL API key (ajústala en el popup)");
  const host = key.trim().endsWith(":fx")
    ? "https://api-free.deepl.com"
    : "https://api.deepl.com";
  const r = await fetch(host + "/v2/translate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "DeepL-Auth-Key " + key.trim(),
    },
    body: JSON.stringify({
      text: texts, // batch: hasta 50 textos por petición
      target_lang: (target || "es").toUpperCase(),
      source_lang: "JA",
    }),
    signal,
  });
  if (!r.ok) throw new Error("deepl HTTP " + r.status);
  const d = await r.json();
  return (d.translations || []).map((t) => (t && t.text) || "");
}

// LibreTranslate suele procesar en serie (self-host): troceamos en
// peticiones pequeñas para que una urgent nunca quede atrapada detrás
// de una batch gigante en el servidor.
const LIBRE_CHUNK = 2;

async function libreTexts(texts, target, url, key, signal) {
  if (!url) throw new Error("falta la URL de LibreTranslate (ajústala en el popup)");
  const out = [];
  for (let i = 0; i < texts.length; i += LIBRE_CHUNK) {
    const chunk = texts.slice(i, i + LIBRE_CHUNK);
    const r = await fetch(url.replace(/\/+$/, "") + "/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: chunk,
        source: "ja",
        target: target || "es",
        format: "text",
        api_key: key || undefined,
      }),
      signal,
    });
    if (!r.ok) throw new Error("libre HTTP " + r.status);
    const d = await r.json();
    if (Array.isArray(d.translatedText)) out.push(...d.translatedText);
    else if (typeof d.translatedText === "string") out.push(d.translatedText);
    else throw new Error("respuesta libre inesperada");
  }
  return out;
}

// traduce un array respetando la caché individual
async function doTranslateBatch(msg, signal) {
  const texts = msg.texts || [];
  const results = new Array(texts.length).fill(null);
  const missingIdx = [];

  for (let i = 0; i < texts.length; i++) {
    const cached = await cacheGet({
      text: texts[i],
      provider: msg.provider,
      target: msg.target,
      localModel: msg.localModel,
    });
    if (cached != null) results[i] = cached;
    else missingIdx.push(i);
  }

  if (missingIdx.length) {
    const fresh = missingIdx.map((i) => texts[i]);
    let trs = [];
    let batchError = null;
    try {
      switch ((msg.provider || "google").toLowerCase()) {
        case "local": {
          // localTranslate responde {ok, texts|error}: comprueba el
          // contrato y propaga el error (nada de "" como traducción)
          // El test manual del popup es "patient": espera la carga
          // inicial completa del motor (hasta 3 min)
          // NLLB-GPU: solo si el usuario lo tiene activo y no ha
          // crasheado antes (jpo:nllbGpuFailed lo desactiva igual que
          // desmarcar la casilla en el popup)
          let engine = (msg.localModel || "opus") === "nllb" ? "nllb" : "opus";
          if (engine === "nllb" && msg.nllbGpu !== false) {
            const f = await chrome.storage.local.get("jpo:nllbGpuFailed");
            if (!f["jpo:nllbGpuFailed"]) engine = "nllb-gpu";
          }
          const resp = await localTranslate(
            fresh,
            !!msg.urgent,
            msg.target,
            Array.isArray(msg.ctx) ? msg.ctx.slice(-2) : null,
            // vídeo: 90 s — la primera carga de NLLB en GPU puede
            // tardar; el hold + historial absorben la espera
            msg.patient ? 180000 : 90000,
            engine
          );
          if (!resp || !resp.ok || !Array.isArray(resp.texts)) {
            throw new Error(
              (resp && resp.error) || "motor local sin respuesta"
            );
          }
          trs = resp.texts;
          break;
        }
        case "deepl":
          trs = await deepLTexts(fresh, msg.target || "es", msg.deeplKey, signal);
          break;
        case "libre":
          trs = await libreTexts(
            fresh,
            msg.target || "es",
            msg.libreUrl,
            msg.libreKey,
            signal
          );
          break;
        default:
          trs = await googleTexts(fresh, msg.target || "es", signal);
      }
    } catch (e) {
      batchError = e;
    }
    missingIdx.forEach((origIdx, j) => {
      const tr = (trs && trs[j]) || "";
      results[origIdx] = tr;
      if (tr && !msg.ctx) {
        // no persistir traducciones hechas CON contexto: la versión por
        // frase pura la llena la precarga (determinista, sin ctx viejo)
        cacheSet(
          {
            text: texts[origIdx],
            provider: msg.provider,
            target: msg.target,
            localModel: msg.localModel,
          },
          tr
        ).catch(() => {});
      }
    });
    if (batchError) throw batchError;
  }
  return results;
}

// batch de precarga en vuelo: una petición urgent (la frase que se está
// viendo AHORA) la aborta para no esperar detrás de ella en el servidor
let batchController = null;

// ---------- espía de subtítulos por red (técnica tipo Migaku) ----------
// 1) YouTube: cuando el reproductor pide /api/timedtext (URL firmada con
//    tokens POT), se la reenviamos al content script para que la use.
// 2) Netflix: cuando el reproductor descarga la pista TTML completa de
//    *.nflxvideo.net, el SW la re-descarga y envía el XML al content script.

// DEDUP crítico: sin esto, el fetch que hace NUESTRO content script de una
// URL espiada vuelve a verse por el listener → bucle infinito de recargas
// y spam de traducciones. Clave normalizada (sin el param fmt) para que
// la misma pista con formatos distintos también cuente como repetida.
const seenUrls = new Map(); // tabId → Map(urlKey → ts)

function dedupKey(url) {
  return String(url).replace(/([?&])fmt=[^&]*/, "");
}

function isDuplicate(tabId, url) {
  const key = dedupKey(url);
  let s = seenUrls.get(tabId);
  if (!s) {
    s = new Map();
    seenUrls.set(tabId, s);
  }
  if (s.has(key)) return true;
  s.set(key, Date.now());
  if (s.size > 40) {
    const oldest = [...s.entries()].sort((a, b) => a[1] - b[1])[0];
    s.delete(oldest[0]);
  }
  return false;
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (isDuplicate(details.tabId, details.url)) return;
    try {
      chrome.tabs
        .sendMessage(details.tabId, {
          type: "jpo:yt-timedtext-url",
          url: details.url,
        })
        .catch(() => {});
    } catch (e) {}
  },
  { urls: ["*://www.youtube.com/api/timedtext*"] }
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (isDuplicate(details.tabId, details.url)) return;
    const ct = (details.responseHeaders || []).find(
      (h) => h.name && h.name.toLowerCase() === "content-type"
    );
    if (!ct || !/xml|ttml/i.test(ct.value || "")) return; // ignora segmentos de vídeo/audio
    (async () => {
      try {
        const r = await fetch(details.url); // el SW no está sujeto a CORS
        if (!r.ok) return;
        const xml = await r.text();
        if (!/<p[\s>]/i.test(xml)) return; // sanity check: parece TTML
        chrome.tabs
          .sendMessage(details.tabId, { type: "jpo:nf-ttml", xml })
          .catch(() => {});
      } catch (e) {}
    })();
  },
  { urls: ["https://*.nflxvideo.net/*"] },
  ["responseHeaders"]
);

// ---------- motor local (offscreen document con WebGPU/WASM) ----------
let localSeq = 0;

function withTimeout(p, ms) {
  return Promise.race([
    p,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("timeout (" + ms + " ms)")), ms)
    ),
  ]);
}

async function createOffscreenDoc() {
  await withTimeout(
    chrome.offscreen.createDocument({
      url: "src/offscreen/offscreen.html",
      // USER_MEDIA es OBLIGATORIO para getUserMedia en offscreen
      // (captura de audio de la pestaña para whisper)
      reasons: ["BLOBS", "USER_MEDIA"],
      justification:
        "Motor de traducción local (transformers.js) y captura de audio de la pestaña (whisper) para JP Overlay",
    }),
    15000
  );
}

// sondeo de vida: SOLO para diagnóstico (el diagnóstico lo usa para
// decidir recreaciones). ensureOffscreen NO lo usa.
function probeOffscreenAlive() {
  return new Promise((resolve) => {
    let port;
    try {
      port = chrome.runtime.connect({ name: "jpo-local" });
    } catch (e) {
      resolve(false);
      return;
    }
    const id = "probe-" + ++localSeq;
    const done = (ok) => {
      clearTimeout(t);
      try {
        port.onMessage.removeListener(on);
        port.disconnect();
      } catch (e) {}
      resolve(ok);
    };
    const t = setTimeout(() => done(false), 3000);
    const on = (m) => {
      if (m && m.id === id && m.pong) done(true);
    };
    port.onMessage.addListener(on);
    port.postMessage({ id, ping: true });
  });
}

async function ensureOffscreen() {
  // MOTOR EN OFFSCREEN (invisible): VERIFICADO que WebGPU es NULL en
  // TODOS los contextos de extensión (offscreen, pestañas de extensión,
  // popup) — solo páginas web normales tienen adapter. El offscreen es
  // equivalente en rendimiento WASM y no ocupa hueco en la barra.
  let has = false;
  try {
    has = await withTimeout(chrome.offscreen.hasDocument(), 5000);
  } catch (e) {
    JPOlog("offscreen.hasDocument: " + (e?.message || e));
  }
  if (has) return;
  if (!offscreenCreating) {
    offscreenCreating = createOffscreenDoc()
      .catch((e) => {
        JPOlog("offscreen.createDocument: " + (e?.message || e));
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}

// traza persistente y estado del motor: legibles desde el
// diagnóstico y directamente del perfil del navegador
async function swlog(s) {
  try {
    const got = await chrome.storage.local.get("jpo:sw-log");
    const log = (got["jpo:sw-log"] || []).slice(-60);
    log.push(new Date().toISOString().slice(11, 19) + " SW  " + s);
    await chrome.storage.local.set({ "jpo:sw-log": log });
  } catch (e) {}
}

async function persistLocalStatus(patch) {
  try {
    const got = await chrome.storage.local.get("jpo:local-status");
    await chrome.storage.local.set({
      "jpo:local-status": {
        ...(got["jpo:local-status"] || {}),
        ...patch,
        ts: Date.now(),
      },
    });
  } catch (e) {}
}

function localTranslate(texts, urgent, target, ctx, timeoutMs, engine) {
  swlog("job " + String(texts[0]).slice(0, 12) + " engine=" + engine + " t=" + (timeoutMs || 45000));
  return new Promise(async (resolve) => {
    let settled = false;
    let timer = 0;
    // keepAlive: los timers NO mantienen vivo al SW de MV3 y puede
    // morir a mitad del job — causa raíz del '…' eterno del vídeo
    const keepAlive = setInterval(
      () => chrome.runtime.getPlatformInfo(() => {}),
      20000
    );
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearInterval(keepAlive);
      if (timer) clearTimeout(timer);
      swlog(v && v.ok ? "resp OK" : "resp ✖ " + String(v && v.error).slice(0, 80));
      resolve(v);
    };
    // timeout dinámico: si el motor aún no está 'ready', el primer
    // job espera la carga completa (hasta 3 min); ya caliente, 90 s
    let tmo = timeoutMs || 45000;
    try {
      const got = await chrome.storage.local.get("jpo:local-status");
      const st = got["jpo:local-status"];
      if (st && !/^ready/.test(st.state)) tmo = Math.max(tmo, 330000);
    } catch (e) {}
    timer = setTimeout(async () => {
      let detail = "";
      try {
        const got2 = await chrome.storage.local.get("jpo:local-status");
        const st = got2["jpo:local-status"];
        if (st && st.state) {
          detail =
            " — motor: " +
            st.state +
            (st.pct ? " " + st.pct + "%" : "") +
            (st.file ? " · " + String(st.file).split("/").pop() : "") +
            (st.error ? " (" + st.error + ")" : "");
        }
      } catch (e) {}
      done({
        ok: false,
        error:
          "motor local sin respuesta (timeout " +
          Math.round(tmo / 1000) +
          " s)" + detail,
      });
    }, tmo);
    try {
      // sendMessage hacia el offscreen: los runtime.connect desde el
      // SW NO disparan onConnect allí (quirk de Chromium documentado)
      await ensureOffscreen();
      const resp = await withTimeout(
        chrome.runtime.sendMessage({
          type: "jpo-local-job",
          texts,
          target,
          engine,
          ctx,
          urgent,
        }),
        tmo
      );
      if (!resp) done({ ok: false, error: "motor local sin respuesta" });
      else done(resp);
    } catch (e) {
      done({ ok: false, error: String(e?.message || e) });
    }
  });
}

// ---------- arranque automático del motor ----------
// El SW arranca el motor él mismo al cargar la extensión: sin depender
// de pestañas, relays ni primera frase. Idempotente con lastCreate.
(async () => {
  try {
    const got = await chrome.storage.local.get(["jpo:settings", "jpo:lastCreate"]);
    const s = got["jpo:settings"] || {};
    const isLocal = (s.provider || "google").toLowerCase() === "local";
    const recent = Date.now() - (got["jpo:lastCreate"] || 0) < 60000;
    if (!isLocal || recent) return;
    await chrome.storage.local.set({ "jpo:lastCreate": Date.now() });
    swlog("boot: arrancando motor de arranque automático");
    await ensureOffscreen();
    // job de arranque: dispara requestEngine en el offscreen
    const failed = await chrome.storage.local.get("jpo:nllbGpuFailed");
    const engine =
      (s.localModel || "opus") === "nllb"
        ? s.nllbGpu !== false && !failed["jpo:nllbGpuFailed"]
          ? "nllb-gpu"
          : "nllb"
        : "opus";
    chrome.runtime
      .sendMessage({
        type: "jpo-local-job",
        id: "boot-" + Date.now(),
        texts: ["おはようございます。"],
        target: s.targetLang || "es",
        engine,
        urgent: false,
      })
      .catch(() => {});
  } catch (e) {}
})();

// ---------- sitios personalizados (registro dinámico) ----------
const DYN_ID = "jpo-custom-sites";
const DYN_JS = [
  "src/content/tokenizer.js",
  "src/content/translator.js",
  "src/content/dict.js",
  "src/content/generic.js",
  "src/content/main.js",
];
const DYN_CSS = ["src/content/overlay.css"];

async function syncDynamicSites() {
  try {
    const got = await chrome.storage.local.get("jpo:settings");
    const s = got["jpo:settings"] || {};
    const sites = s.customSites || [];
    const matches = [];
    for (const site of sites) {
      const d = String(site.domain || "")
        .replace(/^https?:\/\//, "")
        .replace(/\/.*$/, "")
        .replace(/^www\./, "");
      if (!d) continue;
      matches.push(`http://${d}/*`, `https://${d}/*`, `http://*.${d}/*`, `https://*.${d}/*`);
    }
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [DYN_ID] });
    if (!matches.length) {
      if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [DYN_ID] });
      return;
    }
    const props = {
      id: DYN_ID,
      matches,
      js: DYN_JS,
      css: DYN_CSS,
      persistAcrossSessions: true,
      runAt: "document_idle",
      world: "ISOLATED",
    };
    if (existing.length) await chrome.scripting.updateContentScripts([props]);
    else await chrome.scripting.registerContentScripts([props]);
    swlog("sitios dinámicos: " + matches.length + " patrones");
  } catch (e) {
    swlog("syncDynamicSites ✖ " + String(e?.message || e).slice(0, 100));
  }
}

chrome.runtime.onInstalled.addListener(() => syncDynamicSites());
chrome.runtime.onStartup.addListener(() => syncDynamicSites());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["jpo:settings"]) syncDynamicSites();
});

// ---------- mensajería ----------
chrome.runtime.onConnect.addListener((port) => {
  // RELÉ: los content scripts NO pueden alcanzar el offscreen
  // directamente — el SW puentea contenido ↔ offscreen y se mantiene
  // vivo con latidos mientras haya un relay abierto
  if (port.name === "jpo-local-relay") {
    let off = null;
    let offReady = false;
    const queue = [];
    const heartbeat = setInterval(
      () => chrome.runtime.getPlatformInfo(() => {}),
      20000
    );
    const cleanup = () => {
      clearInterval(heartbeat);
      try { off && off.disconnect(); } catch (e) {}
    };
    port.onDisconnect.addListener(cleanup);
    port.onMessage.addListener(async (msg) => {
      // sondeo de vida del content: responder sin tocar el motor
      if (msg.ping) {
        try { port.postMessage({ id: msg.id, pong: true }); } catch (e) {}
        return;
      }
      if (msg.ensure) {
        try { await ensureOffscreen(); } catch (e) {}
        try { port.postMessage({ id: msg.id, ensured: true }); } catch (e) {}
        return;
      }
      if (!off) {
        try {
          await ensureOffscreen();
          off = chrome.runtime.connect({ name: "jpo-local" });
          off.onMessage.addListener((m) => {
            try { port.postMessage(m); } catch (e) {}
          });
          off.onDisconnect.addListener(() => {
            off = null;
          });
        } catch (e) {
          try { port.postMessage({ id: msg.id, ok: false, error: String(e?.message || e) }); } catch (e2) {}
          return;
        }
      }
      try {
        off.postMessage(msg);
      } catch (e) {
        try { port.postMessage({ id: msg.id, ok: false, error: "relié roto: " + String(e?.message || e) }); } catch (e2) {}
      }
    });
    return;
  }
  if (port.name === "jpo-status") {
    // el offscreen publica su estado por este puerto
    statusPort = port;
    port.onMessage.addListener((m) => {
      if (m && m.patch) {
        persistLocalStatus(m.patch);
        try {
          port.postMessage({ ack: m.id });
        } catch (e) {}
      }
      if (m && m.log) swlog(m.log);
    });
    port.onDisconnect.addListener(() => {
      statusPort = null;
    });
  }
});

// auto-desactivación de NLLB-GPU: si el proceso de GPU muere mientras
// un job nllb-gpu está en vuelo, se marca en storage y los siguientes
// jobs van por WASM (estable) — sin bucles de crash
let nllbGpuInFlight = false;
let offscreenCreating = null; // promesa de creación en vuelo (dedupe)

async function markNllbGpuFailure(reason) {
  if (!nllbGpuInFlight) return;
  nllbGpuInFlight = false;
  try {
    await chrome.storage.local.set({ "jpo:nllbGpuFailed": true });
    JPOlog("NLLB-GPU desactivado (" + reason + ") → WASM");
  } catch (e) {}
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // los jobs van al OFFSCREEN: este listener NO debe responderlos
  // (responder 'mensaje desconocido' al instante mataba la respuesta
  // real del motor, que tarda 60-150 s)
  if (msg && msg.type === "jpo-local-job") return false;
  if (msg && msg.type) swlog("msg " + msg.type + (msg.text ? " " + String(msg.text).slice(0, 10) : ""));
  (async () => {
    try {
      switch (msg && msg.type) {
        case "jpo:offscreen-recreate": {
          // cura el offscreen zombi — CON GUARDA ANTI-BUCLE: si acabamos
          // de crear el documento (<20 s), no recrear (un doc recién
          // nacido aún cargando parece zombi para el ping)
          let skip = false;
          try {
            const got = await chrome.storage.local.get("jpo:lastCreate");
            const last = got["jpo:lastCreate"] || 0;
            if (Date.now() - last < 60000) skip = true; // 60 s: cubre la carga de modelos
          } catch (e) {}
          if (skip) {
            sendResponse({ ok: true, skipped: true });
            break;
          }
          try {
            await chrome.storage.local.set({ "jpo:lastCreate": Date.now() });
          } catch (e) {}
          try {
            await withTimeout(chrome.offscreen.closeDocument(), 10000);
          } catch (e) {}
          try {
            await createOffscreenDoc();
            try { await chrome.storage.local.set({ "jpo:lastCreate": Date.now() }); } catch (e) {}
            sendResponse({ ok: true });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case "jpo:start-capture": {
          // capturar el audio de la pestaña activa (el vídeo) y derivar
          // el stream al offscreen (patrón documentado tabCapture→offscreen)
          try {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!tab || !tab.id) throw new Error("sin pestaña activa");
            const getMSI = (opts) => new Promise((res, rej) => {
              chrome.tabCapture.getMediaStreamId(opts, (sid) => {
                if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message));
                else res(sid);
              });
            });
            // targetTabId: qué pestaña CAPTURAR (consumerTabId restringiría
            // el stream a esa pestaña, pero el consumidor es el offscreen →
            // stream inutilizable). Fallback: la pestaña activa (sin opciones)
            // si targetTabId no tiene activeTab concedido.
            let streamId;
            try {
              streamId = await getMSI({ targetTabId: tab.id });
            } catch (e1) {
              swlog("targetTabId ✖ " + String(e1.message).slice(0, 80) + " — probando activa");
              streamId = await getMSI({});
            }
            // ASEGURAR el offscreen antes de enviar: si no existe,
            // el mensaje se pierde y la promesa cuelga
            await ensureOffscreen();
            await chrome.runtime.sendMessage({
              type: "jpo-capture-start", streamId, tabId: tab.id,
            });
            swlog("captura de audio iniciada (tab " + tab.id + ")");
            sendResponse({ ok: true, tabId: tab.id });
          } catch (e) {
            swlog("start-capture ✖ " + String(e?.message || e).slice(0, 100));
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case "jpo:caption": {
          // relé offscreen → pestaña del vídeo
          if (msg.tabId != null) {
            chrome.tabs.sendMessage(msg.tabId, { type: "jpo:caption", jp: msg.jp, es: msg.es }).catch(() => {});
          }
          sendResponse({ ok: true });
          break;
        }
        case "jpo:ensure-offscreen": {
          // garantiza el offscreen ESPERANDO la creación (dedupe de
          // llamadas concurrentes) antes de responder: el content
          // conecta su relay cuando esto ya ha terminado
          try {
            await ensureOffscreen();
            sendResponse({ ok: true });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case "jpo:translate": {
          // la frase visible tiene prioridad absoluta: aborta la batch
          // de precarga que esté en vuelo (se re-encolará desde el content)
          if (batchController) {
            try {
              batchController.abort();
            } catch (e) {}
            batchController = null;
          }
          const texts = await doTranslateBatch(
            {
              texts: [msg.text],
              target: msg.target,
              provider: msg.provider,
              urgent: true,
              ctx: Array.isArray(msg.ctx) ? msg.ctx.slice(-2) : null,
              localModel: msg.localModel,
              deeplKey: msg.deeplKey,
              libreUrl: msg.libreUrl,
              libreKey: msg.libreKey,
            },
            // los proveedores de red también pueden colgarse
            AbortSignal.timeout(25000)
          );
          sendResponse({ ok: true, text: texts[0] || "" });
          break;
        }
        case "jpo:translate-batch": {
          batchController = new AbortController();
          try {
            const texts = await doTranslateBatch(msg, batchController.signal);
            sendResponse({ ok: true, texts });
          } finally {
            batchController = null;
          }
          break;
        }
        case "jpo:local-status": {
          // el offscreen no tiene chrome.storage: nos envía su estado
          // y lo persistimos para el popup
          try {
            const got = await chrome.storage.local.get("jpo:local-status");
            const cur = got["jpo:local-status"] || {};
            await chrome.storage.local.set({
              "jpo:local-status": {
                ...cur,
                ...(msg.patch || {}),
                ts: Date.now(),
              },
            });
            sendResponse({ ok: true });
          } catch (e) {
            sendResponse({ ok: false, error: String(e?.message || e) });
          }
          break;
        }
        case "jpo:inject-kuromoji": {
          if (sender.tab && sender.tab.id != null) {
            await chrome.scripting.executeScript({
              target: { tabId: sender.tab.id },
              files: ["vendor/kuromoji/kuromoji.js"],
            });
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false, error: "sin tabId" });
          }
          break;
        }
        case "jpo:cache-clear": {
          const all = await chrome.storage.local.get(null);
          const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
          if (keys.length) await chrome.storage.local.remove(keys);
          sendResponse({ ok: true, removed: keys.length });
          break;
        }
        default:
          sendResponse({ ok: false, error: "mensaje desconocido" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true; // respuesta asíncrona
});
