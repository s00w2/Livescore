// ブラウザ内（IndexedDB）に楽譜を保存するライブラリ

export interface SourceFile {
  name: string;
  type: string;
  blob: Blob;
}

export interface ScoreRecord {
  id: string;
  title: string;
  format: 'musicxml' | 'other';
  data: string;
  createdAt: number;
  updatedAt: number;
  sources?: SourceFile[]; // 元の PDF / 画像（見比べ用）
  omrPages?: number[]; // 原本の各ページが何小節目（0始まり）から始まるか
  view?: { partIds?: string[]; transpose?: string; sounding?: boolean; tempo?: number };
  /** 読み取りチェック：サーバーで結果が食い違った小節・自動で直した小節・確認済みにしたもの */
  review?: { omr?: string[]; fixed?: { id: string; message: string }[]; done?: string[]; setup?: boolean };
  /** セーブポイント（よく使う小節） */
  marks?: { name: string; measure: string }[];
  /** ジャンプ：from 小節の終わりまで来たら to 小節の頭へ（D.S. やカットの練習用） */
  jumps?: { from: string; to: string; on: boolean }[];
}

const DB_NAME = 'fumenlive';
const STORE = 'scores';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listScores(): Promise<ScoreRecord[]> {
  const all = await tx<ScoreRecord[]>('readonly', (s) => s.getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getScore(id: string): Promise<ScoreRecord | undefined> {
  return tx<ScoreRecord | undefined>('readonly', (s) => s.get(id));
}

export async function saveScore(rec: ScoreRecord, keepTime = false): Promise<void> {
  if (!keepTime) rec.updatedAt = Date.now();
  await tx('readwrite', (s) => s.put(rec));
}

export async function deleteScore(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id));
}

export function newScoreId(): string {
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** ストレージを永続化するようブラウザに依頼（iPad などで消えにくくする） */
export async function requestPersist() {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch {
    /* noop */
  }
}
