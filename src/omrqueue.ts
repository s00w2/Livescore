// PDF・画像の読み取り（OMR）を順番待ちで、裏で進める
//
// - 何曲でもまとめて追加できる（PDF は1つで1曲、いっしょに選んだ画像はまとめて1曲）
// - 読み取り中も、ほかの楽譜を見たり再生したりできる
// - 1ページ読むごとにライブラリへ保存するので、アプリを閉じても次に開いたとき続きから再開する
import { listScores, getScore, saveScore, deleteScore, newScoreId, type ScoreRecord, type SourceFile } from './library';
import { pdfToImages, imageFileToPage, recognizePage, findServer, isTransient, type PageImage, type OmrReport } from './omr';
import { parseXml, serialize, normalize, mergeScores, setTitle, kids } from './musicxml';
import { autoFix } from './check';

export interface OmrJob {
  state: 'queued' | 'running' | 'error';
  mode: 'accurate' | 'fast';
  /** 原本をページ画像にしたか */
  converted: boolean;
  /** ページごとの読み取り結果（まだなら null） */
  pages: (string | null)[];
  reports: (OmrReport | null)[];
  /** 読み取れなかったページ（1始まり） */
  failed: number[];
  message?: string;
  /** サーバーにつながらない・通信が切れたので、つながるのを待っている */
  waiting?: boolean;
}

export type JobRecord = ScoreRecord & { omrJob: OmrJob };

const isPdf = (f: { name: string; type: string }) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');

export interface QueueEvents {
  /** 進み具合が変わった（一覧の表示を更新） */
  onChange?: () => void;
  /** 1曲読み終わった */
  onDone?: (rec: ScoreRecord, summary: string) => void;
  onError?: (rec: ScoreRecord, message: string) => void;
}

