// MusicXML の読み込み・正規化・パート操作・ページ結合など
import { unzipSync, strFromU8 } from 'fflate';
import type { InstrumentPreset } from './instruments';

export const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
// 調号の順（♯: F C G D A E B / ♭: B E A D G C F）
const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

export const TYPE_QUARTERS: Record<string, number> = {
  maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5,
  '16th': 0.25, '32nd': 0.125, '64th': 0.0625, '128th': 0.03125,
};
export const TYPE_ORDER = ['128th', '64th', '32nd', '16th', 'eighth', 'quarter', 'half', 'whole', 'breve'];

export interface PartInfo {
  id: string;
  name: string;
  abbr: string;
  staves: number;
  diatonic: number;
  chromatic: number;
  octaveChange: number;
  program: number; // 0-based
  percussion: boolean;
  measures: number;
}

// ---------- 基本 ----------

export function parseXml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error('XMLの解析に失敗しました: ' + (err.textContent || '').slice(0, 200));
  return doc;
}

export function serialize(doc: Document): string {
  let s = new XMLSerializer().serializeToString(doc);
  if (!s.startsWith('<?xml')) s = '<?xml version="1.0" encoding="UTF-8"?>\n' + s;
  return s;
}

const kids = (el: Element, name?: string): Element[] =>
  Array.from(el.children).filter((c) => !name || c.tagName === name);
const kid = (el: Element, name: string): Element | undefined => kids(el, name)[0];
const txt = (el: Element | undefined | null, name: string): string | undefined => {
  if (!el) return undefined;
  const k = kid(el, name);
  return k ? (k.textContent || '').trim() : undefined;
};
const num = (el: Element | undefined | null, name: string, def = 0): number => {
  const t = txt(el, name);
  const n = t === undefined ? NaN : parseFloat(t);
  return isNaN(n) ? def : n;
};

function setChildText(doc: Document, el: Element, name: string, value: string, before?: string[]): Element {
  let c = kid(el, name);
  if (!c) {
    c = doc.createElement(name);
    insertOrdered(el, c, before);
  }
  c.textContent = value;
  return c;
}

/** before: c を挿入するとき、これらの要素のうち最初に見つかったものの前に入れる */
function insertOrdered(parent: Element, c: Element, before?: string[]) {
  if (before) {
    for (const child of Array.from(parent.children)) {
      if (before.includes(child.tagName)) {
        parent.insertBefore(c, child);
        return;
      }
    }
  }
  parent.appendChild(c);
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : Math.abs(a));
const lcm = (a: number, b: number): number => (a && b ? (a / gcd(a, b)) * b : Math.max(a, b));

// ---------- 読み込み ----------

export type LoadedScore = { kind: 'musicxml'; xml: string; title: string } | { kind: 'other'; data: string; title: string };

export async function readScoreFile(file: File): Promise<LoadedScore> {
  const name = file.name.replace(/\.[^.]+$/, '');
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mxl')) {
    const xml = unzipMxl(new Uint8Array(await file.arrayBuffer()));
    return { kind: 'musicxml', xml, title: titleOf(xml) || name };
  }
  const text = await file.text();
  if (text.includes('<score-partwise') || text.includes('<score-timewise')) {
    return { kind: 'musicxml', xml: text, title: titleOf(text) || name };
  }
  // MEI / ABC / Humdrum などは Verovio にそのまま渡す
  return { kind: 'other', data: text, title: name };
}

export function unzipMxl(data: Uint8Array): string {
  const files = unzipSync(data);
  let root: string | undefined;
  const container = files['META-INF/container.xml'];
  if (container) {
    const m = strFromU8(container).match(/full-path="([^"]+)"/);
    if (m) root = m[1];
  }
  if (!root || !files[root]) {
    root = Object.keys(files).find((f) => !f.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(f));
  }
  if (!root) throw new Error('MXLファイル内に楽譜が見つかりません');
  return strFromU8(files[root]);
}

function titleOf(xml: string): string | undefined {
  const m = xml.match(/<work-title>([^<]*)<\/work-title>/) || xml.match(/<movement-title>([^<]*)<\/movement-title>/);
  return m ? m[1].trim() : undefined;
}

export function getTitle(doc: Document): string {
  const root = doc.documentElement;
  return txt(kid(root, 'work'), 'work-title') || txt(root, 'movement-title') || '';
}

export function setTitle(doc: Document, title: string) {
  const root = doc.documentElement;
  let work = kid(root, 'work');
  if (!work) {
    work = doc.createElement('work');
    root.insertBefore(work, root.firstElementChild);
  }
  setChildText(doc, work, 'work-title', title);
  const mt = kid(root, 'movement-title');
  if (mt) mt.textContent = title;
}

// ---------- 正規化 ----------

