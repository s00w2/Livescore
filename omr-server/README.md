---
title: FumenLive OMR
emoji: 🎼
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
license: agpl-3.0
---

# FumenLive OMR サーバー

[homr](https://github.com/liebharc/homr)（オープンソースの楽譜認識エンジン）を、
FumenLive から HTTP で呼べるようにしたサーバーです。

- `GET /health` 動作確認
- `POST /jobs`（multipart, フィールド名 `file`, PNG/JPEG）→ `{ "id": "..." }`
- `GET /jobs/{id}` → `{ "status": "queued|running|done|error", "musicxml": "..." }`

環境変数

| 名前 | 既定値 | 説明 |
|---|---|---|
| `ALLOWED_ORIGINS` | `*` | 呼び出しを許可するサイト（例: `https://xxxx.pages.dev`）。カンマ区切り |
| `OMR_TIMEOUT` | `900` | 1ページの最大処理秒数 |
| `HOMR_ARGS` | なし | homr に渡す追加オプション |

ライセンス: homr が AGPL-3.0 のため、このサーバー部分も AGPL-3.0 です。
