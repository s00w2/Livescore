// 楽譜の表現を、実際に吹くときのように再生へ反映する
//
// Verovio の MIDI は書かれた長さのとおりに鳴らすだけなので、次のように直す：
// - フェルマータ：その音（休符）の間、時間をのばす（全パートいっしょに。カーソルも合わせて止まる）
// - スタッカート：短く切る（スタッカーティッシモはもっと短く）
// - トリル：上の音と細かく交互に吹く
import { kids, kid } from './musicxml';

export interface ExprInfo {
  /** 音の長さの倍率（スタッカートなど）：音符 id → 倍率 */
  length: Map<string, number>;
  /** トリル：音符 id → 上の音までの半音の数（記譜上） */
  trill: Map<string, number>;
  /** フェルマータのついた音符・休符の id */
  fermata: Set<string>;
}

const STEPS = 'CDEFGAB';
const SEMI = [0, 2, 4, 5, 7, 9, 11];
const SHARPS = 'FCGDAEB';
const ACC_ALTER: Record<string, number> = { sharp: 1, natural: 0, flat: -1, 'double-sharp': 2, 'flat-flat': -2, 'sharp-sharp': 2 };

/** 調号（fifths）でのその音名の変化 */
function keyAlter(fifths: number, step: string): number {
  if (fifths > 0) return SHARPS.indexOf(step) < fifths ? 1 : 0;
  if (fifths < 0) return SHARPS.split('').reverse().join('').indexOf(step) < -fifths ? -1 : 0;
  return 0;
}

export function expressionInfo(doc: Document): ExprInfo {
  const info: ExprInfo = { length: new Map(), trill: new Map(), fermata: new Set() };
  for (const part of kids(doc.documentElement, 'part')) {
    let fifths = 0;
    for (const m of kids(part, 'measure')) {
      // 小節の中で付いた臨時記号（音名+オクターブ → 変化）
      const measureAcc = new Map<string, number>();
      let group: Element[] = [];
      const flush = () => {
        if (!group.length) return;
        // 和音は、どれかの音に付いた記号を全部の音に当てはめる
        let len = 1;
        let trill: number | undefined;
        let ferm = false;
        for (const n of group) {
          for (const nots of kids(n, 'notations')) {
            if (kids(nots, 'fermata').length) ferm = true;
            for (const a of kids(nots, 'articulations')) {
              if (kid(a, 'staccatissimo') || kid(a, 'spiccato')) len = Math.min(len, 0.35);
              else if (kid(a, 'staccato')) len = Math.min(len, kid(a, 'tenuto') ? 0.75 : 0.5);
            }
            for (const o of kids(nots, 'ornaments')) {
              if (!kid(o, 'trill-mark')) continue;
              const p = kid(group[0], 'pitch');
              if (!p) continue;
              const step = kid(p, 'step')?.textContent?.trim() || 'C';
              const alter = parseFloat(kid(p, 'alter')?.textContent || '0') || 0;
              const oct = parseInt(kid(p, 'octave')?.textContent || '4', 10);
              const si = STEPS.indexOf(step);
              const upStep = STEPS[(si + 1) % 7];
              const upOct = oct + (si === 6 ? 1 : 0);
              const mark = kid(o, 'accidental-mark')?.textContent?.trim();
              const upAlter = mark && mark in ACC_ALTER ? ACC_ALTER[mark] : measureAcc.get(upStep + upOct) ?? keyAlter(fifths, upStep);
              const main = oct * 12 + SEMI[si] + alter;
              const up = upOct * 12 + SEMI[STEPS.indexOf(upStep)] + upAlter;
              trill = Math.min(3, Math.max(1, up - main));
            }
          }
        }
        for (const n of group) {
          const id = n.getAttribute('id');
          if (!id) continue;
          if (len < 1) info.length.set(id, len);
          if (trill !== undefined && !kid(n, 'rest')) info.trill.set(id, trill);
          if (ferm) info.fermata.add(id);
        }
        group = [];
      };
      for (const el of kids(m)) {
        if (el.tagName === 'attributes') {
          const k = kid(el, 'key');
          if (k && kid(k, 'fifths')) fifths = parseInt(kid(k, 'fifths')!.textContent || '0', 10) || 0;
          continue;
        }
        if (el.tagName !== 'note') continue;
        if (kid(el, 'grace')) continue;
        if (!kid(el, 'chord')) flush();
        group.push(el);
        const p = kid(el, 'pitch');
        if (p) {
          const step = kid(p, 'step')?.textContent?.trim() || 'C';
          const oct = kid(p, 'octave')?.textContent?.trim() || '4';
          if (kid(el, 'accidental')) measureAcc.set(step + oct, parseFloat(kid(p, 'alter')?.textContent || '0') || 0);
        }
      }
      flush();
    }
  }
  return info;
}

type TmE = { tstamp: number; qstamp?: number; on?: string[]; off?: string[]; restsOn?: string[]; restsOff?: string[] };

/**
 * フェルマータで時間をのばす区間（曲の頭からの位置・四分音符単位、反復は展開済み）。
 * のばす長さは、その音の長さと同じだけ（倍の長さ）。ただし四分音符4つ分まで
 */
export function fermataHolds(tm: TmE[], fermata: Set<string>): { q0: number; q1: number; extra: number }[] {
  if (!fermata.size) return [];
  const open = new Map<string, number>();
  const spans: [number, number][] = [];
  for (const e of tm) {
    if (typeof e.qstamp !== 'number') continue;
    for (const id of [...(e.off || []), ...(e.restsOff || [])]) {
      const q0 = open.get(id);
      if (q0 !== undefined) {
        open.delete(id);
        if (e.qstamp > q0) spans.push([q0, e.qstamp]);
      }
    }
    for (const id of [...(e.on || []), ...(e.restsOn || [])]) if (fermata.has(id)) open.set(id, e.qstamp);
  }
  // 同じ所の（パートごとの）フェルマータは1つにまとめる
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] < last[1] - 1e-6) last[1] = Math.max(last[1], s[1]);
    else merged.push([...s]);
  }
  return merged.map(([q0, q1]) => ({ q0, q1, extra: Math.min(q1 - q0, 4) }));
}
