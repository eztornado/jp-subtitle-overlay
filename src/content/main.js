/* ============================================================
   JP Overlay — orquestador y UI del recuadro superpuesto
   Recibe cues de JPO.providers.{youtube,netflix} y pinta:
     · línea japonesa tokenizada con colores por POS
     · furigana opcional (ruby)
     · tooltip por token (lectura, categoría, forma base)
     · traducción al español debajo
   ============================================================ */
(() => {
  if (window.__JPO_LOADED__) return;
  window.__JPO_LOADED__ = true;

  const JPO = (window.JPO = window.JPO || { providers: {} });
  JPO.log = (...a) => {
    if (window.JPO_DEBUG) console.debug("[JPO]", ...a);
  };

  const isYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  const isNetflix = /(^|\.)netflix\.com$/.test(location.hostname);

  const POS_ES = {
    noun: "sustantivo",
    verb: "verbo",
    adj: "adjetivo",
    adverb: "adverbio",
    particle: "partícula",
    aux: "auxiliar",
    conj: "conjunción",
    interj: "interjección",
    sym: "símbolo",
    other: "—",
  };

  const DEFAULTS = {
    enabled: true,
    provider: "google", // 'google' | 'deepl' | 'libre'
    deeplKey: "",
    libreUrl: "http://localhost:5000",
    libreKey: "",
    fontSize: 22,
    bgOpacity: 0.72,
    furigana: false,
    showEs: true,
    colors: true,
    dictEs: true, // tooltips con el diccionario ja→es (JMdict)
    hideNativeSubs: true, // ocultar los subs del reproductor cuando hay cues propias
    syncOffsetMs: 0, // ajuste manual de sincronía con el audio (±ms)
    holdSeconds: 5, // retención de la frase en pantalla en los huecos (s)
    historyLines: 1, // frases anteriores visibles (contexto estilo Migaku)
    showNext: true, // mostrar la frase siguiente (adelanto)
    targetLang: "es", // idioma de traducción de las frases: 'es' | 'en'
    youtubeBottom: 60, // px sobre la barra de controles
    netflixBottom: 16, // % de altura del player
  };

  let settings = { ...DEFAULTS };
  let overlay = null;
  let jpEl = null;
  let esEl = null;
  let histEl = null;
  let nextEl = null;
  let nextText = null;
  let nextSig = "";
  let currentKey = null;
  let seq = 0;
  const cache = new Map(); // texto → {tokens, es, pending}
  const historyList = []; // frases anteriores visibles (contexto)
  const esOverride = new Map(); // texto → traducción del motor de transcripción

  // ---------- ajustes ----------
  async function loadSettings() {
    try {
      const got = await chrome.storage.local.get("jpo:settings");
      settings = { ...DEFAULTS, ...(got["jpo:settings"] || {}) };
    } catch (e) {}
    JPO.settings = settings;
  }

  function watchSettings() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes["jpo:settings"]) return;
      const prev = settings;
      settings = { ...DEFAULTS, ...(changes["jpo:settings"].newValue || {}) };
      JPO.settings = settings;

      // cambio de idioma destino o de motor local: invalida las
      // cachés de sesión y el contexto, y fuerza re-traducción de la
      // frase visible (las claves del SW ya separan por idioma/motor)
      const langChanged =
        (prev.targetLang || "es") !== (settings.targetLang || "es");
      const engineChanged =
        (prev.localModel || "opus") !== (settings.localModel || "opus");
      if (langChanged || engineChanged) {
        const wasKey = currentKey;
        if (JPO.translator && JPO.translator.reset) JPO.translator.reset();
        cache.clear();
        historyList.length = 0;
        renderHistory();
        nextSig = ""; // invalida la firma del adelanto
        renderNext(); // repinta sin traducción hasta que llegue la nueva
        currentKey = null;
        applySettings();
        if (settings.enabled && wasKey) renderCue(wasKey);
        if (!settings.enabled) setOverlayVisible(false);
        return;
      }

      applySettings();
      maybeWarmEngine();
      if (settings.enabled && currentKey) renderCue(currentKey);
      if (!settings.enabled) setOverlayVisible(false);
    });
  }

  function applySettings() {
    if (!overlay) return;
    overlay.style.setProperty("--jpo-font-size", settings.fontSize + "px");
    overlay.style.setProperty("--jpo-bg-opacity", String(settings.bgOpacity));
    overlay.classList.toggle("jpo-nocolors", !settings.colors);
    if (isNetflix) overlay.style.bottom = settings.netflixBottom + "%";
    else overlay.style.bottom = settings.youtubeBottom + "px";
    applyNativeSubsHidden();
    renderNext();
  }

  // ---------- ocultación de los subtítulos nativos ----------
  // El proveedor (modo API/TTML) decide *cuándo* pedirlo;
  // el ajuste del usuario decide *si* se aplica.
  let nativeHiddenWanted = false;

  function applyNativeSubsHidden() {
    const active = nativeHiddenWanted && settings.hideNativeSubs !== false;
    document.documentElement.classList.toggle("jpo-hide-subs", active);
  }

  function setNativeSubsHidden(hidden) {
    nativeHiddenWanted = !!hidden;
    applyNativeSubsHidden();
  }

  // ---------- montaje del overlay en el player ----------
  function findPlayerRoot() {
    if (isNetflix) {
      return (
        document.querySelector('div[data-uia="player"]') ||
        document.querySelector(".watch-video--player-view, .watch-video--player-container") ||
        (document.querySelector(".player-timedtext") &&
          document.querySelector(".player-timedtext").closest(".player")) ||
        document.body
      );
    }
    if (isYouTube) {
      return (
        document.querySelector("#movie_player") ||
        document.querySelector(".html5-video-player") ||
        document.body
      );
    }
    return document.body;
  }

  function ensureOverlay() {
    // EN PANTALLA COMPLETA: solo se renderiza el subárbol del elemento
    // fullscreen — el fullscreenchange mueve el overlay dentro; aquí NO
    // re-parentar (devolvería el overlay fuera y desaparecería)
    const fsNow = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsNow && overlay && overlay.isConnected) return;
    if (!isTop && !hasPlayerHere()) return; // subframe sin vídeo: no montar
    const root = findPlayerRoot();
    if (!root) return;

    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "jpo-overlay";
      overlay.className = "jpo-hidden";

      histEl = document.createElement("div");
      histEl.className = "jpo-history";

      const current = document.createElement("div");
      current.className = "jpo-current";

      jpEl = document.createElement("div");
      jpEl.className = "jpo-jp";

      esEl = document.createElement("div");
      esEl.className = "jpo-es jpo-es-empty";

      nextEl = document.createElement("div");
      nextEl.className = "jpo-next";

      current.appendChild(jpEl);
      current.appendChild(esEl);
      overlay.appendChild(histEl);
      overlay.appendChild(current);
      overlay.appendChild(nextEl);
    }

    if (overlay.parentElement !== root) {
      try {
        if (root === document.body) overlay.style.position = 'fixed';
        else overlay.style.position = '';
        root.appendChild(overlay);
      } catch (e) {
        return;
      }
      applySettings();
      renderHistory();
      if (currentKey)
        paint(cache.get(currentKey) || { text: currentKey, tokens: null, es: null });
    }
  }

  function setOverlayVisible(v) {
    if (overlay) overlay.classList.toggle("jpo-hidden", !v);
  }

  // ---------- render de un cue ----------
  // mono=true → sin color POS (para historial/adelanto: color de la zona)
  function buildTokenSpan(t, mono) {
    const span = document.createElement("span");
    span.className = mono ? "jpo-tok" : "jpo-tok jpo-tok-" + t.cat;

    const surface = t.surface || "";
    const reading = t.reading || "";
    const showRuby =
      settings.furigana && reading && surface !== reading &&
      JPO.tokenizer.hasKanji(surface);

    if (showRuby) {
      const ruby = document.createElement("ruby");
      ruby.textContent = surface;
      const rt = document.createElement("rt");
      rt.textContent = reading;
      ruby.appendChild(rt);
      span.appendChild(ruby);
    } else {
      span.textContent = surface;
    }

    const bits = [];
    if (settings.dictEs && JPO.dict) {
      const def = JPO.dict.lookup(t);
      if (def && def[1]) bits.push("📘 " + def[1]);
    }
    if (reading && reading !== surface) bits.push(reading);
    bits.push(POS_ES[t.cat] || "—");
    if (t.basic && t.basic !== surface && t.basic !== "*") bits.push("→ " + t.basic);
    span.dataset.tip = bits.join("\n");

    return span;
  }

  function paint(entry) {
    if (!overlay || !entry) return;
    jpEl.textContent = "";

    const tokens = entry.tokens;
    if (tokens && tokens.length) {
      for (const t of tokens) jpEl.appendChild(buildTokenSpan(t));
    } else {
      jpEl.textContent = entry.text; // aún sin tokenizar: texto plano
    }

    if (!settings.showEs) {
      esEl.className = "jpo-es jpo-es-empty";
    } else if (esOverride.get(entry.text)) {
      esEl.className = "jpo-es";
      esEl.textContent = esOverride.get(entry.text);
    } else if (entry.es) {
      esEl.className = "jpo-es";
      esEl.textContent = entry.es;
    } else if (entry.err) {
      esEl.className = "jpo-es";
      esEl.textContent = "⚠ " + entry.err;
    } else if (JPO.invalidated) {
      // content script huérfano: la extensión se recargó con la
      // pestaña abierta — sin reconexión posible
      esEl.className = "jpo-es";
      esEl.textContent =
        "⚠ Recarga esta página (F5) para reconectar la extensión";
    } else if (entry.pending) {
      esEl.className = "jpo-es jpo-es-loading";
      esEl.textContent = "";
    } else {
      esEl.className = "jpo-es jpo-es-empty";
      esEl.textContent = "";
    }
    setOverlayVisible(settings.enabled);
    renderHistory();
  }

  // ---------- historial de contexto (estilo Migaku) ----------
  function renderHistory() {
    if (!histEl) return;
    histEl.textContent = "";
    const n = settings.historyLines | 0;
    if (!n) return;
    for (const h of historyList.slice(-n)) {
      const div = document.createElement("div");
      div.className = "jpo-h-entry";

      const jp = document.createElement("div");
      jp.className = "jpo-jp";
      const tokens = h.entry && h.entry.tokens;
      if (tokens && tokens.length) {
        for (const t of tokens) jp.appendChild(buildTokenSpan(t, true));
      } else {
        jp.textContent = h.text;
      }

      const es = document.createElement("div");
      if (h.entry && h.entry.es) {
        es.className = "jpo-es";
        es.textContent = h.entry.es;
      } else {
        es.className = "jpo-es jpo-es-empty";
      }

      div.appendChild(jp);
      div.appendChild(es);
      histEl.appendChild(div);
    }
  }

  // pintar la ES directamente en el overlay (usado por el flujo de
  // transcripción; se expone en JPO.ui.setEs AL FINAL, cuando JPO.ui
  // ya existe — attacharlo aquí moría main.js entero)
  const setEs = (text, es) => {
    if (!esEl) return;
    esEl.className = "jpo-es" + (es ? "" : " jpo-es-empty");
    esEl.textContent = es || "";
  };

  // ---------- frase siguiente (adelanto) ----------
  function setNext(text) {
    nextText = text || null;
    renderNext();
    // ADELANTO: lanzar YA la traducción de la frase siguiente por la
    // carrera (local + google en paralelo) — el adelanto se pinta ya
    // traducido en ≤4 s aunque el motor esté cargando o tarde
    if (text && settings.showEs && JPO.translator) {
      JPO.translator.translate(text, getContextFor()).catch(() => {});
    }
  }

  function renderNext() {
    if (!nextEl) return;
    const text = settings.showNext ? nextText : null;
    if (!text) {
      if (nextSig !== "") {
        nextEl.textContent = "";
        nextSig = "";
      }
      return;
    }
    const entry = cache.get(text);
    const es = (entry && entry.es) || (JPO.translator && JPO.translator.cached(text)) || "";
    const tokens = entry && entry.tokens;
    const sig = text + "│" + es + "│" + (tokens ? tokens.length : 0);
    if (sig === nextSig) return;
    nextSig = sig;
    nextEl.textContent = "";

    const jp = document.createElement("div");
    jp.className = "jpo-jp";
    if (tokens && tokens.length) {
      for (const t of tokens) jp.appendChild(buildTokenSpan(t, true));
    } else {
      jp.textContent = text;
      // tokeniza en segundo plano para colorearla
      JPO.tokenizer
        .tokenize(text)
        .then((toks) => {
          if (toks && nextText === text && nextEl.contains(jp)) {
            jp.textContent = "";
            for (const t of toks) jp.appendChild(buildTokenSpan(t, true));
          }
        })
        .catch(() => {});
    }

    const es2 = document.createElement("div");
    es2.className = "jpo-es" + (es ? "" : " jpo-es-empty");
    es2.textContent = es || "";

    nextEl.appendChild(jp);
    nextEl.appendChild(es2);
  }

  // ---------- transcripción (whisper local): frases jp+es del motor ----------
  // (esOverride declarado arriba, junto a las demás variables de estado)
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === "jpo:caption") {
      if (msg.jp) ui.renderCue(msg.jp);
      if (msg.es != null) {
        esOverride.set(msg.jp, msg.es);
        if (currentKey === msg.jp) {
          const e = cache.get(msg.jp);
          if (e) { e.es = msg.es; e.pending = false; paint(e); }
        }
      }
      sendResponse({ ok: true });
    }
  });

  // ---------- publicar el estado de la pestaña (diagnóstico) ----------
  let lastTabPublish = 0;
  function publishTabStatus() {
    const now = Date.now();
    if (now - lastTabPublish < 1500) return; // throttle
    lastTabPublish = now;
    try {
      chrome.storage.local.set({
        "jpo:tab-status": {
          provider: settings.provider,
          model: settings.localModel || "opus",
          showEs: !!settings.showEs,
          enabled: !!settings.enabled,
          cues: cache.size,
          current: currentKey ? String(currentKey).slice(0, 40) : null,
          invalidated: !!JPO.invalidated,
          lastError: JPO.lastTranslateError || null,
          ts: now,
        },
      });
    } catch (e) {}
  }

  async function renderCue(text) {
    if (!text) return;
    if (!settings.enabled) {
      currentKey = text;
      return;
    }
    if (text === currentKey) {
      const e = cache.get(text);
      if (e && !e.pending) paint(e);
      return;
    }

    // la frase anterior pasa al historial de contexto
    if (currentKey && (settings.historyLines | 0) > 0) {
      historyList.push({
        text: currentKey,
        entry:
          cache.get(currentKey) ||
          { text: currentKey, tokens: null, es: null, pending: false },
      });
      while (historyList.length > 2) historyList.shift();
    }

    currentKey = text;
    const my = ++seq;
    publishTabStatus();

    let entry = cache.get(text);
    if (!entry) {
      entry = { text, tokens: null, es: null, pending: true };
      cache.set(text, entry);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
    }

    ensureOverlay();
    paint(entry);
    if (!entry.pending) return;

    const [tokens, es] = await Promise.all([
      JPO.tokenizer.tokenize(text).catch(() => null),
      settings.showEs
        ? JPO.translator.translate(text, getContextFor())
        : "",
    ]);

    entry.tokens = tokens || [];
    entry.es = es || "";
    entry.pending = false;
    if (!entry.es) entry.err = JPO.lastTranslateError || "traducción vacía";
    publishTabStatus();

    // si es la actual, repíntala; si ya pasó al historial, actualízalo
    if (seq === my && currentKey === text) paint(entry);
    else renderHistory();
  }

  function clearCue() {
    currentKey = null;
    setOverlayVisible(false);
  }

  // reinicio (pista/episodio nuevo): vaciar historial y overlay
  function resetCue() {
    historyList.length = 0;
    renderHistory();
    nextText = null;
    renderNext();
    clearCue();
  }

  // ¿la frase actual sigue esperando su traducción? (para el hold)
  function holdNeeded() {
    if (!settings.showEs) return false;
    const e = currentKey && cache.get(currentKey);
    return !!(e && e.pending);
  }

  // ---------- precarga de traducciones (seguir el ritmo del vídeo) ----------
  // Pide por adelantado las 8 frases siguientes en una sola batch.
  function prefetch(cues, idx) {
    if (!settings.showEs || !Array.isArray(cues) || !JPO.translator) return;
    const texts = [];
    for (let i = idx + 1; i <= idx + 10 && i < cues.length; i++) {
      const t = cues[i] && cues[i].text;
      if (t && !cache.has(t)) texts.push(t);
    }
    if (texts.length) JPO.translator.warm(texts);
  }

  // frases previas para dar contexto al motor local (lo asigna el
  // provider activo; devuelve hasta 2 frases anteriores a la actual)
  function getContextFor() {
    try {
      const ctx = JPO.ui.getContext && JPO.ui.getContext();
      return Array.isArray(ctx) ? ctx.slice(-2).filter(Boolean) : [];
    } catch (e) {
      return [];
    }
  }

  // ---------- API para los proveedores ----------
  JPO.ui = {
    renderCue,
    clearCue,
    resetCue,
    setNext,
    holdNeeded,
    ensureOverlay,
    setNativeSubsHidden,
    prefetch,
    getContext: null,
    setEs: (text, es) => {
      esOverride.set(text, es || "");
      if (currentKey === text) setEs(es || "");
    },
  };

  // ---------- arranque ----------
  // arranque ansioso del motor local: en cuanto hay vídeo con
  // proveedor local, NLLB/opus se carga en segundo plano (60-150 s)
  // para que la primera frase real ya salga traducida al instante
  function maybeWarmEngine() {
    if (settings.enabled && (settings.provider || "google").toLowerCase() === "local") {
      JPO.translator?.warmEngine?.();
    }
  }

  // GUARDA DE SUBFRAMES: con all_frames los scripts se inyectan en
  // TODOS los iframes de youtube (ads/servicio) — cada uno montaría
  // overlay, kuromoji y el relay; solo activarse en frames con
  // reproductor real (el top frame o un frame con <video>)
  const isTop = window === window.top;
  const hasPlayerHere = () =>
    !!document.querySelector("video") || !!document.getElementById("movie_player");

  async function init() {
    if (!isTop && !hasPlayerHere()) return; // subframe irrelevante
    await loadSettings();
    ensureOverlay();
    maybeWarmEngine();

    // tokenizador en segundo plano (no bloquea; builtin mientras carga)
    JPO.tokenizer.init().then(() => {
      // re-tokeniza y re-pinta el cue actual con POS correctas
      if (currentKey) {
        const e = cache.get(currentKey);
        if (e) {
          JPO.tokenizer.tokenize(currentKey).then((toks) => {
            if (toks && currentKey === e.text) {
              e.tokens = toks;
              paint(e);
            }
          });
        }
      }
    });

    // diccionario ja→es perezoso: glosas en el tooltip al terminar
    if (settings.dictEs && JPO.dict) {
      JPO.dict.load()
        .then(() => {
          if (currentKey) {
            const e = cache.get(currentKey);
            if (e) paint(e);
          }
        })
        .catch(() => {});
    }

    if (isYouTube && JPO.providers.youtube) JPO.providers.youtube(JPO.ui);
    else if (isNetflix && JPO.providers.netflix) JPO.providers.netflix(JPO.ui);
    else if (JPO.providers.generic) {
      // cualquier otro sitio soportado (crunchyroll, abema, dominios
      // personalizados): proveedor genérico textTracks + DOM
      JPO.providers.generic(JPO.ui);
    }

    watchSettings();

    // re-montar el overlay si el player se regenera (SPA)
    setInterval(() => {
      if (!settings.enabled) return;
      if (!overlay || !overlay.isConnected) ensureOverlay();
    }, 2000);

    // PANTALLA COMPLETA (cualquier sitio: abema, crunchyroll…): mover
    // el overlay DENTRO del elemento fullscreen (fuera de ese subárbol
    // no se renderiza) y devolverlo a su sitio al salir
    const onFsChange = () => {
      if (!overlay) return;
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      if (fs) {
        if (overlay.parentElement !== fs) {
          try {
            fs.appendChild(overlay);
            overlay.style.position = 'fixed';
          } catch (e) {}
        }
      } else {
        const root = findPlayerRoot();
        if (root && overlay.parentElement !== root) {
          try {
            root.appendChild(overlay);
            applySettings();
          } catch (e) {}
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);

    // refresco suave del adelanto (su traducción llega por la carrera)
    setInterval(() => {
      if (nextText && settings.showNext) renderNext();
    }, 800);

    JPO.log?.("JP Overlay iniciado en " + location.hostname);
  }

  init();
})();
