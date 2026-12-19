/* ============================================================
   JP Overlay — traductor con precarga (delega en el service worker)
   · translate(text): petición urgente para la frase ACTUAL.
   · warm(texts[]):   precarga por adelantado de las frases
     siguientes, agrupadas en UNA petición batch — así el overlay
     sigue el ritmo del vídeo (la traducción ya está hecha cuando
     llega la frase). Drena en segundo lugar, una batch en vuelo.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  const mem = new Map(); // caché de sesión: texto → { lang, tr }
  const pending = new Set(); // en cola para la siguiente batch
  const retries = new Map(); // texto → reintentos consumidos
  let inFlight = false;
  let urgentBusy = false; // hay una traducción de la frase ACTUAL en vuelo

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

  async function askSW(text, ctx) {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: "jpo:translate",
        text,
        ctx: Array.isArray(ctx) ? ctx.slice(-2) : undefined,
        ...msgFields(),
      });
      if (resp && resp.ok) return resp.text || "";
      JPO.log?.("traducción fallida: " + (resp && resp.error));
      JPO.lastTranslateError = String((resp && resp.error) || "").slice(0, 120);
      return "";
    } catch (e) {
      // extensión recargada con la pestaña vieja abierta: el content
      // script queda huérfano y todos los mensajes fallan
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
    // la frase ACTUAL tiene prioridad absoluta: no lanzar la precarga
    // mientras aquella esté en vuelo (evita que una batch de 8 frases
    // bloquee la visible en servidores que procesan en serie)
    if (inFlight || urgentBusy || pending.size === 0) return;
    inFlight = true;
    const texts = [...pending];
    pending.clear();
    const fields = msgFields(); // target vigente al lanzar la batch
    let aborted = false;
    try {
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
        aborted = /abor/i.test(String(resp && resp.error));
        JPO.log?.("batch fallida: " + (resp && resp.error));
      }
    } catch (e) {
      aborted = /abor/i.test(String(e && e.message));
      JPO.log?.("batch fallida: " + (e?.message || e));
    }
    inFlight = false;

    // si la batch fue abortada (prioridad de la frase visible) o falló,
    // re-encolar lo no traducido; el abort no consume reintentos
    for (const t of texts) {
      if (mem.has(t)) continue;
      if (aborted) {
        pending.add(t);
      } else {
        const r = (retries.get(t) || 0) + 1;
        if (r <= 2) {
          retries.set(t, r);
          pending.add(t);
        }
      }
    }
    if (pending.size) pump(); // drenar lo acumulado mientras volaba
  }

  JPO.translator = {
    /** Urgente: para la frase que se está mostrando AHORA.
     *  ctx: hasta 2 frases previas — el motor local las usa como
     *  contexto. Reintenta 2 veces: la primera carga de NLLB en GPU
     *  puede superar el timeout del SW; tras cargar responde al instante. */
    async translate(text, ctx) {
      if (!text) return "";
      const fields = msgFields();
      const hit = mem.get(text);
      if (hit && hit.lang === fields.target) return hit.tr;
      urgentBusy = true;
      try {
        let out = "";
        for (let attempt = 0; attempt < 3 && !out; attempt++) {
          if (attempt) {
            await new Promise((r) => setTimeout(r, 3000 * attempt));
            if (!chrome.runtime?.id) break; // extensión recargada
          }
          out = await askSW(text, ctx);
        }
        if (out) {
          mem.set(text, { lang: fields.target, tr: out });
          pending.delete(text); // ya resuelta, no la re-pida la batch
          if (mem.size > 600) mem.delete(mem.keys().next().value);
        }
        return out;
      } finally {
        urgentBusy = false;
        if (pending.size) pump(); // ahora sí, drena la precarga
      }
    },

    /** Traducción ya resuelta en caché de sesión (o undefined). */
    cached(text) {
      const target = (JPO.settings || {}).targetLang || "es";
      const hit = mem.get(text);
      return hit && hit.lang === target ? hit.tr : undefined;
    },

    /** Vacía la caché de sesión (p. ej. al cambiar el idioma destino). */
    reset() {
      mem.clear();
      pending.clear();
      retries.clear();
    },

    /** Precarga: frases futuras en una sola petición batch. */
    warm(texts) {
      if (!Array.isArray(texts)) return;
      for (const t of texts) {
        if (t && !mem.has(t)) pending.add(t);
      }
      pump();
    },
  };
})();