/** score-timewise → partwise、divisions 統一、id 付与。楽譜を編集可能な状態にする */
export function normalize(doc: Document, opts: { fixAccidentals?: boolean } = {}): Document {
  if (doc.documentElement.tagName === 'score-timewise') doc = timewiseToPartwise(doc);
  normalizeDivisions(doc);
  fixTuplets(doc);
  ensureIds(doc);
  const needAcc = opts.fixAccidentals ?? !hasAnyAccidentalMarks(doc);
  if (needAcc) recomputeAccidentals(doc);
  return doc;
}

const TYPE_Q: Record<string, number> = { maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625, '128th': 0.03125, '256th': 0.015625 };

/**
 * 連符の範囲を示す <tuplet type="start/stop"> が抜けている連符に付け足す。
 * Verovio はこの印がないと、<time-modification> があっても連符を普通の音符の長さで鳴らしてしまう
 * （OMR の結果や一部のソフトの書き出しで起きる）。付け足した数を返す
 */
export function fixTuplets(doc: Document): number {
  let added = 0;
  const isPow2Value = (q: number) => {
    for (let v = 1 / 64; v <= 8; v *= 2) if (Math.abs(q - v) < 1e-6 || Math.abs(q - v * 1.5) < 1e-6) return true;
    return false;
  };
  const mark = (n: Element, type: 'start' | 'stop') => {
    let nots = kid(n, 'notations');
    if (!nots) {
      nots = doc.createElement('notations');
      const before = kid(n, 'lyric') || kid(n, 'play') || kid(n, 'listen');
      if (before) n.insertBefore(nots, before);
      else n.appendChild(nots);
    }
    const t = doc.createElement('tuplet');
    t.setAttribute('type', type);
    nots.appendChild(t);
    added++;
  };
  for (const part of kids(doc.documentElement, 'part')) {
    let divs = 1;
    for (const m of kids(part, 'measure')) {
      for (const a of kids(m, 'attributes')) if (kid(a, 'divisions')) divs = num(a, 'divisions', divs);
      // 声部ごとに順に見る
      const voices = new Map<string, Element[]>();
      for (const n of kids(m, 'note')) {
        if (kid(n, 'chord') || kid(n, 'grace')) continue;
        const v = (txt(n, 'voice') || '1') + '/' + (txt(n, 'staff') || '1');
        if (!voices.has(v)) voices.set(v, []);
        voices.get(v)!.push(n);
      }
      for (const notes of voices.values()) {
        let depth = 0; // もともと印がある連符の中か
        let group: Element[] = [];
        let key = '';
        let sum = 0;
        let actual = 0;
        let minQ = Infinity; // 組の中でいちばん短い音価
        const close = () => {
          if (group.length) {
            mark(group[0], 'start');
            mark(group[group.length - 1], 'stop');
          }
          group = [];
          sum = 0;
          minQ = Infinity;
          key = '';
        };
        for (const n of notes) {
          const existing = Array.from(n.querySelectorAll('notations > tuplet'));
          if (existing.length || depth > 0) {
            if (group.length) close();
            for (const t of existing) {
              if (t.getAttribute('type') === 'start') depth++;
              else if (t.getAttribute('type') === 'stop') depth = Math.max(0, depth - 1);
            }
            continue;
          }
          const tm = kid(n, 'time-modification');
          if (!tm) {
            if (group.length) close();
            continue;
          }
          const an = num(tm, 'actual-notes', 0);
          const nn = num(tm, 'normal-notes', 0);
          if (!(an > 0 && nn > 0) || an === nn) continue;
          const k = `${an}:${nn}`;
          if (group.length && k !== key) close();
          key = k;
          actual = an;
          group.push(n);
          // 書かれた音価（四分音符単位）
          const ty = txt(n, 'type');
          let q = ty && TYPE_Q[ty] !== undefined ? TYPE_Q[ty] * (2 - Math.pow(0.5, kids(n, 'dot').length)) : (num(n, 'duration', 0) / divs) * (an / nn);
          sum += q;
          minQ = Math.min(minQ, q);
          // 書かれた音価の合計 ÷ actual が 1つの音価（組の中の音より短くない）になったら1組
          // （3連8分×3、5連16分×5、6連16分×6 など）
          if (isPow2Value(sum / actual) && sum / actual >= minQ - 1e-6) close();
        }
        if (group.length) close();
      }
    }
  }
  return added;
}

