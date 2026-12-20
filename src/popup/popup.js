/* JP Overlay — popup de configuración */

const DEFAULTS = {
  enabled: true,
  provider: "google",
  targetLang: "es",
  localModel: "opus",
  nllbGpu: true,
  localFallback: true,
  transcribeAudio: false,
  deeplKey: "",
  libreUrl: "http://localhost:5000",
  libreKey: "",
  fontSize: 22,
  bgOpacity: 0.72,
  furigana: false,
  showEs: true,
  colors: true,
  dictEs: true,
  hideNativeSubs: true,
  youtubeBottom: 60,
  netflixBottom: 16,
  syncOffsetMs: 0,
  holdSeconds: 5,
  historyLines: 1,
  showNext: true,
};

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULTS };

async function load() {
  const got = await chrome.storage.local.get("jpo:settings");
  settings = { ...DEFAULTS, ...(got["jpo:settings"] || {}) };

  $("enabled").checked = settings.enabled;
  $("provider").value = settings.provider;
  $("targetLang").value = settings.targetLang || "es";
  $("localModel").value = settings.localModel || "opus";
  $("nllbGpu").checked = settings.nllbGpu !== false;
  $("localFallback").checked = settings.localFallback !== false;
  $("transcribeAudio").checked = !!settings.transcribeAudio;
  $("deeplKey").value = settings.deeplKey;
  $("libreUrl").value = settings.libreUrl;
  $("libreKey").value = settings.libreKey;
  $("fontSize").value = settings.fontSize;
  $("fontSizeOut").textContent = settings.fontSize + "px";
  $("bgOpacity").value = settings.bgOpacity;
  $("bgOpacityOut").textContent = Math.round(settings.bgOpacity * 100) + "%";
  $("youtubeBottom").value = settings.youtubeBottom;
  $("netflixBottom").value = settings.netflixBottom;
  $("syncOffsetMs").value = settings.syncOffsetMs;
  $("holdSeconds").value = settings.holdSeconds ?? 5;
  $("historyLines").value = String(settings.historyLines | 0);
  $("showNext").checked = !!settings.showNext;
  const off = settings.syncOffsetMs;
  $("syncOffsetOut").textContent =
    (off > 0 ? "+" : "") + off + " ms";
  $("colors").checked = settings.colors;
  $("furigana").checked = settings.furigana;
  $("dictEs").checked = settings.dictEs;
  $("showEs").checked = settings.showEs;
  $("hideNativeSubs").checked = settings.hideNativeSubs;

  updateProviderRows();
}

function updateProviderRows() {
  const p = $("provider").value;
  $("row-deepl").hidden = p !== "deepl";
  $("row-libre").hidden = p !== "libre";
  $("row-libre-key").hidden = p !== "libre";
  $("row-local").hidden = p !== "local";
  $("row-local-model").hidden = p !== "local";
  const isNllb = $("localModel").value === "nllb";
  $("row-nllb-gpu").hidden = p !== "local" || !isNllb;
  $("row-local-fallback").hidden = p !== "local";
}

// estado del motor local (lo publica el offscreen document)
async function refreshLocalStatus() {
  const got = await chrome.storage.local.get("jpo:local-status");
  renderLocalStatus(got["jpo:local-status"] || { state: "idle" });
}

