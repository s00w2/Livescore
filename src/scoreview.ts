// Verovio を使った楽譜表示（画面幅に合わせた再レイアウト、ページめくり／スクロール）
import { VerovioToolkit } from 'verovio/esm';

export type ViewMode = 'page' | 'scroll';

type VerovioModule = Awaited<ReturnType<(typeof import('verovio/wasm'))['default']>>;
type VrvOptions = Parameters<VerovioToolkit['setOptions']>[0];
let modPromise: Promise<VerovioModule> | undefined;
let tkPromise: Promise<VerovioToolkit> | undefined;
// 8MB ほどある WASM 本体は別チャンクにして遅延読み込み
const getModule = () => (modPromise ??= import('verovio/wasm').then((m) => m.default()));
export function getToolkit(): Promise<VerovioToolkit> {
  if (!tkPromise) tkPromise = getModule().then((m) => new VerovioToolkit(m));
  return tkPromise;
}
/** 同じ WASM モジュールを使う別の toolkit（再生用データ・印刷用） */
export async function newToolkit(): Promise<VerovioToolkit> {
  return new VerovioToolkit(await getModule());
}

export interface ViewOptions {
  mode: ViewMode;
  zoom: number; // Verovio scale (%)
  transpose: string; // Verovio transpose（例 "+2", "-3", "" ）
  sounding: boolean; // 実音表示
  spread: 'auto' | 'one' | 'two';
  mnum: boolean; // すべての小節に小節番号
  lyricSize?: number; // 歌詞（音名表示）の文字の大きさ
}

export class ScoreView {
  tk!: VerovioToolkit;
  el: HTMLElement;
  opts: ViewOptions;
  data = '';
  page = 1; // ページモード：表示中の先頭ページ
  pageCount = 0;
  private pageEls: HTMLElement[] = [];
  private observer?: IntersectionObserver;
  private highlighted = new Set<string>();
  private curMeasure?: string;
  private selected?: string;
  onPageChange?: () => void;
  onRendered?: () => void;
  /** レイアウトが変わるたびに増える（ページ一覧の画像を作り直すため） */
  layoutVersion = 0;
  /** 1ページ描画するたびに呼ばれる（実音の調の表示などを書き足す） */
  onPageRendered?: (div: HTMLElement) => void;

  constructor(el: HTMLElement, opts: ViewOptions) {
    this.el = el;
    this.opts = opts;
  }

  async init() {
    this.tk = await getToolkit();
  }

  get columns(): number {
    if (this.opts.mode !== 'page') return 1;
    if (this.opts.spread === 'one') return 1;
    if (this.opts.spread === 'two') return 2;
    const r = this.el.getBoundingClientRect();
    return r.width > r.height * 1.25 && r.width > 900 ? 2 : 1;
  }

  private verovioOptions(): VrvOptions {
    const rect = this.el.getBoundingClientRect();
    const cols = this.columns;
    const scale = this.opts.zoom;
    // 余白（CSS の padding と列の間隔）を除いた大きさ
    const cs = getComputedStyle(this.el);
    const px = (v: string) => parseFloat(v) || 0;
    const gap = px(cs.columnGap);
    const w = Math.max(300, (rect.width - px(cs.paddingLeft) - px(cs.paddingRight) - gap * (cols - 1)) / cols - 2);
    const h = Math.max(300, rect.height - px(cs.paddingTop) - px(cs.paddingBottom) - 2);
    return {
      scale,
      pageWidth: Math.round((w * 100) / scale),
      pageHeight: Math.round((h * 100) / scale),
      pageMarginLeft: 90,
      pageMarginRight: 40,
      pageMarginTop: 40,
      pageMarginBottom: 40,
      adjustPageHeight: this.opts.mode === 'scroll',
      breaks: 'auto',
      header: 'auto',
      footer: 'none',
      svgHtml5: false,
      svgViewBox: false,
      transpose: this.opts.transpose,
      transposeToSoundingPitch: this.opts.sounding,
      justifyVertically: this.opts.mode === 'page',
      spacingSystem: 10,
      stemWidth: 0.25,
      staffLineWidth: 0.18,
      mnumInterval: this.opts.mnum ? 1 : 0,
      lyricSize: this.opts.lyricSize ?? 4.5,
      condense: 'auto',
      condenseFirstPage: false,
      xmlIdSeed: 1,
    };
  }

