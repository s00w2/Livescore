// 読み取りチェック：楽譜の決まりごと（拍の数・調号・拍子・音域など）から読み間違いを見つけ、直せるものは直す
import { getParts, kids, kid, txt, num, keyAlterMap, recomputeAccidentals, insertOrdered, type PartInfo } from './musicxml';
import { presetForPart, WRITTEN_RANGE } from './instruments';
import { fifthsShift } from './notenames';

export type IssueKind = 'short' | 'long' | 'empty' | 'key' | 'time' | 'range' | 'leap' | 'clef' | 'omr' | 'fixed';

export interface Issue {
  key: string; // 確認済みにするときの識別子
  kind: IssueKind;
  partIndex: number;
  partName: string;
  measureIndex: number;
  measureNumber: string;
  measureId: string;
  noteId?: string; // 問題の音符（あれば）
  message: string;
  fix?: 'fill' | 'key' | 'time';
  severity: 1 | 2 | 3; // 3 = 重要
}

const STEP_SEMI: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const midiOf = (p: Element) => (num(p, 'octave', 4) + 1) * 12 + (STEP_SEMI[txt(p, 'step') || 'C'] ?? 0) + Math.round(num(p, 'alter', 0));
const NOTE_NAMES = ['ド', 'ド♯', 'レ', 'ミ♭', 'ミ', 'ファ', 'ファ♯', 'ソ', 'ソ♯', 'ラ', 'シ♭', 'シ'];
const midiName = (m: number) => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;

function normFifths(f: number) {
  while (f > 7) f -= 12;
  while (f < -7) f += 12;
  return f;
}

interface MeasureState {
  el: Element;
  divisions: number;
  expected: number; // divisions 単位の小節の長さ
  beats: string;
  fifths: number; // このパートの記譜上の調号
  keyHere: Element | undefined; // この小節にある <key>
  timeHere: Element | undefined;
  clefs: string;
  voices: Map<string, number>; // 声部 → 長さ
  lastNote: Map<string, Element>; // 声部 → 最後の音符（和音の最後の音を含む）
  hasNotes: boolean;
}

/** パートごとの小節の状態を集める */
function scan(doc: Document) {
  const parts = getParts(doc);
  const partEls = kids(doc.documentElement, 'part');
  return partEls.map((partEl, pi) => {
    let divisions = 1;
    let beats = 4;
    let beatType = 4;
    let fifths = 0;
    const clef = new Map<string, string>();
    return kids(partEl, 'measure').map((m) => {
      let keyHere: Element | undefined;
      let timeHere: Element | undefined;
      for (const a of kids(m, 'attributes')) {
        if (kid(a, 'divisions')) divisions = num(a, 'divisions', 1) || 1;
        const t = kid(a, 'time');
        if (t && kid(t, 'beats')) {
          beats = (txt(t, 'beats') || '4').split('+').reduce((s, x) => s + (parseInt(x, 10) || 0), 0) || 4;
          beatType = num(t, 'beat-type', 4) || 4;
          timeHere = t;
        }
        const k = kid(a, 'key');
        if (k && kid(k, 'fifths')) {
          fifths = num(k, 'fifths', 0);
          keyHere = k;
        }
        for (const c of kids(a, 'clef')) clef.set(c.getAttribute('number') || '1', `${txt(c, 'sign')}${txt(c, 'line') || ''}`);
      }
      const st: MeasureState = {
        el: m,
        divisions,
        expected: Math.round((beats * 4 * divisions) / beatType),
        beats: `${beats}/${beatType}`,
        fifths,
        keyHere,
        timeHere,
        clefs: [...clef.entries()].sort().map((e) => e.join(':')).join(','),
        voices: new Map(),
        lastNote: new Map(),
        hasNotes: false,
      };
      let pos = 0;
      let lastStart: Element | undefined;
      for (const el of kids(m)) {
        if (el.tagName === 'backup') pos -= num(el, 'duration', 0);
        else if (el.tagName === 'forward') pos += num(el, 'duration', 0);
        else if (el.tagName === 'note') {
          if (kid(el, 'grace') || kid(el, 'cue')) continue;
          const v = `${txt(el, 'staff') || '1'}/${txt(el, 'voice') || '1'}`;
          st.hasNotes = true;
          if (kid(el, 'chord')) {
            if (lastStart) st.lastNote.set(v, el);
            continue;
          }
          lastStart = el;
          pos += num(el, 'duration', 0);
          st.voices.set(v, Math.max(st.voices.get(v) || 0, pos));
          st.lastNote.set(v, el);
        }
      }
      return st;
    });
  }).map((ms, pi) => ({ info: parts[pi], measures: ms }));
}

