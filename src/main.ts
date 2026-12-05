import './style.css';
import { ScoreView, newToolkit, type ViewOptions } from './scoreview';
import { Player } from './player';
import {
  parseXml, serialize, normalize, readScoreFile, getParts, extractParts, applyMultiRests, mergeScores,
  setPartInstrument, renamePart, getTitle, setTitle, ensureMidiPrograms, setInitialTempo, kids, kid, txt, num, type PartInfo,
} from './musicxml';
import * as ed from './editor';
import { PRESETS, findPreset, guessPreset, transpositionLabel } from './instruments';
import { listScores, getScore, saveScore, deleteScore, newScoreId, requestPersist, type ScoreRecord, type SourceFile } from './library';
import { pdfToImages, imageFileToPage, recognizePage, checkServer, findServer, getOmrUrl, setOmrUrl, type PageImage } from './omr';
import type { VerovioToolkit } from 'verovio/esm';

// ---------- 小道具 ----------
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const $$ = <T extends HTMLElement = HTMLElement>(s: string) => Array.from(document.querySelectorAll(s)) as T[];
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

let statusTimer: number | undefined;
function status(msg: string, opts: { error?: boolean; sticky?: boolean } = {}) {
  const el = $('#status');
  window.clearTimeout(statusTimer);
  if (!msg) {
    el.hidden = true;
    return;
  }
  el.textContent = msg;
  el.classList.toggle('error', !!opts.error);
  el.hidden = false;
  if (!opts.sticky) statusTimer = window.setTimeout(() => (el.hidden = true), opts.error ? 6000 : 2500);
}

function download(data: BlobPart, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const safeName = (s: string) => (s || 'score').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);

// ---------- 設定 ----------
interface Settings {
  samples: boolean;
  multirest: boolean;
  mnum: boolean;
  follow: boolean;
  spread: 'auto' | 'one' | 'two';
  theme: 'light' | 'dark' | 'sepia';
  zoom: number;
  mode: 'page' | 'scroll';
}
const settings: Settings = {
  samples: true,
  multirest: true,
  mnum: false,
  follow: true,
  spread: 'auto',
  theme: 'light',
  zoom: 45,
  mode: 'page',
  ...JSON.parse(localStorage.getItem('settings') || '{}'),
};
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));
document.documentElement.dataset.theme = settings.theme;

// ---------- 状態 ----------
let view: ScoreView;
let midiTk: VerovioToolkit;
const player = new Player();
let rec: ScoreRecord | undefined;
let fullDoc: Document | undefined;
let shownParts: string[] = [];
let transposeMode = 'written';
let customSemis = 0;
let editing = false;
let selectedId: string | undefined;
let undoStack: string[] = [];
let redoStack: string[] = [];
let midiDirty = true;
let baseTempo = 120;
let omrPages: number[] | undefined; // 原本の各ページが何小節目から始まるか

// ---------- 起動 ----------
let resolveReady!: () => void;
const engineReady = new Promise<void>((r) => (resolveReady = r));

async function init() {
  const viewOpts: ViewOptions = {
    mode: settings.mode,
    zoom: settings.zoom,
    transpose: '',
    sounding: false,
    spread: settings.spread,
    mnum: settings.mnum,
  };
  view = new ScoreView($('#score'), viewOpts);
  view.onPageChange = updatePageIndicator;
  player.useSamples = settings.samples;
  player.onLoadProgress = (m) => (m ? status(m, { sticky: true }) : status(''));
  player.onEnd = () => updatePlayButton();
  document.body.classList.toggle('mode-scroll', settings.mode === 'scroll');
  // UI は先に有効にし、楽譜エンジンが必要な処理は engineReady を待つ
  bindUi();
  void renderLibrary();
  status('楽譜エンジンを読み込み中…', { sticky: true });
  await view.init();
  // 再生用（全パート）に別の toolkit を使う
  midiTk = await newToolkit();
  status('');
  applyOmrUrlFromLink();
  resolveReady();
  void requestPersist();
  // 前回開いていた楽譜
  const last = localStorage.getItem('lastScore');
  if (last && !rec) {
    const r = await getScore(last);
    if (r) await openRecord(r);
  }
  if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

/** ?omr=https://... 付きのリンクで開かれたら OMR サーバーの URL を設定（Colab から 1 タップで設定するため） */
function applyOmrUrlFromLink() {
  const params = new URLSearchParams(location.search);
  const url = params.get('omr');
  if (!url) return;
  if (/^https:\/\/[\w.-]+(:\d+)?\/?$/.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url)) {
    setOmrUrl(url.replace(/\/+$/, ''));
    status('OMRサーバーを設定しました: ' + url);
  } else {
    status('OMRサーバーのURLが正しくありません', { error: true });
  }
  params.delete('omr');
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
}

// ---------- 楽譜の表示 ----------

function displayedXml(): string {
  if (!rec) return '';
  if (!fullDoc) return rec.data;
  const all = getParts(fullDoc);
  const ids = shownParts.filter((id) => all.some((p) => p.id === id));
  if (ids.length && ids.length < all.length) {
    const doc = extractParts(fullDoc, ids);
    if (settings.multirest && !editing) applyMultiRests(doc);
    return serialize(doc);
  }
  return serialize(fullDoc);
}

function applyTransposeOptions() {
  const o = view.opts;
  o.sounding = transposeMode !== 'written' && transposeMode !== 'custom';
  o.transpose = { written: '', sounding: '', bb: 'M2', eb: 'M6', f: 'P5', custom: customSemis ? String(customSemis) : '' }[transposeMode] || '';
}

function refresh(keepPage = true) {
  if (!rec) return;
  applyTransposeOptions();
  try {
    view.load(displayedXml(), keepPage);
  } catch (e) {
    status((e as Error).message, { error: true });
    return;
  }
  $('#empty').hidden = true;
  midiDirty = true;
  if (selectedId) view.select(selectedId);
  updatePageIndicator();
  renderParts();
  updateCompare();
}

/** 再生データ（全パート）を作り直す */
function preparePlayback() {
  if (!midiDirty || !rec) return;
  midiTk.setOptions({ transpose: transposeMode === 'custom' && customSemis ? String(customSemis) : '', transposeToSoundingPitch: false });
  midiTk.loadData(fullDoc ? serialize(fullDoc) : rec.data);
  const midi = midiTk.renderToMIDI();
  const parts = fullDoc ? getParts(fullDoc) : [];
  const trackToPart: number[] = [];
  parts.forEach((p, i) => {
    for (let s = 0; s < p.staves; s++) trackToPart.push(i);
  });
  player.load(midi, trackToPart, parts.map((p) => p.name));
  // 拍の位置（メトロノーム用）
  const tm = midiTk.renderToTimemap({ includeMeasures: true }) as { tstamp: number; measureOn?: string; tempo?: number }[];
  baseTempo = tm.find((e) => e.tempo)?.tempo || 120;
  const starts = tm.filter((e) => e.measureOn).map((e) => e.tstamp / 1000);
  const beatsPer = measureBeats(starts.length);
  player.beatTimes = [];
  player.downbeats = new Set();
  starts.forEach((st, i) => {
    const end = starts[i + 1] ?? (i > 0 ? st + (st - starts[i - 1]) : st + 2);
    const n = beatsPer[i] || 4;
    player.downbeats.add(st);
    for (let k = 0; k < n; k++) player.beatTimes.push(st + (k * (end - st)) / n);
  });
  midiDirty = false;
  updateTempoLabel();
}

