// 楽譜認識（OMR）：PDF/画像をページ画像にして OMR サーバー（homr）へ送り、MusicXML を受け取る

export interface PageImage {
  blob: Blob;
  url: string; // 見比べ表示用の object URL
  width: number;
  height: number;
  label: string;
}

const DEFAULT_URL = (import.meta.env.VITE_OMR_URL as string | undefined) || '';

export function getOmrUrl(): string {
  return (localStorage.getItem('omrUrl') ?? DEFAULT_URL).replace(/\/+$/, '');
}

export function setOmrUrl(url: string) {
  localStorage.setItem('omrUrl', url.trim());
}

/** PDF を 1 ページずつ画像にする（解像度は OMR 精度に直結するので高め） */
export async function pdfToImages(file: File, dpi = 300, onProgress?: (msg: string) => void): Promise<PageImage[]> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const out: PageImage[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    onProgress?.(`PDFを画像に変換中… ${i}/${pdf.numPages}`);
    const page = await pdf.getPage(i);
    const base = page.getViewport({ scale: 1 });
    // 長辺が 3500px を超えないようにする（大きすぎると遅くなるだけ）
    let scale = dpi / 72;
    const longSide = Math.max(base.width, base.height) * scale;
    if (longSide > 3500) scale *= 3500 / longSide;
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, canvas } as never).promise;
    const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
    out.push({ blob, url: URL.createObjectURL(blob), width: canvas.width, height: canvas.height, label: `${file.name} p.${i}` });
  }
  return out;
}

export async function imageFileToPage(file: File): Promise<PageImage> {
  const bmp = await createImageBitmap(file);
  // 向き補正（EXIF）は createImageBitmap が処理する。PNG に統一して送る
  const canvas = document.createElement('canvas');
  const maxSide = 3500;
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  canvas.width = Math.round(bmp.width * s);
  canvas.height = Math.round(bmp.height * s);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
  return { blob, url: URL.createObjectURL(blob), width: canvas.width, height: canvas.height, label: file.name };
}

/** Windows 用 OMR アプリ（FumenLive OMR）が待ち受けるアドレス */
export const LOCAL_OMR_URL = 'http://localhost:7860';
let activeUrl = '';

/**
 * 使える OMR サーバーを探す。設定された URL → 同じ PC の FumenLive OMR の順に試す。
 * 見つかったものを以降の認識に使う（設定は不要）。
 */
export async function findServer(): Promise<{ ok: boolean; message: string; url?: string; engines?: string[] }> {
  const candidates = [...new Set([getOmrUrl(), LOCAL_OMR_URL].filter(Boolean))];
  let last = '';
  for (const url of candidates) {
    const r = await checkServer(url, 2500);
    if (r.ok) {
      activeUrl = url;
      return { ...r, url };
    }
    last = r.message;
  }
  return {
    ok: false,
    message:
      'OMRサーバーが見つかりません。\n' +
      '・このPCで読み取る場合：Windows の「FumenLive OMR」を起動してから、もう一度お試しください。\n' +
      '・iPad などから読み取る場合：FumenLive OMR の「iPad・スマホから使う」で表示される QR コードを読み取ってください。' +
      (last ? `\n（詳細: ${last}）` : ''),
  };
}

export async function checkServer(url = getOmrUrl(), timeoutMs = 8000): Promise<{ ok: boolean; message: string; engines?: string[] }> {
  if (!url) return { ok: false, message: 'OMRサーバーのURLが設定されていません' };
  try {
    const r = await fetch(url + '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, message: `サーバーエラー (${r.status})` };
    const j = await r.json();
    const engines: string[] = j.engines || [j.engine || 'homr'];
    return { ok: true, message: `接続OK（${engines.join(' + ')}）`, engines };
  } catch (e) {
    return { ok: false, message: '接続できません: ' + (e as Error).message };
  }
}

export interface OmrReport {
  engines?: string[];
  base?: string;
  replaced?: number;
  uncertain?: [number, number][]; // [パート, 小節]（このページの中での番号）
  validRatio?: number;
  errors?: string[];
}

/**
 * 1 ページを認識。サーバー側はジョブ方式（長時間の処理でもタイムアウトしにくい）。
 * mode=accurate では複数の方法で読み取って小節ごとに比べる（時間は 2〜3 倍）。
 */
export async function recognizePage(
  page: PageImage,
  onStatus?: (msg: string) => void,
  signal?: AbortSignal,
  mode: 'accurate' | 'fast' = 'accurate',
): Promise<{ xml: string; report: OmrReport }> {
  const url = activeUrl || getOmrUrl();
  if (!url) throw new Error('OMRサーバーが見つかりません');
  const fd = new FormData();
  fd.append('file', page.blob, 'page.png');
  fd.append('mode', mode);
  const r = await fetch(url + '/jobs', { method: 'POST', body: fd, signal });
  if (!r.ok) throw new Error(`OMRサーバーエラー (${r.status}): ${await r.text().catch(() => '')}`);
  const { id } = await r.json();
  const started = Date.now();
  for (;;) {
    await new Promise((res) => setTimeout(res, 1500));
    if (signal?.aborted) throw new DOMException('中止しました', 'AbortError');
    const s = await fetch(`${url}/jobs/${id}`, { signal });
    if (!s.ok) throw new Error(`OMRサーバーエラー (${s.status})`);
    const j = await s.json();
    if (j.status === 'done') return { xml: j.musicxml as string, report: (j.report || {}) as OmrReport };
    if (j.status === 'error') throw new Error('認識に失敗しました: ' + (j.error || ''));
    const sec = Math.round((Date.now() - started) / 1000);
    onStatus?.(j.status === 'queued' ? `順番待ち（${j.position ?? '?'}番目）… ${sec}秒` : `${j.stage || '認識中'}… ${sec}秒`);
  }
}
