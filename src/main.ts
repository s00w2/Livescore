import './style.css';
import { ScoreView, newToolkit, type ViewOptions } from './scoreview';
import { Player, type NoteEv } from './player';
import {
  parseXml, serialize, normalize, readScoreFile, getParts, extractParts, applyMultiRests, mergeScores,
  setPartInstrument, renamePart, getTitle, setTitle, ensureMidiPrograms, setInitialTempo, firstTempo, kids, kid, txt, num, type PartInfo,
} from './musicxml';
import {
  prepareScore, keySections, localKey, analyzeChord, chordNoteFromElement, germanKeyName, japaneseKeyName, keySigLabel, keyFromFifths,
  doremiName, englishName, englishKeyName, writtenKey, keyAt, type ScoreHarmonyData, type ChordNote,
} from './harmony';
import { germanName } from './notenames';
import { checkScore, fixIssue, autoFix, type Issue } from './check';
import { respellNotes, type RespellMode } from './respell';
import { icon, hydrateIcons } from './icons';
import { exportScores, importScores, deliverFile } from './transfer';
import { TimeWarp, buildTimeWarp, warpFor } from './timewarp';
import { forDisplay, forPlayback } from './vrvfix';
import { expressionInfo, fermataHolds, type ExprInfo } from './playexpr';
import { OmrQueue, pendingJob, jobLabel } from './omrqueue';
import { webClipProfile, webClipUrl } from './webclip';
import { addNoteNames, keyHintTable, decorateKeyHints, intervalForSemitones, type NameStyle, type DisplayTransposition, type KeyHintTable } from './notenames';
import * as ed from './editor';
import { PRESETS, findPreset, guessPreset, transpositionLabel } from './instruments';
import { listScores, getScore, saveScore, deleteScore, newScoreId, requestPersist, type ScoreRecord, type SourceFile } from './library';
import { pdfToImages, imageFileToPage, recognizePage, checkServer, findServer, getOmrUrl, setOmrUrl, type PageImage, type OmrReport } from './omr';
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
  // ホーム画面のアプリ（iPhone・iPad）では普通のダウンロードができないので共有シートで
  if (isStandalone && matchMedia('(pointer: coarse)').matches) {
    void deliverFile(new File([data], name, { type }));
    return;
  }
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- ホーム画面のアプリ（Web Clip・PWA） ----------

const isStandalone =
  matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installPrompt: (Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> }) | undefined;

function setupInstall() {
  document.body.classList.toggle('standalone', isStandalone);
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e as typeof installPrompt;
    updateInstallHint();
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = undefined;
    status('ホーム画面に追加しました');
    updateInstallHint();
  });
  $('#install-hint-how').onclick = () => openInstall();
  $('#install-hint-x').onclick = () => {
    localStorage.setItem('installHintDismissed', '1');
    updateInstallHint();
  };
  $('#inst-go').onclick = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const r = await installPrompt.userChoice.catch(() => ({ outcome: '' }));
    if (r.outcome === 'accepted') $<HTMLDialogElement>('#dlg-install').close();
    installPrompt = undefined;
    updateInstallHint();
  };
  const omrFor = () => ($<HTMLInputElement>('#inst-omr').checked ? getOmrUrl() : '');
  $('#inst-profile-open').onclick = async () => {
    if (isIOS) {
      // Safari で開くと「構成プロファイルがダウンロードされました」→ 設定アプリからインストール
      const omr = omrFor();
      location.href = '/webclip.mobileconfig' + (omr ? '?omr=' + encodeURIComponent(omr) : '');
      status('設定アプリ →「ダウンロード済みのプロファイル」からインストールしてください', { sticky: true });
    } else await saveWebClipProfile(omrFor(), false);
  };
  $('#inst-profile-save').onclick = () => void saveWebClipProfile(omrFor(), true);
  // パソコンのアプリとして開いたときに、楽譜ファイルを渡された
  const lq = (window as Window & { launchQueue?: { setConsumer: (f: (p: { files: { getFile: () => Promise<File> }[] }) => void) => void } }).launchQueue;
  lq?.setConsumer(async (params) => {
    if (!params.files?.length) return;
    await engineReady;
    await openFiles(await Promise.all(params.files.map((h) => h.getFile())));
  });
  updateInstallHint();
}

function updateInstallHint() {
  const show = !isStandalone && (isIOS || !!installPrompt) && !localStorage.getItem('installHintDismissed');
  $('#install-hint').hidden = !show;
}

function openInstall() {
  $('#inst-prompt').hidden = !installPrompt || isStandalone;
  $('#inst-ios').hidden = !isIOS || isStandalone;
  $('#inst-other').hidden = isIOS || !!installPrompt || isStandalone;
  $('#inst-done').hidden = !isStandalone;
  const omr = getOmrUrl();
  const box = $<HTMLInputElement>('#inst-omr');
  box.disabled = !/^https:\/\//.test(omr);
  box.checked = !box.disabled;
  box.parentElement!.hidden = box.disabled;
  $<HTMLDialogElement>('#dlg-install').showModal();
}