  /** 楽譜データを読み込んで描画 */
  load(data: string, keepPage = false) {
    this.data = data;
    this.tk.setOptions(this.verovioOptions());
    const ok = this.tk.loadData(data);
    this.svgCache.clear();
    this.layoutVersion++;
    if (!ok) throw new Error('楽譜を読み込めませんでした（形式を確認してください）');
    this.pageCount = this.tk.getPageCount();
    if (!keepPage) this.page = 1;
    this.page = Math.min(Math.max(1, this.page), this.pageCount || 1);
    this.renderAll();
  }

  /** オプション変更後の再レイアウト（データは同じ） */
  relayout() {
    if (!this.data) return;
    // 表示中の小節を覚えておき、再レイアウト後に同じ場所を表示
    const anchor = this.firstVisibleMeasure();
    const sel = this.selected;
    this.tk.setOptions(this.verovioOptions());
    this.tk.loadData(this.data);
    this.svgCache.clear();
    this.layoutVersion++;
    this.pageCount = this.tk.getPageCount();
    if (anchor) {
      const p = this.tk.getPageWithElement(anchor);
      if (p > 0) this.page = this.alignPage(p);
    }
    this.page = Math.min(Math.max(1, this.page), this.pageCount || 1);
    this.renderAll();
    if (sel) this.select(sel);
    if (anchor && this.opts.mode === 'scroll') this.scrollToElement(anchor, false);
  }

  private alignPage(p: number) {
    const c = this.columns;
    return c === 2 ? p - ((p - 1) % 2) : p;
  }

  private firstVisibleMeasure(): string | undefined {
    if (this.opts.mode === 'page') {
      const svg = this.el.querySelector('svg');
      return svg?.querySelector('g.measure')?.id;
    }
    const top = this.el.getBoundingClientRect().top;
    for (const m of Array.from(this.el.querySelectorAll('g.measure'))) {
      if (m.getBoundingClientRect().bottom > top + 10) return m.id;
    }
    return undefined;
  }

