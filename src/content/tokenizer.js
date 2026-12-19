/* ============================================================
   JP Overlay — tokenizador japonés
   Backend 1: kuromoji.js (análisis morfológico completo, offline)
   Backend 2: builtin ligero (solo partículas por regex, sin dependencias)
   ============================================================ */
(() => {
  const JPO = (window.JPO = window.JPO || { providers: {} });

  // ---- utilidades ----
  const toHira = (s) =>
    (s || "").replace(/[\u30A1-\u30F6]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0x60)
    );

  const hasKanji = (s) => /[\u4E00-\u9FFF\u3005]/.test(s || "");

  // categorías de color por POS (ipadic)
  function categoryOf(tok) {
    const pos = tok.pos || "";
    const d1 = tok.pos_detail_1 || "";
    switch (pos) {
      case "名詞":
        return d1 === "形容動詞語幹" ? "adj" : "noun"; // raíces de na-adjetivos
      case "動詞":
        return "verb";
      case "形容詞":
        return "adj";
      case "副詞":
        return "adverb";
      case "助詞":
        return "particle";
      case "助動詞":
        return "aux";
      case "接続詞":
        return "conj";
      case "感動詞":
        return "interj";
      case "記号":
        return "sym";
      case "フィラー":
        return "interj";
      default:
        return "other";
    }
  }

  function mapTokens(tokens) {
    return tokens.map((t) => ({
      surface: t.surface_form,
      cat: categoryOf(t),
      reading: toHira(t.reading) || "",
      basic: t.basic_form || t.surface_form,
      posJa: [t.pos, t.pos_detail_1, t.pos_detail_2].filter(Boolean).join("/"),
    }));
  }

  // ---------- backend builtin (sin kuromoji) ----------
  const PARTICLES = [
    "について", "にとって", "によって", "として", "という", "ので", "のに",
    "から", "まで", "より", "だけ", "ほど", "など", "とか", "なり", "やら",
    "きり", "しか", "ながら", "つつ", "うちに", "まえに", "あとで",
    "は", "が", "を", "に", "へ", "で", "と", "も", "か", "や", "の",
    "ね", "よ", "な", "さ", "ぞ", "わ", "え", "って", "けれど", "けど",
    "でも", "それで", "そして", "また",
  ];
  const ADVERBS = [
    "もう", "まだ", "とても", "すごく", "ちょっと", "やっぱり", "すぐ",
    "きっと", "たぶん", "よく", "だいたい", "あんまり", "ちょっと",
    "少々", "まず", "とりあえず", "ちゃんと", "きちんと",
  ];
  const AUX = ["です", "ます", "ました", "ません", "でした", "だ", "だった", "ない", "たい"];

  const BUILTIN_RULES = [...PARTICLES, ...ADVERBS, ...AUX]
    .sort((a, b) => b.length - a.length)
    .map((w) => ({
      w,
      cat: AUX.includes(w) ? "aux" : ADVERBS.includes(w) ? "adverb" : "particle",
    }));

  function builtinTokenize(text) {
    const out = [];
    let buf = "";
    let i = 0;
    outer: while (i < text.length) {
      for (const r of BUILTIN_RULES) {
        if (text.startsWith(r.w, i)) {
          if (buf) {
            out.push({ surface: buf, cat: "other", reading: "", basic: buf, posJa: "" });
            buf = "";
          }
          out.push({ surface: r.w, cat: r.cat, reading: toHira(r.w), basic: r.w, posJa: "" });
          i += r.w.length;
          continue outer;
        }
      }
      buf += text[i];
      i++;
    }
    if (buf) out.push({ surface: buf, cat: "other", reading: "", basic: buf, posJa: "" });
    return out;
  }

  // ---------- backend kuromoji ----------
  let ktok = null;
  let ktokPromise = null;
  let injectRequested = false;

  async function ensureKuromoji() {
    if (ktok) return ktok;

    // kuromoji.js se inyecta bajo demanda (vía chrome.scripting desde el
    // background) porque no forma parte del bundle base de content scripts.
    if (!window.kuromoji && !injectRequested) {
      injectRequested = true;
      await chrome.runtime.sendMessage({ type: "jpo:inject-kuromoji" });
    }
    if (typeof window.kuromoji !== "function" && !window.kuromoji) {
      throw new Error("kuromoji no disponible (¿ejecutaste setup.sh?)");
    }

    if (!ktokPromise) {
      ktokPromise = new Promise((resolve, reject) => {
        try {
          window.kuromoji
            .builder({ dicPath: chrome.runtime.getURL("vendor/kuromoji/dict") })
            .build((err, tokenizer) => (err ? reject(err) : resolve(tokenizer)));
        } catch (e) {
          reject(e);
        }
      });
      // si falla, permitir reintentar
      ktokPromise.catch(() => (ktokPromise = null));
    }
    ktok = await ktokPromise;
    return ktok;
  }

  // ---------- API pública ----------
  JPO.tokenizer = {
    mode: "builtin",

    /** Carga kuromoji en segundo plano; si falla, queda en modo builtin. */
    async init() {
      try {
        await ensureKuromoji();
        this.mode = "kuromoji";
        JPO.log?.("tokenizador: kuromoji listo");
      } catch (e) {
        this.mode = "builtin";
        JPO.log?.("tokenizador: fallback builtin (" + (e?.message || e) + ")");
      }
      return this.mode;
    },

    /** Devuelve una promesa con los tokens {surface, cat, reading, basic, posJa}. */
    async tokenize(text) {
      if (this.mode === "kuromoji") {
        try {
          const t = await ensureKuromoji();
          return mapTokens(t.tokenize(text));
        } catch (e) {
          this.mode = "builtin";
        }
      }
      return builtinTokenize(text);
    },

    toHira,
    hasKanji,
  };
})();
