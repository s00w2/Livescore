// Cloudflare Pages Functions：/webclip.mobileconfig
// iPhone・iPad の Safari で開くと「構成プロファイルがダウンロードされました」と出て、
// 設定アプリからインストールすると FumenLive がホーム画面に追加される。
// ?omr=https://… を付けると、その OMR サーバーの設定もいっしょに入る。
import { webClipProfile, webClipUrl } from '../src/webclip';

interface Ctx {
  request: Request;
  env: { ASSETS: { fetch: (r: Request | string) => Promise<Response> } };
}

export async function onRequestGet({ request, env }: Ctx): Promise<Response> {
  const url = new URL(request.url);
  const omr = url.searchParams.get('omr') || '';
  const okOmr = /^https:\/\/[\w.-]+(:\d+)?\/?$/.test(omr) ? omr.replace(/\/+$/, '') : '';
  let iconBase64 = '';
  try {
    const r = await env.ASSETS.fetch(new URL('/apple-touch-icon.png', url.origin).toString());
    if (r.ok) {
      const buf = new Uint8Array(await r.arrayBuffer());
      let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      iconBase64 = btoa(s);
    }
  } catch {
    /* アイコンなしでも入れられる */
  }
  const body = webClipProfile({ url: webClipUrl(url.origin, okOmr), iconBase64 });
  return new Response(body, {
    headers: {
      'Content-Type': 'application/x-apple-aspen-config; charset=utf-8',
      'Content-Disposition': 'attachment; filename="FumenLive.mobileconfig"',
      'Cache-Control': 'no-store',
    },
  });
}