/** Web Clip の構成プロファイルをこの場で作って保存・共有（配布用） */
async function saveWebClipProfile(omr: string, share: boolean) {
  let iconBase64 = '';
  try {
    const buf = new Uint8Array(await (await fetch('/apple-touch-icon.png')).arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    iconBase64 = btoa(s);
  } catch {
    /* アイコンなし */
  }
  const xml = webClipProfile({ url: webClipUrl(location.origin, /^https:\/\//.test(omr) ? omr : ''), iconBase64 });
  const file = new File([xml], 'FumenLive.mobileconfig', { type: 'application/x-apple-aspen-config' });
  if (share) await deliverFile(file);
  else download(xml, file.name, file.type);
  status('構成プロファイルを保存しました。iPhone・iPad に AirDrop やメールで送って、設定アプリからインストールします');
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
  noteNames: NameStyle;
  noteNamesConcert: boolean;
  keyHint: boolean;
  metronome: boolean;
  metVolume: number;
  accent: boolean;
  countIn: boolean;
  beatFlash: boolean;
  clickBeats: number;
  wakeLock: boolean;
  harmony: boolean;
  omrMode: 'accurate' | 'fast';
  checkMinor: boolean;
  respell: RespellMode;
  keyBadge: boolean;
  tapPlay: boolean;
  thumbs: boolean;
  expressive: boolean;
}
const settings: Settings = {
  samples: true,
  multirest: true,
  mnum: false,
  follow: true,
  spread: 'auto',
  theme: 'light',
  // スマホの縦画面では少し小さめから
  zoom: Math.min(window.innerWidth, window.innerHeight) < 600 ? 34 : 45,
  mode: 'page',
  noteNames: 'off',
  noteNamesConcert: false,
  keyHint: true,
  metronome: false,
  metVolume: 0.8,
  accent: true,
  countIn: false,
  beatFlash: true,
  clickBeats: 0,
  wakeLock: true,
  harmony: false,
  omrMode: 'accurate',
  checkMinor: false,
  respell: 'off',
  keyBadge: false,
  tapPlay: false,
  thumbs: false,
  expressive: true,
  ...JSON.parse(localStorage.getItem('settings') || '{}'),
};
// 表示はいつも1ページずつ（見開き・スクロールは使わない：ページめくりが軽く、再生が安定する）
settings.mode = 'page';
settings.spread = 'one';
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));
document.documentElement.dataset.theme = settings.theme;

// ---------- 状態 ----------
let view: ScoreView;
let midiTk: VerovioToolkit;
/** Verovio の時刻 ⇔ 本当の時刻（小節の途中のテンポ変更の補正） */
let warp = new TimeWarp();
/** 表示中の楽譜（パート譜など）の時刻の補正。表示が変わったら作り直す */
let viewWarp = new TimeWarp();
let viewWarpFor = '';
type MidiTmEntry = { tstamp: number; qstamp?: number; measureOn?: string; tempo?: number; on?: string[] };
/** 再生データ（全パート）の時刻表。表示とのずれを合わせるのに使う */
let midiTm: MidiTmEntry[] = [];
function warpOf(tk: VerovioToolkit): TimeWarp {
  if (tk !== view?.tk) return warp;
  if (midiDirty && rec) preparePlayback();
  if (view.data !== viewWarpFor) {
    viewWarpFor = view.data;
    viewWarp = new TimeWarp();
    try {
      viewWarp = idMatchedWarp() || (view.data.includes('<score-partwise') ? warpFor(view.tk, parseXml(view.data)) : new TimeWarp());
    } catch {
      /* noop */
    }
  }
  return viewWarp;
}

/**
 * 表示中の楽譜の時刻 ⇔ 本当の時刻（再生データの時刻）を、同じ音符・小節（同じ id）どうしで結んで作る。
 * 表示と再生で楽譜の手直しが違っても（入れ子の連符など）、カーソルが鳴っている音からずれない。
 * 反復は、同じ id の何回目どうしを結ぶ
 */
function idMatchedWarp(): TimeWarp | undefined {
  if (!midiTm.length) return undefined;
  const occ = new Map<string, number[]>();
  const add = (id: string | undefined, t: number) => {
    if (!id) return;
    let l = occ.get(id);
    if (!l) occ.set(id, (l = []));
    l.push(t);
  };
  for (const e of midiTm) {
    const r = warp.toReal(e.tstamp);
    add(e.measureOn, r);
    for (const id of e.on || []) add(id, r);
  }
  const vt = view.tk.renderToTimemap({ includeMeasures: true }) as MidiTmEntry[];
  const used = new Map<string, number>();
  const pts: [number, number][] = [];
  for (const e of vt) {
    let best: number | undefined;
    for (const id of [e.measureOn, ...(e.on || [])]) {
      if (!id) continue;
      const l = occ.get(id);
      const k = used.get(id) || 0;
      if (!l || k >= l.length) continue;
      used.set(id, k + 1);
      best ??= l[k];
    }
    if (best !== undefined) pts.push([e.tstamp, best]);
  }
  if (pts.length < 2) return undefined;
  pts.sort((a, b) => a[0] - b[0]);
  const v: number[] = [];
  const r: number[] = [];
  for (const [a, b] of pts) {
    if (v.length && (a <= v[v.length - 1] + 1e-6 || b <= r[r.length - 1] + 1e-6)) continue;
    v.push(a);
    r.push(b);
  }
  return v.length >= 2 ? new TimeWarp(v, r) : undefined;
}
/** Verovio の時刻（ミリ秒）を本当の時刻へ（0 以下・不正な値はそのまま） */
function vReal(t: number, tk: VerovioToolkit = midiTk): number {
  return typeof t === 'number' && t > 0 && !isNaN(t) ? warpOf(tk).toReal(t) : t;
}
/** 本当の時刻（ミリ秒）にある要素 */
function elementsAt<T>(tk: VerovioToolkit, ms: number): T {
  // Verovio は音の始まりを切り上げて扱う（2142.9ms の音は 2144ms から）ので、少し後ろで調べる
  const r = tk.getElementsAtTime(Math.ceil(warpOf(tk).toVerovio(ms)) + 1) as Record<string, unknown>;
  // 反復の2回目以降は「元の id + -rend2」になり、画面の楽譜には無い。元の id に戻す
  //（戻さないと、反復・D.S. のあとでカーソルが光らず、ページもめくられない）
  const base = (id: string) => id.replace(/-rend\d+$/, '');
  for (const k of Object.keys(r)) {
    const v = r[k];
    if (typeof v === 'string') r[k] = base(v);
    else if (Array.isArray(v)) r[k] = [...new Set(v.map((x) => (typeof x === 'string' ? base(x) : x)))];
  }
  return r as T;
}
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
let baseTempo = 120; // 楽譜の最初のテンポ（♩=）
let tempoFactor = 1; // 再生テンポ ÷ 元のテンポ
let keyTable: KeyHintTable | undefined;
let harmData: ScoreHarmonyData | undefined; // 調と和音の分析用（楽譜が変わったら作り直す）
let harmIds: string[] = [];
let harmKey = '';
let issues: Issue[] = [];
let issueIds: string[] = [];
let issueCursor = -1;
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
  view.onPageRendered = decoratePage;
  player.metronome = settings.metronome;
  player.metronomeVolume = settings.metVolume;
  player.accent = settings.accent;
  player.onBeat = onBeat;
  player.useSamples = settings.samples;
  player.onLoadProgress = (m) => (m ? status(m, { sticky: true }) : status(''));
  player.onEnd = () => updatePlayButton();
  document.body.classList.toggle('mode-scroll', settings.mode === 'scroll');
  // UI は先に有効にし、楽譜エンジンが必要な処理は engineReady を待つ
  hydrateIcons();
  bindUi();
  setupInstall();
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
    if (r && !pendingJob(r)) await openRecord(r);
  }
  // 前回の読み取りの続き
  void renderJobs();
  void omrQueue.resume();
  // 開発時のテスト用
  if (import.meta.env.DEV) (window as unknown as { __fl: object }).__fl = { player, view, seekMs, togglePlay, setTempoFactor, preparePlayback, elementsAt, getMidiTk: () => midiTk, cursorAt: cursorElementsAt };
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

/** 表示するパートだけの楽譜（全パートなら fullDoc そのもの） */
function displayDoc(): Document | undefined {
  if (!fullDoc) return undefined;
  const all = getParts(fullDoc);
  const ids = shownParts.filter((id) => all.some((p) => p.id === id));
  if (ids.length && ids.length < all.length) {
    const doc = extractParts(fullDoc, ids);
    if (settings.multirest && !editing) applyMultiRests(doc);
    return doc;
  }
  return fullDoc;
}

/** 書き出し用（音名などの表示用の書き込みなし） */
function displayedXml(): string {
  if (!rec) return '';
  const d = displayDoc();
  return d ? serialize(d) : rec.data;
}

/** 表示が実音からどれだけずれているか */
function displayTransposition(): DisplayTransposition {
  const interval: Record<string, [number, number]> = { bb: [1, 2], eb: [5, 9], f: [4, 7] };
  return {
    sounding: transposeMode !== 'written' && transposeMode !== 'custom',
    interval: transposeMode === 'custom' ? (customSemis ? intervalForSemitones(customSemis) : undefined) : interval[transposeMode],
  };
}

/** 画面・印刷用（音名と実音の調の表示を加える） */
function screenXml(): string {
  if (!rec) return '';
  let d = displayDoc();
  keyTable = undefined;
  if (!d) return rec.data;
  const disp = displayTransposition();
  if (settings.respell !== 'off' && !editing) {
    // 異名同音の変換は表示用のコピーにだけ行う（保存データ・書き出しは元のまま）
    if (d === fullDoc) d = fullDoc.cloneNode(true) as Document;
    respellNotes(d, settings.respell, disp);
  }
  if (settings.noteNames !== 'off') {
    if (d === fullDoc) d = fullDoc.cloneNode(true) as Document;
    addNoteNames(d, settings.noteNames, settings.noteNamesConcert, disp);
  }
  if (settings.keyHint) keyTable = keyHintTable(d, disp);
  // Verovio が読み違える所（8vb の線など）を、表示用のコピーで直す
  return serialize(forDisplay(d));
}

/** 描画されたページに「実音 B♭」などを書き足す */
function decoratePage(div: HTMLElement) {
  for (const id of harmIds) div.querySelector(`[id="${CSS.escape(id)}"]`)?.classList.add('harm');
  for (const id of issueIds) div.querySelector(`[id="${CSS.escape(id)}"]`)?.classList.add('issue-hl');
  if (!keyTable) return;
  const table = keyTable;
  const tk = view.tk;
  const staffCache = new Map<string, number>();
  try {
    decorateKeyHints(
      div,
      table,
      (id) => {
        if (!staffCache.has(id)) staffCache.set(id, parseInt((tk.getElementAttr(id) as { n?: string }).n || '0', 10));
        return staffCache.get(id)!;
      },
      (m) => {
        const byId = table.measureIndexById.get(m.id);
        if (byId !== undefined) return byId;
        const n = (tk.getElementAttr(m.id) as { n?: string }).n;
        return n !== undefined ? table.measureIndexByNumber.get(n) ?? -1 : -1;
      },
    );
  } catch (e) {
    console.warn(e);
  }
}

function applyTransposeOptions() {
  const o = view.opts;
  o.sounding = transposeMode !== 'written' && transposeMode !== 'custom';
  o.transpose = { written: '', sounding: '', bb: 'M2', eb: 'M6', f: 'P5', custom: customSemis ? String(customSemis) : '' }[transposeMode] || '';
  o.lyricSize = settings.noteNames !== 'off' ? 3.6 : 4.5;
  document.body.classList.toggle('names-on', settings.noteNames !== 'off');
}

function refresh(keepPage = true) {
  if (!rec) return;
  applyTransposeOptions();
  try {
    view.load(screenXml(), keepPage);
  } catch (e) {
    status((e as Error).message, { error: true });
    return;
  }
  $('#empty').hidden = true;
  midiDirty = true;
  if (selectedId) view.select(selectedId);
  keyChipMi = -2;
  if (!settings.keyBadge) updateKeyChip();
  else keyChipFromPage();
  updatePageIndicator();
  renderParts();
  updateCompare();
  updateChecks();
  if (!player.playing && !editing) prepareSeekSoon();
}

/** 再生データ（全パート）を作り直す */
function preparePlayback() {
  if (!midiDirty || !rec) return;
  midiTk.setOptions({ transpose: transposeMode === 'custom' && customSemis ? String(customSemis) : '', transposeToSoundingPitch: false });
  // Verovio が実際の演奏とずらして鳴らす所（8vb・入れ子の連符・キュー音）を、再生用のコピーで直す
  midiTk.loadData(fullDoc ? serialize(forPlayback(fullDoc)) : rec.data);
  const midi = midiTk.renderToMIDI();
  const parts = fullDoc ? getParts(fullDoc) : [];
  const trackToPart: number[] = [];
  parts.forEach((p, i) => {
    for (let s = 0; s < p.staves; s++) trackToPart.push(i);
  });
  const tm = midiTk.renderToTimemap({ includeMeasures: true, includeRests: true }) as MidiTmEntry[];
  midiTm = tm;
  viewWarpFor = '';
  // 吹くときのように：フェルマータ・スタッカート・トリル
  const expr = fullDoc && settings.expressive ? expressionInfo(fullDoc) : undefined;
  // 小節の途中のテンポ変更を正しい位置に（Verovio は小節の頭に置いてしまう）。フェルマータの分もここでのばす
  const idIndex = new Map<string, number>();
  if (fullDoc) for (const part of kids(fullDoc.documentElement, 'part')) kids(part, 'measure').forEach((m, i) => m.getAttribute('id') && idIndex.set(m.getAttribute('id')!, i));
  warp = fullDoc ? buildTimeWarp(tm, fullDoc, (id) => idIndex.get(id) ?? -1, expr ? fermataHolds(tm, expr.fermata) : []) : new TimeWarp();
  player.load(
    midi,
    trackToPart,
    parts.map((p) => p.name),
    warp.identity ? undefined : (s) => warp.toReal(s * 1000) / 1000,
    expr && (expr.length.size || expr.trill.size) ? (notes) => applyArticulations(notes, tm, expr) : undefined,
    fullDoc ? partPercussion(fullDoc) : undefined,
  );
  // 拍の位置（メトロノーム用）。拍は Verovio の時刻で等分してから本当の時刻へ
  baseTempo = tm.find((e) => e.tempo)?.tempo || baseTempo;
  const mstarts = tm.filter((e) => e.measureOn);
  const starts = mstarts.map((e) => e.tstamp);
  const beatsPer = measureBeats(fullDoc ? mstarts.map((e) => idIndex.get(e.measureOn!) ?? -1) : []);
  player.beatTimes = [];
  player.downbeats = new Set();
  starts.forEach((st, i) => {
    const end = starts[i + 1] ?? (i > 0 ? st + (st - starts[i - 1]) : st + 2000);
    const n = beatsPer[i] || 4;
    const down = warp.toReal(st) / 1000;
    player.downbeats.add(down);
    player.beatTimes.push(down);
    for (let k = 1; k < n; k++) player.beatTimes.push(warp.toReal(st + (k * (end - st)) / n) / 1000);
  });
  midiDirty = false;
  updateTempoLabel();
  applyJumps();
}

/** パートごとに打楽器か（打楽器の音部記号・音の高さのない音符があれば打楽器） */
function partPercussion(doc: Document): boolean[] {
  return kids(doc.documentElement, 'part').map((part) => {
    for (const m of kids(part, 'measure')) {
      for (const el of kids(m)) {
        if (el.tagName === 'attributes') for (const c of kids(el, 'clef')) if (kid(c, 'sign')?.textContent?.trim() === 'percussion') return true;
        if (el.tagName === 'note' && kid(el, 'unpitched')) return true;
      }
    }
    return false;
  });
}

/** スタッカートを短く、トリルを細かい交互の音にする（再生データの音を直す） */
function applyArticulations(notes: NoteEv[], tm: MidiTmEntry[], expr: ExprInfo): NoteEv[] {
  const pitchOf = new Map<string, number>();
  const pitch = (id: string) => {
    if (!pitchOf.has(id)) {
      let pt = -1;
      try {
        pt = (midiTk.getMIDIValuesForElement(id) as { pitch?: number }).pitch ?? -1;
      } catch {
        /* noop */
      }
      pitchOf.set(id, pt);
    }
    return pitchOf.get(id)!;
  };
  // Verovio が返す高さは記譜の高さ（移調楽器の移調が入らない）なので、パートの移調の分を足して比べる
  const shiftOf = new Map<string, number>();
  if (fullDoc) {
    for (const part of kids(fullDoc.documentElement, 'part')) {
      let shift = 0;
      for (const m of kids(part, 'measure')) {
        for (const a of kids(m, 'attributes')) {
          const tr = kid(a, 'transpose');
          if (tr) shift = (parseInt(kid(tr, 'chromatic')?.textContent || '0', 10) || 0) + 12 * (parseInt(kid(tr, 'octave-change')?.textContent || '0', 10) || 0);
        }
        for (const n of kids(m, 'note')) {
          const id = n.getAttribute('id');
          if (id && (expr.length.has(id) || expr.trill.has(id))) shiftOf.set(id, shift);
        }
      }
    }
  }
  // 始まりの時刻（ミリ秒・本当の時刻）→ その時刻に始まる音
  const byTime = new Map<number, NoteEv[]>();
  for (const n of notes) {
    const k = Math.round(n.time * 1000);
    for (const kk of [k - 1, k, k + 1]) {
      let l = byTime.get(kk);
      if (!l) byTime.set(kk, (l = []));
      l.push(n);
    }
  }
  const out: NoteEv[] = [];
  const done = new Set<NoteEv>();
  for (const e of tm) {
    for (const id of e.on || []) {
      const len = expr.length.get(id);
      const tr = expr.trill.get(id);
      if (len === undefined && tr === undefined) continue;
      const pt = pitch(id);
      const t = Math.round(warp.toReal(e.tstamp));
      for (const n of byTime.get(t) || []) {
        const want = [pt + (shiftOf.get(id) || 0), pt];
        if (done.has(n) || !want.includes(n.midi) || Math.abs(n.time * 1000 - warp.toReal(e.tstamp)) > 2) continue;
        done.add(n);
        if (len !== undefined) n.dur = Math.max(0.05, n.dur * len);
        if (tr !== undefined) {
          // 1秒に12回くらいの速さで、主音から始めて交互に
          const k = Math.max(2, Math.round(n.dur / (1 / 12)));
          const step = n.dur / k;
          for (let i = 1; i < k; i++) out.push({ ...n, time: n.time + i * step, dur: step * 0.95, midi: n.midi + (i % 2 ? tr : 0) });
          n.dur = step * 0.95;
        }
      }
    }
  }
  return out.length ? notes.concat(out) : notes;
}

/** 演奏順の各小節（indices：楽譜の何小節目か）の拍の数。弱起など拍子より短い小節は実際の長さから */
function measureBeats(indices: number[]): number[] {
  const part = fullDoc && kids(fullDoc.documentElement, 'part')[0];
  if (!part) return [];
  const per: number[] = [];
  let beats = 4;
  let beatType = 4;
  let divs = 1;
  for (const m of kids(part, 'measure')) {
    for (const a of kids(m, 'attributes')) {
      if (kid(a, 'divisions')) divs = num(a, 'divisions', divs) || 1;
      const t = kid(a, 'time');
      if (t) {
        beats = num(t, 'beats', 4);
        beatType = num(t, 'beat-type', 4);
      }
    }
    const compound = beatType === 8 && beats % 3 === 0 && beats > 3;
    const n = compound ? beats / 3 : beats;
    const beatQ = compound ? 1.5 : 4 / beatType;
    // 実際の小節の長さ
    let pos = 0;
    let len = 0;
    for (const el of Array.from(m.children)) {
      if (el.tagName === 'note' && !kid(el, 'chord') && !kid(el, 'grace')) pos += num(el, 'duration', 0);
      else if (el.tagName === 'backup') pos -= num(el, 'duration', 0);
      else if (el.tagName === 'forward') pos += num(el, 'duration', 0);
      len = Math.max(len, pos);
    }
    const lenQ = len / divs;
    per.push(lenQ > 0 && lenQ < n * beatQ - 1e-6 ? Math.max(1, Math.round(lenQ / beatQ)) : n);
  }
  return indices.map((i) => per[i] ?? 4);
}

function updatePageIndicator() {
  const el = $('#page-indicator');
  if (!rec || !view.pageCount) {
    el.textContent = '';
    $('#thumbs').hidden = true;
    return;
  }
  const p = view.currentPage();
  const c = view.columns;
  const paged = settings.mode === 'page';
  const atStart = paged && p <= 1;
  const atEnd = paged && p + c > view.pageCount;
  $<HTMLButtonElement>('#turn-prev').disabled = atStart;
  $<HTMLButtonElement>('#pn-prev').disabled = atStart;
  $<HTMLButtonElement>('#turn-next').disabled = atEnd;
  $<HTMLButtonElement>('#pn-next').disabled = atEnd;
  el.textContent = c === 2 && p + 1 <= view.pageCount ? `${p}-${p + 1} / ${view.pageCount}` : `${p} / ${view.pageCount}`;
  if (settings.thumbs) {
    if (thumbsVersion !== view.layoutVersion) renderThumbs();
    else markThumb();
  }
}

// ---------- 楽譜を開く ----------

async function openRecord(r: ScoreRecord) {
  await engineReady;
  const job = pendingJob(r);
  if (job) {
    // まだ読み取り中の曲
    status(`「${r.title}」は${jobLabel(job)}です。終わったら開けます`);
    openJobs();
    return;
  }
  player.stop();
  updatePlayButton();
  rec = r;
  closePops();
  player.loop = {};
  localStorage.setItem('lastScore', r.id);
  fullDoc = undefined;
  harmData = undefined;
  closeHarmony();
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
  baseTempo = (fullDoc && firstTempo(fullDoc)) || 120;
  setTempoFactor(r.view?.tempo || 1, false);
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
  player.setJumps([]);
  refresh(false);
  renderCompareImages();
  void renderLibrary();
  void requestWakeLock();
  // 裏で読み取った楽譜を初めて開いたとき：チェックの一覧と楽器の確認
  if (r.review?.setup) {
    r.review.setup = false;
    void saveScore(r);
    updateChecks();
    if (visibleIssues().length) showTab('check');
    openInstrumentDialog();
  }
}

async function createRecord(title: string, format: 'musicxml' | 'other', data: string, extra: Partial<ScoreRecord> = {}) {
  const r: ScoreRecord = { id: newScoreId(), title, format, data, createdAt: Date.now(), updatedAt: Date.now(), ...extra };
  await saveScore(r);
  await openRecord(r);
  return r;
}

async function openFile(file: File) {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.fumenlive')) {
    await importTransfer([file]);
    return;
  }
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

/** 何ファイルでもまとめて開く：PDF・画像は読み取りの順番待ちへ、楽譜ファイルはライブラリへ（最後の1つを表示） */
async function openFiles(files: File[]) {
  if (!files.length) return;
  const omr = files.filter((f) => f.name.toLowerCase().endsWith('.pdf') || f.type.startsWith('image/'));
  const others = files.filter((f) => !omr.includes(f));
  if (omr.length) await runOmr(omr);
  for (const f of others) await openFile(f);
  if (others.length > 1) status(`${others.length}曲をライブラリに追加しました`);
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
  rec.view = { partIds: shownParts, transpose: transposeMode === 'custom' ? `custom:${customSemis}` : transposeMode, tempo: tempoFactor };
  await saveScore(rec);
}

// ---------- ライブラリ ----------

function hueOf(t: string): number {
  let h = 0;
  for (const c of t) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
function initialOf(t: string): string {
  return (t.trim()[0] || '♪').toUpperCase();
}
function relTime(d: Date): string {
  const sec = (Date.now() - d.getTime()) / 1000;
  if (sec < 60) return 'たった今';
  if (sec < 3600) return `${Math.floor(sec / 60)}分前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}時間前`;
  if (sec < 86400 * 7) return `${Math.floor(sec / 86400)}日前`;
  return d.toLocaleDateString();
}

/** ホーム画面の「最近の楽譜」 */
async function renderHome() {
  const all = await listScores();
  const box = $('#home-recent');
  $('#home-recent-wrap').hidden = all.length === 0;
  box.innerHTML = '';
  for (const s of all.slice(0, 6)) {
    const b = document.createElement('button');
    b.className = 'recent';
    b.style.setProperty('--h', String(hueOf(s.title)));
    const job = pendingJob(s);
    if (job) b.classList.add('pending');
    b.innerHTML = `<span class="thumb">${job ? icon('scan') : esc(initialOf(s.title))}</span><span class="meta"><b>${esc(s.title)}</b><small>${job ? esc(jobLabel(job)) : relTime(new Date(s.updatedAt)) + (s.sources?.length ? ' ・ OMR' : '')}</small></span>`;
    b.onclick = async () => openRecord((await getScore(s.id))!);
    box.appendChild(b);
  }
}

async function renderLibrary() {
  void renderHome();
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
    const job = pendingJob(s);
    if (job) li.classList.add('pending');
    li.innerHTML = `<button class="open"><span class="thumb" style="--h:${hueOf(s.title)}">${job ? icon('scan') : esc(initialOf(s.title))}</span><span class="meta"><span>${esc(s.title)}</span><small>${job ? esc(jobLabel(job)) : relTime(d) + (s.sources?.length ? ' ・ OMR' : '')}</small></span></button><button class="del" title="削除" aria-label="削除">${icon('trash')}</button>`;
    li.querySelector('.open')!.addEventListener('click', async () => {
      await saveNow();
      await openRecord((await getScore(s.id))!);
      if (window.innerWidth < 900) $('#library').hidden = true;
    });
    li.querySelector('.del')!.addEventListener('click', async () => {
      if (!confirm(`「${s.title}」を削除しますか？`)) return;
      if (job) await omrQueue.cancel(s.id);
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
  harmData = undefined;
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
  closePops();
  preparePlayback();
  player.setTempoFactor(tempoFactor);
  await player.play({ countIn: settings.countIn });
  updatePlayButton();
  // 準備中に止められた・別の操作で始め直された
  if (!player.playing) return;
  void requestWakeLock();
  cancelAnimationFrame(rafId);
  const tick = () => {
    updateCursor();
    if (player.playing) rafId = requestAnimationFrame(tick);
    else updatePlayButton();
  };
  rafId = requestAnimationFrame(tick);
}

let lastCursorMs = -1e9;
function updateCursor() {
  const pos = player.position;
  const s = Math.max(0, pos);
  if (!seekDragging) showSeek(s);
  const ms = Math.round(pos * 1000);
  if (Math.abs(ms - lastCursorMs) < 15) return;
  lastCursorMs = ms;
  try {
    const els = cursorElementsAt(ms);
    view.setHighlighted(els.notes || [], settings.follow && !editing, els.measure);
    if (settings.keyBadge && els.measure) updateKeyChip(viewMeasureIndex(els.measure));
    updatePageIndicator();
    if (player.playing && !$('#harmony-card').hidden) showHarmony(ms, false);
  } catch {
    /* noop */
  }
}

/** 表示中の楽譜にある要素の id（パート譜では、ほかのパートの音は入らない） */
let viewIdsFor = '';
let viewIds = new Set<string>();
const viewHas = new Map<string, boolean>();
/**
 * いま鳴っている音（光らせる音）と小節。再生データ（鳴らしている音そのもの）から調べて、
 * 表示中の楽譜にある音だけを選ぶ。表示用の楽譜で Verovio の時刻がずれる所（入れ子の連符など）でも、
 * 光る音が鳴っている音と必ず同じになる
 */
function cursorElementsAt(ms: number): { notes?: string[]; measure?: string } {
  if (midiDirty && rec) preparePlayback();
  if (viewIdsFor !== view.data) {
    viewIdsFor = view.data;
    viewIds = new Set(Array.from(view.data.matchAll(/\sid="([^"]+)"/g), (m) => m[1]));
    viewHas.clear();
  }
  // 反復を展開した2回目以降の音は Verovio が別の id を付けるので、表示中の楽譜に聞いて確かめる（結果は覚えておく）
  const shown = (id: string) => {
    let v = viewHas.get(id);
    if (v === undefined) {
      v = viewIds.has(id) || view.tk.getPageWithElement(id) > 0;
      viewHas.set(id, v);
    }
    return v;
  };
  try {
    const a = elementsAt<{ notes?: string[]; measure?: string }>(midiTk, ms);
    const notes = (a.notes || []).filter(shown);
    // 小節：表示に出ていない（複数小節休符にまとめられた）ときは、表示中の楽譜で調べる
    let measure = a.measure;
    if (!measure || !shown(measure) || view.tk.getPageWithElement(measure) <= 0) measure = elementsAt<{ measure?: string }>(view.tk, ms).measure;
    return { notes, measure };
  } catch {
    return elementsAt(view.tk, ms);
  }
}

// ---------- 再生位置のバー（Newzik のように、経過時間・全体の長さ・ドラッグで移動） ----------

let seekDragging = false;
const fmtTime = (sec: number) => {
  const t = Math.max(0, Math.round(sec));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** 位置 s（楽譜上の秒）をバーに表示。時間は今のテンポでの実際の長さ */
function showSeek(s: number) {
  const tf = player.tempoFactor || 1;
  const frac = player.duration ? Math.min(1, Math.max(0, s / player.duration)) : 0;
  $('#time').textContent = fmtTime(s / tf);
  $('#time-total').textContent = fmtTime(player.duration / tf);
  $('#progress-fill').style.transform = `scaleX(${frac})`;
  $('#progress-thumb').style.left = `${frac * 100}%`;
  $('#progress').setAttribute('aria-valuetext', `${fmtTime(s / tf)} / ${fmtTime(player.duration / tf)}`);
}

/** 楽譜を開いたら、全体の長さを出しておく（再生データは手の空いたときに作る） */
function prepareSeekSoon() {
  const w = window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number };
  const run = () => {
    if (!rec) return;
    try {
      preparePlayback();
      showSeek(player.position);
    } catch {
      /* noop */
    }
  };
  if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 2000 });
  else window.setTimeout(run, 300);
}

function setupSeekBar() {
  const bar = $('#progress');
  const tip = $('#seek-tip');
  let target = 0;
  const at = (x: number) => {
    const r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (x - r.left) / r.width)) * player.duration;
  };
  const show = (sec: number) => {
    target = sec;
    showSeek(sec);
    const tf = player.tempoFactor || 1;
    const m = measureNumAt(sec * 1000);
    tip.textContent = m ? `${m}小節 ・ ${fmtTime(sec / tf)}` : fmtTime(sec / tf);
    tip.style.left = `${player.duration ? (sec / player.duration) * 100 : 0}%`;
  };
  bar.addEventListener('pointerdown', (e) => {
    if (!rec) return;
    preparePlayback();
    if (!player.duration) return;
    seekDragging = true;
    bar.classList.add('dragging');
    bar.setPointerCapture(e.pointerId);
    tip.hidden = false;
    show(at(e.clientX));
    e.preventDefault();
  });
  bar.addEventListener('pointermove', (e) => {
    if (seekDragging) show(at(e.clientX));
  });
  const end = (commit: boolean) => {
    if (!seekDragging) return;
    seekDragging = false;
    bar.classList.remove('dragging');
    tip.hidden = true;
    if (commit) seekMs(target * 1000);
    else showSeek(player.position);
  };
  bar.addEventListener('pointerup', () => end(true));
  bar.addEventListener('pointercancel', () => end(false));
  bar.addEventListener('keydown', (e) => {
    if (!rec || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    preparePlayback();
    seekMs((player.position + (e.key === 'ArrowLeft' ? -5 : 5)) * 1000);
    e.preventDefault();
    e.stopPropagation();
  });
}

// ---------- ページ一覧（下に並ぶ小さなページ。タップでそのページへ） ----------

let thumbsVersion = -1;
let thumbUrls: string[] = [];
let thumbObserver: IntersectionObserver | undefined;

function setThumbs(on: boolean) {
  settings.thumbs = on;
  saveSettings();
  $('#pn-thumbs').classList.toggle('active', on);
  $('#pn-thumbs').setAttribute('aria-pressed', String(on));
  renderThumbs();
  // 楽譜の表示の高さが変わるので描き直す
  requestAnimationFrame(() => {
    if (rec) view.relayout();
  });
}

function renderThumbs() {
  const box = $('#thumbs');
  const show = !!(settings.thumbs && rec && view.pageCount > 0);
  box.hidden = !show;
  if (!show) return;
  if (thumbsVersion !== view.layoutVersion || box.childElementCount !== view.pageCount) {
    thumbsVersion = view.layoutVersion;
    thumbObserver?.disconnect();
    thumbUrls.forEach((u) => URL.revokeObjectURL(u));
    thumbUrls = [];
    box.innerHTML = '';
    // 見えてきたページから少しずつ作る（ページの多い曲でも開くのが遅くならないように）
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const b = en.target as HTMLButtonElement;
          if (!en.isIntersecting || b.dataset.done) continue;
          b.dataset.done = '1';
          const pg = parseInt(b.dataset.page!, 10);
          const ver = thumbsVersion;
          const w = window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number };
          const make = () => {
            if (ver !== thumbsVersion) return;
            const url = view.pageImage(pg);
            thumbUrls.push(url);
            const img = document.createElement('img');
            img.alt = '';
            img.src = url;
            b.prepend(img);
          };
          if (w.requestIdleCallback) w.requestIdleCallback(make, { timeout: 1000 });
          else window.setTimeout(make, 50);
        }
      },
      { root: box, rootMargin: '0px 200px' },
    );
    for (let pg = 1; pg <= view.pageCount; pg++) {
      const b = document.createElement('button');
      b.dataset.page = String(pg);
      b.setAttribute('aria-label', `${pg}ページ目`);
      b.innerHTML = `<span>${pg}</span>`;
      b.onclick = () => {
        closePops();
        view.goToPage(pg);
        updatePageIndicator();
      };
      box.appendChild(b);
      thumbObserver.observe(b);
    }
  }
  markThumb();
}