function measureBeats(count: number): number[] {
  const out: number[] = [];
  const part = fullDoc && kids(fullDoc.documentElement, 'part')[0];
  if (!part) return out;
  let beats = 4;
  let beatType = 4;
  for (const m of kids(part, 'measure')) {
    for (const a of kids(m, 'attributes')) {
      const t = kid(a, 'time');
      if (t) {
        beats = num(t, 'beats', 4);
        beatType = num(t, 'beat-type', 4);
      }
    }
    out.push(beatType === 8 && beats % 3 === 0 && beats > 3 ? beats / 3 : beats);
  }
  return out.slice(0, count);
}

function updatePageIndicator() {
  const el = $('#page-indicator');
  if (!rec || !view.pageCount) {
    el.textContent = '';
    return;
  }
  const p = view.currentPage();
  const c = view.columns;
  el.textContent = c === 2 && p + 1 <= view.pageCount ? `${p}-${p + 1} / ${view.pageCount}` : `${p} / ${view.pageCount}`;
}

// ---------- 楽譜を開く ----------

async function openRecord(r: ScoreRecord) {
  await engineReady;
  player.stop();
  updatePlayButton();
  rec = r;
  localStorage.setItem('lastScore', r.id);
  fullDoc = undefined;
  if (r.format === 'musicxml') {
    try {
      fullDoc = normalize(parseXml(r.data), { fixAccidentals: false });
    } catch (e) {
      status((e as Error).message, { error: true });
    }
  }
  shownParts = r.view?.partIds || [];
  transposeMode = r.view?.transpose || 'written';
  customSemis = 0;
  if (transposeMode.startsWith('custom:')) {
    customSemis = parseInt(transposeMode.slice(7), 10) || 0;
    transposeMode = 'custom';
  }
  $<HTMLSelectElement>('#transpose').value = transposeMode;
  player.loop = {};
  updateLoopButtons();
  undoStack = [];
  redoStack = [];
  selectedId = undefined;
  omrPages = r.omrPages;
  $<HTMLInputElement>('#title').value = r.title;
  document.title = r.title + ' – FumenLive';
  $('#btn-compare').hidden = !(r.sources && r.sources.length);
  if (!(r.sources && r.sources.length)) $('#compare').hidden = true;
  refresh(false);
  renderCompareImages();
  void renderLibrary();
}

async function createRecord(title: string, format: 'musicxml' | 'other', data: string, extra: Partial<ScoreRecord> = {}) {
  const r: ScoreRecord = { id: newScoreId(), title, format, data, createdAt: Date.now(), updatedAt: Date.now(), ...extra };
  await saveScore(r);
  await openRecord(r);
  return r;
}

async function openFile(file: File) {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf') || file.type.startsWith('image/')) {
    await runOmr([file]);
    return;
  }
  try {
    status('読み込み中…', { sticky: true });
    const loaded = await readScoreFile(file);
    if (loaded.kind === 'musicxml') {
      const doc = normalize(parseXml(loaded.xml));
      ensureMidiPrograms(doc, (n) => guessPreset(n));
      await createRecord(loaded.title, 'musicxml', serialize(doc));
    } else {
      await createRecord(loaded.title, 'other', loaded.data);
    }
    status('開きました');
  } catch (e) {
    status('開けませんでした: ' + (e as Error).message, { error: true });
  }
}

async function openSample() {
  const r = await fetch('/samples/sample-band.musicxml');
  const xml = await r.text();
  const doc = normalize(parseXml(xml));
  await createRecord(getTitle(doc) || 'サンプル', 'musicxml', serialize(doc));
}

// ---------- 保存 ----------

let saveTimer: number | undefined;
function scheduleSave() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveNow(), 600);
}
async function saveNow() {
  if (!rec) return;
  if (fullDoc) rec.data = serialize(fullDoc);
  rec.view = { partIds: shownParts, transpose: transposeMode === 'custom' ? `custom:${customSemis}` : transposeMode };
  await saveScore(rec);
}

// ---------- ライブラリ ----------

async function renderLibrary() {
  const list = $('#lib-list');
  const q = $<HTMLInputElement>('#lib-search').value.trim().toLowerCase();
  const scores = (await listScores()).filter((s) => !q || s.title.toLowerCase().includes(q));
  list.innerHTML = '';
  if (scores.length === 0) {
    list.innerHTML = '<li class="note">まだ楽譜がありません</li>';
    return;
  }
  for (const s of scores) {
    const li = document.createElement('li');
    if (rec && rec.id === s.id) li.classList.add('current');
    const d = new Date(s.updatedAt);
    li.innerHTML = `<button class="open"><span>${esc(s.title)}</span><small>${d.toLocaleDateString()} ${d.toLocaleTimeString().slice(0, 5)}${s.sources?.length ? ' ・ OMR' : ''}</small></button><button class="del" title="削除">🗑</button>`;
    li.querySelector('.open')!.addEventListener('click', async () => {
      await saveNow();
      await openRecord((await getScore(s.id))!);
      if (window.innerWidth < 900) $('#library').hidden = true;
    });
    li.querySelector('.del')!.addEventListener('click', async () => {
      if (!confirm(`「${s.title}」を削除しますか？`)) return;
      await deleteScore(s.id);
      if (rec?.id === s.id) {
        rec = undefined;
        fullDoc = undefined;
        $('#score').innerHTML = '';
        $('#empty').hidden = false;
        localStorage.removeItem('lastScore');
      }
      await renderLibrary();
    });
    list.appendChild(li);
  }
}

// ---------- パート ----------

function partLabel(p: PartInfo) {
  const tr = p.chromatic || p.octaveChange ? ` (${transpositionLabel(p.chromatic)}${p.octaveChange ? (p.octaveChange > 0 ? ' 8va' : ' 8vb') : ''})` : '';
  return p.name + tr;
}

function presetOptions(selected?: string) {
  const groups = new Map<string, string[]>();
  for (const p of PRESETS) {
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group)!.push(`<option value="${p.key}" ${p.key === selected ? 'selected' : ''}>${esc(p.name)}</option>`);
  }
  return `<option value="">（楽器を選択）</option>` + [...groups].map(([g, o]) => `<optgroup label="${g}">${o.join('')}</optgroup>`).join('');
}

