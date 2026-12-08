// 小節の途中のテンポ変更を正しく扱うための時刻の補正
//
// Verovio は MIDI・時刻表（timemap）を作るとき、小節の途中にあるテンポ変更（rit. の後の
// ♩=80 など）を小節の頭に置いてしまう（同じ小節に2つあると1つは消える）。
// そこで楽譜（MusicXML）から正しいテンポ表を作り、
// 「Verovio の時刻」⇔「本当の時刻」を変換できるようにする。
import { kids, kid, num } from './musicxml';

interface TmEntry {
  tstamp: number; // Verovio の時刻（ミリ秒）
  qstamp?: number; // 曲の頭からの位置（四分音符いくつ分）
  measureOn?: string;
  tempo?: number;
}

/** 小節ごとのテンポ変更：小節の何番目（0始まり）→ [小節内の位置（四分音符）, テンポ] */
export function tempoChanges(doc: Document): Map<number, { q: number; bpm: number }[]> {
  const out = new Map<number, { q: number; bpm: number }[]>();
  for (const part of kids(doc.documentElement, 'part')) {
    let divs = 1;
    kids(part, 'measure').forEach((m, mi) => {
      let pos = 0;
      const add = (q: number, bpm: number) => {
        if (!(bpm > 0)) return;
        const list = out.get(mi) || [];
        // 別のパートに同じ位置のテンポがあれば、先に見つけた方（上のパート）を使う
        if (!list.some((x) => Math.abs(x.q - q) < 1e-6)) list.push({ q, bpm });
        list.sort((a, b) => a.q - b.q);
        out.set(mi, list);
      };
      for (const el of Array.from(m.children)) {
        switch (el.tagName) {
          case 'attributes':
            if (kid(el, 'divisions')) divs = num(el, 'divisions', divs) || 1;
            break;
          case 'note': {
            if (kid(el, 'grace')) break;
            // 和音の2音目以降は進めない
            if (!kid(el, 'chord')) pos += num(el, 'duration', 0);
            break;
          }
          case 'backup':
            pos -= num(el, 'duration', 0);
            break;
          case 'forward':
            pos += num(el, 'duration', 0);
            break;
          case 'direction':
          case 'sound': {
            const snd = el.tagName === 'sound' ? el : kid(el, 'sound');
            const t = snd?.getAttribute('tempo');
            if (!t) break;
            const off = el.tagName === 'direction' ? num(el, 'offset', 0) : 0;
            add(Math.max(0, pos + off) / divs, parseFloat(t));
            break;
          }
        }
      }
    });
  }
  return out;
}

/** Verovio の時刻と本当の時刻の対応（折れ線） */
export class TimeWarp {
  constructor(
    private v: number[] = [0],
    private r: number[] = [0],
  ) {}

  get identity() {
    return this.v.length < 2 || this.v.every((x, i) => Math.abs(x - this.r[i]) < 0.5);
  }

  private static map(x: number, from: number[], to: number[]): number {
    const n = from.length;
    if (n < 2) return x - (from[0] || 0) + (to[0] || 0);
    let lo = 0;
    let hi = n - 1;
    if (x <= from[0]) return to[0] + (x - from[0]) * TimeWarp.slope(from, to, 0);
    if (x >= from[n - 1]) return to[n - 1] + (x - from[n - 1]) * TimeWarp.slope(from, to, n - 2);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (from[mid] <= x) lo = mid;
      else hi = mid;
    }
    const span = from[hi] - from[lo];
    return span > 0 ? to[lo] + ((x - from[lo]) / span) * (to[hi] - to[lo]) : to[lo];
  }

  private static slope(from: number[], to: number[], i: number) {
    const d = from[i + 1] - from[i];
    return d > 0 ? (to[i + 1] - to[i]) / d : 1;
  }

  /** Verovio の時刻（ミリ秒）→ 本当の時刻（ミリ秒） */
  toReal(vms: number): number {
    return TimeWarp.map(vms, this.v, this.r);
  }

  /** 本当の時刻（ミリ秒）→ Verovio の時刻（ミリ秒） */
  toVerovio(rms: number): number {
    return TimeWarp.map(rms, this.r, this.v);
  }
}

/**
 * timemap（Verovio が反復も展開した演奏順の時刻表）と楽譜から、時刻の対応を作る。
 * measureIndexOf：Verovio の小節 id → 楽譜の何小節目（0始まり）
 */