function timewiseToPartwise(doc: Document): Document {
  const out = document.implementation.createDocument(null, 'score-partwise', null);
  const root = out.documentElement;
  root.setAttribute('version', doc.documentElement.getAttribute('version') || '4.0');
  const parts = new Map<string, Element>();
  for (const child of kids(doc.documentElement)) {
    if (child.tagName !== 'measure') root.appendChild(out.importNode(child, true));
  }
  for (const m of kids(doc.documentElement, 'measure')) {
    for (const p of kids(m, 'part')) {
      const id = p.getAttribute('id') || '';
      let part = parts.get(id);
      if (!part) {
        part = out.createElement('part');
        part.setAttribute('id', id);
        parts.set(id, part);
        root.appendChild(part);
      }
      const nm = out.createElement('measure');
      for (const a of Array.from(m.attributes)) nm.setAttribute(a.name, a.value);
      for (const c of Array.from(p.childNodes)) nm.appendChild(out.importNode(c, true));
      part.appendChild(nm);
    }
  }
  return out;
}

const DURATION_HOLDERS = ['note', 'backup', 'forward', 'figured-bass'];

export function getDivisionsLcm(doc: Document): number {
  let l = 480;
  for (const d of Array.from(doc.getElementsByTagName('divisions'))) {
    const v = parseInt(d.textContent || '0', 10);
    if (v > 0) l = lcm(l, v);
  }
  return l;
}

/** すべてのパートの divisions を target に統一する（編集で 64分・連符を扱えるように） */
export function normalizeDivisions(doc: Document, target = getDivisionsLcm(doc)) {
  for (const part of kids(doc.documentElement, 'part')) {
    let cur = 1;
    let firstAttr: Element | undefined;
    for (const m of kids(part, 'measure')) {
      for (const el of kids(m)) {
        if (el.tagName === 'attributes') {
          if (!firstAttr) firstAttr = el;
          const d = kid(el, 'divisions');
          if (d) {
            cur = parseInt(d.textContent || '1', 10) || 1;
            d.textContent = String(target);
          }
        } else if (DURATION_HOLDERS.includes(el.tagName)) {
          const dur = kid(el, 'duration');
          if (dur) dur.textContent = String(Math.round((parseFloat(dur.textContent || '0') * target) / cur));
        }
      }
    }
    if (!firstAttr) {
      const m0 = kids(part, 'measure')[0];
      if (m0) {
        firstAttr = doc.createElement('attributes');
        m0.insertBefore(firstAttr, m0.firstElementChild);
      }
    }
    if (firstAttr && !kid(firstAttr, 'divisions')) {
      const d = doc.createElement('divisions');
      d.textContent = String(target);
      firstAttr.insertBefore(d, firstAttr.firstElementChild);
    }
  }
}

let idCounter = 0;
export function newId(prefix = 'e'): string {
  idCounter++;
  return prefix + Date.now().toString(36).slice(-4) + idCounter.toString(36) + Math.random().toString(36).slice(2, 5);
}

/** note と measure に一意な id を付与（Verovio が SVG の id としてそのまま使う） */
export function ensureIds(doc: Document) {
  const seen = new Set<string>();
  const fix = (el: Element, prefix: string) => {
    let id = el.getAttribute('id');
    if (!id || seen.has(id) || !/^[A-Za-z_][\w.-]*$/.test(id)) {
      id = newId(prefix);
      el.setAttribute('id', id);
    }
    seen.add(id);
  };
  // part-list / part の id はそのまま使う
  for (const el of Array.from(doc.getElementsByTagName('score-part'))) seen.add(el.getAttribute('id') || '');
  for (const part of kids(doc.documentElement, 'part')) {
    for (const m of kids(part, 'measure')) {
      fix(m, 'm');
      for (const n of kids(m, 'note')) fix(n, 'n');
    }
  }
}

function hasAnyAccidentalMarks(doc: Document): boolean {
  return doc.getElementsByTagName('accidental').length > 0;
}

// ---------- 臨時記号 ----------

export function keyAlterMap(fifths: number): Record<string, number> {
  const map: Record<string, number> = {};
  if (fifths > 0) SHARP_ORDER.slice(0, fifths).forEach((s) => (map[s] = 1));
  if (fifths < 0) FLAT_ORDER.slice(0, -fifths).forEach((s) => (map[s] = -1));
  return map;
}

const ACC_NAME: Record<string, string> = {
  '-2': 'flat-flat', '-1': 'flat', '0': 'natural', '1': 'sharp', '2': 'double-sharp',
};

/**
 * 調号と小節内の臨時記号の状態から <accidental> を付け直す。
 * measureIds を指定するとその小節だけを処理（それ以外の小節も状態追跡のために走査する）。
 */