function isPitched(p: PartInfo) {
  return !p.percussion && p.program !== 47; // ティンパニは調号を書かないことが多い
}

/** 楽器の大半が同じ「実音の調」なのに、1 パートだけ違うところ */
function keyOutliers(data: ReturnType<typeof scan>) {
  const out: { pi: number; mi: number; want: number }[] = [];
  const pitched = data.map((d, i) => ({ ...d, i })).filter((d) => d.info && isPitched(d.info));
  // 全部の小節で調号なしのパート（ホルンなど調号を書かない習慣）は比べない
  const users = pitched.filter((d) => d.measures.some((m) => m.fifths !== 0));
  if (users.length < 3) return out;
  const count = Math.max(...users.map((d) => d.measures.length));
  for (let mi = 0; mi < count; mi++) {
    const concert = users.map((d) => (d.measures[mi] ? normFifths(d.measures[mi].fifths + fifthsShift(d.info.chromatic)) : undefined));
    const tally = new Map<number, number>();
    for (const c of concert) if (c !== undefined) tally.set(c, (tally.get(c) || 0) + 1);
    const [best, n] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0] || [0, 0];
    const total = concert.filter((c) => c !== undefined).length;
    if (n < 3 || n / total < 0.7) continue;
    users.forEach((d, k) => {
      if (concert[k] !== undefined && concert[k] !== best) {
        // 調号が書かれている小節（変わったところ）だけを報告
        const m = d.measures[mi];
        const prev = d.measures[mi - 1];
        if (m.keyHere || !prev || prev.fifths !== m.fifths || mi === 0) {
          out.push({ pi: d.i, mi, want: normFifths(best - fifthsShift(d.info.chromatic)) });
        }
      }
    });
  }
  return out;
}

function timeOutliers(data: ReturnType<typeof scan>) {
  const out: { pi: number; mi: number; want: string }[] = [];
  if (data.length < 3) return out;
  const count = Math.max(...data.map((d) => d.measures.length));
  for (let mi = 0; mi < count; mi++) {
    const tally = new Map<string, number>();
    for (const d of data) if (d.measures[mi]) tally.set(d.measures[mi].beats, (tally.get(d.measures[mi].beats) || 0) + 1);
    const [best, n] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 0];
    if (n < 3 || n / data.length < 0.7) continue;
    data.forEach((d, pi) => {
      const m = d.measures[mi];
      if (m && m.beats !== best && (m.timeHere || mi === 0 || d.measures[mi - 1]?.beats !== m.beats)) out.push({ pi, mi, want: best });
    });
  }
  return out;
}

/** 弱起（アウフタクト）：最初の小節が全パートで同じだけ短い */
function isPickup(data: ReturnType<typeof scan>) {
  const lens = data.map((d) => d.measures[0]).filter((m) => m && m.hasNotes).map((m) => Math.max(0, ...m.voices.values()) / m.expected);
  return lens.length > 0 && lens.every((l) => l < 1 && Math.abs(l - lens[0]) < 1e-6);
}

const beatsText = (dur: number, m: MeasureState) => {
  const q = (dur / m.divisions) * (parseInt(m.beats.split('/')[1], 10) / 4);
  return Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/0+$/, '');
};

export interface CheckOptions {
  omrMeasures?: Set<string>; // サーバーで結果が食い違った小節の id
  fixed?: { id: string; message: string }[]; // 自動で直した小節
  done?: Set<string>; // 確認済み
}

