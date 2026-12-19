/* ============================================================
   JP Overlay — proveedor de subtítulos de YouTube (world: ISOLATED)
   Modo 1 (API): descarga la pista de timedtext (fmt=json3) y la
               sincroniza con video.currentTime.
   Modo 2 (DOM): si la descarga falla, observa los subtítulos
               nativos activados con CC (.ytp-caption-segment).

   Anti-bucle: el espía webRequest del SW también ve NUESTROS fetch,
   así que solo aceptamos URLs espiadas en japonés y distintas a la
   última cargada. La barra se mantiene ~1.2s en los huecos de
   diálogo (hold) para que no parpadee.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  const HOLD_MS = 1200; // retener la última frase en los huecos

  JPO.providers.youtube = (ui) => {
    let cues = []; // {start, end, text}
    let current = "";
    let mode = "api";
    let lastIdx = -1;
    let lastLoadedUrl = "";
    let domObserver = null;
    let videoEl = null;
    let holdTimer = 0;
    let holdExtends = 0;

    const getVideo = () =>
      videoEl && videoEl.isConnected
        ? videoEl
        : (videoEl = document.querySelector("video"));

    function pickTrack(tracks) {
      const ja = tracks.find((t) => /^ja/i.test(t.langCode || "") && !t.kind);
      const jaAsr = tracks.find((t) => /^ja/i.test(t.langCode || ""));
      return ja || jaAsr || tracks[0];
    }

    function clearHold() {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = 0;
      }
      holdExtends = 0;
    }

    // hueco entre frases: retener un momento antes de limpiar. Si la
    // frase aún espera su traducción, alargar la retención (máx 2
    // extensiones) para dar tiempo a leerla cuando llegue.
    function scheduleHoldClear() {
      const need = !!(ui.holdNeeded && ui.holdNeeded());
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (ui.holdNeeded && ui.holdNeeded() && holdExtends < 2) {
          holdExtends++;
          scheduleHoldClear();
          return;
        }
        holdExtends = 0;
        current = "";
        ui.clearCue();
      }, need ? 1600 : HOLD_MS);
    }

    async function loadFromUrl(baseUrl) {
      let url = baseUrl;
      if (!/[?&]fmt=/.test(url)) url += "&fmt=json3";
      else if (!/[?&]fmt=json3/.test(url))
        url = url.replace(/([?&])fmt=[^&]*/, "$1fmt=json3");
      const r = await fetch(url, { credentials: "omit" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      cues = (data.events || [])
        .filter((e) => e.segs)
        .map((e) => ({
          start: (e.tStartMs || 0) / 1000,
          end: (e.tStartMs || 0) / 1000 + (e.dDurationMs || 0) / 1000,
          text: e.segs
            .map((s) => s.utf8 || "")
            .join("")
            .replace(/\s+/g, " ")
            .trim(),
        }))
        .filter((c) => c.text);
      mode = "api";
      current = "";
      lastIdx = -1;
      lastLoadedUrl = baseUrl;
      clearHold();
      ui.resetCue?.(); // pista nueva: vaciar historial
      ui.setNativeSubsHidden?.(true);
      ui.prefetch?.(cues, -1); // calienta las primeras frases
      JPO.log?.(`YouTube: ${cues.length} cues (modo API)`);
    }

    async function loadTracks(tracks) {
      const track = pickTrack(tracks);
      if (!track || !track.baseUrl) return;
      try {
        await loadFromUrl(track.baseUrl);
      } catch (e) {
        JPO.log?.("timedtext falló (" + (e.message || e) + "), modo DOM");
        mode = "dom";
        ui.setNativeSubsHidden?.(false);
        startDomFallback();
      }
    }

    // ---- sincronización por currentTime ----
    function onTime() {
      if (mode !== "api") return;
      const v = getVideo();
      if (!v || !cues.length) return;
      const t =
        v.currentTime + (JPO.settings?.syncOffsetMs || 0) / 1000;
      let idx = -1;
      for (let i = 0; i < cues.length; i++) {
        if (t >= cues[i].start && t <= cues[i].end) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        clearHold();
        const cue = cues[idx];
        if (cue.text !== current) {
          current = cue.text;
          ui.renderCue(cue.text);
        }
        if (idx !== lastIdx) {
          lastIdx = idx;
          ui.prefetch?.(cues, idx); // traduce por adelantado lo que viene
          ui.setNext?.(idx + 1 < cues.length ? cues[idx + 1].text : null);
        }
      } else if (current && !holdTimer) {
        // hueco entre frases: retener antes de limpiar
        scheduleHoldClear();
      }
    }
    setInterval(onTime, 250);

    // ---- fallback: leer los CC nativos del reproductor ----
    function readDomCue() {
      const els = document.querySelectorAll(".ytp-caption-segment");
      const text = Array.from(els)
        .map((e) => e.textContent)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text && text !== current) {
        current = text;
        ui.renderCue(text);
      } else if (!text && current) {
        current = "";
        ui.clearCue();
      }
    }

    function startDomFallback() {
      if (domObserver) return;
      domObserver = new MutationObserver(() => {
        if (mode === "dom") requestAnimationFrame(readDomCue);
      });
      domObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    // pistas anunciadas por el script MAIN-world
    window.addEventListener("jpo:caption-tracks", (ev) => {
      const detail = ev.detail;
      if (detail && Array.isArray(detail.tracks)) loadTracks(detail.tracks);
    });

    // URLs espiadas por el service worker (webRequest). Defensas:
    //  · solo pistas japonesas (lang=ja o tlang=ja) — si el usuario tiene
    //    los CC en otro idioma, esa pista no nos interesa
    //  · ignorar la última URL ya cargada (anti-bucle)
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "jpo:yt-timedtext-url" && msg.url) {
        if (!/[?&](lang|tlang)=ja/i.test(msg.url)) return;
        if (msg.url === lastLoadedUrl && mode === "api") return;
        loadFromUrl(msg.url).catch(() => {
          mode = "dom";
          ui.setNativeSubsHidden?.(false);
          startDomFallback();
        });
      }
    });

    // frases previas para el contexto del motor local
    ui.getContext = () => {
      if (lastIdx <= 0) return [];
      return cues
        .slice(Math.max(0, lastIdx - 2), lastIdx)
        .map((c) => c.text)
        .filter(Boolean);
    };
  };
})();