function matchPreset(p: PartInfo): string | undefined {
  const exact = PRESETS.find((x) => x.program === p.program && x.chromatic === p.chromatic && x.octaveChange === p.octaveChange && x.name === p.name);
  if (exact) return exact.key;
  const g = guessPreset(p.name);
  if (g && g.chromatic === p.chromatic) return g.key;
  return PRESETS.find((x) => x.program === p.program && x.chromatic === p.chromatic && x.octaveChange === p.octaveChange)?.key;
}

function renderParts() {
  const sel = $<HTMLSelectElement>('#view-part');
  const list = $('#parts-list');
  if (!fullDoc) {
    sel.innerHTML = '<option>スコア</option>';
    list.innerHTML = '<li class="note">この形式ではパート操作はできません</li>';
    return;
  }
  const parts = getParts(fullDoc);
  const shown = new Set(shownParts.length ? shownParts : []);
  sel.innerHTML =
    `<option value="">スコア（全${parts.length}パート）</option>` +
    parts.map((p) => `<option value="${esc(p.id)}" ${shownParts.length === 1 && shownParts[0] === p.id ? 'selected' : ''}>${esc(partLabel(p))}</option>`).join('');
  if (shownParts.length > 1) sel.insertAdjacentHTML('beforeend', '<option value="__multi" selected>（複数パート）</option>');
  while (player.mix.length < parts.length) player.mix.push({ muted: false, solo: false, volume: 0.8 });
  list.innerHTML = '';
  parts.forEach((p, i) => {
    const m = player.mix[i];
    const li = document.createElement('li');
    if (shown.has(p.id)) li.classList.add('shown');
    li.innerHTML = `
      <button class="pname" title="このパートだけ表示">${esc(p.name)}<small>${p.chromatic || p.octaveChange ? transpositionLabel(p.chromatic) : ''}</small></button>
      <span class="ms"><button class="m ${m.muted ? 'on-m' : ''}" title="ミュート">M</button><button class="s ${m.solo ? 'on-s' : ''}" title="ソロ">S</button></span>
      <input type="range" min="0" max="1" step="0.05" value="${m.volume}" title="音量" />
      <div class="instr"><input type="checkbox" class="show" ${shown.has(p.id) ? 'checked' : ''} title="表示に含める" /><select>${presetOptions(matchPreset(p))}</select></div>`;
    li.querySelector('.pname')!.addEventListener('click', () => {
      shownParts = [p.id];
      refresh(false);
      scheduleSave();
    });
    li.querySelector<HTMLInputElement>('.show')!.addEventListener('change', (e) => {
      const on = (e.target as HTMLInputElement).checked;
      const set = new Set(shownParts.length ? shownParts : []);
      if (on) set.add(p.id);
      else set.delete(p.id);
      shownParts = parts.map((x) => x.id).filter((id) => set.has(id));
      if (shownParts.length === parts.length) shownParts = [];
      refresh(false);
      scheduleSave();
    });
    li.querySelector('.m')!.addEventListener('click', () => {
      m.muted = !m.muted;
      player.applyMix();
      renderParts();
    });
    li.querySelector('.s')!.addEventListener('click', () => {
      m.solo = !m.solo;
      player.applyMix();
      renderParts();
    });
    li.querySelector<HTMLInputElement>('input[type=range]')!.addEventListener('input', (e) => {
      m.volume = parseFloat((e.target as HTMLInputElement).value);
      player.applyMix();
    });
    li.querySelector('select')!.addEventListener('change', (e) => {
      const preset = findPreset((e.target as HTMLSelectElement).value);
      if (!preset || !fullDoc) return;
      pushUndo();
      setPartInstrument(fullDoc, p.id, preset, { name: /^(voice|piano|part\s*\d*|p\d+)$/i.test(p.name) ? undefined : p.name });
      afterDocChange();
      status(`${p.name} を ${preset.name} に設定しました`);
    });
    list.appendChild(li);
  });
}

function autoInstruments() {
  if (!fullDoc) return;
  pushUndo();
  let n = 0;
  for (const p of getParts(fullDoc)) {
    const g = guessPreset(p.name);
    if (g) {
      setPartInstrument(fullDoc, p.id, g, { name: p.name });
      n++;
    }
  }
  afterDocChange();
  status(n ? `${n}パートの楽器を設定しました` : 'パート名から楽器を判定できませんでした');
}

/** 楽器設定ダイアログ（OMR の後など） */
function openInstrumentDialog() {
  if (!fullDoc) return;
  const parts = getParts(fullDoc);
  const box = $('#instr-list');
  box.innerHTML = parts
    .map(
      (p, i) => `<div class="irow" data-id="${esc(p.id)}">
        <input type="text" class="iname" value="${esc(p.name)}" />
        <select class="ipreset">${presetOptions(matchPreset(p) || guessPreset(p.name)?.key)}</select>
        <label><input type="checkbox" class="iconcert" /> パート${i + 1}（${p.staves}段）: この楽譜は実音（in C）で書かれている → 記譜音に変換</label>
      </div>`,
    )
    .join('');
  const dlg = $<HTMLDialogElement>('#dlg-instr');
  dlg.returnValue = '';
  dlg.showModal();
  dlg.onclose = () => {
    if (dlg.returnValue !== 'ok' || !fullDoc) return;
    pushUndo();
    for (const row of $$('#instr-list .irow')) {
      const id = row.dataset.id!;
      const name = row.querySelector<HTMLInputElement>('.iname')!.value.trim();
      const preset = findPreset(row.querySelector<HTMLSelectElement>('.ipreset')!.value);
      const concert = row.querySelector<HTMLInputElement>('.iconcert')!.checked;
      // homr が付ける仮の名前（Voice / Piano / Part n）は楽器名に置き換える
      const generic = !name || /^(voice|piano|part\s*\d*|p\d+)$/i.test(name);
      if (preset) setPartInstrument(fullDoc, id, preset, { name: generic ? preset.name : name, convertFromConcert: concert });
      else if (name) renamePart(fullDoc, id, name);
    }
    afterDocChange();
  };
}

// ---------- 編集 ----------

function pushUndo() {
  if (!fullDoc) return;
  undoStack.push(serialize(fullDoc));
  if (undoStack.length > 80) undoStack.shift();
  redoStack = [];
}

function afterDocChange() {
  midiDirty = true;
  refresh(true);
  scheduleSave();
  updateEditInfo();
}

