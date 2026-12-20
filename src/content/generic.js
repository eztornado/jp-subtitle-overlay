/* ============================================================
   JP Overlay — proveedor GENÉRICO de subtítulos
   Para sitios no soportados específicamente (Crunchyroll, Abema,
   y cualquier HTML5 player). Estrategias en cascada:
     A) textTracks nativos del <video> (WebVTT inyectado por el
        player) — funciona en la mayoría de players HTML5
     B) MutationObserver con selector del usuario o heurística
        (elementos tipo subtítulo sobre el vídeo)
   Publica las frases vía JPO.ui.renderCue como los demás
   proveedores — el resto del pipeline (tokenizado, diccionario,
   motor local) es idéntico.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  const CONTAINER_SEL =
    "[class*='subtitle' i],[class*='caption' i],[class*='cc-' i],[id*='subtitle' i],[data-subtitle],[class*='telop' i],[class*='Telop' i],[class*='caption' i],.plyr__captions,.jw-captions,.vjs-text-track-cue,.shaka-text-container,[class*='subtitle-text' i],[class*='textContainer' i]";

  JPO.providers.generic = (ui) => {
    let videoEl = null;
    let tracks = [];
    let trackHandlers = [];
    let mo = null;
    let moRoot = null;
    let lastText = "";
    let raf = 0;
    let stopped = false;

    const findVideo = () => {
      if (videoEl && videoEl.isConnected) return videoEl;
      const vids = Array.from(document.querySelectorAll("video"));
      videoEl =
        vids.sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)[0] ||
        null;
      return videoEl;
    };

    const emit = (text) => {
      const t = String(text || "").replace(/\s+/g, " ").trim();
      if (!t) return;
      if (t === lastText) return;
      lastText = t;
      ui.renderCue(t);
    };

    // ---- A) textTracks nativos ----
    function scanTracks() {
      const v = findVideo();
      if (!v) return false;
      const list = Array.from(v.textTracks || []);
      if (!list.length) return false;
      // preferir ja; si no, la que tenga cues
      let best =
        list.find((t) => /^ja/i.test(t.language || "")) ||
        list.find((t) => (t.cues && t.cues.length > 0) || false) ||
        list.find((t) => t.kind === "subtitles" || t.kind === "captions") ||
        null;
      if (!best) return false;
      try {
        best.mode = JPO.settings && JPO.settings.hideNativeSubs ? "hidden" : best.mode || "hidden";
      } catch (e) {}
      attachTrack(best);
      // nuevas pistas añadidas después (players dinámicos)
      v.textTracks.addEventListener?.("addtrack", () => scanTracks());
      return true;
    }

    function attachTrack(track) {
      const on = () => {
        if (stopped) return;
        try {
          const cues = track.cues;
          if (!cues || !cues.length) return;
          const active =
            track.activeCues && track.activeCues.length
              ? track.activeCues[track.activeCues.length - 1].text
              : "";
          emit(active);
        } catch (e) {}
      };
      track.addEventListener("cuechange", on);
      track.addEventListener("change", on);
      trackHandlers.push([track, on]);
      on();
      logTracks(track);
    }

    function logTracks(track) {
      try {
        ui.setNativeSubsHidden?.(!!(JPO.settings && JPO.settings.hideNativeSubs));
      } catch (e) {}
    }

    // ---- B) DOM: selector del usuario o heurística ----
    function getUserSelector() {
      try {
        const host = location.hostname.replace(/^www\./, "");
        const sites = (JPO.settings && JPO.settings.customSites) || [];
        const hit = sites.find((s) => host.endsWith(String(s.domain || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")));
        return hit && hit.selector ? String(hit.selector) : "";
      } catch (e) {
        return "";
      }
    }

    function candidateFromNode(node) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (!el) return null;
      // selector del usuario tiene prioridad absoluta
      const sel = getUserSelector();
      if (sel) {
        try {
          const hit = el.closest(sel);
          if (hit) return hit;
        } catch (e) {}
      }
      // heurística: contenedores tipo subtítulo visibles con texto corto
      const cand = el.closest(CONTAINER_SEL) || el;
      if (!cand || cand === document.body) return null;
      const cs = getComputedStyle(cand);
      if (cs.display === "none" || cs.visibility === "hidden") return null;
      const txt = (cand.innerText || "").trim();
      if (!txt || txt.length > 300) return null;
      const r = cand.getBoundingClientRect();
      if (r.width < 40 || r.height < 10) return null;
      // cerca del vídeo (superposición o pantalla inferior)
      const v = findVideo();
      if (v) {
        const vr = v.getBoundingClientRect();
        const overlap =
          r.left < vr.right && r.right > vr.left && r.bottom > vr.top && r.top < vr.bottom;
        if (!overlap && r.top < vr.bottom * 0.5) return null;
      }
      return cand;
    }

    function readDomCue() {
      raf = 0;
      if (stopped) return;
      const sel = getUserSelector();
      let text = "";
      if (sel) {
        try {
          const el = document.querySelector(sel);
          text = el ? (el.innerText || "").trim() : "";
        } catch (e) {}
      } else {
        const el = document.querySelector(CONTAINER_SEL);
        text = el ? (el.innerText || "").trim() : "";
      }
      if (text && text !== lastText) emit(text);
      else if (!text && lastText && !lastTimer) {
        lastTimer = setTimeout(() => {
          lastTimer = 0;
          if (mode === "dom") {
            lastText = "";
            ui.clearCue();
          }
        }, 1200);
      }
    }

    let mode = "scan"; // 'scan' | 'tracks' | 'dom'
    let lastTimer = 0;

    function startDom() {
      if (mo) return;
      mo = new MutationObserver(() => {
        if (raf) return;
        raf = requestAnimationFrame(readDomCue);
      });
      moRoot = document.body;
      mo.observe(moRoot, { childList: true, subtree: true, characterData: true });
      mode = "dom";
      readDomCue();
    }

    function stopDom() {
      if (mo) {
        try { mo.disconnect(); } catch (e) {}
        mo = null;
      }
    }

    // ---- arranque en cascada ----
    function boot() {
      if (stopped) return;
      // A) textTracks (con reintentos: los players las crean tarde)
      let tries = 0;
      const tryTracks = () => {
        if (stopped || mode === "tracks") return;
        tries++;
        if (scanTracks()) {
          mode = "tracks";
          logTracks();
          return;
        }
        if (tries < 20) setTimeout(tryTracks, 2000);
        else if (tries === 20) startDom();
      };
      tryTracks();
      // B) DOM en paralelo siempre listo como red de seguridad
      const mo2 = new MutationObserver(() => {
        if (mode !== "tracks") return;
        const v = findVideo();
        if (!v) return;
        const list = Array.from(v.textTracks || []);
        const t = list.find((x) => x.mode === "hidden" && x.cues && x.cues.length);
        if (t && !trackHandlers.some(([tr]) => tr === t)) {
          attachTrack(t);
          mode = "tracks";
        }
      });
      mo2.observe(document.documentElement, { childList: true, subtree: true });
    }

    // contexto para el diagnóstico
    ui.getContext = () => {
      try {
        if (mode === "tracks") {
          const idx = trackHandlers.findIndex(([tr]) => tr.mode !== "disabled" && tr.cues && tr.cues.length);
          const tr = trackHandlers[idx] && trackHandlers[idx][0];
          if (tr && tr.activeCues && tr.activeCues.length) {
            const i = Array.from(tr.cues).indexOf(tr.activeCues[tr.activeCues.length - 1]);
            const cues = Array.from(tr.cues || []);
            return cues.slice(Math.max(0, i - 2), i).map((c) => c.text);
          }
        }
        return [];
      } catch (e) {
        return [];
      }
    };

    boot();
  };
})();
