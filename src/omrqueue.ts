// PDF・画像の読み取り（OMR）を順番待ちで、裏で進める
//
// - 何曲でもまとめて追加できる（PDF は1つで1曲、いっしょに選んだ画像はまとめて1曲）
// - 読み取り中も、ほかの楽譜を見たり再生したりできる
// - 1ページ読むごとにライブラリへ保存するので、アプリを閉じても次に開いたとき続きから再開する
import { listScores, getScore, saveScore, deleteScore, newScoreId, type ScoreRecord, type SourceFile } from './library';
import { pdfToImages, imageFileToPage, recognizePage, findServer, type PageImage, type OmrReport } from './omr';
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
  constructor(private ev: QueueEvents = {}) {}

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
    void this.run();
    return ids;
  }

  /** 途中で止まっていたもの（前回アプリを閉じた・エラー）を再開 */
  async resume(retryErrors = false) {
    for (const r of await listScores()) {
      const j = (r as JobRecord).omrJob;
      if (!j) continue;
      if (j.state === 'running' || (retryErrors && j.state === 'error')) {
        j.state = 'queued';
        j.message = undefined;
        await saveScore(r, true);
      }
    }
    this.ev.onChange?.();
    void this.run();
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
        // サーバーにつながらないときは、残りも待たせておく
        if (!ok) break;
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
      if (!srv.ok) {
        job.state = 'error';
        job.message = srv.message;
        await this.save(r);
        this.ev.onError?.(r, srv.message);
        return false;
      }
      // 3. 1ページずつ読む（読んだら保存＝途中から再開できる）
      const total = job.pages.length;
      for (let i = 0; i < total; i++) {
        if (job.pages[i] !== null || job.failed.includes(i + 1)) continue;
        const src = r.sources![i];
        const page: PageImage = { blob: src.blob, url: '', width: 0, height: 0, label: src.name };
        say(`${i + 1} / ${total} ページ目`);
        try {
          const { xml, report } = await recognizePage(page, (m) => say(`${i + 1} / ${total} ページ目：${m}`), signal, job.mode);
          job.pages[i] = xml;
          job.reports[i] = report;
        } catch (e) {
          if ((e as Error).name === 'AbortError') throw e;
          console.error(e);
          job.failed.push(i + 1);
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
  if (j.state === 'queued') return j.converted && j.pages.some((x) => x !== null) ? `再開待ち（${j.pages.filter((x) => x !== null).length}/${j.pages.length}ページ）` : '読み取り待ち';
  if (!j.converted) return '準備中…';
  const done = j.pages.filter((x) => x !== null).length + j.failed.length;
  return `読み取り中 ${done}/${j.pages.length}ページ`;
}

export async function getJobRecord(id: string): Promise<JobRecord | undefined> {
  const r = await getScore(id);
  return r && pendingJob(r) ? (r as JobRecord) : undefined;
}