function edit(fn: (doc: Document, id: string) => string | void, opts: { preview?: boolean; needSel?: boolean } = {}) {
  if (!fullDoc) {
    status('この形式の楽譜は編集できません（MusicXMLのみ）', { error: true });
    return;
  }
  if ((opts.needSel ?? true) && !selectedId) {
    status('先に音符をクリックして選択してください');
    return;
  }
  pushUndo();
  try {
    const r = fn(fullDoc, selectedId || '');
    if (typeof r === 'string') selectedId = r;
  } catch (e) {
    status('編集できませんでした: ' + (e as Error).message, { error: true });
    undoStack.pop();
    return;
  }
  afterDocChange();
  if (opts.preview) previewSelected();
}

function undo() {
  if (!undoStack.length || !fullDoc) return;
  redoStack.push(serialize(fullDoc));
  fullDoc = parseXml(undoStack.pop()!);
  if (selectedId && !ed.findNote(fullDoc, selectedId)) selectedId = undefined;
  afterDocChange();
}

function redo() {
  if (!redoStack.length || !fullDoc) return;
  undoStack.push(serialize(fullDoc));
  fullDoc = parseXml(redoStack.pop()!);
  if (selectedId && !ed.findNote(fullDoc, selectedId)) selectedId = undefined;
  afterDocChange();
}

function selectNote(id: string | undefined) {
  selectedId = id;
  view.select(id);
  updateEditInfo();
  syncCompareToSelection();
}

function updateEditInfo() {
  const info = $('#edit-info');
  if (!fullDoc || !selectedId) {
    info.textContent = '音符をクリックして選択';
    return;
  }
  info.textContent = ed.describeNote(fullDoc, selectedId) || '音符をクリックして選択';
}

function moveSelection(dir: number) {
  if (!fullDoc || !selectedId) return;
  const ref = ed.findNote(fullDoc, selectedId);
  if (!ref) return;
  const notes = Array.from(ref.part.getElementsByTagName('note')).filter((n) => !kid(n, 'chord') || n === ref.note);
  // 同じ譜表の中で移動
  const staff = txt(ref.note, 'staff') || '1';
  const same = notes.filter((n) => (txt(n, 'staff') || '1') === staff);
  const i = same.indexOf(ref.note);
  const next = same[i + dir];
  if (next) {
    selectNote(next.getAttribute('id') || undefined);
    previewSelected();
  }
}

function previewSelected() {
  if (!fullDoc || !selectedId) return;
  const ref = ed.findNote(fullDoc, selectedId);
  const p = ref && kid(ref.note, 'pitch');
  if (!ref || !p) return;
  const steps = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 } as Record<string, number>;
  const part = getParts(fullDoc)[ref.partIndex];
  const midi = (num(p, 'octave', 4) + 1) * 12 + steps[txt(p, 'step') || 'C'] + num(p, 'alter', 0) + part.chromatic + part.octaveChange * 12;
  void player.preview(midi, part.program);
}

function selectedMeasureIndex(): number {
  if (!fullDoc || !selectedId) return -1;
  return ed.findNote(fullDoc, selectedId)?.measureIndex ?? -1;
}

function runEditCommand(cmd: string) {
  const [name, arg] = cmd.split(':');
  switch (name) {
    case 'undo': return undo();
    case 'redo': return redo();
    case 'prev': return moveSelection(-1);
    case 'next': return moveSelection(1);
    case 'play-note': return previewSelected();
    case 'up': return edit((d, id) => ed.stepPitch(d, id, 1), { preview: true });
    case 'down': return edit((d, id) => ed.stepPitch(d, id, -1), { preview: true });
    case 'semi-up': return edit((d, id) => ed.chromaticPitch(d, id, 1), { preview: true });
    case 'semi-down': return edit((d, id) => ed.chromaticPitch(d, id, -1), { preview: true });
    case 'oct-up': return edit((d, id) => ed.octavePitch(d, id, 1), { preview: true });
    case 'oct-down': return edit((d, id) => ed.octavePitch(d, id, -1), { preview: true });
    case 'step': return edit((d, id) => ed.setStep(d, id, arg), { preview: true });
    case 'alter': return edit((d, id) => ed.setAlter(d, id, parseInt(arg, 10)), { preview: true });
    case 'type': return edit((d, id) => ed.setType(d, id, arg));
    case 'dot': return edit((d, id) => ed.toggleDot(d, id));
    case 'triplet': return edit((d, id) => ed.toggleTriplet(d, id));
    case 'rest': return edit((d, id) => ed.toggleRest(d, id));
    case 'delete': return edit((d, id) => ed.deleteNote(d, id));
    case 'insert': return edit((d, id) => ed.insertNoteAfter(d, id));
    case 'chord': return edit((d, id) => ed.addChordNote(d, id, parseInt(arg, 10)), { preview: true });
    case 'tie': return edit((d, id) => ed.toggleTie(d, id));
    case 'art': return edit((d, id) => ed.toggleArticulation(d, id, arg));
    case 'measure-insert': {
      const mi = selectedMeasureIndex();
      if (mi < 0) return status('小節内の音符を選択してください');
      return edit((d) => ed.insertMeasureAfter(d, mi));
    }
    case 'measure-delete': {
      const mi = selectedMeasureIndex();
      if (mi < 0) return status('小節内の音符を選択してください');
      if (!confirm(`${mi + 1}小節目を全パートから削除しますか？`)) return;
      selectedId = undefined;
      return edit((d) => ed.deleteMeasure(d, mi), { needSel: false });
    }
    case 'time': {
      const mi = selectedMeasureIndex();
      if (mi < 0) return status('小節内の音符を選択してください');
      const v = prompt('拍子（例: 4/4, 3/4, 6/8, 2/2）', '4/4');
      const m = v?.match(/^\s*(\d+)\s*\/\s*(\d+)\s*$/);
      if (!m) return;
      return edit((d) => ed.setTimeAt(d, mi, parseInt(m[1], 10), parseInt(m[2], 10)));
    }
    case 'rehearsal': {
      const mi = selectedMeasureIndex();
      if (mi < 0) return status('小節内の音符を選択してください');
      const v = prompt('練習番号（例: A, B, 1）。空欄で削除', '');
      if (v === null) return;
      return edit((d) => ed.setRehearsal(d, mi, v.trim()));
    }
    case 'tempo': {
      const v = prompt('最初のテンポ（♩= の数値）', String(Math.round(baseTempo)));
      const bpm = v ? parseFloat(v) : NaN;
      if (!bpm || bpm < 10 || bpm > 400) return;
      return edit((d) => setInitialTempo(d, bpm), { needSel: false });
    }
  }
}

// ---------- 再生 ----------

let rafId = 0;
async function togglePlay() {
  if (!rec) return;
  if (player.playing) {
    player.pause();
    updatePlayButton();
    return;
  }
  preparePlayback();
  player.tempoFactor = parseInt($<HTMLInputElement>('#tempo').value, 10) / 100;
  await player.play();
  updatePlayButton();
  cancelAnimationFrame(rafId);
  const tick = () => {
    updateCursor();
    if (player.playing) rafId = requestAnimationFrame(tick);
    else updatePlayButton();
  };
  rafId = requestAnimationFrame(tick);
}

