# JP Overlay — learn Japanese with Netflix and YouTube

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg) ![Manifest V3](https://img.shields.io/badge/Chromium-Manifest%20V3-34a853.svg)

[Español](README.md) | **English** | [日本語](README.ja.md)

A Chromium extension (Manifest V3) that overlays video subtitles in
**Japanese, tokenized and color-coded by part of speech**, with the
**Spanish translation** shown below in a smaller size. Built for video:
YouTube and Netflix, on any Chromium-based browser (Chrome, Edge, Brave,
Vivaldi, Helium…).

```
┌───────────────────────────────────────────────┐
│ 昨日 友達 と 映画 を 見た        ← blue (previous)
│ 昨日 友達 と 映画 を 見た       ← white + POS colors (current)
│ 今日 は 雨日 だ
│ 明日 も 雨 だろう        ← grey (next)
└───────────────────────────────────────────────┘
```

## Features

| Feature | Details |
|---|---|
| POS colors | nouns (blue), verbs (orange), adjectives (green), particles (lilac), adverbs (yellow), auxiliaries (pink) |
| Tokenizer | **kuromoji** (ipadic), offline, loaded on demand |
| ja→es dictionary | **JMdict** (EDRDG) compiled with Spanish glosses (~79,000 headwords, 6 MB) — offline |
| Per-word tooltip | reading, part of speech, dictionary form and Spanish meaning |
| Optional furigana | hiragana reading above kanji (ruby) |
| Context | 1–2 previous sentences (blue) and the next one (grey), same size, with translation |
| Sentence translation | **Local (WASM, inside the extension)** · Google (no key) · **DeepL** (free key) · LibreTranslate, all cached — **configurable target language: Spanish or English**, **model choice: compact opus-mt or quality NLLB-600M** |
| **No subtitles** | 🎙 **local transcription**: tab audio capture + whisper-small (WASM) → translated to Spanish |
| Sync | automatic calibration on Netflix + manual offset (±5 s); smart phrase retention |
| YouTube | `timedtext` track (json3) + signed URLs spotted via `webRequest`; falls back to player CC |
| Retention | «Retain phrase (s)» configurable (5 s): the overlay keeps the phrase during gaps so you can read it; if dialogue continues, it does not wait |
| Netflix | full **TTML track** captured from `*.nflxvideo.net`; falls back to the `player-timedtext` DOM |
| Native subs | auto-hidden when our own track is available (configurable) |

## Installation

```bash
git clone https://github.com/eztornado/jp-subtitle-overlay.git
cd jp-subtitle-overlay
./setup.sh   # downloads kuromoji + JMdict + the local engine (~285 MB into vendor/)
```

Then: `chrome://extensions` → enable **Developer mode** →
**Load unpacked** → select the folder.

### What gets downloaded, and what if something is missing?

The repo does **not** include dictionaries or models (~285 MB, and
JMdict requires attribution when redistributed): `setup.sh` installs
them from public sources. Nothing needs to be fetched by hand. Every
piece is optional and the extension degrades gracefully:

| Piece | Purpose | If missing… |
|---|---|---|
| kuromoji + ipadic (18 MB) | POS colors | builtin fallback: common particles only |
| JMdict ja-es.json (6 MB) | Spanish meanings in tooltips | tooltips without meanings (reading, POS, base form) |
| transformers.js + ONNX (30 MB) | local engine runtime | no local engine: use Google/DeepL |
| opus-mt ja→en/en→es (230 MB) | offline WebGPU translation | translation via network provider |

You can refresh the dictionary anytime: download the latest `JMdict.gz`
from [EDRDG](http://www.edrdg.org/) and recompile with
`python3 tools/build-dict.py JMdict.gz vendor/dict/ja-es.json`.

## Usage

1. Open a YouTube video **with Japanese subtitles** or Netflix content
   **with Japanese audio/subs** (on Netflix, keep subs enabled: the
   extension hides them and uses them as its calibration clock).
2. The overlay appears over the video, fullscreen included.
3. Hover any word → tooltip with reading, POS and meaning.
4. Everything is configurable in the popup: font size, colors, furigana,
   context lines, translation provider, audio sync…

> 💡 **Tip**: for “Audio sync”, **+2800 ms** is a good starting point that
> usually compensates the pipeline lag (Netflix self-calibrates; the
> manual offset applies on both sites).

### Translation providers

- **Local (recommended)** — the engine runs INSIDE the extension in an
  offscreen document: transformers.js + ONNX. Two engines to choose
  from in the popup («Modelo local» → local model):
  - **Compact · opus-mt** (~230 MB): ja→en + en→es pivot, fast
  - **Quality · NLLB-600M** (~600 MB): **direct ja→es and ja→en**, no
    pivot — better fidelity. Optional pre-download: `./setup.sh --nllb`
    (otherwise it downloads on first selection)

  Generation uses **beam search** (WebGPU), **repetition penalty** and
  no-repeat n-grams — no loops or stuck sentences. The visible sentence
  is translated with the **2 previous sentences as context** (NLLB
  only) to resolve pronouns and Japanese ellipsis. Uses **WebGPU**,
  falls back to CPU/WASM. No network, no accounts. The first
  translation takes a few seconds (model loading).
- **Google (gtx)** — no API key. Unofficial endpoint.
- **DeepL** — 500,000 characters/month for free ([sign up here](https://www.deepl.com/pro-api)).
- **LibreTranslate** — for your own server (note: ja→es is pivoted and
  slow on CPU).

## Architecture

```
jp-subtitle-overlay/
├── manifest.json               # MV3: content scripts + SW + offscreen
├── setup.sh                    # installs every offline dependency
├── tools/build-dict.py         # JMdict.gz → ja-es.json (Spanish glosses)
├── vendor/                     # (not in the repo: built by setup.sh)
│   ├── kuromoji/               # tokenizer + ipadic (18 MB)
│   ├── dict/ja-es.json         # ja→es dictionary (6 MB)
│   ├── transformers/           # transformers.js + ONNX WASM/JSEP (30 MB)
│   └── hf/Xenova/opus-mt-*     # ja→en, en→es q8 models (230 MB)
└── src/
    ├── background/service-worker.js   # translation, webRequest spy, cache
    ├── offscreen/              # LOCAL translation engine (WebGPU/WASM)
    ├── content/
    │   ├── youtube-page.js     # MAIN world: player captionTracks
    │   ├── youtube.js          # timedtext json3 + sync + DOM fallback
    │   ├── netflix.js          # TTML + calibration + DOM fallback
    │   ├── tokenizer.js        # kuromoji + builtin fallback (particles)
    │   ├── dict.js             # lazy ja→es lookups
    │   ├── translator.js       # priority queue + batch prefetch
    │   ├── main.js             # orchestrator + overlay + tooltips
    │   └── overlay.css
    └── popup/                  # settings panel
```

### How it keeps up with the video

- **Prefetch**: once the track loads, upcoming sentences are translated
  in batches ahead of time; by the time a sentence hits the screen, its
  translation is already cached.
- **Priority**: the visible sentence always jumps ahead of the prefetch
  (or aborts it) on every provider.
- **Smart retention**: if a translation is late, the sentence is held
  for up to ~4 s; late arrivals remain readable in the context history.

## Local transcription (videos without subtitles)

For live anime, videos without CC, or any content **without subtitles**
(what Migaku does with its cloud — here 100 % local):

1. Popup → **🎙 Transcribe audio** (permission to capture tab audio)
2. The offscreen consumes the audio (AudioContext 16 kHz, 12 s windows)
   and transcribes it with **whisper-small** (242 MB, WASM, once)
3. Known hallucination filter (「ご視聴ありがとうございました」 etc.)
4. The phrase is translated by the resident engine → **Japanese +
   Spanish in the overlay**, with ~15–30 s latency (live ASR)

> **Abema live anime has no subtitles** (verified: its HLS is video-only)
> — transcription is the only path there.

## Known limitations

- **Netflix**: the TTML track can only be captured while subtitles are
  enabled in the player. Titles with hardened DRM that render subs as
  images can't be captured (commercial extensions solve this with cloud
  ASR; the local alternative would be a whisper-style model — on the
  roadmap).
- **YouTube**: if the track won't download via `timedtext`, enable CC
  and the extension will pick the signed URL on the fly.
- **GPU**: Chromium extension contexts (offscreen, extension pages) do
  **not expose WebGPU** (verified in Chrome and Helium) — the engine runs
  in WASM. The «NLLB on GPU» checkbox is ready for when Chromium enables
  it.
- The Google endpoint is unofficial and may fail occasionally.

## Roadmap

- [x] Local transcription (whisper WASM) for unsubtitled videos
- [ ] Anki cards on word click
- [ ] Known/unknown word highlighting (lightweight SRS)
- [ ] More sites: Disney+, Prime Video…

## Licenses and credits

- Extension code: **MIT**
- **kuromoji.js** — Apache 2.0
- **JMdict/EDICT** — © EDRDG, CC BY-SA 4.0 (attribute properly if you
  redistribute `ja-es.json`)
- **opus-mt** models — CC BY 4.0 (Helsinki-NLP/OPUS), served via ONNX
  (transformers.js)