export function recomputeAccidentals(doc: Document, measureIds?: Set<string>) {
  for (const part of kids(doc.documentElement, 'part')) {
    let fifths = 0;
    for (const m of kids(part, 'measure')) {
      // 小節ごとに状態をリセット（staff ごと）
      const state = new Map<string, number>(); // key: staff|step|octave -> alter
      const target = !measureIds || measureIds.has(m.getAttribute('id') || '');
      for (const el of kids(m)) {
        if (el.tagName === 'attributes') {
          const key = kid(el, 'key');
          if (key && kid(key, 'fifths')) fifths = num(key, 'fifths');
          continue;
        }
        if (el.tagName !== 'note') continue;
        const pitch = kid(el, 'pitch');
        if (!pitch) continue;
        const step = txt(pitch, 'step') || 'C';
        const alter = Math.round(num(pitch, 'alter', 0));
        const octave = num(pitch, 'octave', 4);
        const staff = txt(el, 'staff') || '1';
        const k = `${staff}|${step}|${octave}`;
        const keyAlter = keyAlterMap(fifths)[step] || 0;
        const prev = state.has(k) ? state.get(k)! : keyAlter;
        const tiedFromPrev = kids(el, 'tie').some((t) => t.getAttribute('type') === 'stop');
        if (target) {
          const existing = kid(el, 'accidental');
          const isFirstInMeasureTied = tiedFromPrev && !state.has(k);
          if (alter !== prev && !isFirstInMeasureTied) {
            const name = ACC_NAME[String(alter)] || 'natural';
            if (existing) existing.textContent = name;
            else {
              const a = doc.createElement('accidental');
              a.textContent = name;
              insertOrdered(el, a, ['time-modification', 'stem', 'notehead', 'notehead-text', 'staff', 'beam', 'notations', 'lyric', 'play', 'listen']);
            }
          } else if (existing && !existing.hasAttribute('cautionary') && !existing.hasAttribute('parentheses')) {
            existing.remove();
          }
        }
        state.set(k, alter);
      }
    }
  }
}

// ---------- パート情報 ----------

export function getParts(doc: Document): PartInfo[] {
  const root = doc.documentElement;
  const plist = kid(root, 'part-list');
  const parts: PartInfo[] = [];
  const partEls = new Map(kids(root, 'part').map((p) => [p.getAttribute('id') || '', p]));
  for (const sp of plist ? kids(plist, 'score-part') : []) {
    const id = sp.getAttribute('id') || '';
    const pel = partEls.get(id);
    let staves = 1;
    let tr: Element | undefined;
    let measures = 0;
    if (pel) {
      const ms = kids(pel, 'measure');
      measures = ms.length;
      for (const m of ms) {
        for (const a of kids(m, 'attributes')) {
          const st = num(a, 'staves', 0);
          if (st > staves) staves = st;
          if (!tr) tr = kid(a, 'transpose');
        }
      }
    }
    const midi = kid(sp, 'midi-instrument');
    const channel = num(midi, 'midi-channel', 0);
    const program = num(midi, 'midi-program', 1) - 1;
    parts.push({
      id,
      name: txt(sp, 'part-name') || id,
      abbr: txt(sp, 'part-abbreviation') || '',
      staves,
      diatonic: num(tr, 'diatonic', 0),
      chromatic: num(tr, 'chromatic', 0),
      octaveChange: num(tr, 'octave-change', 0),
      program: Math.max(0, program),
      percussion: channel === 10,
      measures,
    });
  }
  return parts;
}

/** 指定したパートだけを残した楽譜を作る */
export function extractParts(doc: Document, partIds: string[]): Document {
  const out = doc.cloneNode(true) as Document;
  const root = out.documentElement;
  const keep = new Set(partIds);
  const plist = kid(root, 'part-list');
  if (plist) {
    for (const c of kids(plist)) {
      if (c.tagName === 'score-part' && !keep.has(c.getAttribute('id') || '')) c.remove();
      if (c.tagName === 'part-group' && keep.size <= 1) c.remove();
    }
  }
  // テンポ記号は上のパート（フルートなど）にしか書かれていないことが多いので、
  // 表示するパートにテンポの指定がなければ写す（再生・カーソルのテンポがずれないように）
  const allParts = kids(root, 'part');
  const kept = allParts.filter((p) => keep.has(p.getAttribute('id') || ''));
  if (kept.length && kept.length < allParts.length) copyTempos(allParts, kept[0]);
  for (const p of allParts) if (!keep.has(p.getAttribute('id') || '')) p.remove();
  return out;
}

/** 小節の中での位置（4分音符 = 1）ごとに、テンポを指定している要素を集める */
/** 全パートに効く再生の指示：テンポと、D.S.・D.C.・Coda・Fine などの行き先 */
const PLAYBACK_SOUND_ATTRS = ['tempo', 'segno', 'coda', 'dalsegno', 'dacapo', 'tocoda', 'fine'];
const soundKinds = (c: Element): string[] => {
  const snd = c.tagName === 'sound' ? c : kid(c, 'sound');
  return snd ? PLAYBACK_SOUND_ATTRS.filter((a) => snd.hasAttribute(a)) : [];
};

