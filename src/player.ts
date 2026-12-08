// 再生エンジン：Verovio が出力した MIDI を Web Audio で鳴らす
import { Midi } from '@tonejs/midi';
import { Soundfont } from 'smplr';
import { GM_NAMES } from './instruments';

export interface NoteEv {
  time: number; // 楽譜上の秒（元テンポ）
  dur: number;
  midi: number;
  vel: number;
  track: number;
}

export interface TrackState {
  name: string;
  program: number;
  percussion: boolean;
  part: number; // パートの番号
  gain?: GainNode;
}

export interface PartMix {
  muted: boolean;
  solo: boolean;
  volume: number; // 0..1
}

type SoundfontInst = InstanceType<typeof Soundfont>;

/**
 * smplr の楽器は、先の時刻の音を「0.2秒前になったら」画面のタイマーで鳴らす仕組みを持っている。
 * そのため画面の描画などで0.2秒以上止まると音が遅れて詰まったり、バックグラウンドで途切れたりする。
 * 自前で先読みしているので、受け取った音はすぐ Web Audio に予約させる
 */
const immediateScheduler = {
  schedule(event: unknown, callback: (e: never) => void) {
    callback(event as never);
    return () => undefined;
  },
  stop() {},
};
let noteSerial = 0;

/**
 * 一定間隔で呼ぶタイマー。Worker の中のタイマーは、画面を切り替えたり
 * 別のタブ・アプリにしたりしても間引かれにくいので、再生が止まりにくい
 */
class Ticker {
  private static worker?: Worker | null;
  private static next = 1;
  private static fns = new Map<number, () => void>();
  private id = 0;
  private fallback?: number;

  private static getWorker(): Worker | null {
    if (Ticker.worker !== undefined) return Ticker.worker;
    try {
      const src = 'const t={};onmessage=(e)=>{const[id,ms]=e.data;clearInterval(t[id]);delete t[id];if(ms>0)t[id]=setInterval(()=>postMessage(id),ms)}';
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = (e) => Ticker.fns.get(e.data as number)?.();
      Ticker.worker = w;
    } catch {
      Ticker.worker = null;
    }
    return Ticker.worker;
  }

  start(fn: () => void, ms: number) {
    this.stop();
    const w = Ticker.getWorker();
    if (w) {
      this.id = Ticker.next++;
      Ticker.fns.set(this.id, fn);
      w.postMessage([this.id, ms]);
    } else this.fallback = window.setInterval(fn, ms);
  }

  stop() {
    if (this.id) {
      Ticker.worker?.postMessage([this.id, 0]);
      Ticker.fns.delete(this.id);
      this.id = 0;
    }
    if (this.fallback) window.clearInterval(this.fallback);
    this.fallback = undefined;
  }
}

/** iPhone・iPad で、画面を消したり別のアプリにしても音が続くようにする（無音の音声を流しておく） */
class BackgroundKeeper {
  private el?: HTMLAudioElement;
  start() {
    try {
      const nav = navigator as Navigator & { audioSession?: { type: string } };
      if (nav.audioSession) nav.audioSession.type = 'playback';
    } catch {
      /* noop */
    }
    if (!this.el) {
      // 1秒の無音の WAV
      const rate = 8000;
      const n = rate;
      const buf = new ArrayBuffer(44 + n);
      const v = new DataView(buf);
      const w = (o: number, t: string) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF');
      v.setUint32(4, 36 + n, true);
      w(8, 'WAVEfmt ');
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, 1, true);
      v.setUint32(24, rate, true);
      v.setUint32(28, rate, true);
      v.setUint16(32, 1, true);
      v.setUint16(34, 8, true);
      w(36, 'data');
      v.setUint32(40, n, true);
      for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
      this.el = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
      this.el.loop = true;
      this.el.setAttribute('playsinline', '');
      this.el.volume = 0.01;
    }
    void this.el.play().catch(() => undefined);
  }
  stop() {
    this.el?.pause();
  }
}

