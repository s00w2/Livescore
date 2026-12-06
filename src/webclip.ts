// iPhone・iPad の「Web Clip」（ホーム画面のアプリ）を入れる構成プロファイル（.mobileconfig）を作る
// 部活・学校で、メンバーの端末にまとめて配るとき（AirDrop・メール・MDM）に使う。
// ブラウザと Cloudflare Pages Functions（functions/webclip.mobileconfig.ts）の両方から使うので DOM は使わない

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 決まった文字列から UUID の形の文字列を作る（同じ URL なら同じ＝入れ直すと上書きされる） */
function stableUuid(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1234567;
  const hex: string[] = [];
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < seed.length; i++) {
      h1 = Math.imul(h1 ^ seed.charCodeAt(i), 16777619) >>> 0;
      h2 = Math.imul(h2 + seed.charCodeAt(i) + k, 2246822519) >>> 0;
    }
    hex.push(((h1 ^ h2) >>> 0).toString(16).padStart(8, '0'));
  }
  const s = hex.join('').toUpperCase();
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-A${s.slice(17, 20)}-${s.slice(20, 32)}`;
}

export interface WebClipOptions {
  /** アプリの URL（https://…/） */
  url: string;
  /** 180×180 の PNG（base64） */
  iconBase64?: string;
  label?: string;
}

export function webClipProfile(o: WebClipOptions): string {
  const label = o.label || 'FumenLive';
  const host = (() => {
    try {
      return new URL(o.url).host;
    } catch {
      return 'fumenlive';
    }
  })();
  const id = 'app.fumenlive.webclip.' + host.replace(/[^\w.-]/g, '-');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key><true/>
      <key>IgnoreManifestScope</key><false/>
${o.iconBase64 ? `      <key>Icon</key><data>${o.iconBase64}</data>\n` : ''}      <key>IsRemovable</key><true/>
      <key>Label</key><string>${esc(label)}</string>
      <key>Precomposed</key><true/>
      <key>URL</key><string>${esc(o.url)}</string>
      <key>PayloadDescription</key><string>ホーム画面に ${esc(label)} を追加します</string>
      <key>PayloadDisplayName</key><string>${esc(label)}（ホーム画面のアプリ）</string>
      <key>PayloadIdentifier</key><string>${id}.clip</string>
      <key>PayloadType</key><string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key><string>${stableUuid(o.url + '#clip')}</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key><string>吹奏楽の楽譜ビューア ${esc(label)} を、ホーム画面のアプリとして追加します（${esc(host)}）。</string>
  <key>PayloadDisplayName</key><string>${esc(label)}</string>
  <key>PayloadIdentifier</key><string>${id}</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${stableUuid(o.url + '#profile')}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>
`;
}

/** プロファイルに入れる URL（OMR サーバーの設定もいっしょに配れる） */
export function webClipUrl(origin: string, omrUrl?: string): string {
  const u = new URL('/', origin);
  u.searchParams.set('source', 'webclip');
  if (omrUrl) u.searchParams.set('omr', omrUrl);
  return u.toString();
}