function tempoMarks(measure: Element, divisions: number): { q: number; el: Element; kinds: string[] }[] {
  const out: { q: number; el: Element; kinds: string[] }[] = [];
  let pos = 0;
  for (const c of kids(measure)) {
    if (c.tagName === 'note') {
      if (!kid(c, 'chord') && !kid(c, 'grace')) pos += num(c, 'duration', 0);
    } else if (c.tagName === 'backup') pos -= num(c, 'duration', 0);
    else if (c.tagName === 'forward') pos += num(c, 'duration', 0);
    else if (c.tagName === 'direction' || c.tagName === 'sound') {
      const kinds = soundKinds(c);
      if (kinds.length) out.push({ q: (pos + num(c, 'offset', 0)) / divisions, el: c, kinds });
    }
  }
  return out;
}

function copyTempos(parts: Element[], target: Element) {
  const divsOf = (part: Element) => {
    const res: number[] = [];
    let d = 1;
    for (const m of kids(part, 'measure')) {
      for (const a of kids(m, 'attributes')) if (kid(a, 'divisions')) d = num(a, 'divisions', 1) || 1;
      res.push(d);
    }
    return res;
  };
  const tMeasures = kids(target, 'measure');
  const tDivs = divsOf(target);
  for (const src of parts) {
    if (src === target) continue;
    const sDivs = divsOf(src);
    kids(src, 'measure').forEach((m, i) => {
      const tm = tMeasures[i];
      if (!tm) return;
      // 写す先のパートにもうある種類の指示は写さない
      const have = new Set(tempoMarks(tm, tDivs[i]).flatMap((x) => x.kinds));
      const marks = tempoMarks(m, sDivs[i]).filter((x) => !x.kinds.some((k) => have.has(k)));
      for (const { kinds } of marks) for (const k of kinds) have.add(k);
      for (const { q, el } of marks) {
        const c = el.cloneNode(true) as Element;
        for (const x of ['offset', 'staff', 'voice']) kid(c, x)?.remove();
        const off = Math.round(q * tDivs[i]);
        if (off > 0 && c.tagName === 'direction') {
          const o = c.ownerDocument.createElement('offset');
          o.textContent = String(off);
          const snd = kid(c, 'sound');
          c.insertBefore(o, snd || null);
        }
        if (c.tagName === 'direction') c.setAttribute('placement', 'above');
        // 小節の頭（属性・改ページ情報の後ろ）に入れる
        let ref: Element | null = tm.firstElementChild;
        while (ref && ['attributes', 'print', 'barline'].includes(ref.tagName) && ref.getAttribute('location') !== 'right') ref = ref.nextElementSibling;
        tm.insertBefore(c, ref);
      }
    });
  }
}

/** パート譜用：連続する全休符小節を複数小節休符にまとめる */
export function applyMultiRests(doc: Document) {
  const root = doc.documentElement;
  const parts = kids(root, 'part');
  if (parts.length === 0) return;
  const measuresByPart = parts.map((p) => kids(p, 'measure'));
  const n = Math.min(...measuresByPart.map((m) => m.length));
  const isRestMeasure = (i: number) =>
    measuresByPart.every((ms) => {
      const m = ms[i];
      const notes = kids(m, 'note');
      if (notes.length === 0) return false;
      if (!notes.every((x) => kid(x, 'rest'))) return false;
      // 小節の途中で何かが起きる場合はまとめない
      for (const c of kids(m)) {
        if (c.tagName === 'direction') {
          const t = c.textContent || '';
          if (kid(c, 'sound')?.hasAttribute('tempo') || c.getElementsByTagName('rehearsal').length || t.trim()) return false;
        }
        if (c.tagName === 'barline') {
          const style = txt(c, 'bar-style');
          if (kid(c, 'repeat') || kid(c, 'ending') || (style && style !== 'regular' && c.getAttribute('location') !== 'left')) return false;
        }
        if (c.tagName === 'attributes' && (kid(c, 'key') || kid(c, 'time') || kid(c, 'clef'))) {
          // 先頭小節以外で拍子・調が変わる場合は区切る
          if (i > 0) return false;
        }
      }
      return true;
    });
  let i = 0;
  while (i < n) {
    if (!isRestMeasure(i)) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && isRestMeasure(j + 1)) j++;
    const len = j - i + 1;
    if (len >= 2) {
      for (const ms of measuresByPart) {
        const m = ms[i];
        // 調・音部記号と同じ <attributes> に入れると Verovio が余計な音部記号を描くため、別の要素にする
        const attr = doc.createElement('attributes');
        const existing = kids(m, 'attributes');
        if (existing.length) existing[existing.length - 1].after(attr);
        else m.insertBefore(attr, m.firstElementChild);
        const style = doc.createElement('measure-style');
        const mr = doc.createElement('multiple-rest');
        mr.textContent = String(len);
        style.appendChild(mr);
        attr.appendChild(style);
      }
    }
    i = j + 1;
  }
}

