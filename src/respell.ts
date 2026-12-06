// 読みにくい臨時記号を、同じ高さの読みやすい音名に書き換える（異名同音の変換）
// 例：ミ♯→ファ、シ♯→ド、ド♭→シ、ダブルシャープ・ダブルフラットをなくす、
//     「調に合わせる」では調号にある音へ（変ロ長調のラ♯→シ♭、ホ長調のミ♭→レ♯）
//
// 表示の移調（実音表示・B♭楽器用など）は Verovio が描くときに行うので、
// 「移調した後の音」で判断し、同じだけ書かれた音の音名をずらす（移調は音名の度数を保つため）。
import { getParts, kids, kid, txt, num, STEPS, keyAlterMap, recomputeAccidentals } from './musicxml';
import { transpose, fifthsShift, type Pitch, type DisplayTransposition } from './notenames';

export type RespellMode = 'off' | 'simple' | 'key';

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const midiOf = (p: Pitch) => p.octave * 12 + STEP_SEMI[p.step] + p.alter;

/** 音名を d 度ずらした同じ高さの音 */
function shiftLetter(p: Pitch, d: number): Pitch {
  const abs = p.octave * 7 + p.step + d;
  const octave = Math.floor(abs / 7);
  const step = ((abs % 7) + 7) % 7;
  return { step, octave, alter: midiOf(p) - (octave * 12 + STEP_SEMI[step]) };
}

/** 調号に含まれる音か（その調で自然な音名か） */
function inKey(p: Pitch, fifths: number): boolean {
  return (keyAlterMap(fifths)[STEPS[p.step]] || 0) === p.alter;
}

/** 表示される音 q について、ずらす度数（0 = そのまま） */
export function respellShift(q: Pitch, fifths: number, mode: RespellMode): number {
  if (mode === 'off' || q.alter === 0 || inKey(q, fifths)) return 0;
  const awkward = Math.abs(q.alter) >= 2 || (q.alter === 1 && (q.step === 2 || q.step === 6)) || (q.alter === -1 && (q.step === 3 || q.step === 0));
  if (!awkward && mode === 'simple') return 0;
  // 候補：前後2つの音名で、臨時記号が1つ以内のもの
  const cands: { d: number; p: Pitch; score: number }[] = [];
  for (const d of [-2, -1, 1, 2]) {
    const p = shiftLetter(q, d);
    if (Math.abs(p.alter) > 1) continue;
    let score = 0;
    if (inKey(p, fifths)) score -= 10; // 調号どおりの音（臨時記号なし）がいちばん
    else if (p.alter === 0) score -= 6; // ナチュラルだけで済む
    // シャープ系の調ではシャープ、フラット系の調ではフラット
    if (p.alter === 1) score += fifths < 0 ? 3 : fifths > 0 ? -1 : 0;
    if (p.alter === -1) score += fifths > 0 ? 3 : fifths < 0 ? -1 : 0;
    // ミ♯・シ♯・ファ♭・ド♭ は避ける
    if ((p.alter === 1 && (p.step === 2 || p.step === 6)) || (p.alter === -1 && (p.step === 3 || p.step === 0))) score += 8;
    cands.push({ d, p, score });
  }
  if (!cands.length) return 0;
  cands.sort((a, b) => a.score - b.score);
  const best = cands[0];
  if (awkward) return best.d;
  // 「調に合わせる」：ふつうの ♯・♭ は、調号どおりの音（臨時記号がいらない音）になるときだけ変える
  //  例：変ロ長調のラ♯→シ♭、ホ長調のミ♭→レ♯。変ロ長調のファ♯（ト短調の導音）などはそのまま
  return inKey(best.p, fifths) ? best.d : 0;
}

/**
 * doc の音符の音名を読みやすく書き換える（音の高さは変えない）。書き換えた音符の数を返す。
 * disp は画面に表示するときの移調（Verovio がこの後で行うもの）
 */
export function respellNotes(doc: Document, mode: RespellMode, disp: DisplayTransposition): number {
  if (mode === 'off') return 0;
  const parts = getParts(doc);
  let changed = 0;
  const touched = new Set<string>();
  kids(doc.documentElement, 'part').forEach((partEl, pi) => {
    const info = parts[pi];
    if (!info || info.percussion) return;
    const shown = (p: Pitch): Pitch => {
      let q = disp.sounding ? transpose(p, info.diatonic, info.chromatic) : p;
      if (disp.interval) q = transpose(q, disp.interval[0], disp.interval[1]);
      return q;
    };
    const keyShift = (disp.sounding ? fifthsShift(info.chromatic) : 0) + (disp.interval ? fifthsShift(disp.interval[1]) : 0);
    let fifths = 0;
    for (const m of kids(partEl, 'measure')) {
      for (const el of Array.from(m.children)) {
        if (el.tagName === 'attributes') {
          const k = kid(el, 'key');
          if (k && kid(k, 'fifths')) fifths = num(k, 'fifths', 0);
          continue;
        }
        if (el.tagName !== 'note') continue;
        const pe = kid(el, 'pitch');
        if (!pe) continue;
        const written: Pitch = { step: Math.max(0, STEPS.indexOf(txt(pe, 'step') || 'C')), alter: num(pe, 'alter', 0), octave: num(pe, 'octave', 4) };
        const d = respellShift(shown(written), fifths + keyShift, mode);
        if (!d) continue;
        const w = shiftLetter(written, d);
        kid(pe, 'step')!.textContent = STEPS[w.step];
        kid(pe, 'octave')!.textContent = String(w.octave);
        let alter = kid(pe, 'alter');
        if (w.alter === 0) alter?.remove();
        else {
          if (!alter) {
            alter = doc.createElement('alter');
            kid(pe, 'step')!.after(alter);
          }
          alter.textContent = String(w.alter);
        }
        changed++;
        const mid = m.getAttribute('id');
        if (mid) touched.add(mid);
      }
    }
  });
  // 書き換えた小節の臨時記号（♯・♭・ナチュラル）を付け直す
  if (changed) recomputeAccidentals(doc, touched.size ? touched : undefined);
  return changed;
}
