# FumenLive 🎺

吹奏楽のための楽譜ビューア。MusicXML や PDF の楽譜を、画面サイズに合わせて読みやすく表示し、
パート譜の表示、移調楽器の実音／記音の切り替え、再生、OMR（楽譜認識）の誤りの修正ができます。

Newzik の LiveScore を参考にした個人開発のオープンソース実装です（Newzik とは無関係です）。

## できること

| 機能 | 内容 |
|---|---|
| 楽譜表示 | MusicXML / MXL / MEI / ABC / Humdrum。画面の幅に合わせて自動で組み直す（リフロー）。拡大縮小、ページめくり／縦スクロール、横長画面では見開き2ページ |
| パート譜 | スコアから1パートだけ表示。連続する休みは自動で複数小節休符にまとめる。全パート譜の一括印刷 |
| 移調 | 記譜音 ⇔ 実音（コンサートピッチ）の切り替え、B♭・E♭・F楽器用の楽譜への書き換え、半音単位の移調（再生にも反映） |
| 楽器設定 | 吹奏楽の楽器プリセット（Picc.〜Tuba、サックス、打楽器、コントラバスなど）。パート名から自動判定。「実音で書かれた譜面」を記譜音に変換 |
| 再生 | 楽器ごとの音色（サンプル音源）で再生、再生位置のハイライトと自動ページめくり、A-B ループ、パートごとのミュート／ソロ／音量。自分のパート譜を見ながら全体の音を聞ける |
| テンポ・メトロノーム | テンポを ♩= の数値・%・タップで設定すると、再生する音もメトロノームも同じテンポに。再生前の1小節カウント、1拍目のアクセント、拍に合わせて画面のふちが光る表示、メトロノームだけ鳴らすことも可能 |
| 音名表示 | 音符の下にドレミ・移動ド・英語音名・ドイツ音名（C D E … H B）・日本音名を表示。「楽譜に書かれた音」か「実音」かを選べる |
| 実音の調 | 移調楽器の譜面では、調号のそばに「実音 B♭」のように合奏全体の調を表示 |
| スマホ・タブレット | 下に再生バー、2本指で拡大縮小、スワイプでページめくり、楽譜だけの全画面表示、画面を暗くしない設定 |
| ページめくり | 画面の左右端をタップ、スワイプ、← → キー、PageUp/PageDown（Bluetooth 譜めくりペダル対応） |
| OMR（楽譜認識） | PDF・写真を読み取って MusicXML に変換（[homr](https://github.com/liebharc/homr) を使用）。複数ページを自動で連結し、原本と並べて見比べながら修正できる |
| 編集 | 音の高さ・音名・臨時記号・音価・付点・3連符・休符・和音・タイ・アーティキュレーション・強弱・音部記号・調号・拍子・練習番号・テンポ・小節の追加／削除。元に戻す／やり直し。キーボード操作対応 |
| 保存 | ブラウザ内（IndexedDB）に自動保存。ライブラリで管理。MusicXML / MIDI / MEI 書き出し、印刷・PDF保存 |
| その他 | ダーク／セピア表示、PWA（ホーム画面に追加・オフライン表示）、iPad 対応 |

## Cloudflare Pages で公開する（無料）

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) →「Workers & Pages」→「作成」→「Pages」→「Git に接続」
2. このリポジトリ（`s00w2/Livescore`）を選ぶ
3. ビルド設定
   - フレームワーク プリセット: `Vite`（または「なし」）
   - ビルド コマンド: `npm run build`
   - ビルド出力ディレクトリ: `dist`
   - 環境変数（任意）: `NODE_VERSION` = `22`（`.node-version` があるので通常は不要）
4. 「保存してデプロイ」→ `https://xxxx.pages.dev` で使えるようになります

以後は GitHub に push するたびに自動で更新されます。
最大のファイル（楽譜エンジンの WASM、約 8MB）も Cloudflare Pages の上限（1ファイル 25MB）に収まります。

## PDF・写真から読み取る（Windows 用 FumenLive OMR）

楽譜認識（OMR）は重い処理なので、**Windows PC で「FumenLive OMR」を起動している間だけ**動かします。
インストール作業や設定は不要で、起動するだけです。

### 使い方
1. GitHub のこのページで「Code → Download ZIP」→ 好きな場所に展開
2. `windows` フォルダの **`FumenLive-OMR.bat` をダブルクリック**
   - 初回だけ Python・認識エンジン・モデル（約1GB）を自動でダウンロードします（数分）
   - 初回にデスクトップへ「FumenLive OMR」のショートカットを作ります。次回からはそれを開くだけ
   - 「WindowsによってPCが保護されました」と出たら「詳細情報 → 実行」を押してください