function markThumb() {
  if ($('#thumbs').hidden) return;
  const cur = view.currentPage();
  for (const b of $$<HTMLButtonElement>('#thumbs button')) {
    const on = b.dataset.page === String(cur);
    if (on !== b.classList.contains('cur')) {
      b.classList.toggle('cur', on);
      if (on) b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    }
  }
}

function updatePlayButton() {
  const ic = icon(player.playing ? 'pause' : 'play');
  $('#btn-play').innerHTML = ic;
  $('#focus-play').innerHTML = ic;
  $('#btn-play').setAttribute('aria-label', player.playing ? '一時停止' : '再生');
  document.body.classList.toggle('is-playing', player.playing);
  updateMediaSession();
  if (!player.playing) {
    cancelAnimationFrame(rafId);
    if (!player.clickOnly) $('#beat-dots').innerHTML = '';
  }
}

/** ロック画面・イヤホンのボタンで操作できるように（バックグラウンド再生） */
let mediaSessionReady = false;
function updateMediaSession() {
  const ms = (navigator as Navigator & { mediaSession?: MediaSession }).mediaSession;
  if (!ms) return;
  try {
    if (!mediaSessionReady) {
      mediaSessionReady = true;
      const h = (a: MediaSessionAction, f: () => void) => {
        try {
          ms.setActionHandler(a, f);
        } catch {
          /* 対応していない操作 */
        }
      };
      h('play', () => !player.playing && void togglePlay());
      h('pause', () => player.playing && void togglePlay());
      h('stop', () => {
        player.stop();
        updatePlayButton();
      });
      h('seekbackward', () => seekMs((player.position - 5) * 1000));
      h('seekforward', () => seekMs((player.position + 5) * 1000));
      h('previoustrack', () => seekMs((player.loop.a ?? 0) * 1000));
    }
    if (rec && (player.playing || player.clickOnly)) ms.metadata = new MediaMetadata({ title: rec.title, artist: 'FumenLive' });
    ms.playbackState = player.playing || player.clickOnly ? 'playing' : 'paused';
  } catch {
    /* noop */
  }
}

// ---------- テンポ・メトロノーム ----------

const MIN_BPM = 20;
const MAX_BPM = 280;
const currentBpm = () => Math.round(baseTempo * tempoFactor);