export class Player {
  ctx?: AudioContext;
  master?: GainNode;
  notes: NoteEv[] = [];
  tracks: TrackState[] = [];
  mix: PartMix[] = [];
  duration = 0;
  tempoFactor = 1;
  playing = false;
  loop: { a?: number; b?: number } = {};
  /** ジャンプ（楽譜上の秒）：from まで来たら to へ。1回の再生で1度だけ */
  private jumps: { from: number; to: number }[] = [];
  private usedJumps = new Set<number>();
  metronome = false;
  metronomeVolume = 0.8; // 0..1
  accent = true; // 小節の頭を強く
  beatTimes: number[] = []; // 楽譜上の拍の時刻（秒）
  downbeats = new Set<number>();
  /** 拍が鳴るたびに呼ばれる（画面の点滅用）。beat は小節内の何拍目か（0始まり）、beats は小節の拍数 */
  onBeat?: (beat: number, beats: number, accent: boolean) => void;
  /** メトロノームだけ鳴らしているか */
  clickOnly = false;
  private clickBpm = 120;
  private clickBeats = 4;
  private clickNext = 0;
  private clickIndex = 0;
  useSamples = true;
  private instruments = new Map<number, SoundfontInst | null>();
  private loading = new Map<number, Promise<SoundfontInst | null>>();
  /**
   * 再生の時間軸：ctx の時刻 ctx に、楽譜上の位置 pos を鳴らす。反復で頭に戻るときは
   * 戻る時刻に新しい区間を足しておく（止めずに切れ目なく戻るため）
   */
  private segs: { ctx: number; pos: number }[] = [{ ctx: 0, pos: 0 }];
  private pos = 0;
  private nextIdx = 0;
  private nextBeat = 0;
  private ticker = new Ticker();
  private clickTicker = new Ticker();
  private keeper = new BackgroundKeeper();
  /** 再生を始める処理の番号（始める途中で止めたり、二重に始めたりしないように） */
  private startToken = 0;
  private active: { stop: (t?: number) => void; end: number; start: number }[] = [];
  /**
   * 先読みする長さ（実時間の秒）。ページの描画などで画面が一瞬止まっても音が遅れないように長めに。
   * 画面が見えていないとき（別のアプリ・画面オフ）はタイマーが間引かれるので、さらに長く
   */
  private get lookahead() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 4 : 1.2;
  }
  onEnd?: () => void;
  onLoadProgress?: (msg: string) => void;

  private ensureCtx() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.9;
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 4;
      this.master.connect(comp).connect(this.ctx.destination);
      // iPhone では電話・Siri・ほかのアプリの音で止められる（interrupted）ことがある。戻せるときは戻す
      const ctx = this.ctx;
      ctx.addEventListener('statechange', () => {
        if ((this.playing || this.clickOnly) && ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => undefined);
      });
    }
    return this.ctx;
  }

  /** MIDI(base64) と、各トラックがどのパートに属するかを読み込む */
  /** warp：MIDI の時刻（秒）→ 本当の時刻（秒）。小節の途中のテンポ変更を直すため */
  load(
    midiB64: string,
    trackToPart: number[],
    partNames: string[],
    warp?: (sec: number) => number,
    transform?: (notes: NoteEv[]) => NoteEv[],
    /** パートが打楽器か（楽譜から判定）。MIDI の10チャンネル目だけで決めると、
     *  チャンネルを順番に振る楽譜では10番目の管楽器が打楽器の音になってしまう */
    partPercussion?: boolean[],
  ) {
    const wasPlaying = this.playing;
    const pos = this.position;
    if (wasPlaying) this.pause();
    const bin = Uint8Array.from(atob(midiB64), (c) => c.charCodeAt(0));
    const midi = new Midi(bin);
    this.notes = [];
    this.tracks = midi.tracks.map((t, i) => ({
      name: t.name || partNames[trackToPart[i] ?? 0] || `Track ${i + 1}`,
      program: t.instrument.number,
      percussion: partPercussion ? !!partPercussion[trackToPart[i] ?? i] : t.instrument.percussion || t.channel === 9,
      part: trackToPart[i] ?? i,
    }));
    midi.tracks.forEach((t, ti) => {
      for (const n of t.notes) {
        const time = warp ? warp(n.time) : n.time;
        const end = warp ? warp(n.time + n.duration) : n.time + n.duration;
        this.notes.push({ time, dur: Math.max(0.005, end - time), midi: n.midi, vel: n.velocity, track: ti });
      }
    });
    if (transform) this.notes = transform(this.notes);
    this.notes.sort((a, b) => a.time - b.time);
    this.duration = this.notes.reduce((m, n) => Math.max(m, n.time + n.dur), 0);
    const nParts = Math.max(partNames.length, ...this.tracks.map((t) => t.part + 1));
    while (this.mix.length < nParts) this.mix.push({ muted: false, solo: false, volume: 0.8 });
    this.mix.length = nParts;
    if (this.ctx) this.connectTracks();
    this.pos = Math.min(pos, this.duration);
    if (wasPlaying) void this.play();
  }

  private connectTracks() {
    const ctx = this.ensureCtx();
    for (const t of this.tracks) {
      if (!t.gain) {
        t.gain = ctx.createGain();
        t.gain.connect(this.master!);
      }
    }
    this.applyMix();
  }

  applyMix() {
    const anySolo = this.mix.some((m) => m.solo);
    for (const t of this.tracks) {
      const m = this.mix[t.part];
      if (!t.gain || !m) continue;
      const audible = !m.muted && (!anySolo || m.solo);
      t.gain.gain.setTargetAtTime(audible ? m.volume : 0, this.ctx!.currentTime, 0.02);
    }
  }

  /** 楽器の音源（サンプル）を読み込む */
  async loadInstruments() {
    const ctx = this.ensureCtx();
    this.connectTracks();
    if (!this.useSamples) return;
    const programs = [...new Set(this.tracks.filter((t) => !t.percussion).map((t) => t.program))];
    let done = 0;
    await Promise.all(
      programs.map(async (pg) => {
        await this.getInstrument(ctx, pg);
        done++;
        this.onLoadProgress?.(`音源を読み込み中… ${done}/${programs.length}`);
      }),
    );
    this.onLoadProgress?.('');
  }

  private getInstrument(ctx: AudioContext, program: number): Promise<SoundfontInst | null> {
    if (this.instruments.has(program)) return Promise.resolve(this.instruments.get(program)!);
    if (this.loading.has(program)) return this.loading.get(program)!;
    const pr = (async () => {
      try {
        const sf = Soundfont(ctx, { instrument: GM_NAMES[program] || 'acoustic_grand_piano', kit: 'MusyngKite', scheduler: immediateScheduler } as Parameters<typeof Soundfont>[1]);
        const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000));
        await Promise.race([sf.load, timeout]);
        this.instruments.set(program, sf);
        return sf;
      } catch (e) {
        console.warn('音源の読み込みに失敗。簡易音源で再生します', program, e);
        this.instruments.set(program, null);
        return null;
      }
    })();
    this.loading.set(program, pr);
    return pr;
  }

  get position(): number {
    if (!this.playing || !this.ctx) return this.pos;
    const now = this.ctx.currentTime;
    let seg = this.segs[0];
    for (const sg of this.segs) if (sg.ctx <= now) seg = sg;
    return seg.pos + Math.max(0, now - seg.ctx) * this.tempoFactor;
  }

  /** カウントイン中か */
  get countingIn(): boolean {
    return this.playing && !!this.ctx && this.ctx.currentTime < this.segs[0].ctx;
  }

  /** 反復（A→B）が有効か */
  private loopValid(): boolean {
    return this.loop.a !== undefined && this.loop.b !== undefined && this.loop.b > this.loop.a + 0.01;
  }

  private noteIndexAt(t: number): number {
    // 二分探索：t 以降に始まる最初の音
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].time < t - 1e-6) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private beatIndexAt(t: number): number {
    const i = this.beatTimes.findIndex((b) => b >= t - 1e-6);
    return i < 0 ? this.beatTimes.length : i;
  }

  async play(opts: { countIn?: boolean } = {}) {
    if (this.playing || this.notes.length === 0) return;
    const token = ++this.startToken;
    const ctx = this.ensureCtx();
    this.keeper.start();
    if (ctx.state !== 'running') await ctx.resume().catch(() => undefined);
    await this.loadInstruments();
    // 準備している間に一時停止された・もう一度押された
    if (token !== this.startToken || this.playing) return;
    if (this.pos >= this.duration - 0.01) this.pos = this.loop.a ?? 0;
    this.stopClickOnly();
    let startCtx = ctx.currentTime + 0.06;
    if (opts.countIn) startCtx = this.scheduleCountIn(startCtx, this.pos);
    this.segs = [{ ctx: startCtx, pos: this.pos }];
    this.usedJumps.clear();
    this.nextIdx = this.noteIndexAt(this.pos);
    this.nextBeat = this.beatIndexAt(this.pos);
    this.playing = true;
    this.ticker.start(() => this.schedule(), 25);
    this.schedule();
  }

  pause() {
    // 準備中（音源の読み込み中など）の再生も取り消す
    this.startToken++;
    if (!this.playing) return;
    this.pos = this.position;
    this.playing = false;
    this.ticker.stop();
    this.stopActive();
    if (!this.clickOnly) this.keeper.stop();
  }

  /** 画面が見えなくなった・戻ったとき：先読みを延ばす／止まった音声を戻す */
  onVisibility() {
    if (this.ctx && (this.playing || this.clickOnly) && this.ctx.state !== 'running') void this.ctx.resume().catch(() => undefined);
    if (this.playing) this.schedule();
  }

  stop() {
    this.pause();
    this.pos = this.loop.a ?? 0;
  }

  seek(t: number) {
    const was = this.playing;
    if (was) this.pause();
    this.pos = Math.max(0, Math.min(t, this.duration));
    if (was) void this.play();
  }

  /** テンポ（元のテンポに対する倍率）を変える。再生中も止めずに切り替える */
  setTempoFactor(f: number) {
    if (f === this.tempoFactor) return;
    // 今の位置は、変える前のテンポで求める（先に変えると位置が飛ぶ）
    const pos = this.playing ? this.position : this.pos;
    this.tempoFactor = f;
    this.reanchor(pos);
  }

  /** ジャンプを設定する（再生中でも次から反映） */
  setJumps(j: { from: number; to: number }[]) {
    const same = j.length === this.jumps.length && j.every((x, i) => x.from === this.jumps[i].from && x.to === this.jumps[i].to);
    if (same) return;
    this.jumps = j.filter((x) => x.from > 0 && Math.abs(x.from - x.to) > 0.01);
    this.usedJumps.clear();
    this.reanchor();
  }

  /** 再生中なら、まだ鳴っていない先読み分を取り消して今の位置から組み直す */
  reanchor(pos?: number) {
    if (!(this.playing && this.ctx && !this.countingIn)) return;
    const now = this.ctx.currentTime;
    pos ??= this.position;
    // まだ鳴り始めていない音はすべて取り消して、今の位置から組み直す（二重に鳴らさない）
    this.stopFuture(now);
    this.segs = [{ ctx: now + 0.01, pos }];
    this.nextIdx = this.noteIndexAt(pos + 1e-4);
    this.nextBeat = this.beatIndexAt(pos + 1e-4);
    this.schedule();
  }

  /** 再生開始位置の小節の拍数と1拍の長さ（楽譜上の秒） */
  private beatInfoAt(t: number): { beats: number; beatLen: number } {
    let i = this.beatTimes.findIndex((b) => b >= t - 1e-6);
    if (i < 0) i = Math.max(0, this.beatTimes.length - 1);
    // その小節の頭
    let d = i;
    while (d > 0 && !this.downbeats.has(this.beatTimes[d])) d--;
    let e = d + 1;
    while (e < this.beatTimes.length && !this.downbeats.has(this.beatTimes[e])) e++;
    const beats = Math.max(1, e - d);
    const beatLen = this.beatTimes[d + 1] !== undefined ? this.beatTimes[d + 1] - this.beatTimes[d] : 0.5;
    return { beats: Math.min(beats, 12), beatLen: beatLen > 0 ? beatLen : 0.5 };
  }

  /** 1小節分のカウントを鳴らして、曲が始まる時刻を返す */
  private scheduleCountIn(t0: number, pos: number): number {
    if (!this.beatTimes.length) return t0;
    const { beats, beatLen } = this.beatInfoAt(pos);
    const len = beatLen / this.tempoFactor;
    for (let k = 0; k < beats; k++) this.click(t0 + k * len, k === 0, k, beats);
    return t0 + beats * len;
  }

  // ---------- メトロノームだけ鳴らす ----------

  async startClickOnly(bpm: number, beats: number) {
    const ctx = this.ensureCtx();
    if (ctx.state !== 'running') await ctx.resume();
    this.stopClickOnly();
    this.clickBpm = bpm;
    this.clickBeats = beats;
    this.clickIndex = 0;
    this.clickNext = ctx.currentTime + 0.1;
    this.clickOnly = true;
    this.keeper.start();
    this.clickTicker.start(() => this.scheduleClickOnly(), 25);
    this.scheduleClickOnly();
  }

  setClickOnly(bpm: number, beats?: number) {
    this.clickBpm = bpm;
    if (beats) this.clickBeats = beats;
  }

  stopClickOnly() {
    if (!this.clickOnly) return;
    this.clickOnly = false;
    this.clickTicker.stop();
    if (!this.playing) this.keeper.stop();
  }

  private scheduleClickOnly() {
    const ctx = this.ctx!;
    while (this.clickNext < ctx.currentTime + (document.visibilityState === 'hidden' ? 4 : 0.2)) {
      const b = this.clickIndex % this.clickBeats;
      this.click(this.clickNext, b === 0, b, this.clickBeats);
      this.clickNext += 60 / this.clickBpm;
      this.clickIndex++;
    }
  }

  private beatTimers: { id: number; when: number }[] = [];

  private clearBeatTimers(after = -Infinity) {
    this.beatTimers = this.beatTimers.filter((b) => {
      if (b.when > after) {
        window.clearTimeout(b.id);
        return false;
      }
      return true;
    });
  }

  private stopActive() {
    this.clearBeatTimers();
    const now = this.ctx?.currentTime ?? 0;
    for (const a of this.active) {
      try {
        a.stop(now);
      } catch {
        /* noop */
      }
    }
    this.active = [];
  }

  /** まだ鳴り始めていない音（時刻 t より後に始まる音）を取り消す */
  private stopFuture(t: number) {
    this.clearBeatTimers(t);
    const keep: typeof this.active = [];
    for (const a of this.active) {
      if (a.start > t) {
        try {
          a.stop(t);
        } catch {
          /* noop */
        }
      } else keep.push(a);
    }
    this.active = keep;
  }

  private schedule() {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    const horizonCtx = now + this.lookahead;
    const tf = this.tempoFactor;
    for (let guard = 0; guard < 16; guard++) {
      const seg = this.segs[this.segs.length - 1];
      const toCtx = (t: number) => seg.ctx + (t - seg.pos) / tf;
      const horizon = seg.pos + (horizonCtx - seg.ctx) * tf;
      // 反復：区間の中（B より前）から鳴らしているときだけ有効。外から再生したらそのまま進む
      const looping = this.loopValid() && seg.pos < this.loop.b! - 1e-3;
      // 次に来る切れ目（反復の終わり B か、ジャンプの位置）
      let bound = looping ? this.loop.b! : Infinity;
      let target = this.loop.a ?? 0;
      let jumpIdx = -1;
      this.jumps.forEach((j, i) => {
        if (!this.usedJumps.has(i) && j.from > seg.pos + 1e-3 && j.from < bound) {
          bound = j.from;
          target = j.to;
          jumpIdx = i;
        }
      });
      const cut = bound !== Infinity;
      const end = Math.min(horizon, bound);
      while (this.nextIdx < this.notes.length && this.notes[this.nextIdx].time < end) {
        const n = this.notes[this.nextIdx++];
        if (n.time < seg.pos - 1e-4) continue;
        const when = Math.max(now, toCtx(n.time));
        // 反復の終わりで音を切る（次の頭と重ならないように）
        const len = cut ? Math.min(n.dur, bound - n.time) : n.dur;
        this.playNote(this.tracks[n.track], n.midi, n.vel, when, Math.max(0.04, len / tf));
      }
      if (this.metronome) {
        while (this.nextBeat < this.beatTimes.length && this.beatTimes[this.nextBeat] < end) {
          const bi = this.nextBeat++;
          const bt = this.beatTimes[bi];
          if (bt < seg.pos - 1e-4) continue;
          // 小節内の何拍目か
          let d = bi;
          while (d > 0 && !this.downbeats.has(this.beatTimes[d])) d--;
          let e = bi + 1;
          while (e < this.beatTimes.length && !this.downbeats.has(this.beatTimes[e])) e++;
          this.click(Math.max(now, toCtx(bt)), this.downbeats.has(bt), bi - d, e - d);
        }
      }
      if (cut && horizon >= bound) {
        // B に来たら A へ（ジャンプなら跳び先へ）。戻る時刻を先に予約しておくので切れ目なく続く
        let wrap = toCtx(bound);
        if (wrap < now) {
          // 再生中に B を今より前に設定したとき
          wrap = now + 0.02;
          this.stopFuture(wrap);
        }
        // 反復で頭に戻ったら、ジャンプはまた1度ずつ使える
        if (jumpIdx >= 0) this.usedJumps.add(jumpIdx);
        else this.usedJumps.clear();
        this.segs.push({ ctx: wrap, pos: target });
        this.nextIdx = this.noteIndexAt(target);
        this.nextBeat = this.beatIndexAt(target);
        continue;
      }
      break;
    }
    // 過ぎた区間を捨てる（今の区間は残す）
    while (this.segs.length > 1 && this.segs[1].ctx <= now) this.segs.shift();
    this.active = this.active.filter((a) => a.end > now);
    if (!(this.loopValid() && this.segs[0].pos < this.loop.b!) && this.position >= this.duration + 0.3) {
      this.pause();
      this.pos = 0;
      this.onEnd?.();
    }
  }

  private playNote(tr: TrackState, midi: number, vel: number, when: number, dur: number) {
    const ctx = this.ctx!;
    const dest = tr.gain || this.master!;
    if (tr.percussion) {
      this.drum(midi, vel, when, dest);
      return;
    }
    const inst = this.useSamples ? this.instruments.get(tr.program) : null;
    if (inst) {
      // smplr は destination を作成時に決めるため、トラックごとのゲインは音量で近似
      const anySolo = this.mix.some((m) => m.solo);
      const m = this.mix[tr.part];
      const audible = m && !m.muted && (!anySolo || m.solo);
      if (!audible) return;
      // stopId は1音ごとに別にする（同じ高さで鳴っている別の音まで止めないように）
      const stop = inst.start({ note: midi, velocity: Math.round(vel * 127 * (m.volume / 0.8)), time: when, duration: dur, stopId: `n${++noteSerial}` });
      this.active.push({ stop: (t?: number) => stop(t), end: when + dur + 1, start: when });
      return;
    }
    // 簡易シンセ
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = tr.program >= 56 && tr.program < 80 ? 'sawtooth' : 'triangle';
    osc.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 2400;
    const peak = 0.18 * vel;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(peak, when + 0.02);
    g.gain.setTargetAtTime(peak * 0.7, when + 0.05, 0.1);
    g.gain.setTargetAtTime(0, when + dur, 0.05);
    osc.connect(filter).connect(g).connect(dest);
    osc.start(when);
    osc.stop(when + dur + 0.4);
    this.active.push({ stop: (t?: number) => osc.stop(t), end: when + dur + 0.5, start: when });
  }

  private drum(midi: number, vel: number, when: number, dest: AudioNode) {
    const ctx = this.ctx!;
    const len = midi === 35 || midi === 36 ? 0.25 : 0.12;
    const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 3);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = midi === 35 || midi === 36 ? 'lowpass' : 'highpass';
    f.frequency.value = midi === 35 || midi === 36 ? 150 : midi >= 42 && midi <= 59 ? 6000 : 1500;
    const g = ctx.createGain();
    g.gain.value = 0.6 * vel;
    src.connect(f).connect(g).connect(dest);
    src.start(when);
    this.active.push({ stop: (t?: number) => src.stop(t), end: when + len + 0.1, start: when });
  }

  private click(when: number, downbeat: boolean, beat = 0, beats = 4) {
    const ctx = this.ctx!;
    const strong = downbeat && this.accent;
    if (this.metronomeVolume > 0) {
      // 木を叩いたような短いクリック（サイン波 + 速い減衰）
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(strong ? 1980 : 1320, when);
      osc.frequency.exponentialRampToValueAtTime(strong ? 1500 : 1000, when + 0.03);
      const peak = (strong ? 0.75 : 0.5) * this.metronomeVolume;
      g.gain.setValueAtTime(0.0001, when);
      g.gain.exponentialRampToValueAtTime(peak, when + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
      osc.connect(g).connect(ctx.destination);
      osc.start(when);
      osc.stop(when + 0.08);
      if (!this.clickOnly) this.active.push({ stop: (t?: number) => osc.stop(t), end: when + 0.1, start: when });
    }
    if (this.onBeat) {
      const delay = Math.max(0, (when - ctx.currentTime) * 1000);
      const id = window.setTimeout(() => {
        this.beatTimers = this.beatTimers.filter((b) => b.id !== id);
        this.onBeat?.(beat, beats, strong);
      }, delay);
      this.beatTimers.push({ id, when });
    }
  }

  /** 1音だけ鳴らす（編集時の確認用） */
  async preview(midi: number | number[], program: number, duration = 0.5) {
    const ctx = this.ensureCtx();
    if (ctx.state !== 'running') await ctx.resume();
    const inst = this.useSamples ? await this.getInstrument(ctx, program) : null;
    const t = ctx.currentTime + 0.02;
    for (const m of Array.isArray(midi) ? midi : [midi]) {
      if (inst) inst.start({ note: m, velocity: 85, time: t, duration });
      else this.playNote({ name: '', program, percussion: false, part: 0, gain: this.master }, m, 0.6, t, duration);
    }
  }
}