3. 「FumenLive を開く」を押す（初回だけ FumenLive の URL を聞かれます。次回からは起動時に自動で開きます）
4. FumenLive で「📷 PDF・画像から読み取る」→ **同じ PC の FumenLive OMR が自動で使われます**（設定不要）
5. 終わったらウィンドウを閉じる → すべて停止します

### iPad・スマホから読み取りたいとき
FumenLive OMR の「**iPad・スマホから使う**」を押すと QR コードが出ます。
iPad のカメラで読み取ると FumenLive が開き、PC の OMR が自動で使えるようになります（PC 側は起動したままにしてください）。

### 補足
- 必要なものはすべて `windows/.tools` フォルダに入ります。PC の他の場所には何もインストールしません。やめるときはフォルダごと削除すれば OK
- 目安のスペック: メモリ 8GB 以上推奨（最低 4GB）。1ページ数十秒〜1分ほど
- Chrome / Edge で「ローカルネットワークへのアクセス」の許可を求められたら「許可」を押してください
- 上級者向け: `omr-server/` は Docker でも動かせます（`docker build -t fumenlive-omr omr-server && docker run -p 7860:7860 fumenlive-omr`）

## 読み取り精度について（正直なところ）

OMR の精度は認識エンジン（homr）で決まります。どの製品でも完璧な OMR はありません。

- 精度が出やすい: **きれいに印刷されたパート譜**、300dpi 以上のスキャン、まっすぐ撮った写真
- 精度が落ちやすい: フルスコア（段数が多い・空の段が省略されている）、手書き、かすれ・傾き、打楽器譜、装飾の多い譜面
- 読み取った後に、⇆（原本と見比べ）と ✎（編集）で修正する前提です
- **いちばん正確なのは MusicXML**。MuseScore・Finale・Sibelius・Dorico の譜面があれば MusicXML で書き出して開いてください

## 使い方のヒント

- 自分のパートだけ表示: 上のパート選択、または 🎚 パネルでパート名をタップ
- 再生しながら練習: 音符をタップするとそこから再生。A・B でループ。下の「♩=」をタップしてテンポを下げて練習（M キーでメトロノーム）
- ドレミ表示・実音の調の表示: 上の「Aa」から
- 編集のキーボード操作: ← → 音の移動 / ↑ ↓ 音の上下 / Shift+↑↓ 半音 / Ctrl+↑↓ オクターブ / A〜G 音名 /
  1〜7 音価（5=4分, 4=8分, 3=16分, 6=2分, 7=全）/ . 付点 / + − = 臨時記号 / 0 休符 / Delete 削除 / Ctrl+Z 元に戻す

## 開発

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # dist/ に出力
```

構成

```
src/
  main.ts         画面と操作のまとめ役
  scoreview.ts    Verovio による描画・ページめくり・ハイライト
  musicxml.ts     MusicXML の正規化・パート抽出・複数小節休符・ページ結合・移調・臨時記号の計算
  editor.ts       編集操作（音高・音価・小節・調号など）
  player.ts       再生（Web Audio + サンプル音源、メトロノーム、ループ）
  instruments.ts  吹奏楽の楽器プリセットと移調設定
  notenames.ts    音名（ドレミなど）の表示と実音の調の表示
  omr.ts          PDF→画像変換と OMR サーバーとの通信
  library.ts      IndexedDB への保存
omr-server/       homr を HTTP から使う OMR サーバー
windows/          Windows 用 FumenLive OMR（ダブルクリックで起動）
scripts/          サンプル曲の生成スクリプト
public/           サンプル曲・アイコン・Service Worker
```

## ライセンス

- このリポジトリ: MIT（`omr-server/` は homr に合わせて AGPL-3.0）
- 使用ライブラリ: [Verovio](https://www.verovio.org/)（LGPL-3.0）, [pdf.js](https://mozilla.github.io/pdf.js/)（Apache-2.0）,
  [smplr](https://github.com/danigb/smplr)（MIT）, [@tonejs/midi](https://github.com/Tonejs/Midi)（MIT）, [fflate](https://github.com/101arrowz/fflate)（MIT）,
  [homr](https://github.com/liebharc/homr)（AGPL-3.0, OMR サーバーのみ）
- 再生用の音源は MIDI.js Soundfonts（MusyngKite）を実行時に読み込みます
- サンプル曲「Morning Fanfare」はこのプロジェクトのオリジナルです
