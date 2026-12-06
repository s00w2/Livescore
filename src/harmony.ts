// 調と和音の分析：「ここは何 Dur か」「この和音で自分の音は何セント直すか（純正律）」
import { getParts, kids, kid, txt, num, STEPS, type PartInfo } from './musicxml';
import { transpose, germanName, fifthsShift, type Pitch } from './notenames';

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const DOREMI = ['ド', 'レ', 'ミ', 'ファ', 'ソ', 'ラ', 'シ'];
const IROHA = ['ハ', 'ニ', 'ホ', 'ヘ', 'ト', 'イ', 'ロ'];
const acc = (a: number) => (a > 0 ? '♯'.repeat(a) : a < 0 ? '♭'.repeat(-a) : '');
const pcOf = (p: Pitch) => (((STEP_SEMI[p.step] + p.alter) % 12) + 12) % 12;
const midiOf = (p: Pitch) => (p.octave + 1) * 12 + STEP_SEMI[p.step] + p.alter;

export const doremiName = (p: Pitch) => DOREMI[p.step] + acc(p.alter);
export const englishName = (p: Pitch) => STEPS[p.step] + acc(p.alter);

// ---------- 調 ----------

export interface KeyInfo {
  tonic: Pitch; // 主音（オクターブは無関係）
  minor: boolean;
  fifths: number; // 同じ調号の数（長調換算）
}

/** 調号（fifths）の長調・平行短調 */
export function keyFromFifths(fifths: number, minor: boolean): KeyInfo {
  const f = Math.max(-7, Math.min(7, fifths));
  const step = (((f * 4) % 7) + 7) % 7;
  const pc = (((f * 7) % 12) + 12) % 12;
  let alter = pc - STEP_SEMI[step];
  if (alter > 6) alter -= 12;
  if (alter < -6) alter += 12;
  let tonic: Pitch = { step, alter, octave: 4 };
  if (minor) tonic = transpose(tonic, -2, -3);
  return { tonic, minor, fifths: f };
}

/** 主音の音の高さ（0〜11）と長短から、調号の少ない書き方を選ぶ */
function keyFromPc(pc: number, minor: boolean): KeyInfo {
  const majorPc = minor ? (pc + 3) % 12 : pc;
  let f = (((majorPc * 7) % 12) + 12) % 12;
  if (f > 6) f -= 12; // ♯6 より ♭6（Ges/Fis は ♭ 側）
  return keyFromFifths(f, minor);
}

export function germanKeyName(k: KeyInfo): string {
  const n = germanName(k.tonic);
  return k.minor ? `${n.toLowerCase()}-moll` : `${n}-Dur`;
}

export function englishKeyName(k: KeyInfo): string {
  return `${englishName(k.tonic)} ${k.minor ? 'minor' : 'Major'}`;
}

/** 合奏の調（実音）を、その楽器の楽譜（記譜音）ではどの調で書かれるかに直す */
export function writtenKey(k: KeyInfo, info: PartInfo): KeyInfo {
  const [dia, chrom] = concertShift(info);
  return { tonic: transpose(k.tonic, -dia, -chrom), minor: k.minor, fifths: k.fifths - fifthsShift(chrom) };
}

/** その小節の調（調号の区切りでの調と、その辺りで聞こえる調） */
export function keyAt(data: ScoreHarmonyData, mi: number): { key: KeyInfo; local?: KeyInfo; section?: KeySection; sections: KeySection[] } {
  const sections = keySections(data);
  const section = sections.find((s) => mi >= s.start && mi <= s.end) || sections[0];
  const key = section?.key || keyFromFifths(data.sig[mi] ?? 0, false);
  const loc = localKey(data, mi);
  const local = loc && germanKeyName(loc) !== germanKeyName(key) ? loc : undefined;
  return { key, local, section, sections };
}

export function japaneseKeyName(k: KeyInfo): string {
  const a = k.tonic.alter;
  return (a > 0 ? '嬰'.repeat(a) : a < 0 ? '変'.repeat(-a) : '') + IROHA[k.tonic.step] + (k.minor ? '短調' : '長調');
}

export function keySigLabel(fifths: number): string {
  return fifths === 0 ? '調号なし' : fifths > 0 ? `♯${fifths}つ` : `♭${-fifths}つ`;
}