  renderAll() {
    this.observer?.disconnect();
    this.el.innerHTML = '';
    this.el.classList.toggle('mode-page', this.opts.mode === 'page');
    this.el.classList.toggle('mode-scroll', this.opts.mode === 'scroll');
    this.pageEls = [];
    if (this.opts.mode === 'page') {
      const cols = this.columns;
      this.el.style.setProperty('--cols', String(cols));
      for (let i = 0; i < cols; i++) {
        const p = this.page + i;
        const div = document.createElement('div');
        div.className = 'page';
        if (p <= this.pageCount) {
          div.innerHTML = this.svgOf(p);
          div.dataset.page = String(p);
        }
        this.el.appendChild(div);
        this.pageEls.push(div);
        if (div.dataset.page) this.onPageRendered?.(div);
        this.fitPage(div);
      }
    } else {
      // スクロール：ページの枠だけ作って見えたら描画
      this.observer = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            const div = e.target as HTMLElement;
            if (e.isIntersecting && !div.dataset.rendered) this.renderPageInto(div);
          }
        },
        { root: this.el, rootMargin: '800px 0px' },
      );
      const opts = this.verovioOptions();
      const estH = ((opts.pageHeight ?? 2970) * this.opts.zoom) / 100;
      for (let p = 1; p <= this.pageCount; p++) {
        const div = document.createElement('div');
        div.className = 'page';
        div.dataset.page = String(p);
        div.style.minHeight = estH * 0.6 + 'px';
        this.el.appendChild(div);
        this.pageEls.push(div);
        this.observer.observe(div);
      }
    }
    this.reapplyClasses();
    this.onPageChange?.();
    this.onRendered?.();
    this.prefetch();
  }

  // ---------- ページの SVG を先に作っておく（ページめくりを一瞬で、再生を止めないように） ----------
  private svgCache = new Map<number, string>();
  private prefetchHandle = 0;

  private svgOf(p: number): string {
    let svg = this.svgCache.get(p);
    if (svg === undefined) {
      svg = this.tk.renderToSVG(p);
      this.svgCache.set(p, svg);
    }
    return svg;
  }

  /**
   * 1段（全パートの段）がページの高さに入りきらないとき、Verovio は下にはみ出して描く。
   * はみ出すときは、ページ全体を縮めて画面に収める（Newzik のようにいつもページ全体が見えるように）
   */
  private fitPage(div: HTMLElement) {
    const svg = div.querySelector('svg');
    if (!svg) return;
    svg.style.transform = '';
    const content = svg.querySelector('.page-margin') || svg.querySelector('g');
    if (!content) return;
    const box = svg.getBoundingClientRect();
    const c = content.getBoundingClientRect();
    const need = c.bottom - box.top + 8;
    if (box.height > 0 && need > box.height + 2) {
      const k = Math.max(0.4, box.height / need);
      svg.style.transformOrigin = 'top center';
      svg.style.transform = `scale(${k.toFixed(4)})`;
    }
  }

  /** ページ一覧用の小さな画像（SVG を img で表示するので、画面の要素が増えず軽い） */
  pageImage(p: number): string {
    let svg = this.svgOf(p);
    const w = svg.match(/<svg[^>]*?\swidth="([\d.]+)px"/)?.[1];
    const h = svg.match(/<svg[^>]*?\sheight="([\d.]+)px"/)?.[1];
    if (w && h && !/^<svg[^>]*viewBox/.test(svg.slice(svg.indexOf('<svg')))) svg = svg.replace('<svg', `<svg viewBox="0 0 ${w} ${h}"`);
    if (!/xmlns="http:\/\/www.w3.org\/2000\/svg"/.test(svg)) svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    return URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  }

  /** 次のページ（と前のページ）を手の空いたときに描いておく */
  private prefetch() {
    const w = window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (h: number) => void };
    if (this.prefetchHandle) (w.cancelIdleCallback || clearTimeout)(this.prefetchHandle);
    this.prefetchHandle = 0;
    if (this.opts.mode !== 'page') return;
    const want = [this.page + this.columns, this.page + this.columns + 1, this.page - 1].filter((p) => p >= 1 && p <= this.pageCount && !this.svgCache.has(p));
    if (!want.length) return;
    const run = () => {
      this.prefetchHandle = 0;
      const p = want.shift();
      if (p !== undefined && !this.svgCache.has(p)) this.svgOf(p);
      if (want.length) this.prefetchHandle = w.requestIdleCallback ? w.requestIdleCallback(run, { timeout: 1500 }) : window.setTimeout(run, 200);
    };
    this.prefetchHandle = w.requestIdleCallback ? w.requestIdleCallback(run, { timeout: 1500 }) : window.setTimeout(run, 200);
  }

  private renderPageInto(div: HTMLElement) {
    const p = parseInt(div.dataset.page || '1', 10);
    div.innerHTML = this.tk.renderToSVG(p);
    div.dataset.rendered = '1';
    div.style.minHeight = '';
    this.onPageRendered?.(div);
    this.reapplyClasses();
  }

  private ensurePageRendered(p: number) {
    const div = this.pageEls.find((d) => d.dataset.page === String(p));
    if (div && this.opts.mode === 'scroll' && !div.dataset.rendered) this.renderPageInto(div);
    return div;
  }

  private reapplyClasses() {
    for (const id of this.highlighted) document.getElementById(id)?.classList.add('playing');
    if (this.curMeasure) document.getElementById(this.curMeasure)?.classList.add('cur-measure');
    if (this.selected) document.getElementById(this.selected)?.classList.add('selected');
  }

  // ---------- ページ操作 ----------

  next() {
    if (this.opts.mode === 'scroll') {
      this.el.scrollBy({ top: this.el.clientHeight * 0.85, behavior: 'smooth' });
      return;
    }
    const c = this.columns;
    if (this.page + c <= this.pageCount) {
      this.page += c;
      this.renderAll();
    }
  }

  prev() {
    if (this.opts.mode === 'scroll') {
      this.el.scrollBy({ top: -this.el.clientHeight * 0.85, behavior: 'smooth' });
      return;
    }
    const c = this.columns;
    if (this.page > 1) {
      this.page = Math.max(1, this.page - c);
      this.renderAll();
    }
  }

  goToPage(p: number) {
    p = Math.min(Math.max(1, p), this.pageCount);
    if (this.opts.mode === 'page') {
      this.page = this.alignPage(p);
      this.renderAll();
    } else {
      const div = this.ensurePageRendered(p);
      div?.scrollIntoView({ block: 'start' });
    }
  }

  /** 表示中のページ番号（スクロール時は一番上のページ） */
  currentPage(): number {
    if (this.opts.mode === 'page') return this.page;
    const top = this.el.getBoundingClientRect().top;
    for (const d of this.pageEls) {
      if (d.getBoundingClientRect().bottom > top + 20) return parseInt(d.dataset.page || '1', 10);
    }
    return 1;
  }

  // ---------- ハイライト ----------

  setHighlighted(ids: string[], follow: boolean, measure?: string) {
    const next = new Set(ids);
    for (const id of this.highlighted) if (!next.has(id)) document.getElementById(id)?.classList.remove('playing');
    this.highlighted = next;
    if (measure !== this.curMeasure) {
      if (this.curMeasure) document.getElementById(this.curMeasure)?.classList.remove('cur-measure');
      this.curMeasure = measure;
      if (measure) document.getElementById(measure)?.classList.add('cur-measure');
    }
    const anchor = ids[0] || measure;
    if (!anchor) return;
    if (follow) {
      const p = this.tk.getPageWithElement(anchor);
      if (this.opts.mode === 'page' && p > 0 && (p < this.page || p >= this.page + this.columns)) {
        this.page = this.alignPage(p);
        this.renderAll();
      } else if (this.opts.mode === 'scroll' && p > 0) {
        this.ensurePageRendered(p);
        this.scrollToElement(anchor, true);
      }
    }
    for (const id of ids) document.getElementById(id)?.classList.add('playing');
    if (measure) document.getElementById(measure)?.classList.add('cur-measure');
  }

  private scrollToElement(id: string, onlyIfNeeded: boolean) {
    const el = document.getElementById(id);
    if (!el) return;
    // 段（system）単位で見えるように
    const sys = el.closest('g.system') || el;
    const r = sys.getBoundingClientRect();
    const c = this.el.getBoundingClientRect();
    if (onlyIfNeeded && r.top >= c.top + 10 && r.bottom <= c.bottom - 10) return;
    this.el.scrollTo({ top: this.el.scrollTop + (r.top - c.top) - 20, behavior: onlyIfNeeded ? 'smooth' : 'auto' });
  }

  select(id: string | undefined) {
    if (this.selected) document.getElementById(this.selected)?.classList.remove('selected');
    this.selected = id;
    if (!id) return;
    const p = this.tk.getPageWithElement(id);
    if (p > 0) {
      if (this.opts.mode === 'page' && (p < this.page || p >= this.page + this.columns)) {
        this.page = this.alignPage(p);
        this.renderAll();
      } else if (this.opts.mode === 'scroll') {
        this.ensurePageRendered(p);
        this.scrollToElement(id, true);
      }
    }
    document.getElementById(id)?.classList.add('selected');
  }

  // ---------- 書き出し ----------

  clearHighlight() {
    this.setHighlighted([], false, undefined);
  }

  allPagesSvg(): string[] {
    const out: string[] = [];
    for (let p = 1; p <= this.tk.getPageCount(); p++) out.push(this.tk.renderToSVG(p));
    return out;
  }
}