// ---------- 移調 ----------

export function transposePitchEl(pitch: Element, diatonic: number, chromatic: number) {
  const doc = pitch.ownerDocument;
  const step = txt(pitch, 'step') || 'C';
  const alter = num(pitch, 'alter', 0);
  const octave = num(pitch, 'octave', 4);
  const idx = STEPS.indexOf(step);
  const semi = octave * 12 + STEP_SEMI[idx] + alter + chromatic;
  const ndi = octave * 7 + idx + diatonic;
  const nOct = Math.floor(ndi / 7);
  const nIdx = ((ndi % 7) + 7) % 7;
  const nAlter = semi - (nOct * 12 + STEP_SEMI[nIdx]);
  setChildText(doc, pitch, 'step', STEPS[nIdx]);
  if (nAlter !== 0) setChildText(doc, pitch, 'alter', String(nAlter), ['octave']);
  else kid(pitch, 'alter')?.remove();
  setChildText(doc, pitch, 'octave', String(nOct));
}

export function fifthsDelta(chromatic: number): number {
  let d = (((chromatic * 7) % 12) + 12) % 12;
  if (d > 6) d -= 12;
  return d;
}

function normalizeFifths(f: number): number {
  while (f > 7) f -= 12;
  while (f < -7) f += 12;
  return f;
}

/** パートの音符を移調（実音で書かれたパートを記譜音に直すときなど） */
export function transposePart(part: Element, diatonic: number, chromatic: number) {
  for (const p of Array.from(part.getElementsByTagName('pitch'))) transposePitchEl(p, diatonic, chromatic);
  const delta = fifthsDelta(chromatic);
  for (const f of Array.from(part.getElementsByTagName('fifths'))) {
    if (f.parentElement?.tagName === 'key') f.textContent = String(normalizeFifths(parseInt(f.textContent || '0', 10) + delta));
  }
  for (const acc of Array.from(part.getElementsByTagName('accidental'))) acc.remove();
}

// ---------- 楽器の割り当て ----------

export function setPartInstrument(doc: Document, partId: string, preset: InstrumentPreset, opts: { name?: string; convertFromConcert?: boolean } = {}) {
  const root = doc.documentElement;
  const sp = Array.from(doc.getElementsByTagName('score-part')).find((x) => x.getAttribute('id') === partId);
  const part = kids(root, 'part').find((x) => x.getAttribute('id') === partId);
  if (!sp || !part) return;
  const before = getParts(doc).find((x) => x.id === partId)!;
  setChildText(doc, sp, 'part-name', opts.name || preset.name);
  setChildText(doc, sp, 'part-abbreviation', preset.abbr, ['part-abbreviation-display', 'group', 'score-instrument', 'player', 'midi-device', 'midi-instrument']);
  for (const c of kids(sp)) if (['score-instrument', 'midi-device', 'midi-instrument'].includes(c.tagName)) c.remove();
  const iid = partId + '-I1';
  const si = doc.createElement('score-instrument');
  si.setAttribute('id', iid);
  const iname = doc.createElement('instrument-name');
  iname.textContent = preset.name;
  si.appendChild(iname);
  sp.appendChild(si);
  const mi = doc.createElement('midi-instrument');
  mi.setAttribute('id', iid);
  const allParts = kids(root, 'part');
  const idx = allParts.indexOf(part);
  const ch = preset.percussion ? 10 : ((idx % 15) + 1 >= 10 ? (idx % 15) + 2 : (idx % 15) + 1);
  const mc = doc.createElement('midi-channel');
  mc.textContent = String(ch);
  const mp = doc.createElement('midi-program');
  mp.textContent = String(preset.program + 1);
  mi.appendChild(mc);
  mi.appendChild(mp);
  sp.appendChild(mi);

  // 実音 → 記譜音への変換（必要な場合）
  if (opts.convertFromConcert) {
    const newSounding = preset.chromatic + preset.octaveChange * 12;
    const oldSounding = before.chromatic + before.octaveChange * 12;
    const dChrom = oldSounding - newSounding;
    const dDia = before.diatonic + before.octaveChange * 7 - (preset.diatonic + preset.octaveChange * 7);
    if (dChrom !== 0) transposePart(part, dDia, dChrom);
  }

  // <transpose> を最初の小節に設定、他は削除
  for (const t of Array.from(part.getElementsByTagName('transpose'))) t.remove();
  const m0 = kids(part, 'measure')[0];
  if (!m0) return;
  let attr = kid(m0, 'attributes');
  if (!attr) {
    attr = doc.createElement('attributes');
    m0.insertBefore(attr, m0.firstElementChild);
  }
  if (preset.diatonic || preset.chromatic || preset.octaveChange) {
    const t = doc.createElement('transpose');
    const d = doc.createElement('diatonic');
    d.textContent = String(preset.diatonic);
    const c = doc.createElement('chromatic');
    c.textContent = String(preset.chromatic);
    t.appendChild(d);
    t.appendChild(c);
    if (preset.octaveChange) {
      const o = doc.createElement('octave-change');
      o.textContent = String(preset.octaveChange);
      t.appendChild(o);
    }
    insertOrdered(attr, t, ['for-part', 'directive', 'measure-style']);
  }
  if (opts.convertFromConcert) recomputeAccidentals(doc);
}