export function checkScore(doc: Document, opts: CheckOptions = {}): Issue[] {
  const data = scan(doc);
  const issues: Issue[] = [];
  const pickup = isPickup(data);
  const lastIndex = Math.max(0, ...data.map((d) => d.measures.length)) - 1;
  const add = (pi: number, mi: number, kind: IssueKind, message: string, extra: Partial<Issue> = {}) => {
    const d = data[pi];
    const m = d.measures[mi];
    if (!m) return;
    const id = m.el.getAttribute('id') || `${pi}-${mi}`;
    const key = `${id}:${kind}${extra.noteId ? ':' + extra.noteId : ''}`;
    if (opts.done?.has(key)) return;
    issues.push({
      key,
      kind,
      partIndex: pi,
      partName: d.info?.name || `パート${pi + 1}`,
      measureIndex: mi,
      measureNumber: m.el.getAttribute('number') || String(mi + 1),
      measureId: id,
      message,
      severity: 2,
      ...extra,
    });
  };

  data.forEach((d, pi) => {
    const preset = d.info ? presetForPart(d.info) : undefined;
    const range = preset ? WRITTEN_RANGE[preset.key] : undefined;
    // 声部ごとの音の並び（跳躍の検査用）
    const seq = new Map<string, { midi: number; id: string; mi: number }[]>();
    d.measures.forEach((m, mi) => {
      // 拍の数
      if (!m.hasNotes) {
        add(pi, mi, 'empty', '音符も休符もありません（読み落とし）', { fix: 'fill', severity: 3 });
      } else {
        for (const [, len] of m.voices) {
          if (len < m.expected) {
            const allowed = (mi === 0 && pickup) || (mi === lastIndex && pickup);
            if (!allowed) {
              add(pi, mi, 'short', `拍が足りません（${beatsText(len, m)} / ${m.beats.split('/')[0]} 拍）`, { fix: 'fill', severity: 3 });
            }
            break;
          }
          if (len > m.expected) {
            add(pi, mi, 'long', `拍が多すぎます（${beatsText(len, m)} / ${m.beats.split('/')[0]} 拍）`, { severity: 3 });
            break;
          }
        }
      }
      // 音域・跳躍
      for (const n of kids(m.el, 'note')) {
        const p = kid(n, 'pitch');
        if (!p || kid(n, 'grace')) continue;
        const midi = midiOf(p);
        const id = n.getAttribute('id') || '';
        if (range && (midi < range[0] || midi > range[1])) {
          add(pi, mi, 'range', `楽器の音域外の音（${midiName(midi)}）：オクターブや加線の読み間違い？`, { noteId: id, severity: 2 });
        }
        if (kid(n, 'chord')) continue;
        const v = `${txt(n, 'staff') || '1'}/${txt(n, 'voice') || '1'}`;
        if (!seq.has(v)) seq.set(v, []);
        seq.get(v)!.push({ midi, id, mi });
      }
      // 音部記号が 1 小節だけ変わる
      const prev = d.measures[mi - 1];
      const next = d.measures[mi + 1];
      if (prev && next && prev.clefs === next.clefs && m.clefs !== prev.clefs) {
        add(pi, mi, 'clef', 'この小節だけ音部記号が変わっています（読み間違い？）', { severity: 1 });
      }
    });
    // 前後とかけ離れた音（とげのような跳躍）
    for (const s of seq.values()) {
      for (let i = 1; i < s.length - 1; i++) {
        const a = s[i - 1].midi;
        const b = s[i].midi;
        const c = s[i + 1].midi;
        if (Math.abs(b - a) >= 12 && Math.abs(b - c) >= 12 && Math.abs(a - c) <= 7 && Math.sign(b - a) === Math.sign(b - c)) {
          add(pi, s[i].mi, 'leap', `前後の音から大きく離れた音（${midiName(b)}）：オクターブの読み間違い？`, { noteId: s[i].id, severity: 1 });
        }
      }
    }
  });

  for (const o of keyOutliers(data)) {
    const m = data[o.pi].measures[o.mi];
    add(o.pi, o.mi, 'key', `このパートだけ調号が違います（${fmtKey(m.fifths)} → 他のパートに合わせると ${fmtKey(o.want)}）`, { fix: 'key', severity: 3 });
  }
  for (const o of timeOutliers(data)) {
    const m = data[o.pi].measures[o.mi];
    add(o.pi, o.mi, 'time', `このパートだけ拍子が違います（${m.beats} → 他のパートは ${o.want}）`, { fix: 'time', severity: 3 });
  }
  // サーバーで複数の読み取り結果が食い違った小節
  if (opts.omrMeasures?.size) {
    data.forEach((d, pi) =>
      d.measures.forEach((m, mi) => {
        if (opts.omrMeasures!.has(m.el.getAttribute('id') || '')) add(pi, mi, 'omr', '読み取り結果が食い違った小節です。原本と見比べてください', { severity: 2 });
      }),
    );
  }
  for (const f of opts.fixed || []) {
    data.forEach((d, pi) =>
      d.measures.forEach((m, mi) => {
        if (m.el.getAttribute('id') === f.id) add(pi, mi, 'fixed', `自動で直しました：${f.message}`, { severity: 1 });
      }),
    );
  }
  issues.sort((a, b) => a.measureIndex - b.measureIndex || a.partIndex - b.partIndex || b.severity - a.severity);
  return issues;
}