/** 再生テンポを元のテンポに対する倍率で設定（再生中の音もメトロノームも同じテンポになる） */
function setTempoFactor(f: number, save = true) {
  f = Math.max(MIN_BPM / baseTempo, Math.min(MAX_BPM / baseTempo, f));
  tempoFactor = Math.round(f * 1000) / 1000;
  player.setTempoFactor(tempoFactor);
  if (player.clickOnly) player.setClickOnly(currentBpm());
  updateTempoLabel();
  if (!player.playing) showSeek(player.position);
  if (save && rec) scheduleSave();
}

function setBpm(bpm: number) {
  setTempoFactor(Math.max(MIN_BPM, Math.min(MAX_BPM, bpm)) / baseTempo);
}

function updateTempoLabel() {
  const bpm = currentBpm();
  const pct = Math.round(tempoFactor * 100);
  $('#tempo-label').innerHTML = `<svg class="qn" viewBox="0 0 10 22" aria-hidden="true"><ellipse cx="4.2" cy="18" rx="4.2" ry="3" transform="rotate(-22 4.2 18)" fill="currentColor"/><path d="M7.9 17V1.5" stroke="currentColor" stroke-width="1.6"/></svg>${bpm}`;
  $('#tempo-label').setAttribute('aria-label', `四分音符=${bpm}`);
  $('#tempo-pct').textContent = pct === 100 ? '' : `${pct}%`;
  $('#btn-tempo').classList.toggle('changed', pct !== 100);
  $('#bpm-value').textContent = String(bpm);
  $<HTMLInputElement>('#bpm-slider').value = String(bpm);
  $('#orig-bpm').textContent = `♩=${Math.round(baseTempo)}`;
  $('#tempo-note').textContent =
    pct === 100 ? '再生する音もメトロノームも、このテンポで鳴ります。' : `元のテンポの ${pct}% で再生します（再生する音もメトロノームも同じテンポ）。`;
  for (const b of $$('[data-pct]')) b.classList.toggle('active', parseInt(b.dataset.pct!, 10) === pct);
}

/** 今の位置の小節の拍数（メトロノームだけ鳴らすとき） */
function beatsAtCursor(): number {
  if (settings.clickBeats) return settings.clickBeats;
  return measureBeats([Math.max(0, selectedMeasureIndex())])[0] || 4;
}

async function toggleClickOnly(on = !player.clickOnly) {
  if (on) {
    if (player.playing) {
      player.pause();
      updatePlayButton();
    }
    await player.startClickOnly(currentBpm(), beatsAtCursor());
  } else {
    player.stopClickOnly();
    $('#beat-dots').innerHTML = '';
  }
  updateMetronomeButtons();
}

function updateMetronomeButtons() {
  $('#btn-metronome').classList.toggle('active', player.metronome || player.clickOnly);
  $('#btn-metronome').classList.toggle('clicking', player.clickOnly);
  $('#btn-click-only').textContent = player.clickOnly ? '⏹ メトロノームを止める' : '▶ メトロノームだけ鳴らす';
  $('#btn-click-only').classList.toggle('active', player.clickOnly);
  $<HTMLInputElement>('#met-on').checked = player.metronome;
}

/** 拍ごとの表示（拍のランプと画面のふちの点滅） */
function onBeat(beat: number, beats: number, accent: boolean) {
  const dots = $('#beat-dots');
  if (dots.childElementCount !== beats) dots.innerHTML = '<i></i>'.repeat(beats);
  Array.from(dots.children).forEach((d, i) => d.classList.toggle('on', i === beat));
  const m = $('#btn-metronome');
  m.classList.remove('tick');
  void m.offsetWidth;
  m.classList.add('tick');
  if (settings.beatFlash && (player.metronome || player.clickOnly || player.countingIn)) {
    const f = $('#beat-flash');
    f.classList.remove('go', 'strong');
    void f.offsetWidth;
    f.classList.add('go');
    if (accent) f.classList.add('strong');
  }
}

let taps: number[] = [];
function tapTempo() {
  const now = performance.now();
  taps = taps.filter((t) => now - t < 2500);
  taps.push(now);
  if (taps.length >= 2) {
    const iv = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    setBpm(Math.round(60000 / iv));
    status(`♩=${currentBpm()}`);
  } else {
    status('続けて拍に合わせてタップしてください');
  }
}

// ---------- 画面を暗くしない ----------

let wakeLock: { release: () => Promise<void> } | undefined;
async function requestWakeLock() {
  if (!settings.wakeLock || !(rec || omrQueue.busy) || wakeLock || document.visibilityState !== 'visible') return;
  try {
    const wl = (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void>; addEventListener: (e: string, f: () => void) => void }> } }).wakeLock;
    if (!wl) return;
    const lock = await wl.request('screen');
    wakeLock = lock;
    lock.addEventListener('release', () => (wakeLock = undefined));
  } catch {
    /* 対応していない・許可されない */
  }
}
function releaseWakeLock() {
  void wakeLock?.release();
  wakeLock = undefined;
}

function updateLoopButtons() {
  // 再生中なら、先読みした音を新しい反復の範囲で組み直す
  player.reanchor();
  $('#btn-loop-a').classList.toggle('active', player.loop.a !== undefined);
  $('#btn-loop-b').classList.toggle('active', player.loop.b !== undefined);
}

/** 要素の再生開始時刻（ミリ秒）。わからなければ -1 */
function timeOf(id: string): number {
  preparePlayback();
  let t = -1;
  try {
    // 全パートの再生データの方で時刻を調べる（パート譜の複数小節休符でもずれないように）
    t = midiTk.getTimeForElement(id) as number;
  } catch {
    /* noop */
  }
  // 見つからない要素は 0 が返ることがあるので、0 のときは表示中の楽譜でも確かめる
  if (t === undefined || !(t > 0)) {
    try {
      const v = vReal(view.tk.getTimeForElement(id) as number, view.tk);
      if (v > 0 || t === undefined || !(t >= 0)) return v === undefined || v < 0 || isNaN(v) ? -1 : v;
    } catch {
      /* noop */
    }
  }
  return t === undefined || t < 0 || isNaN(t) ? -1 : vReal(t);
}

function seekMs(t: number) {
  player.seek(Math.max(0, t) / 1000);
  if (!player.playing) {
    lastCursorMs = -1e9;
    updateCursor();
  }
}

function seekToElement(id: string): number {
  const t = timeOf(id);
  if (t >= 0) seekMs(t);
  return t;
}

// ---------- ページ送り・小節から再生 ----------

function turnPage(dir: 1 | -1) {
  closePops();
  if (dir > 0) view.next();
  else view.prev();
  updatePageIndicator();
  keyChipFromPage();
}

function closePops() {
  $('#measure-pop').hidden = true;
  $('#jobs-pop').hidden = true;
  $('#jump-pop').hidden = true;
}

/** 画面上の位置にある小節（なければ近くの小節） */
function measureAt(x: number, y: number): Element | undefined {
  let best: Element | undefined;
  let bestD = Infinity;
  for (const m of Array.from(document.querySelectorAll('#score g.measure'))) {
    const r = m.getBoundingClientRect();
    if (!r.width) continue;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = Math.hypot(dx, dy);
    if (d < bestD) {
      bestD = d;
      best = m;
    }
  }
  return bestD <= 30 ? best : undefined;
}

/** 小節の始まりの時刻（ミリ秒） */
function measureStartMs(m: Element): number {
  preparePlayback();
  // 小節そのものの時刻がいちばん確か（休符だけの小節も正しく取れる）
  try {
    const t = view.tk.getTimeForElement(m.id) as number;
    if (typeof t === 'number' && t >= 0 && !isNaN(t)) return vReal(t, view.tk);
  } catch {
    /* noop */
  }
  // だめなら音符の時刻から（見つからない要素は 0 が返ることがあるので 0 は信用しない）
  let best = Infinity;
  for (const n of Array.from(m.querySelectorAll('g.note, g.rest'))) {
    const t = timeOf(n.id);
    if (t > 0 && t < best) best = t;
  }
  return best === Infinity ? 0 : best;
}

/** 小節の終わり（次の小節の始まり）の時刻（ミリ秒） */
function measureEndMs(startMs: number): number {
  const at = (t: number) => {
    try {
      return elementsAt<{ measure?: string }>(midiTk, t).measure || undefined;
    } catch {
      return undefined;
    }
  };
  const m0 = at(startMs + 1);
  let lo = startMs;
  let hi = -1;
  for (let t = startMs + 100; t < startMs + 60000; t += 100) {
    const m = at(t);
    if (m && m !== m0) {
      hi = t;
      break;
    }
    lo = t;
  }
  if (hi < 0) return player.duration * 1000;
  while (hi - lo > 2) {
    const mid = (lo + hi) / 2;
    const m = at(mid);
    if (m && m !== m0) hi = mid;
    else lo = mid;
  }
  return Math.round(hi);
}

function measureLabel(m: Element): string {
  try {
    const n = (view.tk.getElementAttr(m.id) as { n?: string }).n;
    return n ? `${n}小節` : '';
  } catch {
    return '';
  }
}

let popMeasure: { el: Element; start: number; label: string } | undefined;
let loopLabel = { a: '', b: '' };
let lastTap = { id: '', time: 0 };
let popOpenedAt = 0;

/** 楽譜をタップしたとき（編集モード以外） */
function onScoreTap(x: number, y: number, noteEl: Element | null | undefined) {
  const m = (noteEl?.closest('g.measure') as Element | null) || measureAt(x, y);
  if (!m) {
    closePops();
    return;
  }
  const start = measureStartMs(m);
  if (start < 0) return;
  const now = Date.now();
  const dbl = lastTap.id === m.id && now - lastTap.time < 400;
  lastTap = { id: m.id, time: dbl ? 0 : now };
  $('#jump-pop').hidden = true;
  if (player.playing) {
    // 再生中はタップした小節へジャンプ（再生は続ける）
    seekMs(start);
    $('#measure-pop').hidden = true;
    return;
  }
  seekMs(start);
  if (dbl || settings.tapPlay) {
    // ダブルタップ、または「タップで自動演奏」がオンなら、すぐその小節から再生
    $('#measure-pop').hidden = true;
    void togglePlay();
    return;
  }
  openMeasurePop(m, start, x, y);
  if (settings.harmony) {
    const t = noteEl ? timeOf(noteEl.id) : start;
    if (t >= 0) showHarmony(t, true);
  }
}

