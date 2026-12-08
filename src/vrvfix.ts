// Verovio に渡す前の楽譜の手直し（保存データは変えず、コピーにだけ行う）
//
// Verovio の MusicXML の読み込み・MIDI 作成には、実際の演奏とずれる所がある。
// テスト（複雑な音符配列の楽譜を「奏者が実際に吹く音」と1音ずつ比べる）で見つかったものを直す。
import { kids, kid } from './musicxml';

const SHIFT_OCT: Record<string, number> = { '8': 1, '15': 2, '22': 3 };

/**
 * 8vb（オクターブ下げ）の線：MusicXML では <octave-shift type="up"> で、<pitch> は本当の高さ。
 * Verovio は 8va（type="down"）は正しく扱うが、8vb は書かれた音を上げずに読み、
 * 表示が1オクターブ低く見え、再生もさらに1オクターブ下がってしまう。
 * 線の中の音を前もって上げておくと、表示（線の上に書かれる音）も再生も正しくなる。
 * 直した数を返す
 */
export function fixOctaveShiftUp(doc: Document): number {
  let fixed = 0;
  for (const part of kids(doc.documentElement, 'part')) {
    // 段（staff）ごと・線の番号ごとに、いま有効な上げ幅
    const active = new Map<string, number>();
    const amountFor = (staff: string) => {
      let a = 0;
      for (const [k, v] of active) if (k.startsWith(staff + ':')) a += v;
      return a;
    };
    for (const m of kids(part, 'measure')) {
      for (const el of kids(m)) {
        if (el.tagName === 'direction') {
          const staff = kid(el, 'staff')?.textContent?.trim() || '1';
          for (const dt of kids(el, 'direction-type')) {
            for (const os of kids(dt, 'octave-shift')) {
              const key = `${staff}:${os.getAttribute('number') || '1'}`;
              const type = os.getAttribute('type');
              if (type === 'up') active.set(key, SHIFT_OCT[os.getAttribute('size') || '8'] ?? 1);
              else if (type === 'stop' || type === 'down') active.delete(key);
            }
          }
        } else if (el.tagName === 'note' && active.size) {
          const pitch = kid(el, 'pitch');
          const oct = pitch && kid(pitch, 'octave');
          if (!oct) continue;
          const up = amountFor(kid(el, 'staff')?.textContent?.trim() || '1');
          if (!up) continue;
          oct.textContent = String(parseInt(oct.textContent || '4', 10) + up);
          fixed++;
        }
      }
    }
  }
  return fixed;
}

/**
 * 再生用：8vb の線そのものを取り除く（<pitch> は本当の高さなので、線がなければ正しく鳴る）。
 * 音を上げる方法だと、線の境目をまたぐタイがつながらなくなるため
 */
export function dropOctaveShiftUp(doc: Document): number {
  let n = 0;
  for (const part of kids(doc.documentElement, 'part')) {
    const up = new Set<string>();
    for (const m of kids(part, 'measure')) {
      for (const el of kids(m, 'direction')) {
        const staff = kid(el, 'staff')?.textContent?.trim() || '1';
        for (const dt of kids(el, 'direction-type')) {
          for (const os of kids(dt, 'octave-shift')) {
            const key = `${staff}:${os.getAttribute('number') || '1'}`;
            const type = os.getAttribute('type');
            if (type === 'up') up.add(key);
            else if (type !== 'stop' || !up.has(key)) continue;
            else up.delete(key);
            os.remove();
            n++;
          }
          if (!dt.children.length) dt.remove();
        }
        if (!kids(el, 'direction-type').length) el.remove();
      }
    }
  }
  return n;
}

/**
 * 入れ子の連符（3連符の中の3連符など）：Verovio は内側の連符の比（3:2）だけで長さを決め、
 * 外側の比を掛けないので、音がずれて小節も長くなる。
 * 再生用のコピーでは、内側の連符の数字を本当の比（time-modification の 9:4 など）にしておく。
 * （表示用には使わない：括弧の数字が 9 になってしまうため）
 */