const fmtKey = (f: number) => (f === 0 ? '調号なし' : f > 0 ? `♯${f}` : `♭${-f}`);

// ---------- 直す ----------

const REST_TYPES: [number, string][] = [
  [4, 'whole'],
  [2, 'half'],
  [1, 'quarter'],
  [0.5, 'eighth'],
  [0.25, '16th'],
  [0.125, '32nd'],
  [0.0625, '64th'],
];

function restNote(doc: Document, dur: number, divisions: number, voice: string, staff: string | undefined, whole = false): Element {
  const n = doc.createElement('note');
  const r = doc.createElement('rest');
  if (whole) r.setAttribute('measure', 'yes');
  n.appendChild(r);
  const d = doc.createElement('duration');
  d.textContent = String(dur);
  n.appendChild(d);
  const v = doc.createElement('voice');
  v.textContent = voice;
  n.appendChild(v);
  const q = dur / divisions;
  const t = REST_TYPES.find(([len]) => Math.abs(len - q) < 1e-9);
  if (t && !whole) {
    const ty = doc.createElement('type');
    ty.textContent = t[1];
    n.appendChild(ty);
  }
  if (staff) {
    const s = doc.createElement('staff');
    s.textContent = staff;
    n.appendChild(s);
  }
  return n;
}

/** 足りない拍を、声部の最後に休符で補う */
function fillMeasure(doc: Document, m: MeasureState) {
  if (!m.hasNotes) {
    m.el.appendChild(restNote(doc, m.expected, m.divisions, '1', undefined, true));
    return true;
  }
  let changed = false;
  for (const [v, len] of m.voices) {
    let missing = m.expected - len;
    if (missing <= 0) continue;
    const [staff, voice] = v.split('/');
    const needed = missing;
    let after = m.lastNote.get(v)!;
    const add = (dur: number) => {
      const r = restNote(doc, dur, m.divisions, voice, txt(after, 'staff') ? staff : undefined);
      after.after(r);
      after = r;
      changed = true;
    };
    // 大きい休符から順に
    for (const [q] of REST_TYPES) {
      const dur = q * m.divisions;
      if (dur < 1 || !Number.isInteger(dur)) continue;
      while (missing >= dur) {
        add(dur);
        missing -= dur;
      }
    }
    if (missing > 0) add(missing);
    // 次の声部に戻る <backup> があれば、足した分だけ長くする
    let nx = after.nextElementSibling;
    while (nx && !['note', 'backup', 'forward'].includes(nx.tagName)) nx = nx.nextElementSibling;
    if (nx && nx.tagName === 'backup') {
      const d = kid(nx, 'duration');
      if (d) d.textContent = String(num(nx, 'duration', 0) + needed);
    }
  }
  return changed;
}

/** 調号を直し、臨時記号の付いていない音の高さを新しい調号で読み直す */
function fixKey(doc: Document, partEl: Element, mi: number, fifths: number) {
  const measures = kids(partEl, 'measure');
  const m = measures[mi];
  let keyEl: Element | undefined;
  for (const a of kids(m, 'attributes')) keyEl = kid(a, 'key') || keyEl;
  if (!keyEl) {
    let a = kids(m, 'attributes')[0];
    if (!a) {
      a = doc.createElement('attributes');
      m.insertBefore(a, m.firstElementChild);
    }
    keyEl = doc.createElement('key');
    insertOrdered(a, keyEl, ['time', 'staves', 'part-symbol', 'instruments', 'clef', 'staff-details', 'transpose', 'directive', 'measure-style']);
  }
  let f = kid(keyEl, 'fifths');
  if (!f) {
    f = doc.createElement('fifths');
    keyEl.insertBefore(f, keyEl.firstChild);
  }
  f.textContent = String(fifths);
  const map = keyAlterMap(fifths);
  const ids = new Set<string>();
  for (let i = mi; i < measures.length; i++) {
    const mm = measures[i];
    if (i > mi && kids(mm, 'attributes').some((a) => kid(a, 'key'))) break;
    ids.add(mm.getAttribute('id') || '');
    const state = new Map<string, number>();
    for (const n of kids(mm, 'note')) {
      const p = kid(n, 'pitch');
      if (!p) continue;
      const step = txt(p, 'step') || 'C';
      const k = `${txt(n, 'staff') || '1'}|${step}|${txt(p, 'octave')}`;
      const acc = kid(n, 'accidental');
      let alter: number;
      if (acc) {
        alter = num(p, 'alter', 0);
        state.set(k, alter);
      } else alter = state.has(k) ? state.get(k)! : map[step] || 0;
      const a = kid(p, 'alter');
      if (alter) {
        if (a) a.textContent = String(alter);
        else {
          const el = doc.createElement('alter');
          el.textContent = String(alter);
          p.insertBefore(el, kid(p, 'octave') || null);
        }
      } else a?.remove();
    }
  }
  recomputeAccidentals(doc, ids);
}

