// 楽譜データの書き出し・読み込み（別の端末へ移すため）
// 1つのファイル（.fumenlive）に、楽譜・原本の画像・表示設定・反復やジャンプの設定をまとめて入れる
import { listScores, getScore, saveScore, newScoreId, type ScoreRecord, type SourceFile } from './library';

const MAGIC = 'FumenLive';
const VERSION = 1;

interface PackedSource {
  name: string;
  type: string;
  data: string; // base64
}
type PackedRecord = Omit<ScoreRecord, 'sources'> & { sources?: PackedSource[] };

async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

function base64ToBlob(data: string, type: string): Blob {
  const bin = atob(data);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type });
}

async function pack(r: ScoreRecord): Promise<PackedRecord> {
  const { sources, ...rest } = r;
  return {
    ...rest,
    sources: sources ? await Promise.all(sources.map(async (s) => ({ name: s.name, type: s.type, data: await blobToBase64(s.blob) }))) : undefined,
  };
}

function unpack(p: PackedRecord): ScoreRecord {
  const { sources, ...rest } = p;
  return { ...rest, sources: sources?.map((s): SourceFile => ({ name: s.name, type: s.type, blob: base64ToBlob(s.data, s.type) })) };
}

const safeName = (t: string) => t.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'score';

/** 楽譜を1つのファイルにまとめる（ids を省くとライブラリ全部） */
export async function exportScores(ids?: string[]): Promise<File> {
  const recs = ids ? (await Promise.all(ids.map((id) => getScore(id)))).filter((r): r is ScoreRecord => !!r) : await listScores();
  const payload = { app: MAGIC, version: VERSION, exportedAt: Date.now(), scores: await Promise.all(recs.map(pack)) };
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const name = recs.length === 1 && ids ? `${safeName(recs[0].title)}.fumenlive` : `FumenLive-library-${stamp}-${recs.length}.fumenlive`;
  return new File([JSON.stringify(payload)], name, { type: 'application/json' });
}

export interface ImportResult {
  added: number;
  updated: number;
  skipped: number;
  ids: string[];
}

/** 書き出したファイルを読み込む。同じ曲（同じ id）は新しい方を残す */
export async function importScores(file: File): Promise<ImportResult> {
  const json = JSON.parse(await file.text());
  if (!json || json.app !== MAGIC || !Array.isArray(json.scores)) throw new Error('FumenLive で書き出したファイルではありません');
  const res: ImportResult = { added: 0, updated: 0, skipped: 0, ids: [] };
  for (const p of json.scores as PackedRecord[]) {
    if (!p || typeof p.data !== 'string' || !p.title) {
      res.skipped++;
      continue;
    }
    const rec = unpack(p);
    rec.id ||= newScoreId();
    const existing = await getScore(rec.id);
    if (existing) {
      if ((existing.updatedAt || 0) >= (rec.updatedAt || 0)) {
        res.skipped++;
        continue;
      }
      res.updated++;
    } else res.added++;
    await saveScore(rec, true);
    res.ids.push(rec.id);
  }
  return res;
}

/** ファイルを保存（スマホ・タブレットでは共有シート＝AirDrop などを使う） */
export async function deliverFile(file: File): Promise<'shared' | 'downloaded'> {
  const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
  if (matchMedia('(pointer: coarse)').matches && nav.canShare?.({ files: [file] }) && nav.share) {
    try {
      await nav.share({ files: [file], title: file.name });
      return 'shared';
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'shared';
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return 'downloaded';
}