function openMeasurePop(m: Element, start: number, x: number, _y: number) {
  const label = measureLabel(m);
  popMeasure = { el: m, start, label };
  const pop = $('#measure-pop');
  $('#mp-label').textContent = label;
  $('#mp-loop-off').hidden = player.loop.a === undefined && player.loop.b === undefined;
  pop.hidden = false;
  popOpenedAt = Date.now();
  const wrap = $('#score-wrap').getBoundingClientRect();
  const r = m.getBoundingClientRect();
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left = x - wrap.left - pw / 2;
  left = Math.max(8, Math.min(wrap.width - pw - 8, left));
  // 小節の上に出す（入らなければ下）
  let top = r.top - wrap.top - ph - 8;
  if (top < 8) top = Math.min(wrap.height - ph - 56, r.bottom - wrap.top + 8);
  if (top < 8) top = 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function setLoopFromPop(which: 'a' | 'b') {
  if (!popMeasure) return;
  const { start, label } = popMeasure;
  if (which === 'a') {
    player.loop.a = start / 1000;
    loopLabel.a = label;
    if (player.loop.b !== undefined && player.loop.b <= player.loop.a) player.loop.b = undefined;
    seekMs(start);
    status(player.loop.b !== undefined ? `${label}〜${loopLabel.b}を繰り返します` : `${label}から繰り返します。終わりの小節をタップして「ここまで ⟳」を押してください`);
  } else {
    const end = measureEndMs(start) / 1000;
    if (player.loop.a === undefined || player.loop.a >= end) {
      player.loop.a = start / 1000;
      loopLabel.a = label;
    }
    player.loop.b = end;
    loopLabel.b = label;
    seekMs(player.loop.a * 1000);
    status(loopLabel.a === label ? `${label}を繰り返します（▶で再生）` : `${loopLabel.a}〜${label}を繰り返します（▶で再生）`);
  }
  updateLoopButtons();
  $('#measure-pop').hidden = true;
}

/** 1つ目のパートの小節の並び */
function firstPartMeasures(): Element[] {
  const part = fullDoc && kids(fullDoc.documentElement, 'part')[0];
  return part ? kids(part, 'measure') : [];
}

/** 小節番号 → 何番目の小節か（見つからなければ -1） */
function measureIndexOf(num: string): number {
  return firstPartMeasures().findIndex((x) => x.getAttribute('number') === String(num).trim());
}

/** idx 番目の小節の始まりの時刻（ミリ秒）。わからなければ -1 */
function measureIndexStartMs(idx: number): number {
  if (!fullDoc || idx < 0) return -1;
  preparePlayback();
  if (idx === 0) return 0;
  const first = firstPartMeasures();
  if (idx >= first.length) return player.duration * 1000;
  // 小節そのものの時刻（休符だけの小節も取れる）。見つからない要素は 0 になるので 0 は信用しない
  const mid = first[idx].getAttribute('id');
  if (mid) {
    try {
      const t = midiTk.getTimeForElement(mid) as number;
      if (typeof t === 'number' && t > 0 && !isNaN(t)) return vReal(t);
    } catch {
      /* noop */
    }
  }
  // だめなら全パートの音符から（休符は再生データ上で別の要素になることがある）
  let t = Infinity;
  for (const part of kids(fullDoc.documentElement, 'part')) {
    const m = kids(part, 'measure')[idx];
    const n = m?.querySelector('note[id]:has(pitch), note[id]:has(unpitched)');
    if (!n) continue;
    const x = timeOf(n.getAttribute('id')!);
    if (x > 0 && x < t) t = x;
  }
  return t === Infinity ? -1 : t;
}

/** 小節番号の始まり・終わりの時刻（ミリ秒） */
function measureSpanMs(num: string): { start: number; end: number } | undefined {
  const idx = measureIndexOf(num);
  if (idx < 0) return undefined;
  const start = measureIndexStartMs(idx);
  if (start < 0) return undefined;
  let end = -1;
  // 次の小節の頭（取れなければ、その先の小節や曲の終わり）
  for (let k = idx + 1; k <= firstPartMeasures().length && end <= start; k++) end = measureIndexStartMs(k);
  if (end <= start) end = player.duration * 1000;
  return { start, end };
}

/** 再生位置の小節番号 */
function measureNumAt(ms: number): string {
  if (!fullDoc) return '';
  preparePlayback();
  try {
    const id = elementsAt<{ measure?: string }>(midiTk, ms + 1).measure;
    if (id) {
      const m = fullDoc.querySelector(`measure[id="${CSS.escape(id)}"]`);
      if (m?.getAttribute('number')) return m.getAttribute('number')!;
    }
  } catch {
    /* noop */
  }
  // 時刻から探す
  const ms0 = firstPartMeasures();
  let best = '';
  for (let i = 0; i < ms0.length; i++) {
    const t = measureIndexStartMs(i);
    if (t >= 0 && t <= ms + 1) best = ms0[i].getAttribute('number') || String(i + 1);
    else if (t > ms + 1) break;
  }
  return best;
}

/** 小節番号へ移動 */
function goToMeasure(num: string): boolean {
  if (!fullDoc) return false;
  const t = measureIndexStartMs(measureIndexOf(num));
  if (t < 0) return false;
  try {
    const els = elementsAt<{ page?: number }>(view.tk, t + 1);
    if (els.page && els.page > 0) view.goToPage(els.page);
  } catch {
    /* noop */
  }
  seekMs(t);
  updatePageIndicator();
  return true;
}

function rehearsalMarks(): { label: string; measure: string }[] {
  if (!fullDoc) return [];
  const out: { label: string; measure: string }[] = [];
  const seen = new Set<string>();
  for (const part of kids(fullDoc.documentElement, 'part')) {
    for (const m of kids(part, 'measure')) {
      for (const r of Array.from(m.querySelectorAll('direction-type > rehearsal'))) {
        const label = (r.textContent || '').trim();
        const num = m.getAttribute('number') || '';
        if (!label || seen.has(label + '@' + num)) continue;
        seen.add(label + '@' + num);
        out.push({ label, measure: num });
      }
    }
    if (out.length) break; // 1パート分で十分
  }
  return out;
}

function openJump() {
  if (!rec || !view.pageCount) return;
  const pop = $('#jump-pop');
  if (!pop.hidden) {
    pop.hidden = true;
    return;
  }
  $('#measure-pop').hidden = true;
  const range = $<HTMLInputElement>('#jp-page');
  range.max = String(view.pageCount);
  range.value = String(view.currentPage());
  $('#jp-page-label').textContent = `${range.value} / ${view.pageCount} ページ`;
  const marks = rehearsalMarks();
  $('#jp-marks-wrap').hidden = !marks.length;
  const box = $('#jp-marks');
  box.innerHTML = '';
  for (const mk of marks) {
    const b = document.createElement('button');
    b.innerHTML = `${esc(mk.label)}<small>${esc(mk.measure)}</small>`;
    b.title = `${mk.measure}小節`;
    b.onclick = () => {
      goToMeasure(mk.measure);
      pop.hidden = true;
    };
    box.appendChild(b);
  }
  renderSavePoints();
  pop.hidden = false;
}

// ---------- セーブポイント・ジャンプ ----------

/** 曲に保存したジャンプを再生に反映する */
function applyJumps() {
  const list: { from: number; to: number }[] = [];
  for (const j of rec?.jumps || []) {
    if (!j.on) continue;
    const a = measureSpanMs(j.from);
    const b = measureSpanMs(j.to);
    if (a && b) list.push({ from: a.end / 1000, to: b.start / 1000 });
  }
  player.setJumps(list);
}

function addSavePoint(measure: string) {
  if (!rec || !measure) return;
  if (measureIndexOf(measure) < 0) {
    status(`${measure}小節が見つかりません`, { error: true });
    return;
  }
  const name = window.prompt(`${measure}小節のセーブポイントの名前`, `${measure}小節`);
  if (name === null) return;
  rec.marks = [...(rec.marks || []), { name: name.trim() || `${measure}小節`, measure }];
  rec.marks.sort((a, b) => measureIndexOf(a.measure) - measureIndexOf(b.measure));
  scheduleSave();
  renderSavePoints();
  status(`「${name.trim() || measure + '小節'}」を保存しました（ページ番号をタップして呼び出せます）`);
}

function addJump(from: string, to: string): boolean {
  if (!rec) return false;
  from = from.trim();
  to = to.trim();
  if (!from || !to) return false;
  for (const n of [from, to]) {
    if (measureIndexOf(n) < 0) {
      status(`${n}小節が見つかりません`, { error: true });
      return false;
    }
  }
  if (measureIndexOf(to) === measureIndexOf(from) + 1) {
    status('すぐ次の小節へのジャンプは要りません', { error: true });
    return false;
  }
  rec.jumps = [...(rec.jumps || []).filter((j) => j.from !== from), { from, to, on: true }];
  rec.jumps.sort((a, b) => measureIndexOf(a.from) - measureIndexOf(b.from));
  scheduleSave();
  applyJumps();
  renderSavePoints();
  status(`${from}小節の後で${to}小節へ跳びます`);
  return true;
}

function renderSavePoints() {
  const saves = $('#jp-saves');
  saves.innerHTML = '';
  if (!rec?.marks?.length) saves.innerHTML = '<p class="jp-empty">小節をタップして「保存」で、よく練習する所をすぐ呼び出せます</p>';
  rec?.marks?.forEach((mk, i) => {
    const row = document.createElement('div');
    row.className = 'jp-save';
    row.innerHTML = `<button class="go">${icon('bookmark')}<span>${esc(mk.name)}</span><small>${esc(mk.measure)}小節</small></button><button class="del" aria-label="削除">${icon('x')}</button>`;
    (row.querySelector('.go') as HTMLButtonElement).onclick = () => {
      if (goToMeasure(mk.measure)) $('#jump-pop').hidden = true;
      else status(`${mk.measure}小節が見つかりません`, { error: true });
    };
    (row.querySelector('.del') as HTMLButtonElement).onclick = () => {
      rec!.marks!.splice(i, 1);
      scheduleSave();
      renderSavePoints();
    };
    saves.appendChild(row);
  });
  const jumps = $('#jp-jumps');
  jumps.innerHTML = '';
  rec?.jumps?.forEach((j, i) => {
    const row = document.createElement('div');
    row.className = 'jp-jump' + (j.on ? '' : ' off');
    row.innerHTML = `<input type="checkbox" ${j.on ? 'checked' : ''} aria-label="このジャンプを使う" /><span class="jj-text"><b>${esc(j.from)}</b>小節の後 → <b>${esc(j.to)}</b>小節へ</span><button class="del" aria-label="削除">${icon('x')}</button>`;
    (row.querySelector('input') as HTMLInputElement).onchange = (e) => {
      j.on = (e.target as HTMLInputElement).checked;
      row.classList.toggle('off', !j.on);
      scheduleSave();
      applyJumps();
    };
    (row.querySelector('.del') as HTMLButtonElement).onclick = () => {
      rec!.jumps!.splice(i, 1);
      scheduleSave();
      applyJumps();
      renderSavePoints();
    };
    jumps.appendChild(row);
  });
}

// ---------- 書き出し・読み込み（別の端末へ） ----------

async function exportForTransfer(all: boolean) {
  if (!all && !rec) {
    status('楽譜を開いてから書き出してください', { error: true });
    return;
  }
  try {
    status('書き出し中…', { sticky: true });
    if (rec) await saveNow();
    const file = await exportScores(all ? undefined : [rec!.id]);
    const how = await deliverFile(file);
    status(how === 'shared' ? '書き出しました' : `「${file.name}」を保存しました。別の端末でメニューの「書き出したデータを読み込む」から開けます`);
  } catch (e) {
    status('書き出せませんでした: ' + (e as Error).message, { error: true });
  }
}

async function importTransfer(files: File[]) {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let lastId = '';
  try {
    status('読み込み中…', { sticky: true });
    for (const f of files) {
      const r = await importScores(f);
      added += r.added;
      updated += r.updated;
      skipped += r.skipped;
      if (r.ids.length) lastId = r.ids[r.ids.length - 1];
    }
  } catch (e) {
    status('読み込めませんでした: ' + (e as Error).message, { error: true });
    return;
  }
  const msg = [added && `${added}曲を追加しました`, updated && `${updated}曲を新しい版に更新しました`, skipped && `${skipped}曲はこの端末の方が新しい（または同じ）ので そのままにしました`].filter(Boolean);
  status(msg.length ? msg.join('。') : '読み込む曲がありませんでした');
  void renderLibrary();
  void renderHome();
  // 1曲だけなら、そのまま開く
  if (added + updated === 1 && lastId) {
    const r = await getScore(lastId);
    if (r) await openRecord(r);
  } else if (rec && lastId) {
    const r = await getScore(rec.id);
    if (r && r.updatedAt > rec.updatedAt) await openRecord(r);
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

// ---------- 読み取り（OMR）の順番待ち：裏で何曲でも ----------

const omrQueue = new OmrQueue({
  onChange: () => scheduleJobsUi(),
  onDone: (r, summary) => {
    notify(`「${r.title}」の読み取りが終わりました`, summary);
    void renderLibrary();
    // ホーム画面にいるときは、そのまま開く
    if (!rec) {
      status(`「${r.title}」の読み取りが終わりました`);
      void openRecord(r);
    } else status(`「${r.title}」の読み取りが終わりました（ライブラリから開けます）`);
  },
  onError: (r, message) => {
    if (pendingJob(r)?.waiting) {
      // 通信の問題：読んだページは保存済み。つながったら自動で続きから
      notify(`「${r.title}」の読み取りを一時停止しました`, 'OMRサーバーにつながったら自動で続きから再開します');
      status(`「${r.title}」：OMRサーバーにつながらないので待っています（つながったら自動で続きから再開します）`, { error: true });
      return;
    }
    notify(`「${r.title}」を読み取れませんでした`, message);
    status(`「${r.title}」：${message}`, { error: true });
  },
});

/** 画面が見えていないとき（別のアプリ・画面オフ）にお知らせ */
function notify(title: string, body: string) {
  try {
    if (document.visibilityState === 'visible' || !('Notification' in window) || Notification.permission !== 'granted') return;
    const show = () => new Notification(title, { body, icon: '/icon-192.png', tag: 'fumenlive-omr' });
    if (navigator.serviceWorker?.controller) void navigator.serviceWorker.ready.then((reg) => reg.showNotification(title, { body, icon: '/icon-192.png', tag: 'fumenlive-omr' })).catch(show);
    else show();
  } catch {
    /* noop */
  }
}

async function runOmr(files: File[]) {
  if (!files.length) return;
  // 終わったときに知らせられるように（ホーム画面に追加したアプリでは iPhone でも使える）
  try {
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
  } catch {
    /* noop */
  }
  const ids = await omrQueue.add(files, settings.omrMode);
  status(`${ids.length}曲を読み取りの順番待ちに入れました。読み取り中も、ほかの楽譜を見たり再生したりできます`);
  void renderLibrary();
  openJobs();
  void requestWakeLock();
}

let jobsUiTimer = 0;
function scheduleJobsUi() {
  if (jobsUiTimer) return;
  jobsUiTimer = window.setTimeout(() => {
    jobsUiTimer = 0;
    void renderJobs();
  }, 120);
}

async function renderJobs() {
  const jobs = await omrQueue.jobs();
  const chip = $('#btn-jobs');
  chip.hidden = jobs.length === 0;
  const running = jobs.filter((j) => j.omrJob.state !== 'error');
  chip.classList.toggle('busy', omrQueue.busy);
  chip.classList.toggle('error', jobs.some((j) => j.omrJob.state === 'error'));
  $('#jobs-count').textContent = String(running.length || jobs.length);
  const list = $('#jobs-list');
  if (!jobs.length) {
    list.innerHTML = '<p class="jobs-empty">読み取り中の楽譜はありません</p>';
    if (!$('#jobs-pop').hidden) window.setTimeout(() => ($('#jobs-pop').hidden = true), 1200);
  } else list.innerHTML = '';
  for (const r of jobs) {
    const j = r.omrJob;
    const cur = omrQueue.current === r.id;
    const total = j.pages.length;
    const done = j.pages.filter((x) => x !== null).length + j.failed.length;
    const row = document.createElement('div');
    row.className = `job ${j.state}${cur ? ' current' : ''}`;
    row.innerHTML = `<div class="job-head"><b>${esc(r.title)}</b><span>${esc(jobLabel(j))}</span></div>
      <div class="job-bar"><i style="transform:scaleX(${total ? done / total : 0})"></i></div>
      <div class="job-detail">${esc(cur ? omrQueue.detail : j.state === 'error' || j.waiting ? j.message || '' : j.mode === 'fast' ? '速さ優先' : '精度優先')}</div>
      <div class="job-actions">${j.state === 'error' || (j.waiting && !cur) ? `<button class="retry">${icon('repeat')}<span>${j.waiting ? '今すぐ再開' : 'もう一度'}</span></button>` : ''}<button class="cancel">${icon('x')}<span>取り消す</span></button></div>`;
    row.querySelector<HTMLButtonElement>('.cancel')!.onclick = async () => {
      if (!confirm(`「${r.title}」の読み取りを取り消しますか？（読み取った分も消えます）`)) return;
      await omrQueue.cancel(r.id);
      void renderLibrary();
    };
    const retry = row.querySelector<HTMLButtonElement>('.retry');
    if (retry) retry.onclick = () => void omrQueue.resume(true);
    list.appendChild(row);
  }
  // 読み取り中は画面を暗くしない
  if (omrQueue.busy) void requestWakeLock();
  if (!$('#library').hidden) void renderLibrary();
}

function openJobs() {
  closePops();
  $('#jobs-pop').hidden = false;
  void renderJobs();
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
    case 'export-one':
      await exportForTransfer(false);
      break;
    case 'export-all':
      await exportForTransfer(true);
      break;
    case 'import':
      $<HTMLInputElement>('#import-input').click();
      break;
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
    case 'edit':
      toggleEdit(!editing);
      break;
    case 'settings':
      openSettings();
      break;
    case 'install':
      openInstall();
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
  $<HTMLInputElement>('#set-wakelock').checked = settings.wakeLock;
  $<HTMLSelectElement>('#set-omr-mode').value = settings.omrMode;
  $<HTMLInputElement>('#set-follow').checked = settings.follow;
  $('#set-omr-result').textContent = '';
  const dlg = $<HTMLDialogElement>('#dlg-settings');
  dlg.showModal();
  dlg.onclose = () => {
    setOmrUrl($<HTMLInputElement>('#set-omr-url').value);
    settings.samples = $<HTMLInputElement>('#set-samples').checked;
    settings.multirest = $<HTMLInputElement>('#set-multirest').checked;
    settings.wakeLock = $<HTMLInputElement>('#set-wakelock').checked;
    settings.omrMode = $<HTMLSelectElement>('#set-omr-mode').value as Settings['omrMode'];
    settings.follow = $<HTMLInputElement>('#set-follow').checked;
    saveSettings();
    if (settings.wakeLock) void requestWakeLock();
    else releaseWakeLock();
    player.useSamples = settings.samples;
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
    const fs = Array.from((e.target as HTMLInputElement).files || []);
    (e.target as HTMLInputElement).value = '';
    await openFiles(fs);
  };
  $<HTMLInputElement>('#import-input').onchange = async (e) => {
    const fs = Array.from((e.target as HTMLInputElement).files || []);
    (e.target as HTMLInputElement).value = '';
    if (fs.length) await importTransfer(fs);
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
  setupSeekBar();
  $('#btn-stop').onclick = () => {
    player.stop();
    updatePlayButton();
    view.clearHighlight();
    showSeek(player.position);
  };
  $('#btn-rewind').onclick = () => {
    player.seek(player.loop.a ?? 0);
    lastCursorMs = -1e9;
    updateCursor();
    view.goToPage(1);
  };
  // テンポ・メトロノーム
  $('#btn-tempo').onclick = (e) => {
    e.stopPropagation();
    toggleSheet('sheet-tempo');
  };
  for (const b of $$('[data-bpm]')) {
    // 長押しで連続して変える
    let rep: number | undefined;
    const step = () => setBpm(currentBpm() + parseInt(b.dataset.bpm!, 10));
    b.addEventListener('pointerdown', () => {
      step();
      rep = window.setTimeout(function again() {
        step();
        rep = window.setTimeout(again, 90);
      }, 450);
    });
    const end = () => window.clearTimeout(rep);
    b.addEventListener('pointerup', end);
    b.addEventListener('pointerleave', end);
    b.addEventListener('pointercancel', end);
  }
  $<HTMLInputElement>('#bpm-slider').oninput = (e) => setBpm(parseInt((e.target as HTMLInputElement).value, 10));
  for (const b of $$('[data-pct]')) b.addEventListener('click', () => setTempoFactor(parseInt(b.dataset.pct!, 10) / 100));
  $('#btn-tap').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    tapTempo();
  });
  $('#btn-tempo-reset').onclick = () => setTempoFactor(1);
  $<HTMLInputElement>('#met-on').checked = settings.metronome;
  $<HTMLInputElement>('#met-countin').checked = settings.countIn;
  $<HTMLInputElement>('#met-accent').checked = settings.accent;
  $<HTMLInputElement>('#met-flash').checked = settings.beatFlash;
  $<HTMLInputElement>('#met-volume').value = String(settings.metVolume);
  $<HTMLSelectElement>('#met-beats').value = String(settings.clickBeats);
  $<HTMLInputElement>('#met-on').onchange = (e) => setMetronome((e.target as HTMLInputElement).checked);
  $<HTMLInputElement>('#set-expressive').checked = settings.expressive;
  $<HTMLInputElement>('#set-expressive').onchange = (e) => {
    settings.expressive = (e.target as HTMLInputElement).checked;
    saveSettings();
    midiDirty = true;
    if (player.playing) preparePlayback();
  };
  $<HTMLInputElement>('#met-countin').onchange = (e) => {
    settings.countIn = (e.target as HTMLInputElement).checked;
    saveSettings();
  };
  $<HTMLInputElement>('#met-accent').onchange = (e) => {
    settings.accent = player.accent = (e.target as HTMLInputElement).checked;
    saveSettings();
  };
  $<HTMLInputElement>('#met-flash').onchange = (e) => {
    settings.beatFlash = (e.target as HTMLInputElement).checked;
    saveSettings();
  };
  $<HTMLInputElement>('#met-volume').oninput = (e) => {
    settings.metVolume = player.metronomeVolume = parseFloat((e.target as HTMLInputElement).value);
    saveSettings();
  };
  $<HTMLSelectElement>('#met-beats').onchange = (e) => {
    settings.clickBeats = parseInt((e.target as HTMLSelectElement).value, 10);
    saveSettings();
    if (player.clickOnly) player.setClickOnly(currentBpm(), beatsAtCursor());
  };
  $('#btn-click-only').onclick = () => void toggleClickOnly();
  updateTempoLabel();
  updateMetronomeButtons();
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
  // メトロノームボタン：再生中・楽譜があるときは「再生に合わせて鳴らす」の切り替え、
  // 楽譜がないときはメトロノームだけ鳴らす
  $('#btn-metronome').onclick = () => {
    if (player.clickOnly) return void toggleClickOnly(false);
    if (!rec) return void toggleClickOnly(true);
    setMetronome(!player.metronome);
    status(player.metronome ? 'メトロノーム：オン（再生に合わせて鳴ります）' : 'メトロノーム：オフ');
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
  // 表示シート
  $('#btn-view').onclick = (e) => {
    e.stopPropagation();
    toggleSheet('sheet-view');
  };
  $('#zoom-in2').onclick = () => zoomBy(5);
  $('#zoom-out2').onclick = () => zoomBy(-5);
  $('#btn-zoom-in').onclick = () => zoomBy(5);
  $('#btn-zoom-out').onclick = () => zoomBy(-5);
  $<HTMLSelectElement>('#set-names').value = settings.noteNames;
  $<HTMLSelectElement>('#set-names').onchange = (e) => {
    settings.noteNames = (e.target as HTMLSelectElement).value as NameStyle;
    // ドイツ音名・日本音名は実音で使うことが多い
    if (settings.noteNames === 'german' || settings.noteNames === 'iroha') settings.noteNamesConcert = true;
    saveSettings();
    syncViewSheet();
    refresh(true);
  };
  for (const b of $$('#seg-names-pitch [data-np]')) b.addEventListener('click', () => {
    settings.noteNamesConcert = b.dataset.np === 'concert';
    if (settings.noteNames === 'off') {
      settings.noteNames = 'doremi';
      $<HTMLSelectElement>('#set-names').value = 'doremi';
    }
    saveSettings();
    syncViewSheet();
    refresh(true);
  });
  $<HTMLSelectElement>('#set-respell').value = settings.respell;
  $<HTMLSelectElement>('#set-respell').onchange = (e) => {
    settings.respell = (e.target as HTMLSelectElement).value as RespellMode;
    saveSettings();
    refresh(true);
    if (settings.respell !== 'off') status('♯・♭ を読みやすい音名で表示しています（保存データは元のまま）');
  };
  $<HTMLInputElement>('#set-keyhint').onchange = (e) => {
    settings.keyHint = (e.target as HTMLInputElement).checked;
    saveSettings();
    refresh(true);
  };
  $<HTMLInputElement>('#set-mnum2').onchange = (e) => {
    settings.mnum = view.opts.mnum = (e.target as HTMLInputElement).checked;
    saveSettings();
    refresh(true);
  };
  $<HTMLInputElement>('#set-keybadge').checked = settings.keyBadge;
  $<HTMLInputElement>('#set-keybadge').onchange = (e) => {
    settings.keyBadge = (e.target as HTMLInputElement).checked;
    saveSettings();
    keyChipMi = -2;
    lastCursorMs = -1e9;
    updateKeyChip();
    updateCursor();
    if (keyChipMi < 0) keyChipFromPage();
  };
  $('#key-chip').onclick = () => {
    const pop = $('#key-pop');
    pop.hidden = !pop.hidden;
    if (!pop.hidden) renderKeyPop();
  };
  $<HTMLInputElement>('#set-harmony').onchange = (e) => {
    settings.harmony = (e.target as HTMLInputElement).checked;
    saveSettings();
    syncViewSheet();
    if (settings.harmony) status('音符をタップすると、調と和音（純正律の補正）を表示します');
    else closeHarmony();
  };
  $('#btn-harmony').onclick = () => {
    if (!$('#harmony-card').hidden) return closeHarmony();
    showHarmony(Math.max(0, player.position * 1000), true);
  };
  $('#h-close').onclick = () => closeHarmony();
  for (const b of $$('#seg-theme [data-theme]')) b.addEventListener('click', () => {
    settings.theme = b.dataset.theme as Settings['theme'];
    document.documentElement.dataset.theme = settings.theme;
    saveSettings();
    syncViewSheet();
  });
  $('#btn-focus').onclick = () => setFocus(true);
  $('#btn-focus2').onclick = () => setFocus(true);
  $('#focus-exit').onclick = () => setFocus(false);
  $('#focus-play').onclick = () => void togglePlay();
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && document.body.classList.contains('focus')) setFocus(false);
  });
  for (const b of $$('[data-close-sheet]')) b.addEventListener('click', () => closeSheets());
  document.addEventListener('pointerdown', (e) => {
    const t = e.target as HTMLElement;
    if (!t.closest('.sheet, #btn-tempo, #btn-view')) closeSheets();
  });
  syncViewSheet();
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
    if (b.dataset.tab === 'edit') toggleEdit(true);
    else if (editing) toggleEdit(false);
  });
  // 読み取りチェック
  $('#btn-check').onclick = () => {
    if (!$('#panel').hidden && !$('#tab-check').hidden) {
      $('#panel').hidden = true;
      setTimeout(() => view.relayout(), 0);
      return;
    }
    if (editing) toggleEdit(false);
    showTab('check');
    setTimeout(() => view.relayout(), 0);
  };
  $('#check-next').onclick = () => gotoIssue(1);
  $('#check-prev').onclick = () => gotoIssue(-1);
  $('#check-autofix').onclick = () => {
    if (!fullDoc) return;
    pushUndo();
    const fixed = autoFix(fullDoc);
    if (rec) rec.review = { ...rec.review, fixed: [...(rec.review?.fixed || []), ...fixed] };
    afterDocChange();
    status(fixed.length ? `${fixed.length}か所を直しました` : '自動で直せる所はありませんでした');
  };
  $<HTMLInputElement>('#check-minor').checked = settings.checkMinor;
  $<HTMLInputElement>('#check-minor').onchange = (e) => {
    settings.checkMinor = (e.target as HTMLInputElement).checked;
    saveSettings();
    updateChecks();
  };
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
    onScoreTap(e.clientX, e.clientY, noteEl);
  });
  $('#turn-next').onclick = () => turnPage(1);
  $('#turn-prev').onclick = () => turnPage(-1);
  $('#pn-next').onclick = () => turnPage(1);
  $('#pn-prev').onclick = () => turnPage(-1);
  $('#page-indicator').onclick = () => openJump();
  $('#pn-thumbs').onclick = () => setThumbs(!settings.thumbs);
  $('#pn-thumbs').classList.toggle('active', settings.thumbs);
  $('#mp-play').onclick = () => {
    $('#measure-pop').hidden = true;
    if (popMeasure) seekMs(popMeasure.start);
    if (!player.playing) void togglePlay();
  };
  $('#mp-a').onclick = () => setLoopFromPop('a');
  $('#mp-b').onclick = () => setLoopFromPop('b');
  $('#mp-loop-off').onclick = () => {
    player.loop = {};
    updateLoopButtons();
    $('#measure-pop').hidden = true;
    status('反復を解除しました');
  };
  $('#mp-close').onclick = () => ($('#measure-pop').hidden = true);
  $('#btn-jobs').onclick = () => ($('#jobs-pop').hidden ? openJobs() : ($('#jobs-pop').hidden = true));
  $('#jobs-close').onclick = () => ($('#jobs-pop').hidden = true);
  $('#jobs-add').onclick = () => $<HTMLInputElement>('#omr-input').click();
  $('#mp-mark').onclick = () => {
    $('#measure-pop').hidden = true;
    const n = popMeasure?.label.replace('小節', '');
    if (n) addSavePoint(n);
  };
  $('#mp-jump').onclick = () => {
    const n = popMeasure?.label.replace('小節', '') || '';
    $('#measure-pop').hidden = true;
    if ($('#jump-pop').hidden) openJump();
    $<HTMLInputElement>('#jj-from').value = n;
    const to = $<HTMLInputElement>('#jj-to');
    to.value = '';
    to.focus();
    $('#jp-jump-form').scrollIntoView({ block: 'nearest' });
    status(`${n}小節の後で、どの小節へ跳ぶか入れてください`);
  };
  $('#jp-save-here').onclick = () => {
    const n = measureNumAt(player.position * 1000);
    if (n) addSavePoint(n);
  };
  $('#jp-jump-form').onsubmit = (e) => {
    e.preventDefault();
    if (addJump($<HTMLInputElement>('#jj-from').value, $<HTMLInputElement>('#jj-to').value)) {
      $<HTMLInputElement>('#jj-from').value = '';
      $<HTMLInputElement>('#jj-to').value = '';
      (document.activeElement as HTMLElement | null)?.blur();
    }
  };
  const tapBtn = $('#btn-tapplay');
  const syncTap = () => {
    tapBtn.classList.toggle('active', settings.tapPlay);
    tapBtn.setAttribute('aria-pressed', String(settings.tapPlay));
  };
  syncTap();
  tapBtn.onclick = () => {
    settings.tapPlay = !settings.tapPlay;
    saveSettings();
    syncTap();
    status(settings.tapPlay ? 'タップで自動演奏：オン（楽譜をタップした小節からすぐ再生します）' : 'タップで自動演奏：オフ（タップで小節のメニューを出します）');
  };
  $('#jp-close').onclick = () => ($('#jump-pop').hidden = true);
  const jpPage = $<HTMLInputElement>('#jp-page');
  jpPage.oninput = () => ($('#jp-page-label').textContent = `${jpPage.value} / ${view.pageCount} ページ`);
  jpPage.onchange = () => {
    view.goToPage(parseInt(jpPage.value, 10));
    updatePageIndicator();
    keyChipFromPage();
  };
  $('#jp-first').onclick = () => {
    view.goToPage(1);
    jpPage.value = '1';
    jpPage.dispatchEvent(new Event("input"));
    updatePageIndicator();
  };
  $('#jp-last').onclick = () => {
    view.goToPage(view.pageCount);
    jpPage.value = String(view.pageCount);
    jpPage.dispatchEvent(new Event("input"));
    updatePageIndicator();
  };
  $('#jp-form').onsubmit = (e) => {
    e.preventDefault();
    const v = $<HTMLInputElement>('#jp-measure').value.trim();
    if (!v) return;
    if (goToMeasure(v)) {
      $('#jump-pop').hidden = true;
      $<HTMLInputElement>('#jp-measure').blur();
    } else status(`${v}小節が見つかりません`, { error: true });
  };
  score.addEventListener('scroll', () => {
    updatePageIndicator();
    // 再生位置に合わせた自動スクロールでは閉じない
    if (Date.now() - popOpenedAt > 700) $('#measure-pop').hidden = true;
  }, { passive: true });

  // スワイプでページめくり
  let sx = 0;
  let sy = 0;
  let swiped = false;
  const markSwiped = () => {
    swiped = true;
    setTimeout(() => (swiped = false), 80);
  };
  const isSwipe = (dx: number, dy: number) => settings.mode === 'page' && !editing && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5;
  score.addEventListener('pointerdown', (e) => {
    sx = e.clientX;
    sy = e.clientY;
    swiped = false;
  });
  score.addEventListener('pointerup', (e) => {
    if (pinching || Date.now() - pinchEnded < 300) return markSwiped();
    // マウスのドラッグ（タッチは下の touchend で判定：ブラウザのスクロールに取られないように）
    if (e.pointerType !== 'mouse') return;
    const dx = e.clientX - sx;
    if (isSwipe(dx, e.clientY - sy)) {
      markSwiped();
      turnPage(dx < 0 ? 1 : -1);
    }
  });
  let tx = 0;
  let ty = 0;
  let tt = 0;
  let tScroll = 0;
  let tMulti = false;
  score.addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) {
      tMulti = true;
      return;
    }
    tMulti = false;
    tx = e.touches[0].clientX;
    ty = e.touches[0].clientY;
    tt = Date.now();
    tScroll = score.scrollLeft;
  }, { passive: true });
  score.addEventListener('touchend', (e) => {
    if (tMulti || e.touches.length || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - tx;
    const dy = e.changedTouches[0].clientY - ty;
    // 拡大して横にスクロールしたときはページをめくらない
    if (Math.abs(score.scrollLeft - tScroll) > 2) return;
    if (Date.now() - tt < 800 && isSwipe(dx, dy)) {
      markSwiped();
      turnPage(dx < 0 ? 1 : -1);
    }
  }, { passive: true });

  // 2本指で拡大・縮小
  let pinching = false;
  let pinchEnded = 0;
  let d0 = 0;
  let z0 = 0;
  let scaleNow = 1;
  const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  score.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      pinching = true;
      d0 = dist(e.touches);
      z0 = settings.zoom;
      scaleNow = 1;
      const r = score.getBoundingClientRect();
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left + score.scrollLeft;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top + score.scrollTop;
      score.style.transformOrigin = `${cx}px ${cy}px`;
    }
  }, { passive: true });
  score.addEventListener('touchmove', (e) => {
    if (!pinching || e.touches.length !== 2) return;
    e.preventDefault();
    const target = Math.max(15, Math.min(120, z0 * (dist(e.touches) / d0)));
    scaleNow = target / z0;
    score.style.transform = `scale(${scaleNow})`;
  }, { passive: false });
  const pinchEnd = () => {
    if (!pinching) return;
    pinching = false;
    pinchEnded = Date.now();
    score.style.transform = '';
    const z = Math.round(z0 * scaleNow);
    if (Math.abs(z - settings.zoom) >= 2) zoomBy(z - settings.zoom);
  };
  score.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) pinchEnd();
  });
  score.addEventListener('touchcancel', pinchEnd);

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
    await openFiles(files);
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
    player.onVisibility();
    if (document.visibilityState === 'hidden') void saveNow();
    else void requestWakeLock();
  });
  // 最初のタッチで画面を暗くしない設定を有効にする（ブラウザはユーザー操作が必要）
  document.addEventListener('pointerdown', () => void requestWakeLock(), { once: false, passive: true });
}