function fixTime(doc: Document, partEl: Element, mi: number, want: string) {
  const m = kids(partEl, 'measure')[mi];
  let a = kids(m, 'attributes')[0];
  if (!a) {
    a = doc.createElement('attributes');
    m.insertBefore(a, m.firstElementChild);
  }
  let t = kid(a, 'time');
  if (!t) {
    t = doc.createElement('time');
    insertOrdered(a, t, ['staves', 'part-symbol', 'instruments', 'clef', 'staff-details', 'transpose', 'directive', 'measure-style']);
  }
  t.innerHTML = '';
  const [b, bt] = want.split('/');
  const be = doc.createElement('beats');
  be.textContent = b;
  const ty = doc.createElement('beat-type');
  ty.textContent = bt;
  t.append(be, ty);
}

/** 1 件を直す。直せたら true */
export function fixIssue(doc: Document, issue: Issue): boolean {
  const data = scan(doc);
  const d = data[issue.partIndex];
  const m = d?.measures[issue.measureIndex];
  if (!m) return false;
  const partEl = kids(doc.documentElement, 'part')[issue.partIndex];
  if (issue.fix === 'fill') return fillMeasure(doc, m);
  if (issue.fix === 'key') {
    const o = keyOutliers(data).find((x) => x.pi === issue.partIndex && x.mi === issue.measureIndex);
    if (!o) return false;
    fixKey(doc, partEl, o.mi, o.want);
    return true;
  }
  if (issue.fix === 'time') {
    const o = timeOutliers(data).find((x) => x.pi === issue.partIndex && x.mi === issue.measureIndex);
    if (!o) return false;
    fixTime(doc, partEl, o.mi, o.want);
    return true;
  }
  return false;
}

/**
 * 読み取り直後に、確実に直せるもの（1 パートだけ違う調号・拍子、拍の足りない小節の休符補充）を自動で直す。
 * 直した小節の id と内容を返す（あとで確認してもらうため）。
 */
export function autoFix(doc: Document): { id: string; message: string }[] {
  const fixed: { id: string; message: string }[] = [];
  // 調号 → 拍子 → 拍の数 の順（調号・拍子を直すと小節の長さの判定が変わるため）
  for (const kind of ['key', 'time'] as const) {
    for (let guard = 0; guard < 500; guard++) {
      const issue = checkScore(doc).find((i) => i.fix === kind && !fixed.some((f) => f.id === i.measureId && f.message.startsWith(kindLabel(kind))));
      if (!issue) break;
      const before = issue.message;
      if (!fixIssue(doc, issue)) break;
      fixed.push({ id: issue.measureId, message: `${kindLabel(kind)}（${issue.partName}：${before}）` });
    }
  }
  // 拍の足りない小節はまとめて休符で補う（小節ごとに独立なので一度に処理できる）
  const data = scan(doc);
  for (const issue of checkScore(doc)) {
    if (issue.fix !== 'fill') continue;
    const m = data[issue.partIndex]?.measures[issue.measureIndex];
    if (m && fillMeasure(doc, m)) fixed.push({ id: issue.measureId, message: `${kindLabel('fill')}（${issue.partName}：${issue.message}）` });
  }
  return fixed;
}

const kindLabel = (k: 'key' | 'time' | 'fill') => ({ key: '調号を他のパートに合わせました', time: '拍子を他のパートに合わせました', fill: '足りない拍を休符で補いました' })[k];