export function fixNestedTuplets(doc: Document): number {
  let fixed = 0;
  for (const part of kids(doc.documentElement, 'part')) {
    for (const m of kids(part, 'measure')) {
      // 声部ごとに、開いている連符の数
      const open = new Map<string, number>();
      for (const n of kids(m, 'note')) {
        const voice = kid(n, 'voice')?.textContent?.trim() || '1';
        const tm = kid(n, 'time-modification');
        const tuplets = kids(n, 'notations').flatMap((x) => kids(x, 'tuplet'));
        for (const t of tuplets) {
          if (t.getAttribute('type') !== 'start') continue;
          const depth = open.get(voice) || 0;
          if (depth > 0 && tm) {
            const a = kid(tm, 'actual-notes')?.textContent?.trim();
            const b = kid(tm, 'normal-notes')?.textContent?.trim();
            if (a && b) {
              const setNum = (tag: string, v: string) => {
                let box = kid(t, tag);
                if (!box) {
                  box = doc.createElement(tag);
                  t.appendChild(box);
                }
                let nn = kid(box, 'tuplet-number');
                if (!nn) {
                  nn = doc.createElement('tuplet-number');
                  box.appendChild(nn);
                }
                nn.textContent = v;
              };
              setNum('tuplet-actual', a);
              setNum('tuplet-normal', b);
              fixed++;
            }
          }
          open.set(voice, depth + 1);
        }
        for (const t of tuplets) if (t.getAttribute('type') === 'stop') open.set(voice, Math.max(0, (open.get(voice) || 0) - 1));
      }
    }
  }
  return fixed;
}

/**
 * キュー音（小さく書かれた、ほかの楽器のフレーズ）は吹かない。
 * 再生用のコピーでは休符にする（長さはそのまま。和音の2音目以降・装飾音のキューは消す）
 */
export function silenceCueNotes(doc: Document): number {
  let fixed = 0;
  for (const n of Array.from(doc.getElementsByTagName('note'))) {
    if (!kid(n, 'cue')) continue;
    fixed++;
    if (kid(n, 'chord') || kid(n, 'grace')) {
      n.remove();
      continue;
    }
    const pitch = kid(n, 'pitch') || kid(n, 'unpitched');
    if (pitch) pitch.replaceWith(doc.createElement('rest'));
    for (const t of kids(n, 'tie')) t.remove();
    for (const nots of kids(n, 'notations')) for (const t of kids(nots, 'tied')) t.remove();
  }
  return fixed;
}

/**
 * 斜線のない装飾音：Verovio は古典派の倚音（主音の長さの半分を使う）として鳴らすが、
 * 吹奏楽など今の曲では、斜線がなくても短く素早く吹くのが普通。再生用のコピーでは短い装飾音にする
 */
export function shortGraceNotes(doc: Document): number {
  let n = 0;
  for (const g of Array.from(doc.getElementsByTagName('grace'))) {
    if (g.getAttribute('slash') === 'yes') continue;
    g.setAttribute('slash', 'yes');
    n++;
  }
  return n;
}

const has = (doc: Document, tag: string) => doc.getElementsByTagName(tag).length > 0;

/** 表示用のコピーの手直しが必要か */
export function needsDisplayFix(doc: Document): boolean {
  return Array.from(doc.getElementsByTagName('octave-shift')).some((o) => o.getAttribute('type') === 'up');
}

/** 表示用：直す必要があればコピーを直して返す（なければ元のまま） */
export function forDisplay(doc: Document): Document {
  if (!needsDisplayFix(doc)) return doc;
  const d = doc.cloneNode(true) as Document;
  fixOctaveShiftUp(d);
  return d;
}

/** 再生用：直す必要があればコピーを直して返す（なければ元のまま） */
export function forPlayback(doc: Document): Document {
  const nested = Array.from(doc.getElementsByTagName('time-modification')).length > 0;
  if (!needsDisplayFix(doc) && !has(doc, 'cue') && !has(doc, 'grace') && !nested) return doc;
  const d = doc.cloneNode(true) as Document;
  dropOctaveShiftUp(d);
  fixNestedTuplets(d);
  silenceCueNotes(d);
  shortGraceNotes(d);
  return d;
}
