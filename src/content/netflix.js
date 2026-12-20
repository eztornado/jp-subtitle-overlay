/* ============================================================
   JP Overlay — proveedor de subtítulos de Netflix (world: ISOLATED)
   Modo 1 (TTML): el service worker espía la red (webRequest) y nos
     envía el XML/TTML completo de la pista (*.nflxvideo.net).
     Sincronización por video.currentTime.
   Modo 2 (DOM): fallback — MutationObserver sobre
     .player-timedtext-text-container.

   AUTOCALIBRACIÓN: el <video> de Netflix no siempre reporta un
   currentTime igual al tiempo presentado (offset del player).
   En modo TTML seguimos observando el DOM de timedtext (aunque
   esté oculto con visibility): cuando Netflix presenta un sub,
   lo casamos con su cue TTML y medimos el offset real (EMA).
   El total aplicado = calibración automática + ajuste manual.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  const CONTAINER_SEL = ".player-timedtext-text-container";
  
  // "00:00:06.360" (o fracción tras ':' para algunos TTML) → segundos
  function toSec(ts) {
    const m = String(ts || "").match(/(\d+):(\d+):(\d+)(?:[.:](\d+))?/);
    if (!m) return 0;
    return (
      +m[1] * 3600 + +m[2] * 60 + +m[3] + (m[4] ? parseFloat("0." + m[4]) : 0)
    );
  }

  function parseTTML(xml) {
    const cues = [];
    try {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      const ps = doc.getElementsByTagNameNS("*", "p");
      for (const p of ps) {
        const begin = p.getAttribute("begin");
        const end = p.getAttribute("end") || p.getAttribute("dur");
        if (!begin || !end) continue;
        const text = (p.textContent || "").replace(/\s+/g, " ").trim();
        if (!text) continue;
        const start = toSec(begin);
        cues.push({
          start,
          end: p.getAttribute("end") ? toSec(end) : start + toSec(end),
          text,
        });
      }
    } catch (e) {
      JPO.log?.("TTML parse falló: " + (e?.message || e));
    }
    return cues;
  }

  const norm = (s) => String(s || "").replace(/\s+/g, "");

  JPO.providers.netflix = (ui) => {
    let cues = [];
    let current = "";
    let mode = "dom"; // 'ttml' | 'dom'
    let lastIdx = -1;
    let raf = 0;
    let holdTimer = 0;
    let holdExtends = 0;
    let calib = 0; // offset de calibración (segundos), EMA

    function clearHold() {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = 0;
      }
      holdExtends = 0;
    }

    // hueco entre frases: retener antes de limpiar; si la frase aún
    // espera su traducción, alargar la retención (máx 2 extensiones)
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

    // offset total aplicado a currentTime para buscar la cue
    function effectiveTime(v) {
      return (
        v.currentTime + calib + (JPO.settings?.syncOffsetMs || 0) / 1000
      );
    }

    // ---- A) TTML completo desde el service worker ----
    // (el SW deduplica las URLs: no se reenvía la misma pista dos veces)
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "jpo:nf-ttml" && msg.xml) {
        const parsed = parseTTML(msg.xml);
        if (parsed.length) {
          cues = parsed;
          current = "";
          lastIdx = -1;
          mode = "ttml";
          clearHold();
          ui.resetCue?.(); // pista nueva: vaciar historial
          ui.setNativeSubsHidden?.(true);
          ui.prefetch?.(cues, -1); // calienta las primeras frases
          JPO.log?.(`Netflix TTML: ${cues.length} cues (modo ${mode})`);
        }
      }
    });

    // ---- B) sincronización por currentTime (+ calibración) ----
    setInterval(() => {
      if (mode !== "ttml") return;
      const v = document.querySelector("video");
      if (!v || !cues.length) return;
      const t = effectiveTime(v);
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
    }, 250);

    // ---- C) DOM: fallback en modo 'dom', reloj de calibración en 'ttml' ----
    // En modo TTML los subs nativos están ocultos (visibility), pero
    // Netflix sigue renderizándolos: los usamos como referencia temporal.
    function onDomChange() {
      raf = 0;
      const el = document.querySelector(CONTAINER_SEL);
      const text = el ? el.innerText.replace(/[ \t]+/g, " ").trim() : "";

      if (mode === "dom") {
        if (text && text !== current) {
          current = text;
          ui.renderCue(text);
        } else if (!text && current) {
          current = "";
          ui.clearCue();
        }
        return;
      }

      // modo ttml: calibrar contra la cue que Netflix está presentando
      if (!text) return;
      const v = document.querySelector("video");
      if (!v) return;
      const n = norm(text);
      const cue = cues.find((c) => {
        const cn = norm(c.text);
        if (cn === n) return true;
        // el DOM puede partir la frase en líneas: comparación por prefijo
        if (n.length >= 6 && (cn.startsWith(n) || n.startsWith(cn)))
          return true;
        return false;
      });
      if (!cue) return;
      const sample = cue.start - v.currentTime; // offset instantáneo
      if (Math.abs(sample) <= 6) {
        // EMA suave: converge y tolera ruido
        calib = calib === 0 ? sample : calib * 0.75 + sample * 0.25;
        JPO.log?.(
          "Netflix calib: " + Math.round(calib * 1000) + " ms (muestra " + Math.round(sample * 1000) + ")"
        );
      }
    }

    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(onDomChange);
    });
    mo.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    JPO.log?.("Netflix: observer de timedtext activo (fallback + calibración)");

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