// ---------- 調と和音の分析 ----------

function closeHarmony() {
  $('#harmony-card').hidden = true;
  setHarmHighlight([]);
  harmKey = '';
}

function setHarmHighlight(ids: string[]) {
  for (const id of harmIds) document.getElementById(id)?.classList.remove('harm');
  harmIds = ids;
  for (const id of ids) document.getElementById(id)?.classList.add('harm');
}

const fmtCents = (c: number) => {
  const r = Math.round(c);
  if (r === 0) return '<span class="c0">±0¢ そのまま</span>';
  if (Math.abs(r) <= 3) return `<span class="c0">${r < 0 ? '−' + -r : '+' + r}¢ ほぼそのまま</span>`;
  return r < 0 ? `<span class="cdown">${r.toString().replace('-', '−')}¢ 低く ↓</span>` : `<span class="cup">+${r}¢ 高く ↑</span>`;
};

const writtenLabel = (n: ChordNote) => `${doremiName(n.written)}<small>${n.written.octave}</small>`;

/** ms の位置で鳴っている音から、調と和音・純正律の補正を表示 */
// ---------- 今の調（合奏の調）の表示 ----------

let keyChipMi = -2;

/** 止まっているときは、表示しているページの最初の小節の調 */
function keyChipFromPage() {
  if (!settings.keyBadge || player.playing) return;
  const p = view.currentPage();
  const first = document.querySelector(`#score .page[data-page="${p}"] g.measure`) || document.querySelector('#score g.measure');
  if (first) updateKeyChip(viewMeasureIndex(first.id));
}