export function renamePart(doc: Document, partId: string, name: string) {
  const sp = Array.from(doc.getElementsByTagName('score-part')).find((x) => x.getAttribute('id') === partId);
  if (sp) setChildText(doc, sp, 'part-name', name);
}

// ---------- ページ結合（OMR の結果をつなぐ） ----------

interface AttrState {
  fifths?: string;
  time?: string;
  clefs: Record<string, string>;
}

/** 複数ページの MusicXML を順番に連結する。パートは順番で対応付ける。 */
export function mergeScores(docs: Document[]): Document {
  if (docs.length === 0) throw new Error('結合する楽譜がありません');
  const target = docs.reduce((l, d) => lcm(l, getDivisionsLcm(d)), 480);
  docs.forEach((d) => normalizeDivisions(d, target));
  const base = docs[0].cloneNode(true) as Document;
  const root = base.documentElement;
  const maxParts = Math.max(...docs.map((d) => kids(d.documentElement, 'part').length));
  // パート数をそろえる
  let baseParts = kids(root, 'part');
  const plist = kid(root, 'part-list') || root.appendChild(base.createElement('part-list'));
  while (baseParts.length < maxParts) {
    const id = 'P' + (baseParts.length + 1);
    const sp = base.createElement('score-part');
    sp.setAttribute('id', id);
    const pn = base.createElement('part-name');
    pn.textContent = 'Part ' + (baseParts.length + 1);
    sp.appendChild(pn);
    plist.appendChild(sp);
    const part = base.createElement('part');
    part.setAttribute('id', id);
    // 既存の小節数ぶん全休符を入れる
    const refMeasures = kids(baseParts[0] || root, 'measure');
    refMeasures.forEach((rm, i) => part.appendChild(restMeasure(base, i + 1, measureDuration(rm), i === 0 ? target : undefined)));
    root.appendChild(part);
    baseParts = kids(root, 'part');
  }
  const states: AttrState[] = baseParts.map((p) => collectState(p));

  for (const d of docs.slice(1)) {
    const parts = kids(d.documentElement, 'part');
    const pageMeasureCount = Math.max(0, ...parts.map((p) => kids(p, 'measure').length));
    baseParts.forEach((bp, pi) => {
      const src = parts[pi];
      const existing = kids(bp, 'measure').length;
      if (!src) {
        const ref = parts[0] ? kids(parts[0], 'measure') : [];
        for (let i = 0; i < pageMeasureCount; i++) bp.appendChild(restMeasure(base, existing + i + 1, ref[i] ? measureDuration(ref[i]) : target * 4));
        return;
      }
      const ms = kids(src, 'measure');
      ms.forEach((m, mi) => {
        const nm = base.importNode(m, true) as Element;
        nm.setAttribute('number', String(existing + mi + 1));
        // 重複する属性（同じ調・拍子・音部記号）を除去
        for (const a of kids(nm, 'attributes')) {
          const key = kid(a, 'key');
          if (key) {
            const v = txt(key, 'fifths');
            if (v === states[pi].fifths) key.remove();
            else states[pi].fifths = v;
          }
          const time = kid(a, 'time');
          if (time) {
            const v = `${txt(time, 'beats')}/${txt(time, 'beat-type')}`;
            if (v === states[pi].time) time.remove();
            else states[pi].time = v;
          }
          for (const clef of kids(a, 'clef')) {
            const st = clef.getAttribute('number') || '1';
            const v = `${txt(clef, 'sign')}${txt(clef, 'line')}${txt(clef, 'clef-octave-change') || ''}`;
            if (states[pi].clefs[st] === v) clef.remove();
            else states[pi].clefs[st] = v;
          }
          if (mi === 0) {
            kid(a, 'divisions')?.remove();
            kid(a, 'part-symbol')?.remove();
          }
          if (kids(a).length === 0) a.remove();
        }
        // 先頭小節の改ページ情報は削除
        for (const pr of kids(nm, 'print')) pr.remove();
        bp.appendChild(nm);
      });
      // このページのパートの小節数が少なければ埋める
      for (let i = ms.length; i < pageMeasureCount; i++) bp.appendChild(restMeasure(base, existing + i + 1, target * 4));
    });
  }
  ensureIds(base);
  return base;
}