function renderLocalStatus(st) {
  const el = $("local-status");
  if (!el) return;
  if (st.state === "ready") {
    el.textContent =
      "✔ listo · " +
      (st.device === "webgpu" ? "WebGPU" : "CPU/WASM") +
      (st.engine === "nllb" ? " · NLLB" : "");
  } else if (st.state === "ready-en") {
    el.textContent =
      "✔ listo (ja→en) · " +
      (st.device === "webgpu" ? "WebGPU" : "CPU/WASM") +
      (st.error ? " · es: " + st.error : "");
  } else if (st.state === "whisper-loading" || st.state === "whisper-transcribing") {
    el.textContent =
      "🎙 whisper: " + st.state.replace("whisper-", "") +
      (st.pct ? " " + st.pct + "%" : "") +
      (st.file ? " · " + String(st.file).split("/").pop() : "");
  } else if (st.state === "loading" || st.state === "loading-import") {
    el.textContent =
      "⏳ cargando" +
      (st.pct ? " " + st.pct + "%" : "") +
      (st.file ? " · " + String(st.file).split("/").pop() : "") +
      " (la 1ª vez descarga/instala ~200 MB)";
  } else if (st.state === "error") {
    el.textContent = "✖ " + (st.error || "error");
  } else if (st.state === "starting") {
    el.textContent = "⏳ arrancando motor…";
  } else {
    el.textContent = "— (se activa al traducir)";
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["jpo:local-status"])
    renderLocalStatus(changes["jpo:local-status"].newValue || { state: "idle" });
});

async function save() {
  Object.assign(settings, {
    enabled: $("enabled").checked,
    provider: $("provider").value,
    targetLang: $("targetLang").value || "es",
    localModel: $("localModel").value || "opus",
    nllbGpu: $("nllbGpu").checked,
    localFallback: $("localFallback").checked,
    transcribeAudio: $("transcribeAudio").checked,
    deeplKey: $("deeplKey").value.trim(),
    libreUrl: $("libreUrl").value.trim(),
    libreKey: $("libreKey").value.trim(),
    fontSize: Number($("fontSize").value),
    bgOpacity: Number($("bgOpacity").value),
    youtubeBottom: Number($("youtubeBottom").value) || 60,
    netflixBottom: Number($("netflixBottom").value) || 16,
    syncOffsetMs: Number($("syncOffsetMs").value) || 0,
    holdSeconds: Number($("holdSeconds").value),
    historyLines: Number($("historyLines").value) || 0,
    showNext: $("showNext").checked,
    colors: $("colors").checked,
    furigana: $("furigana").checked,
    dictEs: $("dictEs").checked,
    showEs: $("showEs").checked,
    hideNativeSubs: $("hideNativeSubs").checked,
  });
  await chrome.storage.local.set({ "jpo:settings": settings });
}

// guardar en cada cambio
// guardar en cada cambio (change) Y mientras se arrastra/teclea
// (input con debounce): el valor persiste aunque cierres el popup
// en medio de un ajuste
let saveTimer = 0;
function debouncedSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    save().catch(() => {});
  }, 350);
}

for (const id of [
  "enabled", "provider", "targetLang", "localModel", "nllbGpu", "localFallback", "transcribeAudio", "deeplKey", "libreUrl", "libreKey",
  "fontSize", "bgOpacity", "youtubeBottom", "netflixBottom", "syncOffsetMs", "holdSeconds",
  "historyLines", "showNext",
  "colors", "furigana", "dictEs", "showEs", "hideNativeSubs",
]) {
  const el = $(id);
  el.addEventListener("change", async () => {
    await save();
    updateProviderRows();
    // al tocar la casilla GPU se limpia el flag de fallos: vuelve a
    // intentarlo en GPU la próxima vez
    if (id === "nllbGpu") {
      await chrome.storage.local.remove("jpo:nllbGpuFailed");
    }
  if (id === "transcribeAudio") {
    const on = $("transcribeAudio").checked;
    if (on) {
      const r = await chrome.runtime.sendMessage({ type: "jpo:start-capture" });
      if (!(r && r.ok)) {
        $("transcribeAudio").checked = false;
        await save();
        alert("No se pudo capturar el audio: " + (r && r.error));
      }
    } else {
      await chrome.runtime.sendMessage({ type: "jpo-capture-stop" }).catch(() => {});
    }
  }
  });
  if (
    el instanceof HTMLInputElement &&
    ["range", "number", "text", "url", "password"].includes(el.type)
  ) {
    el.addEventListener("input", debouncedSave);
  }
}