function viewMeasureIndex(measureId: string): number {
  if (!fullDoc) return -1;
  harmData ??= prepareScore(fullDoc);
  try {
    const n = (view.tk.getElementAttr(measureId) as { n?: string }).n;
    return n !== undefined ? harmData.numbers.indexOf(n) : -1;
  } catch {
    return -1;
  }
}

function keyNames(k: ReturnType<typeof keyFromFifths>): string {
  return `<b>${esc(germanKeyName(k))}</b><span>${esc(englishKeyName(k))}</span><span class="ja">${esc(japaneseKeyName(k))}</span>`;
}

function updateKeyChip(mi?: number) {
  const chip = $('#key-chip');
  if (!settings.keyBadge || !fullDoc || !rec) {
    chip.hidden = true;
    $('#key-pop').hidden = true;
    return;
  }
  if (mi === undefined || mi < 0 || mi === keyChipMi) return;
  keyChipMi = mi;
  harmData ??= prepareScore(fullDoc);
  const { key, local } = keyAt(harmData, mi);
  chip.innerHTML = `<small>合奏の調（実音）</small>${keyNames(key)}${local ? `<em>この辺りは ${esc(germanKeyName(local))} 寄り</em>` : ''}`;
  chip.hidden = false;
  if (!$('#key-pop').hidden) renderKeyPop();
}

/** 各楽器の楽譜ではどの調で書かれているか */
function renderKeyPop() {
  if (!fullDoc || keyChipMi < 0) return;
  harmData ??= prepareScore(fullDoc);
  const data = harmData;
  const { key, local } = keyAt(data, keyChipMi);
  let html = `<div class="sheet-head"><strong>${esc(data.numbers[keyChipMi] ?? '')}小節目の調</strong><button id="kp-close" aria-label="閉じる">${icon('x')}</button></div>
    <div class="kp-main"><small>合奏全体（すべての楽器を合わせた実際の響き）</small><div>${keyNames(key)}</div>
    ${local ? `<p class="h-mod">この辺りは <b>${esc(germanKeyName(local))}</b>（${esc(englishKeyName(local))}・${esc(japaneseKeyName(local))}）に聞こえます</p>` : ''}</div>
    <table class="h-table kp-table"><thead><tr><th>楽器</th><th>楽譜に書かれた調（記譜）</th><th></th></tr></thead><tbody>`;
  const seen = new Set<string>();
  for (const p of data.parts) {
    if (p.percussion) continue;
    const wk = writtenKey(key, p);
    const label = `${p.name}`;
    if (seen.has(label + germanKeyName(wk))) continue;
    seen.add(label + germanKeyName(wk));
    const same = germanKeyName(wk) === germanKeyName(key);
    html += `<tr><td>${esc(label)}</td><td><b>${esc(germanKeyName(wk))}</b> <small>${esc(englishKeyName(wk))}</small></td><td class="note">${same ? '実音と同じ' : `→ 実音 ${esc(germanKeyName(key))}`}</td></tr>`;
  }
  html += `</tbody></table><p class="note">移調楽器（B♭・E♭・F 管など）は、楽譜に書かれた調と実際に鳴る調が違います。上の表で、みんなの楽譜の調が合奏ではどの調になるかがわかります。</p>`;
  const pop = $('#key-pop');
  pop.innerHTML = html;
  pop.querySelector('#kp-close')!.addEventListener('click', () => (pop.hidden = true));
}