export function buildTimeWarp(
  tm: TmEntry[],
  doc: Document,
  measureIndexOf: (id: string) => number,
  holds: { q0: number; q1: number; extra: number }[] = [],
): TimeWarp {
  const changes = tempoChanges(doc);
  // 位置（四分音符）と Verovio の時刻の対応
  const pts = tm.filter((e) => typeof e.qstamp === 'number').map((e) => ({ q: e.qstamp!, v: e.tstamp }));
  if (pts.length < 2 || (!changes.size && !holds.length)) return new TimeWarp();
  // 演奏順に、テンポ変更の位置（曲の頭からの四分音符）を並べる
  const events: { q: number; bpm: number }[] = [];
  for (const e of tm) {
    if (!e.measureOn || typeof e.qstamp !== 'number') continue;
    const mi = measureIndexOf(e.measureOn);
    for (const c of changes.get(mi) || []) events.push({ q: e.qstamp + c.q, bpm: c.bpm });
  }
  events.sort((a, b) => a.q - b.q);
  // 最初のテンポ（曲の頭にテンポ指定がなければ Verovio と同じもの）
  const first = tm.find((e) => e.tempo)?.tempo || 120;
  if (!events.length || events[0].q > 1e-6) events.unshift({ q: 0, bpm: first });
  // 区切り（テンポ変更・フェルマータの始まりと終わり）ごとに、四分音符1つあたりの本当の時間（ミリ秒）
  const bounds = Array.from(new Set([...events.map((e) => e.q), ...holds.flatMap((h) => [h.q0, h.q1])])).sort((a, b) => a - b);
  const rate: number[] = [];
  const cum: number[] = [0];
  let ei = 0;
  for (let i = 0; i < bounds.length; i++) {
    while (ei + 1 < events.length && events[ei + 1].q <= bounds[i] + 1e-9) ei++;
    let r = 60000 / events[ei].bpm;
    const mid = i + 1 < bounds.length ? (bounds[i] + bounds[i + 1]) / 2 : bounds[i] + 1e-6;
    for (const h of holds) if (mid > h.q0 && mid < h.q1) r *= (h.q1 - h.q0 + h.extra) / (h.q1 - h.q0);
    rate.push(r);
    if (i + 1 < bounds.length) cum.push(cum[i] + (bounds[i + 1] - bounds[i]) * r);
  }
  // 位置 q の本当の時刻（ミリ秒）
  const realAt = (q: number) => {
    if (q <= bounds[0]) return (q - bounds[0]) * rate[0];
    let i = 0;
    while (i + 1 < bounds.length && bounds[i + 1] <= q) i++;
    return cum[i] + (q - bounds[i]) * rate[i];
  };
  // 位置の一覧（Verovio の時刻は前後の点から折れ線で求める）
  const qs = Array.from(new Set([...pts.map((p) => p.q), ...bounds])).sort((a, b) => a - b);
  const v: number[] = [];
  const r: number[] = [];
  let j = 0;
  for (const q of qs) {
    while (j + 1 < pts.length && pts[j + 1].q <= q) j++;
    const a = pts[j];
    const b = pts[Math.min(j + 1, pts.length - 1)];
    const vv = b.q > a.q && q > a.q ? a.v + ((q - a.q) / (b.q - a.q)) * (b.v - a.v) : a.v;
    if (v.length && vv <= v[v.length - 1] + 1e-6) continue;
    v.push(vv);
    r.push(realAt(q));
  }
  return new TimeWarp(v, r);
}

/** Verovio に読み込んだ楽譜（doc）の時刻の補正を作る */
export function warpFor(tk: { renderToTimemap: (o: object) => unknown }, doc: Document): TimeWarp {
  try {
    const idIndex = new Map<string, number>();
    for (const part of kids(doc.documentElement, 'part')) {
      kids(part, 'measure').forEach((m, i) => {
        const id = m.getAttribute('id');
        if (id) idIndex.set(id, i);
      });
    }
    const tm = tk.renderToTimemap({ includeMeasures: true }) as TmEntry[];
    return buildTimeWarp(tm, doc, (id) => idIndex.get(id) ?? -1);
  } catch {
    return new TimeWarp();
  }
}