$("provider").addEventListener("change", updateProviderRows);
refreshLocalStatus();
$("fontSize").addEventListener("input", () => {
  $("fontSizeOut").textContent = $("fontSize").value + "px";
});
$("bgOpacity").addEventListener("input", () => {
  $("bgOpacityOut").textContent = Math.round($("bgOpacity").value * 100) + "%";
});
$("syncOffsetMs").addEventListener("input", () => {
  const v = Number($("syncOffsetMs").value);
  $("syncOffsetOut").textContent = (v > 0 ? "+" : "") + v + " ms";
});

// prueba de traducción con los ajustes actuales
$("test").addEventListener("click", async () => {
  await save();
  const out = $("test-result");
  out.textContent = "…";
  try {
    const resp = await chrome.runtime.sendMessage({
      type: "jpo:translate",
      text: "猫が寝転がって日向ぼっこをしている。",
      target: settings.targetLang || "es",
      localModel: settings.localModel || "opus",
      patient: true, // espera la carga inicial del motor (hasta 3 min)
      provider: settings.provider,
      deeplKey: settings.deeplKey,
      libreUrl: settings.libreUrl,
      libreKey: settings.libreKey,
    });
    out.textContent = resp && resp.ok ? "✔ " + resp.text : "✖ " + (resp && resp.error);
  } catch (e) {
    out.textContent = "✖ " + (e?.message || e);
  }
});

// arranque manual del motor: cierra, crea y manda el job de arranque
$("start-engine").addEventListener("click", async () => {
  const out = $("diag-out");
  out.hidden = false;
  const put = (s) => { out.textContent = (out.textContent || "") + s + "\n"; };
  put("⚡ arrancando motor…");
  try {
    const s = (await chrome.storage.local.get("jpo:settings"))["jpo:settings"] || {};
    const failed = (await chrome.storage.local.get("jpo:nllbGpuFailed"))["jpo:nllbGpuFailed"];
    const engine =
      (s.localModel || "opus") === "nllb"
        ? s.nllbGpu !== false && !failed
          ? "nllb-gpu"
          : "nllb"
        : "opus";
    put("· recreando el offscreen…");
    const rec = await chrome.runtime.sendMessage({ type: "jpo:offscreen-recreate" });
    put("· recreado: " + (rec && rec.ok ? "OK" : "✖ " + (rec && rec.error)));
    put("· enviando job de arranque (engine=" + engine + ")…");
    // fire-and-forget: el job solo dispara requestEngine; la respuesta
    // real tarda 60-150 s (carga de NLLB) — monitorizamos el ESTADO
    chrome.runtime.sendMessage({
      type: "jpo-local-job",
      id: "manual-" + Date.now(),
      texts: ["おはようございます。"],
      target: s.targetLang || "es",
      engine,
      urgent: true,
    }).catch(() => {});
    put("· motor cargando en segundo plano (60-150 s la 1ª vez)…");
    for (let i = 0; i < 36; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const st = (await chrome.storage.local.get("jpo:local-status"))["jpo:local-status"];
      if (!st) continue;
      if (/^ready/.test(st.state)) {
        put("🎉 MOTOR LISTO (" + st.state + " · " + (st.device || "?") + ") — ¡a traducir!");
        refreshLocalStatus();
        return;
      }
      if (st.state === "error") {
        put("✖ error: " + (st.error || "?"));
        return;
      }
      if (i % 4 === 0) put("  " + st.state + (st.pct ? " " + st.pct + "%" : "") + (st.file ? " · " + String(st.file).split("/").pop() : ""));
    }
    put("⚠ 3 min sin llegar a ready — pulsa Diagnóstico y mira la línea 3");
  } catch (e) {
    put("✖ " + (e?.message || e));
  }
  refreshLocalStatus();
});