export class OmrQueue {
  private running = false;
  private abort?: AbortController;
  private currentId = '';
  /** 今のページの状況（表示用） */
  detail = '';
  private retryTimer = 0;
  private retryCount = 0;
  constructor(private ev: QueueEvents = {}) {
    // 電波が戻った・アプリに戻ってきたら、待っている読み取りをすぐ再開
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.kick());
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && this.kick());
    }
  }

  /** 待っている曲があれば、すぐに続きを試す */
  kick() {
    if (this.running) return;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    void this.run();
  }

  /** つながらなかったときは、間をあけて自動でやり直す（10秒→20秒→…最大2分） */
  private scheduleRetry() {
    window.clearTimeout(this.retryTimer);
    const ms = Math.min(120000, 10000 * 2 ** this.retryCount++);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = 0;
      void this.run();
    }, ms);
  }

  get busy() {
    return this.running;
  }
  get current() {
    return this.currentId;
  }

  /** ファイルを曲ごとに分けて順番待ちに入れる。作った曲の id を返す */
  async add(files: File[], mode: OmrJob['mode']): Promise<string[]> {
    const groups: File[][] = [];
    const images = files.filter((f) => !isPdf(f));
    for (const f of files.filter(isPdf)) groups.push([f]);
    if (images.length) groups.push(images.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true })));
    const ids: string[] = [];
    for (const g of groups) {
      const title = g[0].name.replace(/\.[^.]+$/, '') + (g.length > 1 ? ` ほか${g.length - 1}枚` : '');
      const r: JobRecord = {
        id: newScoreId(),
        title,
        format: 'musicxml',
        data: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sources: g.map((f) => ({ name: f.name, type: f.type || (isPdf(f) ? 'application/pdf' : 'image/png'), blob: f })),
        omrJob: { state: 'queued', mode, converted: false, pages: [], reports: [], failed: [] },
      };
      await saveScore(r);
      ids.push(r.id);
    }
    this.ev.onChange?.();
    this.retryCount = 0;
    this.kick();
    return ids;
  }

  /** 途中で止まっていたもの（前回アプリを閉じた・エラー）を再開 */
  async resume(retryErrors = false) {
    for (const r of await listScores()) {
      const j = (r as JobRecord).omrJob;
      if (!j) continue;
      if (j.state === 'running' || (retryErrors && (j.state === 'error' || j.waiting))) {
        // やり直すときは、読めなかったページももう一度読む
        if (retryErrors) j.failed = [];
        j.state = 'queued';
        j.message = undefined;
        j.waiting = false;
        await saveScore(r, true);
      }
    }
    this.ev.onChange?.();
    this.retryCount = 0;
    this.kick();
  }

  /** 読み取りを取り消す（その曲は削除される） */
  async cancel(id: string) {
    if (this.currentId === id) this.abort?.abort();
    else {
      await deleteScore(id);
      this.ev.onChange?.();
    }
  }

  /** 順番待ちの曲（古い順） */
  async jobs(): Promise<JobRecord[]> {
    return (await listScores()).filter((r): r is JobRecord => !!(r as JobRecord).omrJob).sort((a, b) => a.createdAt - b.createdAt);
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = (await this.jobs()).find((r) => r.omrJob.state === 'queued');
        if (!next) break;
        const ok = await this.process(next);
        // サーバーにつながらないときは、残りも待たせておき、しばらくしてから自動でやり直す
        if (!ok) {
          this.scheduleRetry();
          break;
        }
        this.retryCount = 0;
      }
    } finally {
      this.running = false;
      this.currentId = '';
      this.detail = '';
      this.ev.onChange?.();
    }
  }

  private async save(r: JobRecord) {
    await saveScore(r, true);
    this.ev.onChange?.();
  }

  /** 1曲を読む。サーバーにつながらなければ false */
  private async process(r: JobRecord): Promise<boolean> {
    const job = r.omrJob;
    this.currentId = r.id;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    job.state = 'running';
    job.message = undefined;
    await this.save(r);
    const say = (m: string) => {
      this.detail = m;
      this.ev.onChange?.();
    };
    try {
      // 1. 原本をページ画像に
      if (!job.converted) {
        const pages: PageImage[] = [];
        for (const s of r.sources || []) {
          const f = new File([s.blob], s.name, { type: s.type });
          if (isPdf(f)) pages.push(...(await pdfToImages(f, 300, say)));
          else pages.push(await imageFileToPage(f));
          if (signal.aborted) throw new DOMException('中止', 'AbortError');
        }
        for (const p of pages) URL.revokeObjectURL(p.url);
        r.sources = pages.map((p): SourceFile => ({ name: p.label, type: 'image/png', blob: p.blob }));
        job.pages = pages.map(() => null);
        job.reports = pages.map(() => null);
        job.converted = true;
        await this.save(r);
      }
      // 2. サーバーを探す
      say('OMRサーバーを探しています…');
      const srv = await findServer();
      if (!srv.ok) return await this.wait(r, srv.message);
      job.waiting = false;
      job.message = undefined;
      // 3. 1ページずつ読む（読んだら保存＝途中から再開できる）
      const total = job.pages.length;
      for (let i = 0; i < total; i++) {
        if (job.pages[i] !== null || job.failed.includes(i + 1)) continue;
        const src = r.sources![i];
        const page: PageImage = { blob: src.blob, url: '', width: 0, height: 0, label: src.name };
        say(`${i + 1} / ${total} ページ目`);
        // 認識に失敗したページは、もう1度だけ読み直す。通信の問題なら、つながるまで待つ
        for (let attempt = 0; ; attempt++) {
          try {
            const { xml, report } = await recognizePage(page, (m) => say(`${i + 1} / ${total} ページ目：${m}`), signal, job.mode);
            job.pages[i] = xml;
            job.reports[i] = report;
            break;
          } catch (e) {
            if ((e as Error).name === 'AbortError') throw e;
            console.error(e);
            if (isTransient(e)) {
              await this.save(r);
              return await this.wait(r, (e as Error).message);
            }
            if (attempt >= 1) {
              job.failed.push(i + 1);
              break;
            }
            say(`${i + 1} / ${total} ページ目：もう一度読み取っています…`);
          }
        }
        await this.save(r);
      }
      // 4. ページをつなげて、決まりごとから直せる所を直す
      const summary = this.finish(r);
      if (!summary) {
        job.state = 'error';
        job.message = 'どのページも認識できませんでした。画像がはっきりしているか確認してください。';
        await this.save(r);
        this.ev.onError?.(r, job.message);
        return true;
      }
      const done = r as ScoreRecord;
      delete (done as Partial<JobRecord>).omrJob;
      done.updatedAt = Date.now();
      await saveScore(done, true);
      this.ev.onChange?.();
      this.ev.onDone?.(done, summary);
      return true;
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        // 取り消し：その曲を消す
        await deleteScore(r.id);
        this.ev.onChange?.();
        return true;
      }
      job.state = 'error';
      job.message = (e as Error).message;
      await this.save(r);
      this.ev.onError?.(r, job.message);
      return true;
    }
  }

  /** サーバーにつながるまで待つ（読んだページは保存済みなので、続きから再開する）。false を返す */
  private async wait(r: JobRecord, message: string): Promise<false> {
    const job = r.omrJob;
    const first = !job.waiting;
    job.state = 'queued';
    job.waiting = true;
    job.message = message;
    await this.save(r);
    // 知らせるのは最初の1回だけ
    if (first) this.ev.onError?.(r, message);
    return false;
  }

  /** 読み取ったページをつないで楽譜にする。できなければ空文字 */
  private finish(r: JobRecord): string {
    const job = r.omrJob;
    const docs: Document[] = [];
    const reports: (OmrReport | null)[] = [];
    const pageStarts: number[] = [];
    const okStarts: number[] = [];
    let measures = 0;
    job.pages.forEach((xml, i) => {
      pageStarts.push(measures);
      if (!xml) return;
      const doc = parseXml(xml);
      const first = kids(doc.documentElement, 'part')[0];
      okStarts.push(measures);
      measures += first ? kids(first, 'measure').length : 0;
      docs.push(doc);
      reports.push(job.reports[i]);
    });
    if (!docs.length) return '';
    const merged = normalize(mergeScores(docs), { fixAccidentals: true });
    const title = r.title.replace(/ ほか\d+枚$/, '');
    setTitle(merged, title);
    r.title = title;
    // サーバーで読み取り結果が食い違った小節を id で覚えておく
    const partEls = kids(merged.documentElement, 'part');
    const omrIds: string[] = [];
    let replaced = 0;
    reports.forEach((rep, di) => {
      replaced += rep?.replaced || 0;
      for (const [p, m] of rep?.uncertain || []) {
        const id = partEls[p] && kids(partEls[p], 'measure')[(okStarts[di] ?? 0) + m]?.getAttribute('id');
        if (id) omrIds.push(id);
      }
    });
    const fixed = autoFix(merged);
    r.data = serialize(merged);
    r.omrPages = pageStarts;
    r.review = { omr: omrIds, fixed, done: [], setup: true };
    return `${docs.length}ページ${job.failed.length ? `（読めなかったページ: ${job.failed.join('・')}）` : ''}・${replaced ? `比べて直した小節 ${replaced}・` : ''}自動で直した所 ${fixed.length}`;
  }
}

/** 読み取り待ち・読み取り中の曲か */
export function pendingJob(r: ScoreRecord | undefined): OmrJob | undefined {
  return (r as JobRecord | undefined)?.omrJob;
}

/** 一覧に出す短い説明 */
export function jobLabel(j: OmrJob): string {
  if (j.state === 'error') return '読み取りエラー';
  if (j.waiting) return 'サーバー待ち（自動で再開）';
  if (j.state === 'queued') return j.converted && j.pages.some((x) => x !== null) ? `再開待ち（${j.pages.filter((x) => x !== null).length}/${j.pages.length}ページ）` : '読み取り待ち';
  if (!j.converted) return '準備中…';
  const done = j.pages.filter((x) => x !== null).length + j.failed.length;
  return `読み取り中 ${done}/${j.pages.length}ページ`;
}

export async function getJobRecord(id: string): Promise<JobRecord | undefined> {
  const r = await getScore(id);
  return r && pendingJob(r) ? (r as JobRecord) : undefined;
}
