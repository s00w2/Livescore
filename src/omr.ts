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

/**
 * canvas を PNG にして、すぐに canvas のメモリを返す。
 * iPhone・iPad は canvas に使えるメモリの合計が少なく、何枚も続けて変換すると失敗するため
 */
async function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  try {
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('ページを画像にできませんでした（メモリ不足の可能性があります）');
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** PDF を 1 ページずつ画像にする（解像度は OMR 精度に直結するので高め） */
export async function pdfToImages(file: File, dpi = 300, onProgress?: (msg: string) => void): Promise<PageImage[]> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const pdf = await task.promise;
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
    const blob = await canvasToPng(canvas);
    out.push({ blob, url: URL.createObjectURL(blob), width: vp.width, height: vp.height, label: `${file.name} p.${i}` });
    page.cleanup();
  }
  await task.destroy().catch(() => undefined);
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
  bmp.close();
  const w = canvas.width;
  const h = canvas.height;
  const blob = await canvasToPng(canvas);
  return { blob, url: URL.createObjectURL(blob), width: w, height: h, label: file.name };
}

/** Windows 用 OMR アプリ（FumenLive OMR）が待ち受けるアドレス */
export const LOCAL_OMR_URL = 'http://localhost:7860';
let activeUrl = '';

/**
 * 使える OMR サーバーを探す。設定された URL → 同じ PC の FumenLive OMR の順に試す。
 * 見つかったものを以降の認識に使う（設定は不要）。
 */
export async function findServer(): Promise<{ ok: boolean; message: string; url?: string; engines?: string[] }> {
  // 前に使えたサーバーを先に。前の曲を読んでいる最中などで返事が遅いことがあるので、待ち時間は長めにして2回まで試す
  const candidates = [...new Set([activeUrl, getOmrUrl(), LOCAL_OMR_URL].filter(Boolean))];
  let last = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of candidates) {
      const r = await checkServer(url, attempt ? 12000 : 6000);
      if (r.ok) {
        activeUrl = url;
        return { ...r, url };
      }
      last = r.message;
    }
    if (attempt === 0) await sleep(1500);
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
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new DOMException('時間切れ', 'TimeoutError')), timeoutMs);
    const r = await fetch(url + '/health', { method: 'GET', signal: ac.signal }).finally(() => clearTimeout(timer));
    if (!r.ok) return { ok: false, message: `サーバーエラー (${r.status})` };
    const j = await r.json();
    const engines: string[] = j.engines || [j.engine || 'homr'];
    return { ok: true, message: `接続OK（${engines.join(' + ')}）`, engines };
  } catch (e) {
    return { ok: false, message: '接続できません: ' + (e as Error).message };
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(new DOMException('中止しました', 'AbortError'));
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      rej(new DOMException('中止しました', 'AbortError'));
    }, { once: true });
  });

/** 一時的な失敗（通信が切れた・サーバーが混んでいる・再起動中）なら、少し待ってやり直せる */
export class TransientError extends Error {
  transient = true;
}
export const isTransient = (e: unknown) => !!(e as TransientError)?.transient;

/** 通信が切れた・混んでいるときは、間をあけて何度かやり直す fetch */
async function fetchRetry(url: string, init: RequestInit & { signal?: AbortSignal }, tries = 5): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(Math.min(15000, 1000 * 2 ** i), init.signal);
    try {
      // 返事のない通信は60秒で打ち切る（古い iPhone でも動くように AbortSignal.any は使わない）
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 60000);
      const onAbort = () => ac.abort();
      init.signal?.addEventListener('abort', onAbort, { once: true });
      let r: Response;
      try {
        r = await fetch(url, { ...init, signal: ac.signal });
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onAbort);
      }
      // 混んでいる・一時的に使えない（トンネル・クラウドの再起動中など）
      if ([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 530].includes(r.status)) {
        last = new TransientError(`OMRサーバーが混んでいるか、一時的に使えません (${r.status})`);
        continue;
      }
      return r;
    } catch (e) {
      if (init.signal?.aborted) throw new DOMException('中止しました', 'AbortError');
      // 通信エラー（画面を消していた・電波が悪い・タイムアウト）
      last = new TransientError('OMRサーバーと通信できません: ' + (e as Error).message);
    }
  }
  throw last;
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
  // サーバーが再起動して読み取りの途中経過が消えたときは、送り直す（2回まで）
  for (let resend = 0; ; resend++) {
    const fd = new FormData();
    fd.append('file', page.blob, 'page.png');
    fd.append('mode', mode);
    const r = await fetchRetry(url + '/jobs', { method: 'POST', body: fd, signal });
    if (!r.ok) throw new Error(`OMRサーバーエラー (${r.status}): ${await r.text().catch(() => '')}`);
    const { id } = await r.json();
    if (!id) throw new TransientError('OMRサーバーの返事が正しくありません');
    const started = Date.now();
    let lost = false;
    for (;;) {
      await sleep(1500, signal);
      // 確認の通信が一時的に失敗しても、読み取りはサーバーで続いているので待ち続ける（約3分まで）
      const s = await fetchRetry(`${url}/jobs/${id}`, { signal }, 8);
      if (s.status === 404) {
        lost = true;
        break;
      }
      if (!s.ok) throw new Error(`OMRサーバーエラー (${s.status})`);
      const j = await s.json();
      if (j.status === 'done') return { xml: j.musicxml as string, report: (j.report || {}) as OmrReport };
      if (j.status === 'error') throw new Error('認識に失敗しました: ' + (j.error || ''));
      const sec = Math.round((Date.now() - started) / 1000);
      onStatus?.(j.status === 'queued' ? `順番待ち（${j.position ?? '?'}番目）… ${sec}秒` : `${j.stage || '認識中'}… ${sec}秒`);
    }
    if (lost && resend >= 2) throw new TransientError('OMRサーバーが読み取りの途中で再起動しました');
    onStatus?.('もう一度送っています…');
  }
}
