// 再生エンジン：Verovio が出力した MIDI を Web Audio で鳴らす
import { Midi } from '@tonejs/midi';
import { Soundfont } from 'smplr';
import { GM_NAMES } from './instruments';

interface NoteEv {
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
  private clickTimer?: number;
  useSamples = true;
  private instruments = new Map<number, SoundfontInst | null>();
  private loading = new Map<number, Promise<SoundfontInst | null>>();
  private startPos = 0;
  private startCtx = 0;
  private pos = 0;
  private nextIdx = 0;
  private nextBeat = 0;
  private timer?: number;
  private active: { stop: (t?: number) => void; end: number }[] = [];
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
    }
    return this.ctx;
  }

  /** MIDI(base64) と、各トラックがどのパートに属するかを読み込む */
  load(midiB64: string, trackToPart: number[], partNames: string[]) {
    const wasPlaying = this.playing;
    const pos = this.position;
    if (wasPlaying) this.pause();
    const bin = Uint8Array.from(atob(midiB64), (c) => c.charCodeAt(0));
    const midi = new Midi(bin);
    this.notes = [];
    this.tracks = midi.tracks.map((t, i) => ({
      name: t.name || partNames[trackToPart[i] ?? 0] || `Track ${i + 1}`,
      program: t.instrument.number,
      percussion: t.instrument.percussion || t.channel === 9,
      part: trackToPart[i] ?? i,
    }));
    midi.tracks.forEach((t, ti) => {
      for (const n of t.notes) this.notes.push({ time: n.time, dur: n.duration, midi: n.midi, vel: n.velocity, track: ti });
    });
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
        const sf = Soundfont(ctx, { instrument: GM_NAMES[program] || 'acoustic_grand_piano', kit: 'MusyngKite' });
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
    return this.startPos + Math.max(0, this.ctx.currentTime - this.startCtx) * this.tempoFactor;
  }

  /** カウントイン中か */
  get countingIn(): boolean {
    return this.playing && !!this.ctx && this.ctx.currentTime < this.startCtx;
  }

  async play(opts: { countIn?: boolean } = {}) {
    if (this.playing || this.notes.length === 0) return;
    const ctx = this.ensureCtx();
    if (ctx.state !== 'running') await ctx.resume();
    await this.loadInstruments();
    if (this.pos >= this.duration - 0.01) this.pos = this.loop.a ?? 0;
    this.stopClickOnly();
    this.startPos = this.pos;
    this.startCtx = ctx.currentTime + 0.08;
    if (opts.countIn) this.scheduleCountIn();
    this.nextIdx = this.notes.findIndex((n) => n.time >= this.startPos - 1e-6);
    if (this.nextIdx < 0) this.nextIdx = this.notes.length;
    this.nextBeat = this.beatTimes.findIndex((b) => b >= this.startPos - 1e-6);
    if (this.nextBeat < 0) this.nextBeat = this.beatTimes.length;
    this.playing = true;
    this.timer = window.setInterval(() => this.schedule(), 25);
    this.schedule();
  }

  pause() {
    if (!this.playing) return;
    this.pos = this.position;
    this.playing = false;
    window.clearInterval(this.timer);
    this.stopActive();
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
    if (this.playing && this.ctx && !this.countingIn) {
      const pos = this.position;
      this.startPos = pos;
      this.startCtx = this.ctx.currentTime;
    }
    this.tempoFactor = f;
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

  private scheduleCountIn() {
    if (!this.beatTimes.length) return;
    const { beats, beatLen } = this.beatInfoAt(this.startPos);
    const len = beatLen / this.tempoFactor;
    const t0 = this.startCtx;
    for (let k = 0; k < beats; k++) this.click(t0 + k * len, k === 0, k, beats);
    this.startCtx = t0 + beats * len;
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
    this.clickTimer = window.setInterval(() => this.scheduleClickOnly(), 25);
    this.scheduleClickOnly();
  }

  setClickOnly(bpm: number, beats?: number) {
    this.clickBpm = bpm;
    if (beats) this.clickBeats = beats;
  }

  stopClickOnly() {
    if (!this.clickOnly) return;
    this.clickOnly = false;
    window.clearInterval(this.clickTimer);
  }

  private scheduleClickOnly() {
    const ctx = this.ctx!;
    while (this.clickNext < ctx.currentTime + 0.2) {
      const b = this.clickIndex % this.clickBeats;
      this.click(this.clickNext, b === 0, b, this.clickBeats);
      this.clickNext += 60 / this.clickBpm;
      this.clickIndex++;
    }
  }

  private stopActive() {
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

  private toCtx(scoreTime: number) {
    return this.startCtx + (scoreTime - this.startPos) / this.tempoFactor;
  }

  private schedule() {
    const ctx = this.ctx!;
    const lookahead = 0.3 * this.tempoFactor;
    const horizon = this.position + lookahead;
    // ループ
    if (this.loop.a !== undefined && this.loop.b !== undefined && this.loop.b > this.loop.a && this.position >= this.loop.b) {
      this.pause();
      this.pos = this.loop.a;
      void this.play();
      return;
    }
    const limit = this.loop.b !== undefined && this.loop.a !== undefined && this.loop.b > this.loop.a ? this.loop.b : Infinity;
    while (this.nextIdx < this.notes.length && this.notes[this.nextIdx].time < horizon) {
      const n = this.notes[this.nextIdx++];
      if (n.time >= limit) continue;
      const tr = this.tracks[n.track];
      const when = Math.max(ctx.currentTime, this.toCtx(n.time));
      const dur = Math.max(0.05, n.dur / this.tempoFactor);
      this.playNote(tr, n.midi, n.vel, when, dur);
    }
    if (this.metronome) {
      while (this.nextBeat < this.beatTimes.length && this.beatTimes[this.nextBeat] < horizon) {
        const bi = this.nextBeat++;
        const bt = this.beatTimes[bi];
        if (bt >= limit) continue;
        // 小節内の何拍目か
        let d = bi;
        while (d > 0 && !this.downbeats.has(this.beatTimes[d])) d--;
        let e = bi + 1;
        while (e < this.beatTimes.length && !this.downbeats.has(this.beatTimes[e])) e++;
        this.click(Math.max(ctx.currentTime, this.toCtx(bt)), this.downbeats.has(bt), bi - d, e - d);
      }
    }
    // 古いノートの掃除
    const now = ctx.currentTime;
    this.active = this.active.filter((a) => a.end > now);
    if (this.position >= this.duration + 0.3 && limit === Infinity) {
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
      const stop = inst.start({ note: midi, velocity: Math.round(vel * 127 * (m.volume / 0.8)), time: when, duration: dur });
      this.active.push({ stop: (t?: number) => stop(t), end: when + dur + 1 });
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
    this.active.push({ stop: (t?: number) => osc.stop(t), end: when + dur + 0.5 });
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
    }
    if (this.onBeat) {
      const delay = Math.max(0, (when - ctx.currentTime) * 1000);
      window.setTimeout(() => this.onBeat?.(beat, beats, strong), delay);
    }
  }

  /** 1音だけ鳴らす（編集時の確認用） */
  async preview(midi: number, program: number) {
    const ctx = this.ensureCtx();
    if (ctx.state !== 'running') await ctx.resume();
    const inst = this.useSamples ? await this.getInstrument(ctx, program) : null;
    if (inst) inst.start({ note: midi, velocity: 90, time: ctx.currentTime, duration: 0.5 });
    else this.playNote({ name: '', program, percussion: false, part: 0, gain: this.master }, midi, 0.7, ctx.currentTime, 0.4);
  }
}
