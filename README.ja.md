# JP Overlay — Netflix・YouTube で日本語を学ぶ

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg) ![Manifest V3](https://img.shields.io/badge/Chromium-Manifest%20V3-34a853.svg)

[日本語] | [Español](README.md) | **English**

Chromium 系ブラウザ（Chrome・Edge・Brave・Vivaldi・Helium など）向けの拡張機能（Manifest V3）。動画の日本語字幕を**品詞ごとに色分けしたオーバーレイ**で表示し、その下に小さく**スペイン語訳**を添えます。YouTube と Netflix 向けに設計されています。

```
┌───────────────────────────────────────────────┐
│ 昨日 友達 と 映画 を 見た        ← 青（前の文）
│ 昨日 友達 と 映画 を 見た       ← 白＋品詞カラー（現在の文）
│ 今日 は 雨日 だ
│ 明日 も 雨 だろう        ← グレー（次の文）
└───────────────────────────────────────────────┘
```

## 特徴

| 機能 | 詳細 |
|---|---|
| 品詞の色分け | 名詞（青）・動詞（オレンジ）・形容詞（緑）・助詞（紫）・副詞（黄）・助動詞（ピンク） |
| 形態素解析 | **kuromoji**（ipadic）をオフラインで実行、必要時にロード |
| 和西辞書 | **JMdict**（EDRDG）のスペイン語訳をコンパイル（約 79,000 見出し・6 MB）— 完全オフライン |
| 単語ツールチップ | 読み・品詞・辞書形・スペイン語の意味 |
| ルビ（オプション） | 漢字の上にひらがなの読み |
| 文脈表示 | 前の 1〜2 文（青）と次の文（グレー）を同じ大きさで、訳付き |
| 文の翻訳 | **ローカル（WASM・拡張機能内）**・Google・DeepL・LibreTranslate、キャッシュ付き — **翻訳先はスペイン語／英語から選択**、**モデルも opus-mt（コンパクト）／NLLB-600M（高品質）から選択** |
| **字幕なしの動画** | 🎙 **ローカル音声認識**: タブの音声をキャプチャ + whisper-small（WASM）→ スペイン語へ翻訳 |
| 同期 | Netflix では自動キャリブレーション＋手動オフセット（±5 秒）、表示保持の賢い制御 |
| YouTube | `timedtext`（json3）を取得し `video.currentTime` と同期。`webRequest` で署名済み URL を捕捉。プレーヤー字幕へのフォールバック付き |
| 保持時間 | 「フレーズ保持（秒）」設定（既定 5 秒）: 会話の隙間でフレーズを保持して読める。会話が続く場合は待たない |
| Netflix | `*.nflxvideo.net` から **TTML トラック全体**を捕捉。`player-timedtext` DOM へのフォールバック付き |
| 字幕の非表示 | 独自トラック取得時はネイティブ字幕を自動的に隠します（設定可能） |

## インストール

```bash
git clone https://github.com/eztornado/jp-subtitle-overlay.git
cd jp-subtitle-overlay
./setup.sh   # kuromoji + JMdict + ローカル翻訳エンジンをダウンロード（約 285 MB）
```

その後：`chrome://extensions` → **デベロッパーモード**を有効化 →
**パッケージ化されていない拡張機能を読み込む** → このフォルダを選択。

### 何がダウンロードされ、欠けていたらどうなる？

このリポジトリには辞書やモデルは**含まれません**（約 285 MB、
さらに JMdict は再配布時に帰属表示が必要）。`setup.sh` が公開ソースから
すべてインストールします。手動で入手するものはありません。各パーツは
オプションで、欠けても段階的に縮退します：

| パーツ | 役割 | 欠けている場合… |
|---|---|---|
| kuromoji + ipadic（18 MB） | 品詞の色分け | 組み込みフォールバック：よくある助詞のみ色分け |
| JMdict ja-es.json（6 MB） | ツールチップのスペイン語訳 | 意味なし（読み・品詞・辞書形は表示） |
| transformers.js + ONNX（30 MB） | ローカルエンジンの実行環境 | ローカルエンジンなし：Google/DeepL を使用 |
| opus-mt ja→en/en→es（230 MB） | WebGPU によるオフライン翻訳 | ネットワーク経由の翻訳 |

辞書はいつでも更新できます：[EDRDG](http://www.edrdg.org/) から最新の
`JMdict.gz` を取得し、`python3 tools/build-dict.py JMdict.gz
vendor/dict/ja-es.json` で再コンパイル。

## 使い方

1. **日本語字幕付きの YouTube 動画**、または**日本語音声・字幕の Netflix 作品**を開く
   （Netflix では字幕をオンのままにしてください。拡張機能が自動的に隠し、
   キャリブレーション用の基準として使います）。
2. 動画の上にオーバーレイが表示されます（フルスクリーンでも OK）。
3. 単語にカーソルを合わせると、読み・品詞・意味のツールチップが出ます。
4. ポップアップからすべて設定可能：文字サイズ・色・ルビ・文脈行数・
   翻訳プロバイダー・音声との同期など。

> 💡 **ヒント**：「音声との同期」は **+2800 ms** から始めるのがおすすめです
> （パイプラインの遅延をよく補正します。Netflix は自動キャリブレーション
> 付きで、手動オフセットは両サイトに適用されます）。

### 翻訳プロバイダー

- **ローカル（推奨）** — 翻訳エンジンは拡張機能の内部（offscreen document）で
  動作：transformers.js + ONNX。ポップアップで 2 つのエンジンから選択できます：
  - **コンパクト · opus-mt**（約 230 MB）：ja→en + en→es の中継、高速
  - **高品質 · NLLB-600M**（約 600 MB）：**ja→es / ja→en を直接翻訳**、
    中継なし — より高い精度。事前ダウンロードは `./setup.sh --nllb`
    （なくても初回選択時に自動ダウンロードされます）

  生成には **ビームサーチ**（WebGPU 時）、**繰り返しペナルティ**、
  n-gram 繰り返し禁止を使用 — ループや固まりません。表示中の文は
  **直前 2 文を文脈として**（NLLB のみ）翻訳し、代名詞や省略を解決
  します。**WebGPU** を使用し、なければ CPU/WASM にフォールバック。
  ネットワークもアカウントも不要。最初の翻訳はモデル読み込みで数秒。
- **Google (gtx)** — API キー不要。非公式エンドポイント。
- **DeepL** — 月 50 万文字まで無料（[こちらで登録](https://www.deepl.com/pro-api)）。
- **LibreTranslate** — 自前サーバー向け（注意：ja→es は中継翻訳で、CPU では遅い）。

## アーキテクチャ

```
jp-subtitle-overlay/
├── manifest.json               # MV3: content scripts + SW + offscreen
├── setup.sh                    # オフライン依存関係をすべてインストール
├── tools/build-dict.py         # JMdict.gz → ja-es.json（スペイン語訳のみ）
├── vendor/                     #（リポジトリには含まず: setup.sh が生成）
│   ├── kuromoji/               # 形態素解析 + ipadic（18 MB）
│   ├── dict/ja-es.json         # 和西辞書（6 MB）
│   ├── transformers/           # transformers.js + ONNX WASM/JSEP（30 MB）
│   └── hf/Xenova/opus-mt-*     # ja→en / en→es の量子化モデル（230 MB）
└── src/
    ├── background/service-worker.js   # 翻訳・webRequest 監視・キャッシュ
    ├── offscreen/              # ローカル翻訳エンジン（WebGPU/WASM）
    ├── content/
    │   ├── youtube-page.js     # MAIN world: プレーヤーの captionTracks
    │   ├── youtube.js          # timedtext json3 + 同期 + DOM フォールバック
    │   ├── netflix.js          # TTML + キャリブレーション + DOM フォールバック
    │   ├── tokenizer.js        # kuromoji + 組み込みフォールバック（助詞）
    │   ├── dict.js             # 遅延ロードの和西辞書
    │   ├── translator.js       # 優先度付きキュー + バッチ先読み
    │   ├── main.js             # 統括 + オーバーレイ + ツールチップ
    │   └── overlay.css
    └── popup/                  # 設定パネル
```

### 動画の再生に追いつく仕組み

- **先読み**：字幕トラックの取得後、これから表示される文をバッチで事前翻訳。
  画面に表示される頃には訳はキャッシュ済み。
- **優先度**：現在表示中の文は、どのプロバイダーでも先読みより優先されます。
- **賢い保持**：翻訳が遅れた場合、文は最大約 4 秒保持されます。
  遅れて届いた訳は文脈履歴で読めます。

## ローカル音声認識（字幕なしの動画）

ライブアニメや字幕のない動画（Migaku がクラウドでやっている処理を、
**100% ローカル**で実行）:

1. ポップアップ → **🎙 音声を書き起こす**（タブの音声取得の許可）
2. offscreen が音声を消費（AudioContext 16 kHz、12 秒窓）し
   **whisper-small**（242 MB、WASM、1 回だけ）で認識
3. 既知のハルシネーション（「ご視聴ありがとうございました」等）をフィルタ
4. モデルがフレーズを翻訳 → **日本語＋スペイン語**がオーバーレイに
   （ライブ ASR のため約 15〜30 秒の遅延）

> **Abema のライブアニメは字幕なし**（確認済み: HLS は映像のみ）—
> ここでは書き起こしが唯一の道。

## 既知の制限

- **Netflix**：TTML トラックはプレーヤーの字幕がオンのときのみ捕捉できます。
  DRM 強化タイトルで字幕が画像として描画される場合は捕捉不可
  （商用拡張機能はクラウド ASR で解決しています。ローカルでの代替は
  whisper 系モデル — ロードマップ入り）。
- **YouTube**：`timedtext` で取得できない場合は CC をオンにしてください。
  署名済み URL をその場で捕捉します。
- Google のエンドポイントは非公式のため、ときどき失敗することがあります。

## ロードマップ

- [x] 字幕のない動画向けローカル音声認識（whisper WASM）
- [ ] 単語クリックで Anki カード化
- [ ] 既知/未知語のハイライト（軽量 SRS）
- [ ] 対応サイト拡大：Disney+、Prime Video など

## ライセンスとクレジット

- 拡張機能のコード：**MIT**
- **kuromoji.js** — Apache 2.0
- **JMdict/EDICT** — © EDRDG, CC BY-SA 4.0（`ja-es.json` を再配布する場合は
  適切な帰属表示を）
- **opus-mt** モデル — CC BY 4.0（Helsinki-NLP/OPUS）、ONNX 経由で提供
  （transformers.js）