function collectState(part: Element): AttrState {
  const s: AttrState = { clefs: {} };
  for (const a of Array.from(part.getElementsByTagName('attributes'))) {
    const key = kid(a, 'key');
    if (key) s.fifths = txt(key, 'fifths');
    const time = kid(a, 'time');
    if (time) s.time = `${txt(time, 'beats')}/${txt(time, 'beat-type')}`;
    for (const clef of kids(a, 'clef')) s.clefs[clef.getAttribute('number') || '1'] = `${txt(clef, 'sign')}${txt(clef, 'line')}${txt(clef, 'clef-octave-change') || ''}`;
  }
  return s;
}

export function measureDuration(m: Element): number {
  let t = 0;
  let max = 0;
  for (const el of kids(m)) {
    const d = num(el, 'duration', 0);
    if (el.tagName === 'note') {
      if (kid(el, 'chord') || kid(el, 'grace')) continue;
      t += d;
    } else if (el.tagName === 'backup') t -= d;
    else if (el.tagName === 'forward') t += d;
    if (t > max) max = t;
  }
  return max;
}

function restMeasure(doc: Document, number: number, duration: number, divisions?: number): Element {
  const m = doc.createElement('measure');
  m.setAttribute('number', String(number));
  if (divisions) {
    const a = doc.createElement('attributes');
    const d = doc.createElement('divisions');
    d.textContent = String(divisions);
    a.appendChild(d);
    m.appendChild(a);
  }
  const n = doc.createElement('note');
  const r = doc.createElement('rest');
  r.setAttribute('measure', 'yes');
  n.appendChild(r);
  const du = doc.createElement('duration');
  du.textContent = String(duration || 4);
  n.appendChild(du);
  m.appendChild(n);
  return m;
}

// ---------- 情報取得 ----------

/** 楽譜全体のテンポ（最初の <sound tempo>）。無ければ undefined */
export function firstTempo(doc: Document): number | undefined {
  const s = Array.from(doc.getElementsByTagName('sound')).find((x) => x.hasAttribute('tempo'));
  return s ? parseFloat(s.getAttribute('tempo') || '') || undefined : undefined;
}

export function setInitialTempo(doc: Document, bpm: number) {
  const part = kids(doc.documentElement, 'part')[0];
  const m0 = part && kids(part, 'measure')[0];
  if (!m0) return;
  const existing = Array.from(doc.getElementsByTagName('sound')).find((x) => x.hasAttribute('tempo'));
  if (existing) {
    existing.setAttribute('tempo', String(bpm));
    const dir = existing.parentElement;
    const per = dir?.getElementsByTagName('per-minute')[0];
    if (per) per.textContent = String(bpm);
    return;
  }
  const dir = doc.createElement('direction');
  dir.setAttribute('placement', 'above');
  const dt = doc.createElement('direction-type');
  const met = doc.createElement('metronome');
  const bu = doc.createElement('beat-unit');
  bu.textContent = 'quarter';
  const pm = doc.createElement('per-minute');
  pm.textContent = String(bpm);
  met.appendChild(bu);
  met.appendChild(pm);
  dt.appendChild(met);
  dir.appendChild(dt);
  const snd = doc.createElement('sound');
  snd.setAttribute('tempo', String(bpm));
  dir.appendChild(snd);
  const firstNote = kid(m0, 'note');
  m0.insertBefore(dir, firstNote || null);
}

/** 再生用の音色が設定されていないパートに、パート名から推定した音色を設定する */
export function ensureMidiPrograms(doc: Document, guess: (name: string) => { program: number; percussion?: boolean } | undefined) {
  const sps = Array.from(doc.getElementsByTagName('score-part'));
  sps.forEach((sp, i) => {
    if (kid(sp, 'midi-instrument')) return;
    const name = txt(sp, 'part-name') || '';
    const g = guess(name);
    if (!g) return;
    const id = sp.getAttribute('id') + '-I1';
    let si = kid(sp, 'score-instrument');
    if (!si) {
      si = doc.createElement('score-instrument');
      si.setAttribute('id', id);
      setChildText(doc, si, 'instrument-name', name);
      sp.appendChild(si);
    }
    const mi = doc.createElement('midi-instrument');
    mi.setAttribute('id', si.getAttribute('id') || id);
    const ch = g.percussion ? 10 : (i % 15) + 1 >= 10 ? (i % 15) + 2 : (i % 15) + 1;
    setChildText(doc, mi, 'midi-channel', String(ch));
    setChildText(doc, mi, 'midi-program', String(g.program + 1));
    sp.appendChild(mi);
  });
}

export { kids, kid, txt, num, setChildText, insertOrdered };
