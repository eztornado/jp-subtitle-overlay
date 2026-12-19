/* JP Overlay — popup de configuración */

const DEFAULTS = {
  enabled: true,
  provider: "google",
  targetLang: "es",
  localModel: "opus",
  nllbGpu: true,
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
    deeplKey: $("deeplKey").value.trim(),
    libreUrl: $("libreUrl").value.trim(),
    libreKey: $("libreKey").value.trim(),
    fontSize: Number($("fontSize").value),
    bgOpacity: Number($("bgOpacity").value),
    youtubeBottom: Number($("youtubeBottom").value) || 60,
    netflixBottom: Number($("netflixBottom").value) || 16,
    syncOffsetMs: Number($("syncOffsetMs").value) || 0,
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
  "enabled", "provider", "targetLang", "localModel", "nllbGpu", "deeplKey", "libreUrl", "libreKey",
  "fontSize", "bgOpacity", "youtubeBottom", "netflixBottom", "syncOffsetMs",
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

$("clear").addEventListener("click", async () => {
  const resp = await chrome.runtime.sendMessage({ type: "jpo:cache-clear" });
  $("clear-result").textContent =
    resp && resp.ok ? "✔ " + (resp.removed || 0) + " entradas borradas" : "✖ error";
});

load();
