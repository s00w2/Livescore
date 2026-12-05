// 音名表示（音符の下にドレミなどを書く）と、調号の「実音」表示
import { getParts, kids, kid, txt, num, insertOrdered, STEPS } from './musicxml';

export type NameStyle = 'off' | 'doremi' | 'movable' | 'english' | 'german' | 'iroha';

/** 表示している楽譜が、実音からどれだけずれているか */
export interface DisplayTransposition {
  /** 実音（コンサートピッチ）で表示しているか */
  sounding: boolean;
  /** さらに加える移調（全音階のステップ数, 半音数）。なしなら undefined */
  interval?: [number, number];
}

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const DOREMI = ['ド', 'レ', 'ミ', 'ファ', 'ソ', 'ラ', 'シ'];
const IROHA = ['ハ', 'ニ', 'ホ', 'ヘ', 'ト', 'イ', 'ロ'];
const MAJOR_KEYS = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'];

/** 半音数 → よく使う音程（全音階のステップ数） */
export function intervalForSemitones(semis: number): [number, number] {
  const m = ((semis % 12) + 12) % 12;
  const dia = [0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6][m];
  return [dia + Math.floor(semis / 12) * 7, semis];
}

export interface Pitch {
  step: number; // 0=C .. 6=B
  alter: number;
  octave: number;
}

export function transpose(p: Pitch, dia: number, chrom: number): Pitch {
  const semi = p.octave * 12 + STEP_SEMI[p.step] + p.alter + chrom;
  const di = p.octave * 7 + p.step + dia;
  const octave = Math.floor(di / 7);
  const step = ((di % 7) + 7) % 7;
  return { step, octave, alter: semi - (octave * 12 + STEP_SEMI[step]) };
}

export function fifthsShift(chromatic: number): number {
  let d = (((chromatic * 7) % 12) + 12) % 12;
  if (d > 6) d -= 12;
  return d;
}

function normFifths(f: number): number {
  while (f > 7) f -= 12;
  while (f < -7) f += 12;
  return f;
}

export function keyName(fifths: number): string {
  return MAJOR_KEYS[normFifths(fifths) + 7];
}

const accText = (a: number) => (a === 0 ? '' : a === 1 ? '♯' : a === -1 ? '♭' : a === 2 ? '𝄪' : a === -2 ? '𝄫' : '');

export function germanName(p: Pitch): string {
  const base = ['C', 'D', 'E', 'F', 'G', 'A', 'H'][p.step];
  if (p.step === 6 && p.alter === -1) return 'B';
  if (p.step === 6 && p.alter === -2) return 'Heses';
  if (p.alter > 0) return base + 'is'.repeat(p.alter);
  if (p.alter < 0) {
    if (p.step === 2) return 'Es' + 'es'.repeat(-p.alter - 1);
    if (p.step === 5) return 'As' + 'es'.repeat(-p.alter - 1);
    return base + 'es'.repeat(-p.alter);
  }
  return base;
}

function nameOf(p: Pitch, style: NameStyle, keyFifths: number): string {
  switch (style) {
    case 'doremi':
      return DOREMI[p.step] + accText(p.alter);
    case 'english':
      return STEPS[p.step] + accText(p.alter);
    case 'german':
      return germanName(p);
    case 'iroha':
      return (p.alter > 0 ? '嬰'.repeat(p.alter) : p.alter < 0 ? '変'.repeat(-p.alter) : '') + IROHA[p.step];
    case 'movable': {
      // 長調の主音を「ド」にする（移動ド）
      const f = normFifths(keyFifths);
      const tonicStep = (((f * 4) % 7) + 7) % 7;
      const tonicSemi = (((f * 7) % 12) + 12) % 12;
      const deg = (p.step - tonicStep + 7) % 7;
      const scaleSemi = (tonicSemi + [0, 2, 4, 5, 7, 9, 11][deg]) % 12;
      const pc = (((STEP_SEMI[p.step] + p.alter) % 12) + 12) % 12;
      let diff = pc - scaleSemi;
      if (diff > 6) diff -= 12;
      if (diff < -6) diff += 12;
      return DOREMI[deg] + accText(diff);
    }
    default:
      return '';
  }
}

/**
 * 表示用の楽譜に音名を書き込む（歌詞として音符の下に表示される）。
 * concert=true なら、表示に関係なく実音の音名にする。
 */