let lastCursorMs = -1;
function updateCursor() {
  const pos = player.position;
  const s = Math.max(0, pos);
  $('#time').textContent = `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const ms = Math.round(pos * 1000);
  if (Math.abs(ms - lastCursorMs) < 15) return;
  lastCursorMs = ms;
  try {
    const els = view.tk.getElementsAtTime(ms) as { notes?: string[]; measure?: string; page?: number };
    view.setHighlighted(els.notes || [], settings.follow && !editing, els.measure);
    updatePageIndicator();
  } catch {
    /* noop */
  }
}

function updatePlayButton() {
  $('#btn-play').textContent = player.playing ? '⏸' : '▶';
  if (!player.playing) cancelAnimationFrame(rafId);
}

function updateTempoLabel() {
  const f = parseInt($<HTMLInputElement>('#tempo').value, 10) / 100;
  $('#tempo-label').textContent = `♩=${Math.round(baseTempo * f)}`;
  $('#tempo').title = `元のテンポの ${Math.round(f * 100)}%`;
}

function updateLoopButtons() {
  $('#btn-loop-a').classList.toggle('active', player.loop.a !== undefined);
  $('#btn-loop-b').classList.toggle('active', player.loop.b !== undefined);
}

function seekToElement(id: string) {
  preparePlayback();
  let t = -1;
  try {
    t = view.tk.getTimeForElement(id) as number;
  } catch {
    /* noop */
  }
  if (t === undefined || t < 0 || isNaN(t)) return;
  player.seek(t / 1000);
  if (!player.playing) {
    lastCursorMs = -1;
    updateCursor();
  }
}

// ---------- 原本との比較 ----------

function renderCompareImages() {
  const box = $('#compare-images');
  box.innerHTML = '';
  const sel = $<HTMLSelectElement>('#compare-page');
  sel.innerHTML = '';
  const srcs = rec?.sources?.filter((s) => s.type.startsWith('image/')) || [];
  srcs.forEach((s, i) => {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(s.blob);
    img.alt = s.name;
    img.dataset.index = String(i);
    box.appendChild(img);
    sel.insertAdjacentHTML('beforeend', `<option value="${i}">${i + 1}ページ${omrPages?.[i] !== undefined ? `（${omrPages[i] + 1}小節〜）` : ''}</option>`);
  });
}

function updateCompare() {
  /* 再描画時に必要な処理があればここに */
}

function syncCompareToSelection() {
  if ($('#compare').hidden || !omrPages || !fullDoc || !selectedId) return;
  const mi = selectedMeasureIndex();
  if (mi < 0) return;
  let page = 0;
  omrPages.forEach((start, i) => {
    if (start <= mi) page = i;
  });
  const img = $('#compare-images').querySelector<HTMLImageElement>(`img[data-index="${page}"]`);
  if (img) {
    img.scrollIntoView({ block: 'nearest' });
    $<HTMLSelectElement>('#compare-page').value = String(page);
  }
}

// ---------- OMR ----------

let omrAbort: AbortController | undefined;
async function runOmr(files: File[]) {
  const dlg = $<HTMLDialogElement>('#dlg-omr');
  const pagesBox = $('#omr-pages');
  const log = $('#omr-log');
  pagesBox.innerHTML = '';
  log.textContent = '';
  dlg.showModal();
  omrAbort = new AbortController();
  const signal = omrAbort.signal;
  dlg.onclose = () => omrAbort?.abort();
  const say = (m: string) => (log.textContent = m);
  try {
    const pages: PageImage[] = [];
    for (const f of files) {
      if (f.name.toLowerCase().endsWith('.pdf') || f.type === 'application/pdf') pages.push(...(await pdfToImages(f, 300, say)));
      else pages.push(await imageFileToPage(f));
    }
    const cards = pages.map((p, i) => {
      const d = document.createElement('div');
      d.className = 'omr-page';
      d.innerHTML = `<img src="${p.url}" alt="" /><div class="st">${i + 1}: 待機中</div>`;
      pagesBox.appendChild(d);
      return d;
    });
    say('OMRサーバーを探しています…');
    const srv = await findServer();
    if (!srv.ok) {
      say(srv.message);
      return;
    }
    const docs: Document[] = [];
    const pageStarts: number[] = [];
    let measures = 0;
    const failed: number[] = [];
    for (let i = 0; i < pages.length; i++) {
      const st = cards[i].querySelector('.st')!;
      st.textContent = `${i + 1}: 送信中…`;
      pageStarts.push(measures);
      say(`${i + 1} / ${pages.length} ページ目を認識しています。1ページあたり数十秒〜数分かかります。`);
      try {
        const xml = await recognizePage(pages[i], (m) => (st.textContent = `${i + 1}: ${m}`), signal);
        const doc = parseXml(xml);
        const firstPart = kids(doc.documentElement, 'part')[0];
        measures += firstPart ? kids(firstPart, 'measure').length : 0;
        docs.push(doc);
        cards[i].classList.add('done');
        st.textContent = `${i + 1}: 完了（${firstPart ? kids(firstPart, 'measure').length : 0}小節）`;
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw e;
        failed.push(i + 1);
        cards[i].classList.add('err');
        st.textContent = `${i + 1}: 失敗`;
        console.error(e);
      }
    }
    if (!docs.length) {
      say('どのページも認識できませんでした。画像がはっきりしているか確認してください。');
      return;
    }
    const merged = normalize(mergeScores(docs), { fixAccidentals: true });
    const baseName = files[0].name.replace(/\.[^.]+$/, '');
    setTitle(merged, baseName);
    const sources: SourceFile[] = pages.map((p) => ({ name: p.label, type: 'image/png', blob: p.blob }));
    const r = await createRecord(baseName, 'musicxml', serialize(merged), { sources });
    r.omrPages = pageStarts;
    omrPages = r.omrPages;
    await saveScore(r);
    renderCompareImages();
    say(`完了しました（${docs.length}ページ${failed.length ? `、失敗: ${failed.join(', ')}ページ` : ''}）。\n次に各パートの楽器を設定してください。誤認識は ✎ 編集モードで修正できます。`);
    dlg.close();
    openInstrumentDialog();
  } catch (e) {
    if ((e as Error).name === 'AbortError') say('中止しました');
    else say('エラー: ' + (e as Error).message);
  }
}

// ---------- 印刷 ----------

function printScores(xmls: { title: string; xml: string }[]) {
  const tk = view.tk;
  const pages: string[] = [];
  tk.setOptions({
    pageWidth: 2100,
    pageHeight: 2970,
    scale: 40,
    adjustPageHeight: false,
    justifyVertically: true,
    breaks: 'auto',
    header: 'auto',
    footer: 'none',
    svgViewBox: true,
    pageMarginLeft: 100,
    pageMarginRight: 100,
    pageMarginTop: 80,
    pageMarginBottom: 80,
  });
  for (const x of xmls) {
    tk.loadData(x.xml);
    for (let p = 1; p <= tk.getPageCount(); p++) pages.push(tk.renderToSVG(p));
  }
  view.relayout();
  const w = window.open('', '_blank');
  if (!w) {
    status('ポップアップがブロックされました', { error: true });
    return;
  }
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(xmls[0]?.title || 'print')}</title>
    <style>@page{size:A4;margin:0}body{margin:0}.p{width:210mm;height:297mm;page-break-after:always;overflow:hidden}.p svg{width:100%;height:100%}</style>
    </head><body>${pages.map((s) => `<div class="p">${s.replace(/<svg([^>]*?)\swidth="[^"]*"/, '<svg$1').replace(/<svg([^>]*?)\sheight="[^"]*"/, '<svg$1')}</div>`).join('')}
    <script>setTimeout(()=>print(),400)<\/script></body></html>`);
  w.document.close();
}

