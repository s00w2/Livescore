// MusicXML を直接編集する操作群（OMR の誤認識修正用）
import {
  STEPS, TYPE_QUARTERS, TYPE_ORDER, kids, kid, txt, num, setChildText, insertOrdered,
  recomputeAccidentals, transposePitchEl, fifthsDelta, newId, measureDuration,
} from './musicxml';

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const NOTE_ORDER = ['grace', 'cue', 'chord', 'pitch', 'unpitched', 'rest', 'duration', 'tie', 'instrument', 'footnote', 'level', 'voice', 'type', 'dot', 'accidental', 'time-modification', 'stem', 'notehead', 'notehead-text', 'staff', 'beam', 'notations', 'lyric', 'play', 'listen'];
const after = (name: string) => NOTE_ORDER.slice(NOTE_ORDER.indexOf(name) + 1);

export interface NoteRef {
  note: Element;
  measure: Element;
  part: Element;
  measureIndex: number;
  partIndex: number;
}

export function findNote(doc: Document, id: string): NoteRef | undefined {
  const el = doc.querySelector(`note[id="${CSS.escape(id)}"]`);
  if (!el) return undefined;
  const measure = el.parentElement!;
  const part = measure.parentElement!;
  return {
    note: el,
    measure,
    part,
    measureIndex: kids(part, 'measure').indexOf(measure),
    partIndex: kids(doc.documentElement, 'part').indexOf(part),
  };
}

export function findMeasureIndex(doc: Document, measureId: string): number {
  const m = doc.querySelector(`measure[id="${CSS.escape(measureId)}"]`);
  if (!m || !m.parentElement) return -1;
  return kids(m.parentElement, 'measure').indexOf(m);
}

/** 小節開始時点の属性（調・拍子・divisions・音部記号） */
export function attrsAt(part: Element, measure: Element) {
  let fifths = 0;
  let beats = 4;
  let beatType = 4;
  let divisions = 1;
  const clefs: Record<string, { sign: string; line: number }> = {};
  for (const m of kids(part, 'measure')) {
    for (const a of kids(m, 'attributes')) {
      const k = kid(a, 'key');
      if (k && kid(k, 'fifths')) fifths = num(k, 'fifths');
      const t = kid(a, 'time');
      if (t) {
        beats = num(t, 'beats', 4);
        beatType = num(t, 'beat-type', 4);
      }
      if (kid(a, 'divisions')) divisions = num(a, 'divisions', 1);
      for (const c of kids(a, 'clef')) clefs[c.getAttribute('number') || '1'] = { sign: txt(c, 'sign') || 'G', line: num(c, 'line', 2) };
    }
    if (m === measure) break;
  }
  return { fifths, beats, beatType, divisions, clefs };
}

function keyAlter(fifths: number, step: string): number {
  const sharps = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
  const flats = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
  if (fifths > 0 && sharps.slice(0, fifths).includes(step)) return 1;
  if (fifths < 0 && flats.slice(0, -fifths).includes(step)) return -1;
  return 0;
}

/** 和音（先頭音＋<chord/>付きの後続音）をまとめて返す */
export function chordGroup(note: Element): Element[] {
  let first = note;
  while (kid(first, 'chord')) {
    const prev = first.previousElementSibling;
    if (!prev || prev.tagName !== 'note') break;
    first = prev;
  }
  const group = [first];
  let n = first.nextElementSibling;
  while (n && n.tagName === 'note' && kid(n, 'chord')) {
    group.push(n);
    n = n.nextElementSibling;
  }
  return group;
}

function getPitch(note: Element) {
  const p = kid(note, 'pitch');
  if (!p) return undefined;
  return { step: txt(p, 'step') || 'C', alter: Math.round(num(p, 'alter', 0)), octave: num(p, 'octave', 4) };
}

function setPitch(note: Element, step: string, alter: number, octave: number) {
  const doc = note.ownerDocument;
  let p = kid(note, 'pitch');
  if (!p) {
    kid(note, 'rest')?.remove();
    kid(note, 'unpitched')?.remove();
    p = doc.createElement('pitch');
    insertOrdered(note, p, after('pitch'));
  }
  setChildText(doc, p, 'step', step);
  if (alter) setChildText(doc, p, 'alter', String(alter), ['octave']);
  else kid(p, 'alter')?.remove();
  setChildText(doc, p, 'octave', String(octave));
}

const midiOf = (step: string, alter: number, octave: number) => (octave + 1) * 12 + STEP_SEMI[STEPS.indexOf(step)] + alter;