// Krumhansl-Kessler の調のプロファイル
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function corr(hist: number[], prof: number[], tonic: number): number {
  const n = 12;
  const x = Array.from({ length: n }, (_, i) => hist[(i + tonic) % 12]);
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = prof.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (prof[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (prof[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

/**
 * 音の使われ方（12音の長さの合計）から調を推定する。
 * sigFifths を渡すと、その調号の長調・短調を少し優先する。
 */
export function estimateKey(hist: number[], sigFifths?: number, onlySig = false): { key: KeyInfo; score: number } | undefined {
  if (hist.reduce((a, b) => a + b, 0) === 0) return undefined;
  const sigMajor = sigFifths === undefined ? -1 : (((sigFifths * 7) % 12) + 12) % 12;
  const sigMinor = sigMajor < 0 ? -1 : (sigMajor + 9) % 12;
  let best: { key: KeyInfo; score: number } | undefined;
  for (let pc = 0; pc < 12; pc++) {
    for (const minor of [false, true]) {
      const inSig = minor ? pc === sigMinor : pc === sigMajor;
      if (onlySig && !inSig) continue;
      const s = corr(hist, minor ? MINOR : MAJOR, pc) + (inSig ? 0.12 : 0);
      if (!best || s > best.score) {
        best = { key: inSig && sigFifths !== undefined ? keyFromFifths(sigFifths, minor) : keyFromPc(pc, minor), score: s };
      }
    }
  }
  return best;
}

// ---------- 楽譜全体の下ごしらえ ----------

export interface ScoreHarmonyData {
  parts: PartInfo[];
  /** 小節ごとの 12 音の長さ（実音、全パート） */
  hist: number[][];
  /** 小節ごとの調号（実音、長調換算） */
  sig: number[];
  /** 小節ごとに楽譜に書かれた mode（major/minor）があれば */
  mode: (string | undefined)[];
  /** 小節番号の表示用 */
  numbers: string[];
}

function concertShift(p: PartInfo): [number, number] {
  return [p.diatonic + 7 * p.octaveChange, p.chromatic + 12 * p.octaveChange];
}

export function prepareScore(doc: Document): ScoreHarmonyData {
  const parts = getParts(doc);
  const partEls = kids(doc.documentElement, 'part');
  const first = partEls[0];
  const count = first ? kids(first, 'measure').length : 0;
  const hist = Array.from({ length: count }, () => Array(12).fill(0) as number[]);
  const numbers = first ? kids(first, 'measure').map((m, i) => m.getAttribute('number') || String(i + 1)) : [];
  // 調号は打楽器でない最初のパートから
  const refIndex = Math.max(0, parts.findIndex((p) => !p.percussion));
  const sig: number[] = [];
  const mode: (string | undefined)[] = [];
  partEls.forEach((partEl, pi) => {
    const info = parts[pi];
    if (!info || info.percussion) return;
    const [, chrom] = concertShift(info);
    let fifths = 0;
    let md: string | undefined;
    let divisions = 1;
    kids(partEl, 'measure').forEach((m, mi) => {
      for (const a of kids(m, 'attributes')) {
        if (kid(a, 'divisions')) divisions = num(a, 'divisions', 1) || 1;
        const k = kid(a, 'key');
        if (k && kid(k, 'fifths')) {
          fifths = num(k, 'fifths', 0);
          md = txt(k, 'mode');
        }
      }
      if (pi === refIndex) {
        let f = fifths + fifthsShift(chrom);
        while (f > 7) f -= 12;
        while (f < -7) f += 12;
        sig[mi] = f;
        mode[mi] = md;
      }
      if (mi >= count) return;
      for (const n of kids(m, 'note')) {
        const p = kid(n, 'pitch');
        if (!p || kid(n, 'grace')) continue;
        const semi = STEP_SEMI[Math.max(0, STEPS.indexOf(txt(p, 'step') || 'C'))] + num(p, 'alter', 0) + chrom;
        hist[mi][((semi % 12) + 12) % 12] += num(n, 'duration', divisions) / divisions;
      }
    });
  });
  return { parts, hist, sig, mode, numbers };
}

function sumHist(data: ScoreHarmonyData, from: number, to: number): number[] {
  const h = Array(12).fill(0) as number[];
  for (let i = Math.max(0, from); i <= Math.min(data.hist.length - 1, to); i++) for (let k = 0; k < 12; k++) h[k] += data.hist[i][k];
  return h;
}

export interface KeySection {
  start: number; // 小節 index
  end: number;
  key: KeyInfo;
  fromScore: boolean; // 楽譜に長調・短調が書かれていた
}

/** 調号が変わるところで区切った「調の流れ」（長調か短調かは音の使われ方で判定） */
export function keySections(data: ScoreHarmonyData): KeySection[] {
  const out: KeySection[] = [];
  let start = 0;
  for (let i = 1; i <= data.sig.length; i++) {
    if (i === data.sig.length || data.sig[i] !== data.sig[start]) {
      const f = data.sig[start] ?? 0;
      const md = data.mode[start];
      let key: KeyInfo;
      let fromScore = false;
      if (md === 'minor' || md === 'major') {
        key = keyFromFifths(f, md === 'minor');
        fromScore = true;
      } else {
        // 最初と最後の数小節を重く見る（曲や部分の終わりは主和音が多い）
        const h = sumHist(data, start, i - 1);
        const tail = sumHist(data, Math.max(start, i - 2), i - 1);
        const head = sumHist(data, start, Math.min(i - 1, start + 1));
        const mix = h.map((v, k) => v + tail[k] * 1.5 + head[k]);
        key = estimateKey(mix, f, true)?.key || keyFromFifths(f, false);
      }
      out.push({ start, end: i - 1, key, fromScore });
      start = i;
    }
  }
  return out;
}

/** その小節あたり（前後2小節）で、実際には何調に聞こえるか */
export function localKey(data: ScoreHarmonyData, measure: number): KeyInfo | undefined {
  const h = sumHist(data, measure - 2, measure + 2);
  return estimateKey(h, data.sig[measure])?.key;
}

// ---------- 和音と純正律 ----------

interface Template {
  name: string; // コード記号のうしろ
  iv: number[]; // 根音からの半音
  minorish: boolean;
  label: string;
}
const TEMPLATES: Template[] = [
  { name: '', iv: [0, 4, 7], minorish: false, label: '長三和音' },
  { name: 'm', iv: [0, 3, 7], minorish: true, label: '短三和音' },
  { name: 'dim', iv: [0, 3, 6], minorish: true, label: '減三和音' },
  { name: 'aug', iv: [0, 4, 8], minorish: false, label: '増三和音' },
  { name: '7', iv: [0, 4, 7, 10], minorish: false, label: '属七の和音' },
  { name: 'M7', iv: [0, 4, 7, 11], minorish: false, label: '長七の和音' },
  { name: 'm7', iv: [0, 3, 7, 10], minorish: true, label: '短七の和音' },
  { name: 'm7(♭5)', iv: [0, 3, 6, 10], minorish: true, label: '半減七の和音' },
  { name: 'dim7', iv: [0, 3, 6, 9], minorish: true, label: '減七の和音' },
  { name: 'sus4', iv: [0, 5, 7], minorish: false, label: 'サス4' },
  { name: 'sus2', iv: [0, 2, 7], minorish: false, label: 'サス2' },
  { name: '6', iv: [0, 4, 7, 9], minorish: false, label: '付加6の和音' },
  { name: 'm6', iv: [0, 3, 7, 9], minorish: true, label: '短調の付加6の和音' },
  { name: 'add9', iv: [0, 2, 4, 7], minorish: false, label: '付加9の和音' },
  { name: '7(omit5)', iv: [0, 4, 10], minorish: false, label: '属七の和音（5度なし）' },
  { name: '(omit5)', iv: [0, 4], minorish: false, label: '長三和音（5度なし）' },
  { name: 'm(omit5)', iv: [0, 3], minorish: true, label: '短三和音（5度なし）' },
  { name: '5', iv: [0, 7], minorish: false, label: '空虚5度（3度なし）' },
];

export interface ChordNote {
  id: string;
  partIndex: number;
  partName: string;
  written: Pitch;
  concert: Pitch;
  midi: number; // 実音
}

export interface Role {
  role: string; // 根音・第3音 など
  cents: number; // 平均律からの補正（純正律）
  ratio: string;
}

export interface ChordResult {
  symbol: string; // 例 B♭/D
  rootName: string; // ドイツ音名
  label: string; // 長三和音 など
  minorish: boolean;
  root: Pitch;
  bass: Pitch;
  roles: Map<string, Role>; // note id → 役割
  roman?: string;
  unison: boolean; // 1つの音（とオクターブ）だけ
}

const cents = (num: number, den: number, semis: number) => 1200 * Math.log2(num / den) - semis * 100;

/** 根音からの音程（半音）→ 役割と純正律の補正 */
function roleFor(semis: number, t: Template | undefined): Role {
  const r = (role: string, n: number, d: number): Role => ({ role, cents: cents(n, d, semis), ratio: `${n}/${d}` });
  switch (semis) {
    case 0:
      return { role: '根音', cents: 0, ratio: '1/1' };
    case 1:
      return r('短2度（非和声音）', 16, 15);
    case 2:
      return r(t?.name === 'sus2' ? '第2音' : '第9音', 9, 8);
    case 3:
      return r('第3音（短3度）', 6, 5);
    case 4:
      return r('第3音（長3度）', 5, 4);
    case 5:
      return r(t?.name === 'sus4' ? '第4音' : '第11音（4度）', 4, 3);
    case 6:
      return t && (t.iv.includes(6) || t.name === 'dim')
        ? r('第5音（減5度）', 64, 45)
        : r('増4度', 45, 32);
    case 7:
      return r('第5音', 3, 2);
    case 8:
      return t?.name === 'aug' ? r('第5音（増5度）', 25, 16) : r('短6度', 8, 5);
    case 9:
      return t?.name === 'dim7' ? r('第7音（減7度）', 5, 3) : r('第6音', 5, 3);
    case 10:
      // 属七の7度は自然七度（7/4）まで下げると最もよく響く
      return t && (t.name === '7' || t.name === '7(omit5)') ? r('第7音（短7度）', 7, 4) : r('第7音（短7度）', 9, 5);
    case 11:
      return r('第7音（長7度）', 15, 8);
  }
  return { role: '', cents: 0, ratio: '' };
}

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];

export function analyzeChord(notes: ChordNote[], key?: KeyInfo): ChordResult | undefined {
  if (!notes.length) return undefined;
  const pcs = [...new Set(notes.map((n) => n.midi % 12))];
  const bassNote = notes.reduce((a, b) => (b.midi < a.midi ? b : a));
  const bassPc = bassNote.midi % 12;
  // 各音の高さの重み（たくさんのパートが吹いている音ほど重要）
  const weight = new Map<number, number>();
  for (const n of notes) weight.set(n.midi % 12, (weight.get(n.midi % 12) || 0) + 1);

  let best: { root: number; t: Template; score: number } | undefined;
  if (pcs.length >= 2) {
    for (const root of pcs) {
      for (const t of TEMPLATES) {
        const tones = new Set(t.iv.map((i) => (root + i) % 12));
        let covered = 0;
        let extra = 0;
        for (const pc of pcs) {
          if (tones.has(pc)) covered += 1 + Math.min(2, weight.get(pc)!) * 0.05;
          else extra++;
        }
        const missing = t.iv.length - pcs.filter((pc) => tones.has(pc)).length;
        const score = covered * 2 - extra * 1.6 - missing * 1.1 + (root === bassPc ? 0.6 : 0) - t.iv.length * 0.05 + (t.iv.length <= 2 ? -0.4 : 0);
        if (!best || score > best.score) best = { root, t, score };
      }
    }
  }
  // 根音の書き方（実際の音符の綴り）
  const rootPc = best ? best.root : bassPc;
  const rootNote = notes.filter((n) => n.midi % 12 === rootPc).reduce((a, b) => (b.midi < a.midi ? b : a));
  const root = rootNote.concert;
  const roles = new Map<string, Role>();
  for (const n of notes) {
    const semis = (((n.midi - rootNote.midi) % 12) + 12) % 12;
    roles.set(n.id, roleFor(semis, best?.t));
  }
  const unison = pcs.length === 1;
  const t = best?.t;
  const rootEng = englishName(root);
  let symbol = unison ? rootEng : rootEng + (t?.name ?? '');
  if (!unison && bassPc !== rootPc) symbol += '/' + englishName(bassNote.concert);
  let roman: string | undefined;
  if (key && t && !unison) {
    const deg = (root.step - key.tonic.step + 7) % 7;
    const scale = key.minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
    const tonicPc = pcOf(key.tonic);
    let diff = ((pcOf(root) - tonicPc - scale[deg]) % 12 + 12) % 12;
    if (diff > 6) diff -= 12;
    // 短調の導音（VII）は ♯ を付けない
    if (key.minor && deg === 6 && diff === 1) diff = 0;
    let rn = ROMAN[deg];
    if (t.minorish) rn = rn.toLowerCase();
    const suffix: Record<string, string> = { dim: '°', aug: '+', '7': '7', '7(omit5)': '7', M7: 'M7', m7: '7', 'm7(♭5)': 'ø7', dim7: '°7', '6': '6', m6: '6' };
    roman = acc(diff) + rn + (suffix[t.name] || '');
  }
  return {
    symbol,
    rootName: germanName(root),
    label: unison ? (notes.length > 1 ? 'ユニゾン・オクターブ' : '単音') : t?.label || '',
    minorish: !!t?.minorish,
    root,
    bass: bassNote.concert,
    roles,
    roman,
    unison,
  };
}

/** 楽譜の音符 id から、和音の分析に使う情報を作る */
export function chordNoteFromElement(note: Element, partIndex: number, info: PartInfo): ChordNote | undefined {
  const p = kid(note, 'pitch');
  if (!p || info.percussion || kid(note, 'grace')) return undefined;
  const written: Pitch = { step: Math.max(0, STEPS.indexOf(txt(p, 'step') || 'C')), alter: num(p, 'alter', 0), octave: num(p, 'octave', 4) };
  const [dia, chrom] = concertShift(info);
  const concert = transpose(written, dia, chrom);
  return { id: note.getAttribute('id') || '', partIndex, partName: info.name, written, concert, midi: midiOf(concert) };
}