// ---------- メニュー操作 ----------

async function menuAction(act: string) {
  $('#menu').hidden = true;
  switch (act) {
    case 'open':
      $<HTMLInputElement>('#file-input').click();
      break;
    case 'omr':
      $<HTMLInputElement>('#omr-input').click();
      break;
    case 'sample':
      await openSample();
      break;
    case 'save-copy':
      if (!rec) return;
      await saveNow();
      await createRecord(rec.title + ' のコピー', rec.format, rec.data, { sources: rec.sources, view: rec.view });
      status('複製しました');
      break;
    case 'export-xml':
      if (!rec) return;
      download(rec.format === 'musicxml' ? displayedXml() : rec.data, safeName(rec.title + (shownParts.length === 1 ? '-' + (getParts(fullDoc!).find((p) => p.id === shownParts[0])?.name || '') : '')) + (rec.format === 'musicxml' ? '.musicxml' : '.txt'), 'application/vnd.recordare.musicxml+xml');
      break;
    case 'export-xml-full':
      if (!rec) return;
      download(fullDoc ? serialize(fullDoc) : rec.data, safeName(rec.title) + '.musicxml', 'application/vnd.recordare.musicxml+xml');
      break;
    case 'export-mid': {
      if (!rec) return;
      midiDirty = true;
      preparePlayback();
      const b64 = midiTk.renderToMIDI();
      download(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), safeName(rec.title) + '.mid', 'audio/midi');
      break;
    }
    case 'export-mei':
      if (!rec) return;
      download(view.tk.getMEI({}), safeName(rec.title) + '.mei', 'application/xml');
      break;
    case 'print':
      if (!rec) return;
      printScores([{ title: rec.title, xml: displayedXml() }]);
      break;
    case 'print-all-parts': {
      if (!fullDoc || !rec) return;
      const items = getParts(fullDoc).map((p) => {
        const d = extractParts(fullDoc!, [p.id]);
        if (settings.multirest) applyMultiRests(d);
        return { title: `${rec!.title} - ${p.name}`, xml: serialize(d) };
      });
      printScores(items);
      break;
    }
    case 'settings':
      openSettings();
      break;
    case 'help':
      $<HTMLDialogElement>('#dlg-help').showModal();
      break;
  }
}

function openSettings() {
  $<HTMLInputElement>('#set-omr-url').value = getOmrUrl();
  $<HTMLInputElement>('#set-samples').checked = settings.samples;
  $<HTMLInputElement>('#set-multirest').checked = settings.multirest;
  $<HTMLInputElement>('#set-mnum').checked = settings.mnum;
  $<HTMLInputElement>('#set-follow').checked = settings.follow;
  $<HTMLSelectElement>('#set-spread').value = settings.spread;
  $<HTMLSelectElement>('#set-theme').value = settings.theme;
  $('#set-omr-result').textContent = '';
  const dlg = $<HTMLDialogElement>('#dlg-settings');
  dlg.showModal();
  dlg.onclose = () => {
    setOmrUrl($<HTMLInputElement>('#set-omr-url').value);
    settings.samples = $<HTMLInputElement>('#set-samples').checked;
    settings.multirest = $<HTMLInputElement>('#set-multirest').checked;
    settings.mnum = $<HTMLInputElement>('#set-mnum').checked;
    settings.follow = $<HTMLInputElement>('#set-follow').checked;
    settings.spread = $<HTMLSelectElement>('#set-spread').value as Settings['spread'];
    settings.theme = $<HTMLSelectElement>('#set-theme').value as Settings['theme'];
    saveSettings();
    document.documentElement.dataset.theme = settings.theme;
    player.useSamples = settings.samples;
    view.opts.spread = settings.spread;
    view.opts.mnum = settings.mnum;
    refresh(true);
  };
}

// ---------- UI の結線 ----------