function spell(midi: number, preferFlats: boolean) {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const sharpNames: [string, number][] = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
  const flatNames: [string, number][] = [['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0], ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0]];
  const [step, alter] = (preferFlats ? flatNames : sharpNames)[pc];
  return { step, alter, octave };
}

function affected(ref: NoteRef): Set<string> {
  return new Set([ref.measure.getAttribute('id') || '']);
}

// ---------- 音高 ----------

/** 全音階で上下（調号に従った変化記号になる） */
export function stepPitch(doc: Document, id: string, dir: number) {
  const ref = findNote(doc, id);
  const pt = ref && getPitch(ref.note);
  if (!ref || !pt) return;
  const { fifths } = attrsAt(ref.part, ref.measure);
  let idx = STEPS.indexOf(pt.step) + dir;
  let oct = pt.octave;
  while (idx > 6) { idx -= 7; oct++; }
  while (idx < 0) { idx += 7; oct--; }
  const step = STEPS[idx];
  // 同じ小節ですでに付いている臨時記号を考慮
  setPitch(ref.note, step, measureAlterBefore(ref, step, oct) ?? keyAlter(fifths, step), oct);
  recomputeAccidentals(doc, affected(ref));
}

/** その音より前、同じ小節・同じ譜表で同じ音名・オクターブに付いた変化 */
function measureAlterBefore(ref: NoteRef, step: string, octave: number): number | undefined {
  const staff = txt(ref.note, 'staff') || '1';
  let result: number | undefined;
  for (const el of kids(ref.measure, 'note')) {
    if (el === ref.note) break;
    const p = getPitch(el);
    if (p && p.step === step && p.octave === octave && (txt(el, 'staff') || '1') === staff && kid(el, 'accidental')) result = p.alter;
  }
  return result;
}

/** 半音で上下 */
export function chromaticPitch(doc: Document, id: string, dir: number) {
  const ref = findNote(doc, id);
  const pt = ref && getPitch(ref.note);
  if (!ref || !pt) return;
  const { fifths } = attrsAt(ref.part, ref.measure);
  const m = midiOf(pt.step, pt.alter, pt.octave) + dir;
  // 調に含まれる音ならその綴り、それ以外は方向に合わせて♯/♭
  for (let s = 0; s < 7; s++) {
    const st = STEPS[s];
    const a = keyAlter(fifths, st);
    for (const oct of [Math.floor(m / 12) - 2, Math.floor(m / 12) - 1, Math.floor(m / 12)]) {
      if (midiOf(st, a, oct) === m) {
        setPitch(ref.note, st, a, oct);
        recomputeAccidentals(doc, affected(ref));
        return;
      }
    }
  }
  const sp = spell(m, dir < 0 || fifths < 0);
  setPitch(ref.note, sp.step, sp.alter, sp.octave);
  recomputeAccidentals(doc, affected(ref));
}

export function octavePitch(doc: Document, id: string, dir: number) {
  const ref = findNote(doc, id);
  const pt = ref && getPitch(ref.note);
  if (!ref || !pt) return;
  setPitch(ref.note, pt.step, pt.alter, pt.octave + dir);
  recomputeAccidentals(doc, affected(ref));
}

/** 音名を直接指定（今の音に一番近いオクターブを選ぶ） */
export function setStep(doc: Document, id: string, step: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const { fifths, clefs } = attrsAt(ref.part, ref.measure);
  let pt = getPitch(ref.note);
  if (!pt) {
    // 休符 → 音符
    const staff = txt(ref.note, 'staff') || '1';
    const clef = clefs[staff] || { sign: 'G', line: 2 };
    pt = clef.sign === 'F' ? { step: 'D', alter: 0, octave: 3 } : clef.sign === 'C' ? { step: 'C', alter: 0, octave: 4 } : { step: 'B', alter: 0, octave: 4 };
  }
  const cur = pt.octave * 7 + STEPS.indexOf(pt.step);
  let best = pt.octave;
  let bestDist = 99;
  for (const oct of [pt.octave - 1, pt.octave, pt.octave + 1]) {
    const d = Math.abs(oct * 7 + STEPS.indexOf(step) - cur);
    if (d < bestDist) { bestDist = d; best = oct; }
  }
  const wasRest = !!kid(ref.note, 'rest');
  setPitch(ref.note, step, measureAlterBefore(ref, step, best) ?? keyAlter(fifths, step), best);
  if (wasRest) kid(ref.note, 'rest')?.remove();
  recomputeAccidentals(doc, affected(ref));
}

/** 臨時記号を指定（alter: -2..2）。同じ値なら調号どおりに戻す */
export function setAlter(doc: Document, id: string, alter: number) {
  const ref = findNote(doc, id);
  const pt = ref && getPitch(ref.note);
  if (!ref || !pt) return;
  const { fifths } = attrsAt(ref.part, ref.measure);
  const nAlter = pt.alter === alter ? keyAlter(fifths, pt.step) : alter;
  setPitch(ref.note, pt.step, nAlter, pt.octave);
  recomputeAccidentals(doc, affected(ref));
  // 調号どおりでも明示したい場合（ナチュラル指定）
  if (alter === 0 && nAlter === 0 && keyAlter(fifths, pt.step) === 0 && !kid(ref.note, 'accidental') && pt.alter !== 0) {
    // 何もしない（自動で付く）
  }
}

// ---------- 音価 ----------

function noteQuarters(note: Element): number {
  const type = txt(note, 'type') || 'quarter';
  let q = TYPE_QUARTERS[type] ?? 1;
  const dots = kids(note, 'dot').length;
  q = q * (2 - Math.pow(0.5, dots));
  const tm = kid(note, 'time-modification');
  if (tm) q = (q * num(tm, 'normal-notes', 1)) / num(tm, 'actual-notes', 1);
  return q;
}

function updateDuration(note: Element, divisions: number) {
  const group = chordGroup(note);
  const dur = String(Math.max(1, Math.round(noteQuarters(note) * divisions)));
  for (const n of group) {
    setChildText(n.ownerDocument, n, 'duration', dur, after('duration'));
    if (n !== note) {
      setChildText(n.ownerDocument, n, 'type', txt(note, 'type') || 'quarter', after('type'));
      for (const d of kids(n, 'dot')) d.remove();
      for (let i = 0; i < kids(note, 'dot').length; i++) insertOrdered(n, n.ownerDocument.createElement('dot'), after('dot'));
    }
  }
}

export function setType(doc: Document, id: string, type: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const { divisions } = attrsAt(ref.part, ref.measure);
  const rest = kid(ref.note, 'rest');
  if (rest) rest.removeAttribute('measure');
  setChildText(doc, ref.note, 'type', type, after('type'));
  updateDuration(ref.note, divisions);
  autoBeam(doc, ref.part, ref.measure);
}

export function toggleDot(doc: Document, id: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const { divisions } = attrsAt(ref.part, ref.measure);
  const dots = kids(ref.note, 'dot');
  if (dots.length >= 2) dots.forEach((d) => d.remove());
  else insertOrdered(ref.note, doc.createElement('dot'), after('dot'));
  if (!kid(ref.note, 'type')) setChildText(doc, ref.note, 'type', 'quarter', after('type'));
  updateDuration(ref.note, divisions);
  autoBeam(doc, ref.part, ref.measure);
}

/** 3連符のトグル */
export function toggleTriplet(doc: Document, id: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const { divisions } = attrsAt(ref.part, ref.measure);
  const tm = kid(ref.note, 'time-modification');
  if (tm) {
    tm.remove();
    for (const n of chordGroup(ref.note)) n.querySelector('notations > tuplet')?.remove();
  } else {
    const t = doc.createElement('time-modification');
    const a = doc.createElement('actual-notes');
    a.textContent = '3';
    const nn = doc.createElement('normal-notes');
    nn.textContent = '2';
    t.appendChild(a);
    t.appendChild(nn);
    insertOrdered(ref.note, t, after('time-modification'));
  }
  if (!kid(ref.note, 'type')) setChildText(doc, ref.note, 'type', 'eighth', after('type'));
  updateDuration(ref.note, divisions);
  for (const n of chordGroup(ref.note).slice(1)) {
    n.querySelector('time-modification')?.remove();
    if (kid(ref.note, 'time-modification')) insertOrdered(n, kid(ref.note, 'time-modification')!.cloneNode(true) as Element, after('time-modification'));
  }
  fixTupletBrackets(doc, ref.measure);
  autoBeam(doc, ref.part, ref.measure);
}

/** 3連符のまとまりごとに <tuplet start/stop> を付け直す */
function fixTupletBrackets(doc: Document, measure: Element) {
  for (const t of Array.from(measure.querySelectorAll('notations > tuplet'))) {
    const nt = t.parentElement!;
    t.remove();
    if (kids(nt).length === 0) nt.remove();
  }
  let run: Element[] = [];
  let acc = 0;
  const flush = () => {
    if (run.length) {
      addNotation(doc, run[0], 'tuplet', { type: 'start', bracket: 'no' });
      addNotation(doc, run[run.length - 1], 'tuplet', { type: 'stop' });
    }
    run = [];
    acc = 0;
  };
  for (const n of kids(measure, 'note')) {
    if (kid(n, 'chord')) continue;
    const tm = kid(n, 'time-modification');
    if (!tm) { flush(); continue; }
    run.push(n);
    const type = txt(n, 'type') || 'eighth';
    acc += (TYPE_QUARTERS[type] ?? 0.5) * (2 - Math.pow(0.5, kids(n, 'dot').length));
    // 通常音価で actual(3) 個分になったら区切り
    const unit = TYPE_QUARTERS[txt(run[0], 'type') || 'eighth'] ?? 0.5;
    if (acc >= unit * num(tm, 'actual-notes', 3) - 1e-9) flush();
  }
  flush();
}

function addNotation(doc: Document, note: Element, name: string, attrs: Record<string, string>, parentName?: string) {
  let nt = kid(note, 'notations');
  if (!nt) {
    nt = doc.createElement('notations');
    insertOrdered(note, nt, after('notations'));
  }
  let target = nt;
  if (parentName) {
    let p = kid(nt, parentName);
    if (!p) {
      p = doc.createElement(parentName);
      nt.appendChild(p);
    }
    target = p;
  }
  const el = doc.createElement(name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  target.appendChild(el);
  return el;
}

// ---------- 休符・削除・追加 ----------

export function toggleRest(doc: Document, id: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const n = ref.note;
  if (kid(n, 'rest')) {
    setStep(doc, id, attrsAt(ref.part, ref.measure).clefs[txt(n, 'staff') || '1']?.sign === 'F' ? 'D' : 'B');
  } else {
    // 和音の一部なら削除、単音なら休符に
    const group = chordGroup(n);
    if (group.length > 1) {
      group.slice(1).forEach((x) => x !== n && x.remove());
      if (n !== group[0]) n.remove();
    }
    const target = group[0];
    kid(target, 'pitch')?.remove();
    kid(target, 'unpitched')?.remove();
    insertOrdered(target, doc.createElement('rest'), after('rest'));
    for (const name of ['accidental', 'stem', 'notehead', 'beam', 'tie']) kids(target, name).forEach((x) => x.remove());
    target.querySelectorAll('notations > tied, notations > slur, notations > articulations').forEach((x) => x.remove());
    autoBeam(doc, ref.part, ref.measure);
  }
  recomputeAccidentals(doc, affected(ref));
}

/** 削除：和音の構成音なら取り除き、単音なら休符にする */
export function deleteNote(doc: Document, id: string): string | undefined {
  const ref = findNote(doc, id);
  if (!ref) return;
  const group = chordGroup(ref.note);
  if (group.length > 1) {
    const idx = group.indexOf(ref.note);
    if (idx === 0) {
      // 次の音を和音の先頭にする
      kid(group[1], 'chord')?.remove();
      for (const name of ['beam', 'notations', 'lyric']) {
        for (const x of kids(ref.note, name)) if (!kid(group[1], name)) insertOrdered(group[1], x.cloneNode(true) as Element, after(name));
      }
    }
    ref.note.remove();
    recomputeAccidentals(doc, affected(ref));
    return group[idx === 0 ? 1 : 0].getAttribute('id') || undefined;
  }
  if (!kid(ref.note, 'rest')) toggleRest(doc, id);
  else {
    // 休符の削除：小節から取り除く（小節の長さが足りなくなる点に注意）
    const next = nextNoteEl(ref.note);
    ref.note.remove();
    autoBeam(doc, ref.part, ref.measure);
    return next?.getAttribute('id') || undefined;
  }
  return id;
}

function nextNoteEl(n: Element): Element | undefined {
  let x = n.nextElementSibling;
  while (x && (x.tagName !== 'note' || kid(x, 'chord'))) x = x.nextElementSibling;
  return x || undefined;
}

/** 和音に音を追加（diatonic: 2 なら3度上） */
export function addChordNote(doc: Document, id: string, diatonic: number): string | undefined {
  const ref = findNote(doc, id);
  if (!ref || !getPitch(ref.note)) return;
  const group = chordGroup(ref.note);
  const top = group[group.length - 1];
  const clone = top.cloneNode(true) as Element;
  clone.setAttribute('id', newId('n'));
  for (const name of ['beam', 'lyric', 'tie', 'accidental']) kids(clone, name).forEach((x) => x.remove());
  kid(clone, 'notations')?.remove();
  if (!kid(clone, 'chord')) insertOrdered(clone, doc.createElement('chord'), after('chord'));
  const pt = getPitch(ref.note)!;
  const { fifths } = attrsAt(ref.part, ref.measure);
  let idx = STEPS.indexOf(pt.step) + diatonic;
  let oct = pt.octave;
  while (idx > 6) { idx -= 7; oct++; }
  while (idx < 0) { idx += 7; oct--; }
  setPitch(clone, STEPS[idx], keyAlter(fifths, STEPS[idx]), oct);
  top.after(clone);
  recomputeAccidentals(doc, affected(ref));
  return clone.getAttribute('id') || undefined;
}

/** 選択した音の後ろに同じ音を挿入 */
export function insertNoteAfter(doc: Document, id: string): string | undefined {
  const ref = findNote(doc, id);
  if (!ref) return;
  const group = chordGroup(ref.note);
  const clone = group[0].cloneNode(true) as Element;
  clone.setAttribute('id', newId('n'));
  for (const name of ['lyric', 'tie']) kids(clone, name).forEach((x) => x.remove());
  clone.querySelectorAll('notations > tied, notations > slur, notations > tuplet').forEach((x) => x.remove());
  group[group.length - 1].after(clone);
  recomputeAccidentals(doc, affected(ref));
  autoBeam(doc, ref.part, ref.measure);
  return clone.getAttribute('id') || undefined;
}

// ---------- タイ・アーティキュレーション・強弱 ----------

export function toggleTie(doc: Document, id: string) {
  const ref = findNote(doc, id);
  const pt = ref && getPitch(ref.note);
  if (!ref || !pt) return;
  const hasStart = kids(ref.note, 'tie').some((t) => t.getAttribute('type') === 'start');
  // 次の同じ音高の音を探す（同じパート・同じ譜表・同じ声部）
  const staff = txt(ref.note, 'staff') || '1';
  const voice = txt(ref.note, 'voice') || '1';
  const allNotes = Array.from(ref.part.getElementsByTagName('note'));
  const i = allNotes.indexOf(ref.note);
  let target: Element | undefined;
  let passedOnset = false;
  for (let j = i + 1; j < allNotes.length; j++) {
    const n = allNotes[j];
    if ((txt(n, 'staff') || '1') !== staff || (txt(n, 'voice') || '1') !== voice) continue;
    if (!kid(n, 'chord')) {
      if (passedOnset) break;
      passedOnset = true;
    }
    const p = getPitch(n);
    if (p && midiOf(p.step, p.alter, p.octave) === midiOf(pt.step, pt.alter, pt.octave)) {
      target = n;
      break;
    }
  }
  const removeTie = (n: Element, type: string) => {
    kids(n, 'tie').filter((t) => t.getAttribute('type') === type).forEach((t) => t.remove());
    n.querySelectorAll(`notations > tied[type="${type}"]`).forEach((t) => t.remove());
    const nt = kid(n, 'notations');
    if (nt && kids(nt).length === 0) nt.remove();
  };
  if (hasStart) {
    removeTie(ref.note, 'start');
    if (target) removeTie(target, 'stop');
  } else if (target) {
    const t1 = doc.createElement('tie');
    t1.setAttribute('type', 'start');
    insertOrdered(ref.note, t1, after('tie'));
    addNotation(doc, ref.note, 'tied', { type: 'start' });
    const t2 = doc.createElement('tie');
    t2.setAttribute('type', 'stop');
    insertOrdered(target, t2, after('tie'));
    addNotation(doc, target, 'tied', { type: 'stop' });
  }
  recomputeAccidentals(doc);
}

export const ARTICULATIONS: Record<string, { parent: string; label: string }> = {
  staccato: { parent: 'articulations', label: 'スタッカート' },
  accent: { parent: 'articulations', label: 'アクセント' },
  tenuto: { parent: 'articulations', label: 'テヌート' },
  'strong-accent': { parent: 'articulations', label: 'マルカート' },
  staccatissimo: { parent: 'articulations', label: 'スタッカーティッシモ' },
  fermata: { parent: '', label: 'フェルマータ' },
};

export function toggleArticulation(doc: Document, id: string, name: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const n = chordGroup(ref.note)[0];
  const info = ARTICULATIONS[name];
  const sel = info.parent ? `notations > ${info.parent} > ${name}` : `notations > ${name}`;
  const existing = n.querySelector(sel);
  if (existing) {
    const parent = existing.parentElement!;
    existing.remove();
    if (kids(parent).length === 0) parent.remove();
    const nt = kid(n, 'notations');
    if (nt && kids(nt).length === 0) nt.remove();
  } else {
    addNotation(doc, n, name, name === 'fermata' ? { type: 'upright' } : {}, info.parent || undefined);
  }
}

export const DYNAMICS = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'sfz', 'fp'];
const DYN_VELOCITY: Record<string, number> = { ppp: 20, pp: 36, p: 54, mp: 70, mf: 84, f: 100, ff: 115, fff: 127, sfz: 112, fp: 100 };

/** 音符の前に強弱記号を入れる（同じ場所にあれば置き換え、同じ記号なら削除） */
export function setDynamic(doc: Document, id: string, dyn: string) {
  const ref = findNote(doc, id);
  if (!ref) return;
  const n = chordGroup(ref.note)[0];
  const staff = txt(n, 'staff');
  const prev = n.previousElementSibling;
  if (prev && prev.tagName === 'direction' && prev.getElementsByTagName('dynamics').length) {
    const cur = prev.getElementsByTagName('dynamics')[0].firstElementChild?.tagName;
    prev.remove();
    if (cur === dyn) return;
  }
  const dir = doc.createElement('direction');
  dir.setAttribute('placement', 'below');
  const dt = doc.createElement('direction-type');
  const dy = doc.createElement('dynamics');
  dy.appendChild(doc.createElement(dyn));
  dt.appendChild(dy);
  dir.appendChild(dt);
  if (staff) setChildText(doc, dir, 'staff', staff);
  const snd = doc.createElement('sound');
  snd.setAttribute('dynamics', String(Math.round((DYN_VELOCITY[dyn] / 90) * 100)));
  dir.appendChild(snd);
  n.before(dir);
}

// ---------- 小節単位の操作 ----------

export function deleteMeasure(doc: Document, index: number) {
  for (const part of kids(doc.documentElement, 'part')) {
    const ms = kids(part, 'measure');
    const m = ms[index];
    if (!m || ms.length <= 1) continue;
    const next = ms[index + 1];
    // 消す小節にある属性（調・拍子・音部記号）を次の小節に引き継ぐ
    const attrs = kids(m, 'attributes');
    if (next && attrs.length) {
      let na = kid(next, 'attributes');
      if (!na) {
        na = doc.createElement('attributes');
        next.insertBefore(na, next.firstElementChild);
      }
      for (const a of attrs) {
        for (const c of kids(a)) {
          if (c.tagName === 'measure-style') continue;
          const clefNo = c.getAttribute('number');
          const exists = kids(na).some((x) => x.tagName === c.tagName && x.getAttribute('number') === clefNo);
          if (!exists) insertOrdered(na, c.cloneNode(true) as Element, attrOrderAfter(c.tagName));
        }
      }
    }
    m.remove();
  }
  renumber(doc);
}

const ATTR_ORDER = ['footnote', 'level', 'divisions', 'key', 'time', 'staves', 'part-symbol', 'instruments', 'clef', 'staff-details', 'transpose', 'for-part', 'directive', 'measure-style'];
const attrOrderAfter = (name: string) => ATTR_ORDER.slice(ATTR_ORDER.indexOf(name) + 1);

export function insertMeasureAfter(doc: Document, index: number) {
  for (const part of kids(doc.documentElement, 'part')) {
    const ms = kids(part, 'measure');
    const m = ms[index];
    if (!m) continue;
    const dur = measureDuration(m);
    const { beats, beatType, divisions } = attrsAt(part, m);
    const nm = doc.createElement('measure');
    nm.setAttribute('id', newId('m'));
    const staves = Math.max(1, ...Array.from(part.getElementsByTagName('staves')).map((s) => parseInt(s.textContent || '1', 10)));
    for (let s = 1; s <= staves; s++) {
      if (s > 1) {
        const b = doc.createElement('backup');
        setChildText(doc, b, 'duration', String(dur || Math.round((beats * 4 * divisions) / beatType)));
        nm.appendChild(b);
      }
      const n = doc.createElement('note');
      n.setAttribute('id', newId('n'));
      const r = doc.createElement('rest');
      r.setAttribute('measure', 'yes');
      n.appendChild(r);
      setChildText(doc, n, 'duration', String(dur || Math.round((beats * 4 * divisions) / beatType)));
      setChildText(doc, n, 'voice', String(s === 1 ? 1 : 5));
      if (staves > 1) setChildText(doc, n, 'staff', String(s));
      nm.appendChild(n);
    }
    m.after(nm);
  }
  renumber(doc);
}

function renumber(doc: Document) {
  for (const part of kids(doc.documentElement, 'part')) {
    kids(part, 'measure').forEach((m, i) => {
      if (m.getAttribute('implicit') !== 'yes') m.setAttribute('number', String(i + 1));
    });
  }
}

function ensureAttributes(doc: Document, m: Element): Element {
  let a = kid(m, 'attributes');
  if (!a) {
    a = doc.createElement('attributes');
    const firstNonPrint = kids(m).find((c) => c.tagName !== 'print');
    m.insertBefore(a, firstNonPrint || null);
  }
  return a;
}

/** 実音の調（fifths）を指定して全パートの調号を設定（移調楽器は自動で記譜の調にする） */
export function setKeyAt(doc: Document, index: number, concertFifths: number) {
  const ids = new Set<string>();
  for (const part of kids(doc.documentElement, 'part')) {
    const m = kids(part, 'measure')[index];
    if (!m) continue;
    const tr = part.getElementsByTagName('transpose')[0];
    const chrom = tr ? num(tr, 'chromatic', 0) : 0;
    let f = concertFifths - fifthsDelta(chrom);
    while (f > 7) f -= 12;
    while (f < -7) f += 12;
    const a = ensureAttributes(doc, m);
    let key = kid(a, 'key');
    if (!key) {
      key = doc.createElement('key');
      insertOrdered(a, key, attrOrderAfter('key'));
    }
    while (key.firstChild) key.firstChild.remove();
    const fe = doc.createElement('fifths');
    fe.textContent = String(f);
    key.appendChild(fe);
    kids(part, 'measure').slice(index).forEach((x) => ids.add(x.getAttribute('id') || ''));
  }
  recomputeAccidentals(doc, ids);
}

export function setTimeAt(doc: Document, index: number, beats: number, beatType: number) {
  for (const part of kids(doc.documentElement, 'part')) {
    const m = kids(part, 'measure')[index];
    if (!m) continue;
    const a = ensureAttributes(doc, m);
    let t = kid(a, 'time');
    if (!t) {
      t = doc.createElement('time');
      insertOrdered(a, t, attrOrderAfter('time'));
    }
    while (t.firstChild) t.firstChild.remove();
    t.removeAttribute('symbol');
    setChildText(doc, t, 'beats', String(beats));
    setChildText(doc, t, 'beat-type', String(beatType));
  }
}

export function setClefAt(doc: Document, noteId: string, sign: string, line: number, octaveChange = 0) {
  const ref = findNote(doc, noteId);
  if (!ref) return;
  const staff = txt(ref.note, 'staff');
  const a = ensureAttributes(doc, ref.measure);
  for (const c of kids(a, 'clef')) if ((c.getAttribute('number') || '1') === (staff || '1')) c.remove();
  const c = doc.createElement('clef');
  if (staff) c.setAttribute('number', staff);
  setChildText(doc, c, 'sign', sign);
  setChildText(doc, c, 'line', String(line));
  if (octaveChange) setChildText(doc, c, 'clef-octave-change', String(octaveChange));
  insertOrdered(a, c, attrOrderAfter('clef'));
}

/** 練習番号（リハーサルマーク）を小節の先頭に付ける。空文字なら削除 */
export function setRehearsal(doc: Document, index: number, text: string) {
  const part = kids(doc.documentElement, 'part')[0];
  const m = part && kids(part, 'measure')[index];
  if (!m) return;
  for (const d of kids(m, 'direction')) if (d.getElementsByTagName('rehearsal').length) d.remove();
  if (!text) return;
  const dir = doc.createElement('direction');
  dir.setAttribute('placement', 'above');
  const dt = doc.createElement('direction-type');
  const r = doc.createElement('rehearsal');
  r.setAttribute('enclosure', 'square');
  r.textContent = text;
  dt.appendChild(r);
  dir.appendChild(dt);
  const firstNote = kids(m).find((c) => c.tagName === 'note' || c.tagName === 'backup' || c.tagName === 'forward');
  m.insertBefore(dir, firstNote || null);
}

// ---------- 連桁 ----------

const BEAM_LEVEL: Record<string, number> = { eighth: 1, '16th': 2, '32nd': 3, '64th': 4, '128th': 5 };

/** 拍ごとに連桁を付け直す */
export function autoBeam(doc: Document, part: Element, measure: Element) {
  const { beats, beatType, divisions } = attrsAt(part, measure);
  const beatLen = beatType === 8 && beats % 3 === 0 && beats > 3 ? 1.5 * divisions : beatType === 2 ? 2 * divisions : (4 / beatType) * divisions;
  // 声部ごとに音符を時間順に並べる
  const voices = new Map<string, { note: Element; start: number; dur: number }[]>();
  let t = 0;
  let lastStart = 0;
  for (const el of kids(measure)) {
    if (el.tagName === 'backup') t -= num(el, 'duration');
    else if (el.tagName === 'forward') t += num(el, 'duration');
    else if (el.tagName === 'note') {
      if (kid(el, 'grace')) continue;
      const d = num(el, 'duration');
      if (kid(el, 'chord')) {
        kids(el, 'beam').forEach((b) => b.remove());
        continue;
      }
      lastStart = t;
      const v = (txt(el, 'staff') || '1') + '|' + (txt(el, 'voice') || '1');
      if (!voices.has(v)) voices.set(v, []);
      voices.get(v)!.push({ note: el, start: lastStart, dur: d });
      t += d;
    }
  }
  for (const list of voices.values()) {
    for (const x of list) kids(x.note, 'beam').forEach((b) => b.remove());
    // 拍ごとにグループ化
    const groups = new Map<number, typeof list>();
    for (const x of list) {
      const b = Math.floor((x.start + 1e-6) / beatLen);
      if (!groups.has(b)) groups.set(b, []);
      groups.get(b)!.push(x);
    }
    for (const g of groups.values()) {
      // 休符で区切られた連続部分ごと
      let run: Element[] = [];
      const flush = () => {
        if (run.length >= 2) applyBeams(doc, run);
        run = [];
      };
      for (const x of g) {
        const lvl = BEAM_LEVEL[txt(x.note, 'type') || ''] || 0;
        if (lvl === 0 || kid(x.note, 'rest')) flush();
        else run.push(x.note);
      }
      flush();
    }
  }
}

function applyBeams(doc: Document, run: Element[]) {
  const lv = run.map((n) => BEAM_LEVEL[txt(n, 'type') || ''] || 0);
  const maxL = Math.max(...lv);
  for (let L = 1; L <= maxL; L++) {
    for (let i = 0; i < run.length; i++) {
      if (lv[i] < L) continue;
      const prevIn = i > 0 && lv[i - 1] >= L;
      const nextIn = i < run.length - 1 && lv[i + 1] >= L;
      let v: string;
      if (L === 1) v = i === 0 ? 'begin' : i === run.length - 1 ? 'end' : 'continue';
      else if (prevIn && nextIn) v = 'continue';
      else if (prevIn) v = 'end';
      else if (nextIn) v = 'begin';
      else v = i === 0 ? 'forward hook' : 'backward hook';
      const b = doc.createElement('beam');
      b.setAttribute('number', String(L));
      b.textContent = v;
      // beam は notations の前、他の beam の後ろ
      const notations = kid(run[i], 'notations') || kid(run[i], 'lyric') || kid(run[i], 'play') || null;
      run[i].insertBefore(b, notations);
    }
  }
}

// ---------- 情報 ----------

export function describeNote(doc: Document, id: string): string {
  const ref = findNote(doc, id);
  if (!ref) return '';
  const n = ref.note;
  const typeJa: Record<string, string> = { whole: '全音符', half: '2分', quarter: '4分', eighth: '8分', '16th': '16分', '32nd': '32分', '64th': '64分', breve: '倍全音符' };
  const type = txt(n, 'type');
  const dots = kids(n, 'dot').length;
  const durTxt = (type ? typeJa[type] || type : '小節') + (dots ? '付点'.repeat(dots) : '') + (kid(n, 'time-modification') ? '(3連)' : '');
  const pname = ref.part.ownerDocument.querySelector(`score-part[id="${CSS.escape(ref.part.getAttribute('id') || '')}"] > part-name`)?.textContent || '';
  const pt = getPitch(n);
  const acc = pt ? ({ '-2': '𝄫', '-1': '♭', '0': '', '1': '♯', '2': '𝄪' } as Record<string, string>)[String(pt.alter)] : '';
  const what = pt ? `${pt.step}${acc}${pt.octave}` : '休符';
  return `${pname} / ${ref.measureIndex + 1}小節 / ${what} ${durTxt}${(TYPE_ORDER.includes(type || '') ? '' : '')}`;
}