// ---------- sitios personalizados ----------
async function loadSites() {
  const got = await chrome.storage.local.get("jpo:settings");
  const sites = (got["jpo:settings"] || {}).customSites || [];
  const list = $("siteList");
  list.textContent = "";
  for (const s of sites) {
    const row = document.createElement("div");
    row.className = "row";
    const span = document.createElement("span");
    span.textContent = s.domain + (s.selector ? " · " + s.selector : "");
    span.style.flex = "1";
    const btn = document.createElement("button");
    btn.textContent = "✕";
    btn.className = "btn btn-ghost";
    btn.addEventListener("click", async () => {
      const o = (await chrome.storage.local.get("jpo:settings"))["jpo:settings"] || {};
      o.customSites = (o.customSites || []).filter((x) => x.domain !== s.domain);
      await chrome.storage.local.set({ "jpo:settings": o });
      loadSites();
    });
    row.appendChild(span);
    row.appendChild(btn);
    list.appendChild(row);
  }
}

$("siteAdd").addEventListener("click", async () => {
  const msg = $("site-msg");
  const domain = $("siteDomain").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const selector = $("siteSelector").value.trim();
  if (!domain || !domain.includes(".")) { msg.textContent = "dominio no válido"; return; }
  const origins = [`http://${domain}/*`, `https://${domain}/*`, `http://*.${domain}/*`, `https://*.${domain}/*`];
  const granted = await chrome.permissions.request({ origins });
  if (!granted) { msg.textContent = "permiso denegado"; return; }
  const o = (await chrome.storage.local.get("jpo:settings"))["jpo:settings"] || {};
  o.customSites = (o.customSites || []).filter((x) => x.domain !== domain);
  o.customSites.push({ domain, selector });
  await chrome.storage.local.set({ "jpo:settings": o });
  $("siteDomain").value = "";
  $("siteSelector").value = "";
  msg.textContent = "✔ añadido (recarga la pestaña del sitio)";
  loadSites();
});

loadSites();