function bindUi() {
  $('#btn-library').onclick = () => {
    $('#library').hidden = !$('#library').hidden;
    void renderLibrary();
    setTimeout(() => view.relayout(), 0);
  };
  $('#lib-search').oninput = () => void renderLibrary();
  $('#btn-menu').onclick = (e) => {
    e.stopPropagation();
    $('#menu').hidden = !$('#menu').hidden;
  };
  document.addEventListener('click', (e) => {
    if (!$('#menu').hidden && !(e.target as HTMLElement).closest('#menu')) $('#menu').hidden = true;
  });
  for (const b of $$('[data-act]')) b.addEventListener('click', () => void menuAction(b.dataset.act!));
  for (const b of $$('[data-close]')) b.addEventListener('click', () => {
    $('#' + b.dataset.close).hidden = true;
    if (b.dataset.close === 'panel' && editing) toggleEdit(false);
    setTimeout(() => view.relayout(), 0);
  });

  $<HTMLInputElement>('#file-input').onchange = async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    (e.target as HTMLInputElement).value = '';
    if (f) await openFile(f);
  };
  $<HTMLInputElement>('#omr-input').onchange = async (e) => {
    const fs = Array.from((e.target as HTMLInputElement).files || []);
    (e.target as HTMLInputElement).value = '';
    if (fs.length) await runOmr(fs);
  };

  // 曲名
  const title = $<HTMLInputElement>('#title');
  title.onchange = () => {
    if (!rec) return;
    rec.title = title.value.trim() || '無題';
    if (fullDoc) setTitle(fullDoc, rec.title);
    document.title = rec.title + ' – FumenLive';
    midiDirty = true;
    void saveNow().then(renderLibrary);
  };
  title.onkeydown = (e) => {
    if (e.key === 'Enter') title.blur();
  };

  // 再生
  $('#btn-play').onclick = () => void togglePlay();
  $('#btn-stop').onclick = () => {
    player.stop();
    updatePlayButton();
    view.clearHighlight();
    $('#time').textContent = '0:00';
  };
  $('#btn-rewind').onclick = () => {
    player.seek(player.loop.a ?? 0);
    lastCursorMs = -1;
    updateCursor();
    view.goToPage(1);
  };
  $<HTMLInputElement>('#tempo').oninput = () => {
    player.setTempoFactor(parseInt($<HTMLInputElement>('#tempo').value, 10) / 100);
    updateTempoLabel();
  };
  $('#tempo').ondblclick = () => {
    $<HTMLInputElement>('#tempo').value = '100';
    player.setTempoFactor(1);
    updateTempoLabel();
  };
  $('#btn-loop-a').onclick = () => {
    player.loop.a = player.loop.a === undefined ? player.position : undefined;
    if (player.loop.a !== undefined && player.loop.b !== undefined && player.loop.b <= player.loop.a) player.loop.b = undefined;
    updateLoopButtons();
    status(player.loop.a !== undefined ? 'ループ開始位置を設定しました' : 'ループ開始位置を解除しました');
  };
  $('#btn-loop-b').onclick = () => {
    player.loop.b = player.loop.b === undefined ? player.position : undefined;
    if (player.loop.a === undefined && player.loop.b !== undefined) player.loop.a = 0;
    updateLoopButtons();
    status(player.loop.b !== undefined ? 'ループ（A→B）を設定しました' : 'ループを解除しました');
  };
  $('#btn-metronome').onclick = () => {
    player.metronome = !player.metronome;
    $('#btn-metronome').classList.toggle('active', player.metronome);
    if (player.playing) {
      player.pause();
      void player.play();
    }
  };

  // 表示
  $<HTMLSelectElement>('#view-part').onchange = (e) => {
    const v = (e.target as HTMLSelectElement).value;
    if (v === '__multi') return;
    shownParts = v ? [v] : [];
    refresh(false);
    scheduleSave();
  };
  $<HTMLSelectElement>('#transpose').onchange = (e) => {
    const v = (e.target as HTMLSelectElement).value;
    if (v === 'custom') {
      const s = prompt('何半音移調しますか？（例: 2 で長2度上、-3 で短3度下）。再生にも反映されます。', String(customSemis || 0));
      const n = s === null ? NaN : parseInt(s, 10);
      if (isNaN(n)) {
        (e.target as HTMLSelectElement).value = transposeMode;
        return;
      }
      customSemis = Math.max(-24, Math.min(24, n));
    }
    transposeMode = v;
    refresh(true);
    scheduleSave();
  };
  $('#btn-mode').onclick = () => {
    settings.mode = settings.mode === 'page' ? 'scroll' : 'page';
    view.opts.mode = settings.mode;
    document.body.classList.toggle('mode-scroll', settings.mode === 'scroll');
    $('#btn-mode').textContent = settings.mode === 'page' ? '📄' : '📜';
    saveSettings();
    view.relayout();
  };
  $('#btn-mode').textContent = settings.mode === 'page' ? '📄' : '📜';
  const zoom = (d: number) => {
    settings.zoom = Math.max(15, Math.min(120, settings.zoom + d));
    view.opts.zoom = settings.zoom;
    saveSettings();
    view.relayout();
    status(`倍率 ${settings.zoom}%`);
  };
  $('#btn-zoom-in').onclick = () => zoom(5);
  $('#btn-zoom-out').onclick = () => zoom(-5);
  $('#btn-panel').onclick = () => {
    const p = $('#panel');
    if (!p.hidden && !$('#tab-parts').hidden) p.hidden = true;
    else {
      if (editing) toggleEdit(false);
      showTab('parts');
    }
    setTimeout(() => view.relayout(), 0);
  };
  $('#btn-edit').onclick = () => toggleEdit(!editing);
  $('#btn-compare').onclick = () => {
    $('#compare').hidden = !$('#compare').hidden;
    $('#btn-compare').classList.toggle('active', !$('#compare').hidden);
    setTimeout(() => {
      view.relayout();
      syncCompareToSelection();
    }, 0);
  };
  let cz = 1;
  $('#compare-zoom-in').onclick = () => $('#compare-images').style.setProperty('--cz', String((cz = Math.min(4, cz * 1.25))));
  $('#compare-zoom-out').onclick = () => $('#compare-images').style.setProperty('--cz', String((cz = Math.max(0.5, cz / 1.25))));
  $<HTMLSelectElement>('#compare-page').onchange = (e) => {
    $('#compare-images').querySelector(`img[data-index="${(e.target as HTMLSelectElement).value}"]`)?.scrollIntoView({ block: 'start' });
  };

  for (const b of $$('.tabs [data-tab]')) b.addEventListener('click', () => {
    showTab(b.dataset.tab!);
    toggleEdit(b.dataset.tab === 'edit');
  });
  $('#parts-all').onclick = () => {
    shownParts = [];
    refresh(false);
    scheduleSave();
  };
  $('#parts-auto').onclick = () => autoInstruments();

  // 編集パネル
  for (const b of $$('[data-ed]')) b.addEventListener('click', () => runEditCommand(b.dataset.ed!));
  const keySel = $<HTMLSelectElement>('#ed-key');
  const keyNames = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'];
  for (let f = -7; f <= 7; f++) keySel.insertAdjacentHTML('beforeend', `<option value="${f}">${keyNames[f + 7]}長調 / ${f === 0 ? '調号なし' : f > 0 ? '♯' + f : '♭' + -f}</option>`);
  keySel.onchange = () => {
    const v = keySel.value;
    keySel.value = '';
    if (v === '') return;
    const mi = selectedMeasureIndex();
    if (mi < 0) return status('小節内の音符を選択してください');
    edit((d) => ed.setKeyAt(d, mi, parseInt(v, 10)));
  };
  const dynSel = $<HTMLSelectElement>('#ed-dynamic');
  dynSel.onchange = () => {
    const v = dynSel.value;
    dynSel.value = '';
    if (v) edit((d, id) => ed.setDynamic(d, id, v));
  };
  const clefSel = $<HTMLSelectElement>('#ed-clef');
  clefSel.onchange = () => {
    const v = clefSel.value;
    clefSel.value = '';
    if (!v) return;
    const [sl, oc] = v.split('-');
    edit((d, id) => ed.setClefAt(d, id, sl[0], parseInt(sl[1], 10), oc ? -parseInt(oc, 10) : 0));
  };

  // 楽譜のクリック
  const score = $('#score');
  score.addEventListener('click', (e) => {
    if (swiped) return;
    const t = e.target as Element;
    const noteEl = t.closest('g.note, g.rest, g.mRest, g.multiRest') || nearestNote(e.clientX, e.clientY);
    if (editing) {
      if (noteEl) {
        selectNote(noteEl.id);
        previewSelected();
      }
      return;
    }
    const target = noteEl || t.closest('g.measure');
    if (target) {
      const id = target.classList.contains('measure') ? target.querySelector('g.note, g.rest, g.mRest')?.id || target.id : target.id;
      seekToElement(id);
    }
  });
  $('#turn-next').onclick = () => {
    view.next();
    updatePageIndicator();
  };
  $('#turn-prev').onclick = () => {
    view.prev();
    updatePageIndicator();
  };
  score.addEventListener('scroll', () => updatePageIndicator(), { passive: true });

  // スワイプでページめくり
  let sx = 0;
  let sy = 0;
  let swiped = false;
  score.addEventListener('pointerdown', (e) => {
    sx = e.clientX;
    sy = e.clientY;
    swiped = false;
  });
  score.addEventListener('pointerup', (e) => {
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    if (settings.mode === 'page' && !editing && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      swiped = true;
      if (dx < 0) view.next();
      else view.prev();
      updatePageIndicator();
      setTimeout(() => (swiped = false), 50);
    }
  });

  // キーボード
  document.addEventListener('keydown', onKey);

  // ドラッグ＆ドロップ
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    if (!(e as DragEvent).relatedTarget) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    const omrFiles = files.filter((f) => f.name.toLowerCase().endsWith('.pdf') || f.type.startsWith('image/'));
    if (omrFiles.length) await runOmr(omrFiles);
    else await openFile(files[0]);
  });

  // 画面サイズの変更
  let rt: number | undefined;
  let lastW = 0;
  let lastH = 0;
  new ResizeObserver((entries) => {
    const r = entries[0].contentRect;
    if (Math.abs(r.width - lastW) < 2 && Math.abs(r.height - lastH) < 2) return;
    lastW = r.width;
    lastH = r.height;
    window.clearTimeout(rt);
    rt = window.setTimeout(() => {
      if (rec) view.relayout();
      updatePageIndicator();
    }, 200);
  }).observe($('#score-wrap'));

  $('#set-omr-test').onclick = async () => {
    const r = await checkServer($<HTMLInputElement>('#set-omr-url').value.trim().replace(/\/+$/, ''));
    $('#set-omr-result').textContent = r.message;
  };
  window.addEventListener('beforeunload', () => void saveNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void saveNow();
  });
}