export function addNoteNames(doc: Document, style: NameStyle, concert: boolean, disp: DisplayTransposition) {
  if (style === 'off') return;
  const parts = getParts(doc);
  const partEls = kids(doc.documentElement, 'part');
  partEls.forEach((partEl, pi) => {
    const info = parts[pi];
    if (!info || info.percussion) return;
    // 表示・実音への変換
    const toConcert = (p: Pitch) => transpose(p, info.diatonic, info.chromatic);
    const shown = (p: Pitch): Pitch => {
      if (concert) return toConcert(p);
      let q = disp.sounding ? toConcert(p) : p;
      if (disp.interval) q = transpose(q, disp.interval[0], disp.interval[1]);
      return q;
    };
    const keyShift =
      (concert || disp.sounding ? fifthsShift(info.chromatic) : 0) + (!concert && disp.interval ? fifthsShift(disp.interval[1]) : 0);

    // 既にある歌詞の番号の後ろに書く
    let base = 0;
    for (const l of Array.from(partEl.getElementsByTagName('lyric'))) base = Math.max(base, parseInt(l.getAttribute('number') || '1', 10) || 1);

    // 和音ごとにまとめる（声部ごとに段を分ける）
    type Group = { notes: Element[]; key: string; fifths: number };
    const groups: Group[] = [];
    const maxChord = new Map<string, number>(); // staff:voice → 和音の最大音数
    const voiceOrder = new Map<string, string[]>(); // staff → 出てきた順の声部
    let fifths = 0;
    for (const m of kids(partEl, 'measure')) {
      let cur: Group | undefined;
      for (const el of Array.from(m.children)) {
        if (el.tagName === 'attributes') {
          const k = kid(el, 'key');
          if (k && kid(k, 'fifths')) fifths = num(k, 'fifths', 0);
          continue;
        }
        if (el.tagName !== 'note') continue;
        if (kid(el, 'chord') && cur) {
          if (kid(el, 'pitch')) cur.notes.push(el);
          continue;
        }
        cur = undefined;
        if (!kid(el, 'pitch') || kid(el, 'grace') || kid(el, 'cue')) continue;
        const staff = txt(el, 'staff') || '1';
        const voice = txt(el, 'voice') || '1';
        cur = { notes: [el], key: staff + ':' + voice, fifths };
        groups.push(cur);
        if (!voiceOrder.has(staff)) voiceOrder.set(staff, []);
        if (!voiceOrder.get(staff)!.includes(voice)) voiceOrder.get(staff)!.push(voice);
      }
    }
    for (const g of groups) maxChord.set(g.key, Math.min(3, Math.max(maxChord.get(g.key) || 0, g.notes.length)));
    const offset = new Map<string, number>();
    for (const [staff, voices] of voiceOrder) {
      let o = 0;
      for (const v of voices) {
        offset.set(staff + ':' + v, o);
        o += maxChord.get(staff + ':' + v) || 1;
      }
    }

    for (const g of groups) {
      const items = g.notes
        .filter((n) => !kids(n, 'tie').some((t) => t.getAttribute('type') === 'stop')) // タイでつながった音は書かない
        .map((n) => {
          const p = kid(n, 'pitch')!;
          const written: Pitch = { step: Math.max(0, STEPS.indexOf(txt(p, 'step') || 'C')), alter: num(p, 'alter', 0), octave: num(p, 'octave', 4) };
          const q = shown(written);
          return { semi: q.octave * 12 + STEP_SEMI[q.step] + q.alter, name: nameOf(q, style, g.fifths + keyShift) };
        })
        .sort((a, b) => b.semi - a.semi) // 上の音から
        .slice(0, 3);
      // 和音の音名は一番上の音符にまとめて付ける（上から順に）
      const host = g.notes[0];
      const o = offset.get(g.key) || 0;
      items.forEach((it, i) => {
        const lyric = doc.createElement('lyric');
        lyric.setAttribute('number', String(base + o + i + 1));
        lyric.setAttribute('placement', 'below');
        const syl = doc.createElement('syllabic');
        syl.textContent = 'single';
        const t = doc.createElement('text');
        t.textContent = it.name;
        lyric.append(syl, t);
        insertOrdered(host, lyric, ['play', 'listen']);
      });
    }
  });
}

/**
 * 表示中の各段（staff n）・各小節の「実音の調」。
 * shownSemis: 表示が実音から何半音ずれているか（0 なら実音で表示中なので不要）
 */
export interface KeyHintTable {
  /** staff の通し番号(1〜) → 小節 index → 実音の fifths */
  concert: number[][];
  /** staff の通し番号 → 実音と表示がずれているか（表示する必要があるか） */
  differs: boolean[];
  /** 小節番号 → 小節 index（最初に出てきたもの） */
  measureIndexByNumber: Map<string, number>;
  /** 小節の id → 小節 index */
  measureIndexById: Map<string, number>;
}