// diagnóstico eslabón a eslabón: ajustes → offscreen → puerto → motor
$("diag").addEventListener("click", async () => {
  const out = $("diag-out");
  out.hidden = false;
  const lines = [];
  const put = (s) => { lines.push(s); out.textContent = lines.join("\n"); };

  const got = await chrome.storage.local.get([
    "jpo:settings", "jpo:local-status", "jpo:nllbGpuFailed", "jpo:tab-status",
  ]);

  // 0) estado publicado por la PESTAÑA del vídeo (content script)
  const tab = got["jpo:tab-status"];
  if (tab) {
    const age = Math.round((Date.now() - (tab.ts || 0)) / 1000);
    put("0) pestaña: provider=" + tab.provider + " · modelo=" + tab.model +
        " · cues=" + tab.cues + " · frase='" + (tab.current || "—") + "'" +
        " · hace " + age + " s" +
        (tab.invalidated ? " · ⚠ HUÉRFANA (recarga la pestaña con F5)" : "") +
        (tab.lastError ? " · ⚠ último error: " + tab.lastError : ""));
    if (age > 60) put("   (sin actividad hace " + age + " s: ¿el vídeo está en pausa o sin subtítulos?)");
  } else {
    put("0) pestaña: SIN ESTADO — el content script del vídeo no se ha ejecutado o es de una versión antigua → recarga la pestaña con F5");
  }

  // 1) ajustes
  const s = got["jpo:settings"] || {};
  put("1) ajustes: provider=" + (s.provider || "(default google)") +
      " · modelo=" + (s.localModel || "(default opus)") +
      " · idioma=" + (s.targetLang || "es") +
      " · nllbGpu=" + (s.nllbGpu !== false));

  // 2) offscreen document
  let hasOff = "?";
  try { hasOff = String(await chrome.offscreen.hasDocument()); } catch (e) { hasOff = "ERR " + e.message; }
  put("2) offscreen document: " + hasOff);

  // 3) estado publicado por el motor
  const st = got["jpo:local-status"];
  put("3) estado motor: " + (st ? st.state + (st.engine ? " (" + st.engine + ")" : "") + (st.pct ? " " + st.pct + "%" : "") + (st.error ? " ⚠ " + st.error : "") : "NUNHA publicó nada — el offscreen no llegó a arrancar"));
  if (got["jpo:nllbGpuFailed"]) put("   ⚠ NLLB-GPU falló antes → ahora WASM (marca la casilla para reintentar GPU)");

  // 4) puerto directo popup → offscreen (salta el service worker)
  const tryPort = async (tag) => {
    const t = Date.now();
    const port = chrome.runtime.connect({ name: "jpo-local" });
    const resp = await new Promise((resolve) => {
      const id = "diag-" + tag + "-" + Date.now();
      const onMsg = (m) => {
        if (m && m.id === id) { port.onMessage.removeListener(onMsg); resolve(m); }
      };
      port.onMessage.addListener(onMsg);
      port.postMessage({
        id, texts: ["今日 は 良い 天気 ですね。"],
        target: s.targetLang || "es",
        engine: (s.localModel || "opus") === "nllb" && s.nllbGpu !== false && !got["jpo:nllbGpuFailed"] ? "nllb-gpu" : (s.localModel || "opus"),
        urgent: true,
      });
      setTimeout(() => { port.onMessage.removeListener(onMsg); resolve({ ok: false, error: "sin respuesta en 30 s" }); }, 30000);
    });
    const secs = ((Date.now() - t) / 1000).toFixed(1);
    try { port.disconnect(); } catch (e) {}
    return { resp, secs };
  };

  put("4) probando puerto directo al motor (≈30 s la 1ª vez)…");
  let diagPortOk = false;
  try {
    const { resp, secs } = await tryPort("a");
    if (resp.ok) {
      diagPortOk = true;
      put("4) ✔ motor respondió en " + secs + " s → " + (resp.texts && resp.texts[0]));
    } else {
      put("4) ✖ " + (resp.error || "sin respuesta") + " — recreando el offscreen y reintentando…");
      const rec = await chrome.runtime.sendMessage({ type: "jpo:offscreen-recreate" });
      put("   recreación: " + (rec && rec.ok ? "OK" : "✖ " + (rec && rec.error)));
      const { resp: resp2, secs: secs2 } = await tryPort("b");
      if (resp2.ok) {
        diagPortOk = true;
        put("4b) ✔ tras recrear: respondió en " + secs2 + " s → " + (resp2.texts && resp2.texts[0]));
      } else put("4b) ✖ tras recrear: " + (resp2.error || "sin respuesta"));
    }
  } catch (e) {
    put("4) ✖ puerto: " + (e?.message || e));
  }

  // 5) conclusión
  const st2 = (await chrome.storage.local.get("jpo:local-status"))["jpo:local-status"];
  if (diagPortOk) {
    put("5) ✔ EL MOTOR FUNCIONA (tradujo por puerto)" +
        (/^ready/.test(st2 && st2.state) ? "" : " · nota: el estado publicado en storage está desfasado ('" + ((st2 && st2.state) || "nada") + "') — es solo informativo") +
        " → si el vídeo sigue sin traducir, pulsa F5 en esa pestaña");
  } else if (st2 && /^ready/.test(st2.state)) {
    put("5) ✔ motor 'ready' según storage pero el puerto no respondió → recarga la extensión (↻) y relanza el diagnóstico");
  } else {
    put("5) el motor no llegó a 'ready' — revisa las líneas 0/3/4 de arriba");
  }

  // 6) traza de los dos lados (SW y offscreen)
  const lg = (await chrome.storage.local.get("jpo:sw-log"))["jpo:sw-log"];
  if (lg && lg.length) {
    put("6) traza (últimas 10 líneas):");
    lg.slice(-10).forEach((l) => put("   " + l));
  }
});

$("clear").addEventListener("click", async () => {
  const resp = await chrome.runtime.sendMessage({ type: "jpo:cache-clear" });
  $("clear-result").textContent =
    resp && resp.ok ? "✔ " + (resp.removed || 0) + " entradas borradas" : "✖ error";
});

load();
try {
  // badge de versión: confirma qué build tiene cargada el navegador.
  // Si no coincide con el último commit de main, falta ↻ recargar.
  $("ext-version").textContent =
    "v" + chrome.runtime.getManifest().version + " · build " +
    (chrome.runtime.getManifest().version_name || "—");
} catch (e) {}