/** タップ位置に一番近い音符・休符（白玉の中や五線の上をタップしても選べるように） */
function nearestNote(x: number, y: number): Element | undefined {
  const maxDist = Math.max(18, 24 * (settings.zoom / 45));
  let best: Element | undefined;
  let bestD = Infinity;
  for (const el of Array.from(document.querySelectorAll('#score g.note, #score g.rest, #score g.mRest, #score g.multiRest'))) {
    // 音符は符頭の位置で判定
    const target = el.querySelector(':scope > g.notehead') || el;
    const r = target.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = Math.hypot(dx, dy * 1.3);
    if (d < bestD) {
      bestD = d;
      best = el;
    }
  }
  return bestD <= maxDist ? best : undefined;
}

function showTab(name: string) {
  $('#panel').hidden = false;
  for (const b of $$('.tabs [data-tab]')) b.classList.toggle('active', b.dataset.tab === name);
  $('#tab-parts').hidden = name !== 'parts';
  $('#tab-edit').hidden = name !== 'edit';
}

function toggleEdit(on: boolean) {
  if (on && !fullDoc) {
    status(rec ? 'この形式の楽譜は編集できません（MusicXMLのみ）' : '先に楽譜を開いてください', { error: true });
    return;
  }
  editing = on;
  view.clearHighlight();
  document.body.classList.toggle('editing', on);
  $('#btn-edit').classList.toggle('active', on);
  if (on) {
    showTab('edit');
    if (player.playing) {
      player.pause();
      updatePlayButton();
    }
  } else {
    selectNote(undefined);
    if (!$('#tab-edit').hidden) $('#panel').hidden = true;
  }
  refresh(true);
  setTimeout(() => view.relayout(), 0);
}

function onKey(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  if (t.closest('input, select, textarea, dialog')) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (editing && fullDoc) {
    const k = e.key;
    let cmd: string | undefined;
    if (ctrl && (k === 'z' || k === 'Z')) cmd = e.shiftKey ? 'redo' : 'undo';
    else if (ctrl && (k === 'y' || k === 'Y')) cmd = 'redo';
    else if (ctrl && k === '3') cmd = 'triplet';
    else if (k === 'ArrowUp') cmd = ctrl ? 'oct-up' : e.shiftKey || e.altKey ? 'semi-up' : 'up';
    else if (k === 'ArrowDown') cmd = ctrl ? 'oct-down' : e.shiftKey || e.altKey ? 'semi-down' : 'down';
    else if (k === 'ArrowLeft') cmd = 'prev';
    else if (k === 'ArrowRight') cmd = 'next';
    else if (/^[a-gA-G]$/.test(k) && !ctrl) cmd = 'step:' + k.toUpperCase();
    else if (k === '7') cmd = 'type:whole';
    else if (k === '6') cmd = 'type:half';
    else if (k === '5') cmd = 'type:quarter';
    else if (k === '4') cmd = 'type:eighth';
    else if (k === '3') cmd = 'type:16th';
    else if (k === '2') cmd = 'type:32nd';
    else if (k === '1') cmd = 'type:64th';
    else if (k === '.') cmd = 'dot';
    else if (k === '+' || k === '#') cmd = 'alter:1';
    else if (k === '-') cmd = 'alter:-1';
    else if (k === '=') cmd = 'alter:0';
    else if (k === '0' || k === 'r' || k === 'R') cmd = 'rest';
    else if (k === 'Delete' || k === 'Backspace') cmd = 'delete';
    else if (k === 'n' || k === 'N') cmd = 'insert';
    else if (k === 'h' || k === 'H') cmd = 'chord:2';
    else if (k === 't' || k === 'T') cmd = 'tie';
    else if (k === 'p' || k === 'P') cmd = 'play-note';
    else if (k === 'Escape') {
      selectNote(undefined);
      e.preventDefault();
      return;
    }
    if (cmd) {
      e.preventDefault();
      runEditCommand(cmd);
      return;
    }
  }
  if (e.key === ' ') {
    e.preventDefault();
    void togglePlay();
  } else if (e.key === 'Home') {
    $('#btn-rewind').click();
  } else if (!editing && ['ArrowRight', 'PageDown', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    view.next();
    updatePageIndicator();
  } else if (!editing && ['ArrowLeft', 'PageUp', 'ArrowUp'].includes(e.key)) {
    e.preventDefault();
    view.prev();
    updatePageIndicator();
  } else if (ctrl && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault();
    undo();
  }
}

init().catch((e) => {
  console.error(e);
  status('起動に失敗しました: ' + (e as Error).message, { error: true, sticky: true });
});