export function keyHintTable(doc: Document, disp: DisplayTransposition): KeyHintTable {
  const parts = getParts(doc);
  const partEls = kids(doc.documentElement, 'part');
  const concert: number[][] = [[]];
  const differs: boolean[] = [false];
  const measureIndexByNumber = new Map<string, number>();
  const measureIndexById = new Map<string, number>();
  partEls.forEach((partEl, pi) => {
    const info = parts[pi];
    const staves = info?.staves || 1;
    const measures = kids(partEl, 'measure');
    if (pi === 0) {
      measures.forEach((m, i) => {
        const n = m.getAttribute('number') || '';
        if (!measureIndexByNumber.has(n)) measureIndexByNumber.set(n, i);
        const id = m.getAttribute('id');
        if (id) measureIndexById.set(id, i);
      });
    }
    // 表示と実音のずれ（半音）
    let shownSemis = disp.sounding ? 0 : -(info?.chromatic || 0);
    if (disp.interval) shownSemis += disp.interval[1];
    const diff = !info?.percussion && ((shownSemis % 12) + 12) % 12 !== 0;
    const perStaff: number[][] = Array.from({ length: staves }, () => []);
    const cur: number[] = Array(staves).fill(0);
    for (const m of measures) {
      for (const a of kids(m, 'attributes')) {
        for (const k of kids(a, 'key')) {
          if (!kid(k, 'fifths')) continue;
          const f = num(k, 'fifths', 0);
          const n = parseInt(k.getAttribute('number') || '0', 10);
          if (n >= 1 && n <= staves) cur[n - 1] = f;
          else cur.fill(f);
        }
      }
      for (let s = 0; s < staves; s++) perStaff[s].push(normFifths(cur[s] + fifthsShift(info?.chromatic || 0)));
    }
    for (let s = 0; s < staves; s++) {
      concert.push(perStaff[s]);
      differs.push(diff);
    }
  });
  return { concert, differs, measureIndexByNumber, measureIndexById };
}

const SVGNS = 'http://www.w3.org/2000/svg';

/**
 * 描画された SVG に「実音 B♭」のような表示を付ける。
 * 段の頭（左の余白）と、段の途中で調が変わるところ（調号の上）に書く。
 */
export function decorateKeyHints(root: Element, table: KeyHintTable, staffN: (staffId: string) => number, measureIndex: (measureEl: Element) => number) {
  for (const old of Array.from(root.querySelectorAll('.keyhint'))) old.remove();
  for (const sys of Array.from(root.querySelectorAll('g.system'))) {
    const measures = Array.from(sys.querySelectorAll('g.measure'));
    measures.forEach((m, mi) => {
      const idx = measureIndex(m);
      if (idx < 0) return;
      for (const staff of Array.from(m.querySelectorAll(':scope > g.staff'))) {
        const n = staffN(staff.id);
        if (!n || !table.differs[n]) continue;
        const f = table.concert[n]?.[idx];
        if (f === undefined) continue;
        const lines = Array.from(staff.querySelectorAll(':scope > path'))
          .map((p) => (p.getAttribute('d') || '').match(/M\s*(-?[\d.]+)\s+(-?[\d.]+)/))
          .filter((x): x is RegExpMatchArray => !!x)
          .map((x) => ({ x: parseFloat(x[1]), y: parseFloat(x[2]) }));
        if (lines.length < 2) continue;
        const top = Math.min(...lines.map((l) => l.y));
        const bottom = Math.max(...lines.map((l) => l.y));
        const space = (bottom - top) / Math.max(1, lines.length - 1);
        const label = `実音 ${keyName(f)}`;
        if (mi === 0) {
          // 段の頭：左の余白（楽器名の下）
          addText(staff, label, lines[0].x - space * 0.8, bottom + space * 1.3, space * 1.45, 'end');
        } else {
          // 段の途中の調の変更：調号の上
          const ks = staff.querySelector(':scope > g.keySig') as SVGGraphicsElement | null;
          if (!ks || !ks.querySelector('use')) continue;
          const prev = table.concert[n]?.[idx - 1];
          if (prev === f) continue;
          let x = 0;
          try {
            x = ks.getBBox().x;
          } catch {
            continue;
          }
          addText(staff, label, x, top - space * 1.2, space * 1.45, 'start');
        }
      }
    });
  }
}

function addText(parent: Element, label: string, x: number, y: number, size: number, anchor: 'start' | 'end') {
  const t = parent.ownerDocument.createElementNS(SVGNS, 'text');
  t.setAttribute('class', 'keyhint');
  t.setAttribute('x', String(Math.round(x)));
  t.setAttribute('y', String(Math.round(y)));
  t.setAttribute('font-size', String(Math.round(size)));
  t.setAttribute('text-anchor', anchor);
  t.textContent = label;
  parent.appendChild(t);
}