/** 鍵盤の図（実音の midi を色付け） */
function pianoSvg(midis: number[], rootPc: number): string {
  if (!midis.length) return '';
  const lo = Math.min(...midis) - (Math.min(...midis) % 12);
  let hi = Math.max(...midis) + (11 - (Math.max(...midis) % 12));
  if (hi - lo < 23) hi = lo + 23;
  const isBlack = (m: number) => [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
  const W = 16;
  const whites: number[] = [];
  for (let m = lo; m <= hi; m++) if (!isBlack(m)) whites.push(m);
  const xOf = new Map<number, number>();
  whites.forEach((m, i) => xOf.set(m, i * W));
  const on = new Set(midis);
  const fill = (m: number, base: string) => (on.has(m) ? (((m % 12) + 12) % 12 === rootPc ? 'var(--k-root)' : 'var(--k-on)') : base);
  let svg = `<svg class="piano" viewBox="0 0 ${whites.length * W} 64" preserveAspectRatio="xMidYMid meet">`;
  for (const m of whites) {
    svg += `<rect x="${xOf.get(m)! + 0.5}" y="0.5" width="${W - 1}" height="63" rx="3" fill="${fill(m, '#fff')}" stroke="#9aa0ad" stroke-width="1"/>`;
    if (m === 60) svg += `<circle cx="${xOf.get(m)! + W / 2}" cy="56" r="2.4" fill="#9aa0ad"/>`;
    if (m % 12 === 0) svg += `<text x="${xOf.get(m)! + W / 2}" y="49" font-size="7" text-anchor="middle" fill="#6b7280">C${m / 12 - 1}</text>`;
  }
  for (let m = lo; m <= hi; m++) {
    if (!isBlack(m)) continue;
    const x = (xOf.get(m - 1) ?? 0) + W - 5;
    svg += `<rect x="${x}" y="0" width="10" height="38" rx="2" fill="${fill(m, '#1f2330')}"/>`;
  }
  return svg + '</svg>';
}

const octName = (p: { step: number; alter: number; octave: number }) => `${englishName(p)}${p.octave}`;

function showHarmony(ms: number, force: boolean) {
  const card = $('#harmony-card');
  const body = $('#h-body');
  if (!fullDoc || !rec) {
    card.hidden = false;
    body.innerHTML = '<p class="note">調と和音の分析は MusicXML の楽譜で使えます。</p>';
    return;
  }
  preparePlayback();
  harmData ??= prepareScore(fullDoc);
  const data = harmData;
  let ids: string[] = [];
  let measureId: string | undefined;
  try {
    const els = elementsAt<{ notes?: string[]; measure?: string }>(midiTk, ms + 1);
    ids = els.notes || [];
    measureId = els.measure;
  } catch {
    /* noop */
  }
  const key = ids.join(',');
  if (!force && key === harmKey) return;
  harmKey = key;
  const notes: ChordNote[] = [];
  let mi = -1;
  for (const id of ids) {
    const ref = ed.findNote(fullDoc, id);
    if (!ref) continue;
    if (mi < 0) mi = ref.measureIndex;
    const cn = chordNoteFromElement(ref.note, ref.partIndex, data.parts[ref.partIndex]);
    if (cn) notes.push(cn);
  }
  if (mi < 0 && measureId) {
    const n = (midiTk.getElementAttr(measureId) as { n?: string }).n;
    mi = n !== undefined ? data.numbers.indexOf(n) : -1;
  }
  if (mi < 0) mi = 0;
  const sections = keySections(data);
  const sec = sections.find((s) => mi >= s.start && mi <= s.end) || sections[0];
  const secKey = sec?.key || keyFromFifths(data.sig[mi] ?? 0, false);
  const loc = localKey(data, mi);
  const chord = analyzeChord(notes, loc && germanKeyName(loc) !== germanKeyName(secKey) ? loc : secKey);

  $('#h-title').textContent = `${data.numbers[mi] ?? mi + 1}小節目の調と和音`;
  let html = `<div class="h-key"><div><small>この部分の調（実音）</small><b>${germanKeyName(secKey)}</b><span>${japaneseKeyName(secKey)}</span></div>
    <small class="note">調号 ${keySigLabel(data.sig[mi] ?? 0)}${sec?.fromScore ? '' : '・長調か短調かは音の使われ方から判定'}</small>`;
  if (loc && germanKeyName(loc) !== germanKeyName(secKey)) {
    html += `<div class="h-mod">この辺りは <b>${germanKeyName(loc)}</b>（${japaneseKeyName(loc)}）に聞こえます（一時的な転調の可能性）</div>`;
  }
  html += '</div>';
  if (!notes.length) {
    html += '<p class="note">この位置で鳴っている音はありません（休符）。音符をタップしてください。</p>';
  } else if (chord) {
    html += `<div class="h-chord"><b>${esc(chord.symbol)}</b><span>${esc(chord.label)}</span>${chord.roman ? `<span class="roman">${esc(chord.roman)}</span>` : ''}
      <small>根音 ${esc(chord.rootName)}（実音）</small></div>`;
    // 鳴っている音（実音）と、合わさった響き
    const byMidi = new Map<number, ChordNote>();
    for (const n of notes) if (!byMidi.has(n.midi)) byMidi.set(n.midi, n);
    const asc = [...byMidi.values()].sort((a, b) => a.midi - b.midi);
    const pcSeen = new Set<number>();
    const pcs = asc.filter((n) => {
      const pc = ((n.midi % 12) + 12) % 12;
      if (pcSeen.has(pc)) return false;
      pcSeen.add(pc);
      return true;
    });
    const rootPc = ((chord.root.step === undefined ? 0 : [0, 2, 4, 5, 7, 9, 11][chord.root.step] + chord.root.alter) % 12 + 12) % 12;
    html += `<div class="h-notes"><small>鳴っている音（実音・低い順）</small><div class="h-chips">${pcs
      .map((n) => `<span class="${((n.midi % 12) + 12) % 12 === rootPc ? 'root' : ''}"><b>${esc(germanName(n.concert))}</b><small>${esc(doremiName(n.concert))}</small></span>`)
      .join('<i>＋</i>')}</div>
      <p>${chord.unison ? 'みんな同じ音（ユニゾン・オクターブ）です。' : `これらが合わさって <b>${esc(chord.symbol)}</b>（${esc(chord.label)}）の響きになります。根音は <b>${esc(chord.rootName)}</b>（${esc(doremiName(chord.root))}）。`}</p></div>`;
    html += `<div class="h-piano"><div class="h-sub">ピアノで合わせるなら（実音）</div>${pianoSvg(asc.map((n) => n.midi), rootPc)}
      <p class="h-keys">${asc.map((n) => `${esc(octName(n.concert))}<small>${esc(doremiName(n.concert))}</small>`).join('・')}</p>
      <div class="row"><button class="primary" data-midis="${asc.map((n) => n.midi).join(',')}" data-icon="play"><span>この和音を鳴らす</span></button>
      <button data-midis="${asc.filter((n) => ((n.midi % 12) + 12) % 12 === rootPc).slice(0, 1).map((n) => n.midi).join(',') || asc[0].midi}"><span>根音だけ</span></button></div>
      <p class="note">鍵盤の色：<span class="kdot on"></span>鳴っている音 <span class="kdot root"></span>根音（•は真ん中のド）。ピアノで根音を鳴らしながら、表の「純正律」の分だけ上げ下げして合わせます。</p></div>`;
    const sorted = [...notes].sort((a, b) => b.midi - a.midi);
    html += `<table class="h-table"><thead><tr><th>パート</th><th>吹く音</th><th>実音</th><th>和音の中で</th><th>純正律</th><th></th></tr></thead><tbody>`;
    for (const n of sorted) {
      const r = chord.roles.get(n.id);
      html += `<tr><td>${esc(n.partName)}</td><td>${writtenLabel(n)}</td><td>${esc(germanName(n.concert))}<small>${n.concert.octave}</small></td>
        <td>${esc(chord.unison ? '同じ音' : r?.role || '')}</td><td>${chord.unison ? fmtCents(0) : fmtCents(r?.cents ?? 0)}</td>
        <td><button class="hplay" data-midis="${n.midi}" aria-label="この音を鳴らす" title="ピアノでこの音（実音）を鳴らす">${icon('play')}</button></td></tr>`;
    }
    html += '</tbody></table>';
    html += `<p class="note">純正律の補正は、和音の根音を基準にして、平均律（チューナーの目盛り）から何セント上げ下げするとよく響くかの目安です。
      目安：長3度 −14、短3度 +16、5度 +2、属七の7度 −31。全員が根音に合わせて耳で調整するのが基本です。</p>`;
  }
  if (sections.length) {
    html += `<details class="h-flow" ${sections.length > 1 ? 'open' : ''}><summary>曲の調の流れ</summary><ul>${sections
      .map(
        (s) =>
          `<li class="${s === sec ? 'cur' : ''}"><span>${esc(data.numbers[s.start] ?? String(s.start + 1))}〜${esc(data.numbers[s.end] ?? String(s.end + 1))}小節</span><b>${germanKeyName(s.key)}</b><small>${japaneseKeyName(s.key)}</small></li>`,
      )
      .join('')}</ul></details>`;
  }
  body.innerHTML = html;
  hydrateIcons(body);
  for (const b of Array.from(body.querySelectorAll<HTMLElement>('[data-midis]'))) {
    b.onclick = () => {
      const ms = b.dataset.midis!.split(',').map(Number).filter((x) => !isNaN(x));
      void player.preview(ms, 0, ms.length > 1 ? 2.5 : 1.8);
    };
  }
  card.hidden = false;
  setHarmHighlight(notes.map((n) => n.id));
}

// ---------- 表示シート・全画面 ----------

function toggleSheet(id: string) {
  const el = $('#' + id);
  const open = el.hidden;
  closeSheets();
  el.hidden = !open;
  $('#menu').hidden = true;
  if (open && id === 'sheet-view') syncViewSheet();
  if (open && id === 'sheet-tempo') {
    updateTempoLabel();
    updateMetronomeButtons();
  }
}

function closeSheets() {
  for (const s of $$('.sheet')) s.hidden = true;
}

function syncViewSheet() {
  for (const b of $$('#seg-theme [data-theme]')) b.classList.toggle('active', b.dataset.theme === settings.theme);
  for (const b of $$('#seg-names-pitch [data-np]'))
    b.classList.toggle('active', settings.noteNames !== 'off' && (b.dataset.np === 'concert') === settings.noteNamesConcert);
  $<HTMLSelectElement>('#set-names').value = settings.noteNames;
  $<HTMLInputElement>('#set-keyhint').checked = settings.keyHint;
  $<HTMLInputElement>('#set-mnum2').checked = settings.mnum;
  $<HTMLInputElement>('#set-harmony').checked = settings.harmony;
  $('#btn-harmony').hidden = !settings.harmony;
  $('#zoom-value').textContent = `${settings.zoom}%`;
}

function zoomBy(d: number) {
  settings.zoom = Math.max(15, Math.min(120, settings.zoom + d));
  view.opts.zoom = settings.zoom;
  saveSettings();
  syncViewSheet();
  view.relayout();
  status(`大きさ ${settings.zoom}%`);
}

function setMetronome(on: boolean) {
  settings.metronome = player.metronome = on;
  saveSettings();
  updateMetronomeButtons();
}

function setFocus(on: boolean) {
  document.body.classList.toggle('focus', on);
  $('#focus-bar').hidden = !on;
  closeSheets();
  try {
    if (on && !document.fullscreenElement) void document.documentElement.requestFullscreen?.().catch(() => {});
    if (!on && document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
  } catch {
    /* iPhone の Safari などは全画面 API がない（ツールバーを隠すだけ） */
  }
  setTimeout(() => view.relayout(), 50);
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
  $('#tab-check').hidden = name !== 'check';
  if (name === 'check') renderChecks();
}

// ---------- 読み取りチェック ----------

function visibleIssues(): Issue[] {
  return issues.filter((i) => settings.checkMinor || i.severity >= 2);
}

function updateChecks() {
  if (!fullDoc || !rec) {
    issues = [];
  } else {
    try {
      issues = checkScore(fullDoc, {
        omrMeasures: new Set(rec.review?.omr || []),
        fixed: rec.review?.fixed,
        done: new Set(rec.review?.done || []),
      });
    } catch (e) {
      console.warn(e);
      issues = [];
    }
  }
  const n = visibleIssues().length;
  $('#btn-check').hidden = n === 0;
  $('#btn-check-count').textContent = n > 99 ? '99+' : String(n);
  $('#check-count').textContent = n ? String(n) : '';
  if (!$('#tab-check').hidden) renderChecks();
}

const KIND_ICON: Record<string, string> = { short: '⏱', long: '⏱', empty: '∅', key: '♯♭', time: '𝄴', range: '↕', leap: '↕', clef: '𝄞', omr: '👁', fixed: '✔' };

function renderChecks() {
  const list = $('#check-list');
  const vis = visibleIssues();
  const all = issues.length;
  const fixedN = issues.filter((i) => i.kind === 'fixed').length;
  $('#check-summary').textContent = !rec
    ? ''
    : vis.length
      ? `確認が必要な所：${vis.length}${all > vis.length ? `（細かい指摘をあと ${all - vis.length}）` : ''}${fixedN && !settings.checkMinor ? `・自動で直した所 ${fixedN}` : ''}`
      : '問題は見つかりませんでした 🎉（拍の数・調号・拍子・音域をチェック済み）';
  list.innerHTML = '';
  vis.slice(0, 400).forEach((iss, idx) => {
    const li = document.createElement('li');
    li.className = `sev${iss.severity}${idx === issueCursor ? ' cur' : ''}`;
    li.innerHTML = `<button class="go"><span class="ic">${KIND_ICON[iss.kind] || '!'}</span><span class="tx"><b>${esc(iss.measureNumber)}小節</b> ${esc(iss.partName)}<small>${esc(iss.message)}</small></span></button>
      <span class="acts">${iss.fix ? '<button class="fix" title="直す">直す</button>' : '<button class="ed" title="編集モードで直す">✎</button>'}<button class="ok" title="確認済みにする">OK</button></span>`;
    li.querySelector('.go')!.addEventListener('click', () => {
      issueCursor = idx;
      showIssue(iss);
      renderChecks();
    });
    li.querySelector('.fix')?.addEventListener('click', () => {
      if (!fullDoc) return;
      pushUndo();
      if (fixIssue(fullDoc, iss)) {
        afterDocChange();
        status('直しました（元に戻すは ↶）');
      } else {
        undoStack.pop();
        status('自動では直せませんでした。✎ で直してください', { error: true });
      }
    });
    li.querySelector('.ed')?.addEventListener('click', () => {
      showIssue(iss);
      toggleEdit(true);
      const target = iss.noteId || firstNoteInMeasure(iss);
      if (target) selectNote(target);
    });
    li.querySelector('.ok')!.addEventListener('click', () => {
      if (!rec) return;
      rec.review = { ...rec.review, done: [...(rec.review?.done || []), iss.key] };
      scheduleSave();
      updateChecks();
    });
    list.appendChild(li);
  });
}

function firstNoteInMeasure(iss: Issue): string | undefined {
  const m = fullDoc?.querySelector(`measure[id="${CSS.escape(iss.measureId)}"]`);
  return m?.querySelector('note[id]')?.getAttribute('id') || undefined;
}

/** 問題の場所を表示（必要ならパートの表示を切り替え、原本も並べる） */
function showIssue(iss: Issue) {
  if (!fullDoc) return;
  const part = getParts(fullDoc)[iss.partIndex];
  if (part && shownParts.length && !shownParts.includes(part.id)) {
    shownParts = [];
    refresh(true);
  }
  const m = fullDoc.querySelector(`measure[id="${CSS.escape(iss.measureId)}"]`);
  const ids = m ? Array.from(m.querySelectorAll('note[id]')).map((n) => n.getAttribute('id')!) : [];
  for (const id of issueIds) document.getElementById(id)?.classList.remove('issue-hl');
  issueIds = iss.noteId ? [iss.noteId] : ids;
  for (const id of issueIds) document.getElementById(id)?.classList.add('issue-hl');
  const target = iss.noteId || ids[0];
  if (target) {
    view.select(target);
    selectedId = target;
    if (rec?.sources?.length && $('#compare').hidden && window.innerWidth >= 700) {
      $('#compare').hidden = false;
      $('#btn-compare').classList.add('active');
      setTimeout(() => {
        view.relayout();
        syncCompareToSelection();
      }, 0);
    } else syncCompareToSelection();
  }
}

function gotoIssue(dir: number) {
  const vis = visibleIssues();
  if (!vis.length) return status('確認が必要な所はありません');
  issueCursor = (issueCursor + dir + vis.length) % vis.length;
  showIssue(vis[issueCursor]);
  renderChecks();
  $('#check-list').querySelector('li.cur')?.scrollIntoView({ block: 'nearest' });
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
  } else if (!editing && !ctrl && (e.key === 'm' || e.key === 'M')) {
    $('#btn-metronome').click();
  } else if (e.key === 'Escape' && (!$('#measure-pop').hidden || !$('#jump-pop').hidden)) {
    closePops();
  } else if (e.key === 'Escape' && document.body.classList.contains('focus')) {
    setFocus(false);
  } else if (!editing && ['ArrowRight', 'PageDown', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    turnPage(1);
  } else if (!editing && ['ArrowLeft', 'PageUp', 'ArrowUp'].includes(e.key)) {
    e.preventDefault();
    turnPage(-1);
  } else if (ctrl && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault();
    undo();
  }
}

init().catch((e) => {
  console.error(e);
  status('起動に失敗しました: ' + (e as Error).message, { error: true, sticky: true });
});
