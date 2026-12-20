/* ============================================================
   JP Overlay — proveedor de subtítulos de YouTube (world: ISOLATED)
   Modo 1 (API): descarga la pista de timedtext (fmt=json3) y la
               sincroniza con video.currentTime.
   Modo 1b (EN DIRECTO): el json3 crece con la emisión — se re-descarga
               cada 4 s y las cues nuevas se añaden por tStartMs.
   Modo 2 (DOM): si la descarga falla, observa los subtítulos
               nativos activados con CC (.ytp-caption-segment).
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  JPO.providers.youtube = (ui) => {
    // subframes sin reproductor: no arrancar (ads/servicio de youtube)
    if (window !== window.top) {
      const v = document.querySelector("video");
      if (!v) return;
    }
    let cues = []; // {start, end, text}
    let current = "";
    let mode = "api";
    let lastIdx = -1;
    let lastLoadedUrl = "";
    let isLive = false;
    let liveTimer = 0;
    const seenStarts = new Set();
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
    }

    // hueco entre frases: retener un momento antes de limpiar. Si la
    // frase aún espera su traducción, alargar la retención (máx 2
    // extensiones) para dar tiempo a leerla cuando llegue.
    // hueco entre frases: retener la frase el tiempo configurado
    // (holdSeconds, por defecto 5 s) para dar tiempo a leerla. Si el
    // diálogo sigue, la frase nueva llega y el hold se cancela solo.
    // Si aún espera su traducción, extender (máx 2 extensiones de 90 s).
    function scheduleHoldClear() {
      const holdMs = Math.max(
        800,
        ((JPO.settings || {}).holdSeconds ?? 5) * 1000
      );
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
      }, need ? Math.max(holdMs, 1600) : holdMs);
    }

    function parseEvents(data) {
      return (data.events || [])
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
    }

    // EN DIRECTO: añadir solo cues NUEVAS (por tStartMs redondeado)
    function mergeLiveEvents(data) {
      let added = 0;
      for (const e of data.events || []) {
        if (!e.segs) continue;
        const key = Math.round((e.tStartMs || 0) / 100);
        if (seenStarts.has(key)) continue;
        const start = (e.tStartMs || 0) / 1000;
        const text = e.segs
          .map((s) => s.utf8 || "")
          .join("")
          .replace(/\s+/g, " ")
          .trim();
        if (!text) continue;
        seenStarts.add(key);
        cues.push({ start, end: start + (e.dDurationMs || 0) / 1000, text });
        added++;
      }
      if (added) {
        cues.sort((a, b) => a.start - b.start);
        if (cues.length > 2000) cues = cues.slice(-1500); // DVR largo
      }
      return added;
    }

    async function loadFromUrl(baseUrl, isRefetch) {
      let url = baseUrl;
      if (!/[?&]fmt=/.test(url)) url += "&fmt=json3";
      else if (!/[?&]fmt=json3/.test(url))
        url = url.replace(/([?&])fmt=[^&]*/, "$1fmt=json3");
      const r = await fetch(url, { credentials: "omit" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (isLive && isRefetch) {
        const added = mergeLiveEvents(data);
        if (added) {
          // calentar traducciones próximas
          ui.prefetch?.(
            cues.slice(Math.max(0, lastIdx + 1), lastIdx + 11).map((c) => c.text),
            lastIdx
          );
          JPO.log?.(`live: +${added} cues (total ${cues.length})`);
        }
        return;
      }
      cues = parseEvents(data);
      if (isLive) {
        for (const c of cues) seenStarts.add(Math.round(c.start * 100));
        cues.sort((a, b) => a.start - b.start);
      }
      mode = "api";
      current = "";
      lastIdx = -1;
      lastLoadedUrl = baseUrl;
      clearHold();
      ui.resetCue?.(); // pista nueva: vaciar historial
      ui.setNativeSubsHidden?.(true);
      ui.prefetch?.(cues, -1); // calienta las primeras frases
      JPO.log?.(`YouTube: ${cues.length} cues (modo API${isLive ? " · EN DIRECTO" : ""})`);
    }

    async function loadTracks(tracks, isLiveFlag) {
      if (isLiveFlag !== undefined) isLive = !!isLiveFlag;
      const track = pickTrack(tracks);
      if (!track || !track.baseUrl) return;
      try {
        await loadFromUrl(track.baseUrl, false);
        if (isLive && !liveTimer) {
          // EN DIRECTO: re-descargar el json3 cada 4 s (crece con la emisión)
          liveTimer = setInterval(() => {
            if (mode !== "api") return;
            loadFromUrl(lastLoadedUrl, true).catch(() => {});
          }, 4000);
        }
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
      const t = v.currentTime;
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
      if (detail && Array.isArray(detail.tracks))
        loadTracks(detail.tracks, detail.isLive);
    });

    // URLs espiadas por el service worker (webRequest). Defensas:
    //  · solo pistas japonesas (lang=ja o tlang=ja)
    //  · ignorar la última URL ya cargada (anti-bucle)
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "jpo:yt-timedtext-url" && msg.url) {
        if (!/[?&](lang|tlang)=ja/i.test(msg.url)) return;
        if (msg.url === lastLoadedUrl && mode === "api") return;
        loadFromUrl(msg.url, false).then(() => {
          // EN DIRECTO vía espía: activar el refetch también aquí
          if (isLive && !liveTimer) {
            liveTimer = setInterval(() => {
              if (mode !== "api") return;
              loadFromUrl(lastLoadedUrl, true).catch(() => {});
            }, 4000);
          }
        }).catch(() => {
          mode = "dom";
          ui.setNativeSubsHidden?.(false);
          startDomFallback();
        });
      }
    });
  };
})();
