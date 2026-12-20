/* ============================================================
   JP Overlay — traductor
   · RUTA LOCAL: el content script habla DIRECTO con el motor
     (offscreen document) por puerto propio. El SW solo se usa para
     garantizar que el offscreen existe (respuesta inmediata) — así
     ningún job depende de la vida efímera del SW de MV3.
   · RUTA RED (google/deepl/libre): delega en el SW (respuestas
     rápidas) con reintentos.
   · warm(): precarga por adelantado en batches.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  const mem = new Map(); // texto → { lang, tr }
  const pending = new Set();
  const retries = new Map();
  let inFlight = false;
  let urgentBusy = false;

  // ---- puerto al motor local: relé a través del SW. PUERTO FRESCO POR
  // LLAMADA — cachearlo provocaba puertos muertos tras cada recreación
  // del offscreen (los mensajes se tragaban sin error) ----
  let localSeq = 0;
  let gpuHangs = 0; // cuelgues consecutivos con NLLB-GPU → fusible

  function msgFields() {
    const s = JPO.settings || {};
    return {
      provider: s.provider || "google",
      target: s.targetLang || "es",
      localModel: s.localModel || "opus",
      nllbGpu: s.nllbGpu !== false,
      deeplKey: s.deeplKey || "",
      libreUrl: s.libreUrl || "",
      libreKey: s.libreKey || "",
    };
  }

  function localEngineName(fields) {
    if ((fields.localModel || "opus") !== "nllb") return "opus";
    if (fields.nllbGpu === false) return "nllb";
    // fusible: si la GPU crasheó antes, no reintentarla en esta sesión
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get("jpo:nllbGpuFailed", (o) => {
          resolve(o && o["jpo:nllbGpuFailed"] ? "nllb" : "nllb-gpu");
        });
      } catch (e) {
        resolve("nllb-gpu");
      }
    });
  }

  // pide al SW que garantice el offscreen (ping/zombi-curación incluidos)
  // — respuesta INMEDIATA, sin promesas largas pendientes en el SW
  function ensureOffscreenViaSW() {
    return chrome.runtime
      .sendMessage({ type: "jpo:ensure-offscreen" })
      .catch(() => null);
  }

  function askLocal(texts, target, engine, ctx, timeoutMs, urgent) {
    return new Promise(async (resolve) => {
      let settled = false;
      let on = null;
      let timer = 0;
      const done = (v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (on && port) {
          try { port.onMessage.removeListener(on); port.disconnect(); } catch (e) {}
        }
        resolve(v);
      };
      // Timeout INTELIGENTE: si el motor está CARGANDO (loading/
      // starting) NO se le mata — un recreate reiniciaría su carga y
      // crearía el bucle infinito. Solo se recrea un motor muerto.
      let extensions = 0;
      const arm = (ms) => {
        timer = setTimeout(async () => {
          if (settled) return;
          let state = null;
          try {
            const got = await chrome.storage.local.get("jpo:local-status");
            state = got["jpo:local-status"] && got["jpo:local-status"].state;
          } catch (e) {}
          if (
            (state === "loading" || state === "loading-import" || state === "starting") &&
            extensions < 6
          ) {
            extensions++;
            arm(90000); // el motor carga: esperar 90 s más
            return;
          }
          if (engine === "nllb-gpu") {
            gpuHangs++;
            if (gpuHangs >= 2) {
              try {
                chrome.storage.local.set({ "jpo:nllbGpuFailed": true });
              } catch (e) {}
            }
          }
          try {
            chrome.runtime.sendMessage({ type: "jpo:offscreen-recreate" }).catch(() => {});
          } catch (e) {}
          done({ ok: false, error: "motor colgado (timeout " + Math.round(timeoutMs / 1000) + " s" + (state ? " · estado: " + state : "") + ") — offscreen recreado" });
        }, ms);
      };
      arm(timeoutMs);
      try {
        await ensureOffscreenViaSW();
        // relé a través del SW: los content scripts no alcanzan el
        // offscreen directamente (causa raíz del fallo en vídeo).
        // PUERTO FRESCO POR LLAMADA — sin caché de puertos muertos
        const port = chrome.runtime.connect({ name: "jpo-local-relay" });
        port.onDisconnect.addListener(() => {
          done({ ok: false, error: "motor local desconectado" });
        });
        const id = "c" + ++localSeq;
        on = (m) => {
          if (m && m.id === id) {
            gpuHangs = 0;
            done(m);
          }
        };
        port.onMessage.addListener(on);
        port.postMessage({
          id,
          texts,
          target,
          engine,
          ctx: Array.isArray(ctx) ? ctx.slice(-2) : null,
          urgent: !!urgent,
        });
      } catch (e) {
        done({ ok: false, error: String(e?.message || e) });
      }
    });
  }

  // ---- ruta de red (SW, respuestas rápidas) ----
  async function askSW(fields, text, ctx) {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: "jpo:translate",
        text,
        ctx: Array.isArray(ctx) ? ctx.slice(-2) : undefined,
        ...fields,
      });
      if (resp && resp.ok) return resp.text || "";
      JPO.log?.("traducción fallida: " + (resp && resp.error));
      JPO.lastTranslateError = String((resp && resp.error) || "").slice(0, 120);
      return "";
    } catch (e) {
      const msg = String(e?.message || e);
      if (/invalidated|receiving end/i.test(msg)) {
        JPO.invalidated = true;
        JPO.lastTranslateError = "pestaña huérfana — recarga (F5)";
      } else {
        JPO.lastTranslateError = msg.slice(0, 120);
      }
      return "";
    }
  }

  async function pump() {
    if (inFlight || urgentBusy || pending.size === 0) return;
    inFlight = true;
    const texts = [...pending];
    pending.clear();
    const fields = msgFields();
    try {
      if ((fields.provider || "google").toLowerCase() === "local") {
        const engine = await localEngineName(fields);
        const resp = await askLocal(
          texts,
          fields.target,
          engine,
          null,
          180000,
          false
        );
        if (resp && resp.ok && Array.isArray(resp.texts)) {
          resp.texts.forEach((tr, i) => {
            if (tr) {
              mem.set(texts[i], { lang: fields.target, tr });
              retries.delete(texts[i]);
            }
          });
        } else {
          JPO.log?.("batch local fallida: " + (resp && resp.error));
        }
      } else {
        const resp = await chrome.runtime.sendMessage({
          type: "jpo:translate-batch",
          texts,
          ...fields,
        });
        if (resp && resp.ok && Array.isArray(resp.texts)) {
          resp.texts.forEach((tr, i) => {
            if (tr) {
              mem.set(texts[i], { lang: fields.target, tr });
              retries.delete(texts[i]);
            }
          });
        } else {
          JPO.log?.("batch fallida: " + (resp && resp.error));
        }
      }
    } catch (e) {
      JPO.log?.("batch fallida: " + (e?.message || e));
    }
    inFlight = false;
    for (const t of texts) {
      if (mem.has(t)) continue;
      const r = (retries.get(t) || 0) + 1;
      if (r <= 2) {
        retries.set(t, r);
        pending.add(t);
      }
    }
    if (pending.size) pump();
  }

  JPO.translator = {
    /** Urgente: frase visible AHORA. Ruta local directa al motor. */
    async translate(text, ctx) {
      if (!text) return "";
      const fields = msgFields();
      const hit = mem.get(text);
      if (hit && hit.lang === fields.target) return hit.tr;

      // local: relé al motor (los timeouts viven en la pestaña) en
      // CARRERA con el fallback de Google — el primero que traduzca
      // gana; motor sano gana local, motor roto cubre Google en ~4 s
      if ((fields.provider || "google").toLowerCase() === "local") {
        const engine = await localEngineName(fields);
        const localP = (async () => {
          const resp = await askLocal(
            [text],
            fields.target,
            engine,
            ctx,
            150000,
            true
          );
          return resp && resp.ok && resp.texts && resp.texts[0]
            ? resp.texts[0]
            : "";
        })();
        const googleP =
          (JPO.settings || {}).localFallback !== false
            ? (async () => {
                // pequeña espera: prioridad al motor local si responde rápido
                await new Promise((r) => setTimeout(r, 4000));
                return await askSW({ ...fields, provider: "google" }, text, ctx);
              })()
            : new Promise(() => {});
        // primera respuesta NO vacía entre las dos carreras
        const wrapped = [localP, googleP].map(async (p) => {
          const v = await p;
          return v && v.trim() ? v : new Promise(() => {});
        });
        const allEmpty = Promise.all(wrapped).then(() => "");
        try {
          const out = await Promise.race([...wrapped, allEmpty]);
          if (out) {
            mem.set(text, { lang: fields.target, tr: out });
            if (mem.size > 600) mem.delete(mem.keys().next().value);
          }
          return out;
        } finally {
          if (pending.size) pump();
        }
      }

      // red: SW con reintentos
      urgentBusy = true;
      try {
        let out = "";
        for (let attempt = 0; attempt < 3 && !out; attempt++) {
          if (attempt) {
            await new Promise((r) => setTimeout(r, 3000 * attempt));
            if (!chrome.runtime?.id) break;
          }
          out = await askSW(fields, text, ctx);
        }
        if (out) {
          mem.set(text, { lang: fields.target, tr: out });
          pending.delete(text);
          if (mem.size > 600) mem.delete(mem.keys().next().value);
        }
        return out;
      } finally {
        urgentBusy = false;
        if (pending.size) pump();
      }
    },

    cached(text) {
      const target = (JPO.settings || {}).targetLang || "es";
      const hit = mem.get(text);
      return hit && hit.lang === target ? hit.tr : undefined;
    },

    reset() {
      mem.clear();
      pending.clear();
      retries.clear();
    },

    warm(texts) {
      if (!Array.isArray(texts)) return;
      for (const t of texts) {
        if (t && !mem.has(t)) pending.add(t);
      }
      pump();
    },

    /** Arranque ansioso del MOTOR: carga NLLB/opus en el offscreen en
     *  cuanto hay vídeo con proveedor local — sin esperar a la primera
     *  frase. La frase trivial solo dispara requestEngine; su resultado
     *  se cachea. */
    async warmEngine() {
      const fields = msgFields();
      if ((fields.provider || "google").toLowerCase() !== "local") return;
      const engine = await localEngineName(fields);
      askLocal(
        ["おはようございます。"],
        fields.target,
        engine,
        null,
        330000,
        false
      ).catch(() => {});
    },
  };
})();
