#!/usr/bin/env bash
# =============================================================
# JP Overlay — instalación de dependencias offline
#
#   · kuromoji.js + ipadic               (tokenizador POS japonés)
#   · JMdict → vendor/dict/ja-es.json    (diccionario ja→es)
#   · transformers.js + ONNX WASM        (motor de traducción local)
#   · opus-mt ja→en y en→es (q8)         (modelos ~200 MB)
#
# El motor local corre DENTRO de la extensión (offscreen document):
# WebGPU en tu GTX 1650, fallback WASM/CPU. Sin servidores externos.
#
# Requisitos: curl, tar, python3
# =============================================================
set -euo pipefail
cd "$(dirname "$0")"

TMPROOT=$(mktemp -d)
trap 'rm -rf "$TMPROOT"' EXIT

KUROMOJI_VER=0.1.2
JMDICT_URL="http://ftp.edrdg.org/pub/Nihongo/JMdict.gz"

# ---------- 1) kuromoji ----------
if [ ! -f vendor/kuromoji/kuromoji.js ] || [ -z "$(ls -A vendor/kuromoji/dict 2>/dev/null || true)" ]; then
  echo "→ descargando kuromoji ${KUROMOJI_VER}…"
  curl -fsSL "https://registry.npmjs.org/kuromoji/-/kuromoji-${KUROMOJI_VER}.tgz" -o "$TMPROOT/kuromoji.tgz"
  tar -xzf "$TMPROOT/kuromoji.tgz" -C "$TMPROOT"
  mkdir -p vendor/kuromoji/dict
  cp "$TMPROOT/package/build/kuromoji.js" vendor/kuromoji/
  cp "$TMPROOT"/package/dict/*.dat.gz vendor/kuromoji/dict/
  echo "✔ kuromoji instalado ($(du -sh vendor/kuromoji | cut -f1))"
else
  echo "· kuromoji ya está instalado"
fi

# ---------- 2) diccionario ja→es (JMdict) ----------
if [ ! -f vendor/dict/ja-es.json ]; then
  echo "→ descargando JMdict (glosas en español)…"
  curl -fsSL "$JMDICT_URL" -o "$TMPROOT/JMdict.gz"
  python3 tools/build-dict.py "$TMPROOT/JMdict.gz" vendor/dict/ja-es.json
else
  echo "· diccionario ja→es ya está compilado ($(du -sh vendor/dict/ja-es.json | cut -f1))"
fi

# ---------- 3) transformers.js (motor de inferencia ONNX) ----------
# v3.7.6: el dist incluye el WASM de ONNX Runtime (jsep: WebGPU + CPU)
TRANSFORMERS_VER=3.7.6
if [ ! -f vendor/transformers/transformers.min.js ] || [ ! -f vendor/transformers/ort-wasm-simd-threaded.jsep.wasm ]; then
  echo "→ descargando @huggingface/transformers v${TRANSFORMERS_VER}…"
  curl -fsSL "https://registry.npmjs.org/@huggingface/transformers/-/transformers-${TRANSFORMERS_VER}.tgz" -o "$TMPROOT/transformers.tgz"
  tar -xzf "$TMPROOT/transformers.tgz" -C "$TMPROOT"
  mkdir -p vendor/transformers
  cp "$TMPROOT"/package/dist/* vendor/transformers/
  rm -f vendor/transformers/*.map
  echo "✔ transformers.js instalado ($(du -sh vendor/transformers | cut -f1))"
else
  echo "· transformers.js ya está instalado"
fi

# ---------- 4) modelos de traducción (opus-mt cuantizados) ----------
# valida que un modelo esté completo: ONNX + configs + tokenizer
modelo_completo() {
  local dir="$1"
  [ -f "$dir/onnx/encoder_model_quantized.onnx" ] &&
  [ -f "$dir/onnx/decoder_model_merged_quantized.onnx" ] &&
  [ -f "$dir/config.json" ] &&
  [ -f "$dir/tokenizer.json" ]
}

fetch_model() {
  local repo="$1"
  local name
  name=$(basename "$repo")
  local dir="vendor/hf/Xenova/$name"
  if modelo_completo "$dir"; then
    echo "· $name ya está descargado"
    return 0
  fi
  echo "→ descargando $repo (solo ficheros cuantizados)…"
  mkdir -p "$dir/onnx"
  # Descargas en SUBSHELL: `set +e` es local al subshell y no puede
  # filtrarse al resto del script aunque haya un return temprano
  # (Kody: un fallo no debe dejar errexit desactivado para
  # download_fp16/mkdir/du posteriores).
  local total
  total=$( (
    set +e
    curl -fsSL --retry 2 "https://huggingface.co/$repo/resolve/main/onnx/encoder_model_quantized.onnx" -o "$dir/onnx/encoder_model_quantized.onnx"
    curl -fsSL --retry 2 "https://huggingface.co/$repo/resolve/main/onnx/decoder_model_merged_quantized.onnx" -o "$dir/onnx/decoder_model_merged_quantized.onnx"
    curl -fsSL "https://huggingface.co/api/models/$repo" | python3 -c "
import json,sys
for f in json.load(sys.stdin)['siblings']:
    n = f['rfilename']
    if not n.startswith('onnx/'):
        print(n)
" 2>/dev/null > "$TMPROOT/$name.files.txt"
    n=2
    while read -r f; do
      [ -z "$f" ] && continue
      mkdir -p "$dir/$(dirname "$f")"
      curl -fsSL --retry 2 "https://huggingface.co/$repo/resolve/main/$f" -o "$dir/$f" && n=$((n+1))
    done < "$TMPROOT/$name.files.txt"
    echo "$n"
  ) )
  # Validación completa (no solo ONNX): si falló el listado JSON o
  # falta config/tokenizer, el modelo NO está listo — transformers.js
  # lo re-descargaría o fallaría al cargar
  if ! modelo_completo "$dir" || [ ! -s "$TMPROOT/$name.files.txt" ]; then
    rm -rf "$dir"
    echo "✖ $name NO instalado (fallo de red, 404 o listado incompleto) — reintenta: ./setup.sh"
    return 0
  fi
  echo "✔ $name listo ($total ficheros, $(du -sh "$dir" | cut -f1))"
  return 0
}

fetch_model "Xenova/opus-mt-ja-en"
fetch_model "Xenova/opus-mt-en-es"

# NLLB-600M (opcional): mejor calidad, ja→es directo. También se puede
# activar desde el popup sin ejecutar esto — se descargará solo con
# barra de progreso la primera vez.
fetch_model "Xenova/nllb-200-distilled-600M"

# whisper-small (242 MB): transcripción local para vídeos sin subtítulos
# (sin esto, la primera pulsación de «🎙 Transcribir el audio» bajaría
# 242 MB de HuggingFace en vez de usar el modelo local)
fetch_model "Xenova/whisper-small"

# Variantes fp16 para WebGPU (los q8/int8 cuelgan en algunos GPUs)
download_fp16() {
  local repo="$1" name; name=$(basename "$repo")
  local dir="vendor/hf/$repo/onnx"
  mkdir -p "$dir"
  for f in encoder_model_fp16 decoder_model_merged_fp16; do
    if [ ! -f "$dir/$f.onnx" ]; then
      echo "→ $name/$f.onnx"
      curl -fsSL --retry 2 "https://huggingface.co/$repo/resolve/main/onnx/$f.onnx" -o "$dir/$f.onnx" \
        && echo "   ✔ $(du -h "$dir/$f.onnx" | cut -f1)" || echo "   ✖ fallo"
    else
      echo "· $name/$f ya está"
    fi
  done
}
if [ "${1:-}" = "--gpu" ] || [ "${1:-}" = "--all" ]; then
  download_fp16 "Xenova/nllb-200-distilled-600M"
  download_fp16 "Xenova/opus-mt-ja-en"
  download_fp16 "Xenova/opus-mt-en-es"
else
  echo "· variantes fp16 para GPU omitidas (opcional: ./setup.sh --gpu)"
fi

echo
echo "✔ Listo. Carga la carpeta como extensión desempaquetada:"
echo "   chrome://extensions → Modo de desarrollador → Cargar descomprimida → selecciona esta carpeta"
echo
echo "En el popup de la extensión, elige el proveedor “Local (WebGPU, sin red)”."
echo "La primera traducción tarda unos segundos (carga de modelos); después vuela."
