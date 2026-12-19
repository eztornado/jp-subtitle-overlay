/* ============================================================
   JP Overlay — diccionario ja→es offline (JMdict, glosas 'spa')
   Carga perezosa de vendor/dict/ja-es.json (≈6 MB) la primera
   vez que se muestra un cue; lookups síncronos a partir de ahí.
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });
  let data = null;
  let loading = null;

  JPO.dict = {
    /** Carga el diccionario (idempotente). Devuelve una promesa. */
    load() {
      if (data) return Promise.resolve(data);
      if (!loading) {
        loading = fetch(chrome.runtime.getURL("vendor/dict/ja-es.json"))
          .then((r) => {
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.json();
          })
          .then((j) => {
            data = j;
            JPO.log?.(
              "diccionario ja→es cargado (" + Object.keys(j).length + " entradas)"
            );
            return j;
          })
          .catch((e) => {
            loading = null;
            JPO.log?.("dict falló: " + (e?.message || e));
            throw e;
          });
      }
      return loading;
    },

    isLoaded() {
      return !!data;
    },

    /** Busca {surface, basic, reading} → [lectura, "glosa; glosa"] o null */
    lookup(token) {
      if (!data || !token) return null;
      const cands = [token.surface, token.basic, token.reading];
      for (const c of cands) {
        if (!c || c === "*" || c === "—") continue;
        const defs = data[c];
        if (defs && defs.length) return defs[0];
      }
      return null;
    },
  };
})();
