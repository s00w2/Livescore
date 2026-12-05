// 吹奏楽向け楽器プリセットと General MIDI 音色名

export interface InstrumentPreset {
  key: string;
  name: string; // 表示名（日本語）
  abbr: string;
  program: number; // GM program (0-based)
  // MusicXML <transpose>: 記譜音 → 実音 の差
  diatonic: number;
  chromatic: number;
  octaveChange: number;
  percussion?: boolean;
  clef?: 'G' | 'F' | 'C3' | 'C4' | 'perc';
  group: string;
}

const p = (
  key: string,
  name: string,
  abbr: string,
  program: number,
  diatonic: number,
  chromatic: number,
  octaveChange: number,
  group: string,
  extra: Partial<InstrumentPreset> = {},
): InstrumentPreset => ({ key, name, abbr, program, diatonic, chromatic, octaveChange, group, ...extra });

export const PRESETS: InstrumentPreset[] = [
  // 木管
  p('piccolo', 'ピッコロ', 'Picc.', 72, 0, 0, 1, '木管', { clef: 'G' }),
  p('flute', 'フルート', 'Fl.', 73, 0, 0, 0, '木管', { clef: 'G' }),
  p('oboe', 'オーボエ', 'Ob.', 68, 0, 0, 0, '木管', { clef: 'G' }),
  p('englishhorn', 'イングリッシュホルン (F)', 'E.H.', 69, -4, -7, 0, '木管', { clef: 'G' }),
  p('bassoon', 'ファゴット', 'Fg.', 70, 0, 0, 0, '木管', { clef: 'F' }),
  p('ebclarinet', 'E♭クラリネット', 'E♭ Cl.', 71, 2, 3, 0, '木管', { clef: 'G' }),
  p('clarinet', 'B♭クラリネット', 'Cl.', 71, -1, -2, 0, '木管', { clef: 'G' }),
  p('altoclarinet', 'アルトクラリネット (E♭)', 'A.Cl.', 71, -5, -9, 0, '木管', { clef: 'G' }),
  p('bassclarinet', 'バスクラリネット (B♭)', 'B.Cl.', 71, -1, -2, -1, '木管', { clef: 'G' }),
  p('contrabassclarinet', 'コントラバスクラリネット (B♭)', 'Cb.Cl.', 71, -1, -2, -2, '木管', { clef: 'G' }),
  p('sopranosax', 'ソプラノサックス (B♭)', 'S.Sax.', 64, -1, -2, 0, '木管', { clef: 'G' }),
  p('altosax', 'アルトサックス (E♭)', 'A.Sax.', 65, -5, -9, 0, '木管', { clef: 'G' }),
  p('tenorsax', 'テナーサックス (B♭)', 'T.Sax.', 66, -1, -2, -1, '木管', { clef: 'G' }),
  p('baritonesax', 'バリトンサックス (E♭)', 'B.Sax.', 67, -5, -9, -1, '木管', { clef: 'G' }),
  // 金管
  p('trumpet', 'B♭トランペット', 'Tp.', 56, -1, -2, 0, '金管', { clef: 'G' }),
  p('trumpetc', 'Cトランペット', 'Tp.(C)', 56, 0, 0, 0, '金管', { clef: 'G' }),
  p('cornet', 'コルネット (B♭)', 'Cor.', 56, -1, -2, 0, '金管', { clef: 'G' }),
  p('flugelhorn', 'フリューゲルホルン (B♭)', 'Flgh.', 56, -1, -2, 0, '金管', { clef: 'G' }),
  p('horn', 'ホルン (F)', 'Hr.', 60, -4, -7, 0, '金管', { clef: 'G' }),
  p('hornEb', 'ホルン (E♭)', 'Hr.(E♭)', 60, -5, -9, 0, '金管', { clef: 'G' }),
  p('trombone', 'トロンボーン', 'Tb.', 57, 0, 0, 0, '金管', { clef: 'F' }),
  p('basstrombone', 'バストロンボーン', 'B.Tb.', 57, 0, 0, 0, '金管', { clef: 'F' }),
  p('euphonium', 'ユーフォニアム (ヘ音記号)', 'Euph.', 58, 0, 0, 0, '金管', { clef: 'F' }),
  p('euphoniumTC', 'ユーフォニアム (B♭ ト音記号)', 'Euph.', 58, -1, -2, -1, '金管', { clef: 'G' }),
  p('tuba', 'テューバ', 'Tuba', 58, 0, 0, 0, '金管', { clef: 'F' }),
  // 弦・その他
  p('contrabass', 'コントラバス (弦バス)', 'St.B.', 32, 0, 0, -1, 'その他', { clef: 'F' }),
  p('piano', 'ピアノ', 'Pf.', 0, 0, 0, 0, 'その他'),
  p('harp', 'ハープ', 'Hp.', 46, 0, 0, 0, 'その他'),
  p('voice', '声', 'Vo.', 52, 0, 0, 0, 'その他', { clef: 'G' }),
  // 打楽器
  p('timpani', 'ティンパニ', 'Timp.', 47, 0, 0, 0, '打楽器', { clef: 'F' }),
  p('glockenspiel', 'グロッケンシュピール', 'Glk.', 9, 0, 0, 2, '打楽器', { clef: 'G' }),
  p('xylophone', 'シロフォン', 'Xyl.', 13, 0, 0, 1, '打楽器', { clef: 'G' }),
  p('marimba', 'マリンバ', 'Mar.', 12, 0, 0, 0, '打楽器'),
  p('vibraphone', 'ヴィブラフォン', 'Vib.', 11, 0, 0, 0, '打楽器', { clef: 'G' }),
  p('chimes', 'チャイム', 'Chim.', 14, 0, 0, 0, '打楽器', { clef: 'G' }),
  p('percussion', '打楽器 (ドラム類)', 'Perc.', 0, 0, 0, 0, '打楽器', { percussion: true, clef: 'perc' }),
];

export function findPreset(key: string): InstrumentPreset | undefined {
  return PRESETS.find((x) => x.key === key);
}

/** パート名から楽器プリセットを推定（日本語・英語・略称・イタリア語/ドイツ語の一部） */
export function guessPreset(partName: string): InstrumentPreset | undefined {
  const n = partName.toLowerCase().replace(/\s+/g, ' ');
  const has = (...words: string[]) => words.some((w) => n.includes(w));
  const flat = /b♭|bb|b-flat|b flat|in b|\(b\)|sib/.test(n);
  const eflat = /e♭|eb|e-flat|e flat|in e|\(e\)|mib/.test(n);
  if (has('picc', 'ピッコロ')) return findPreset('piccolo');
  if (has('flute', 'flöte', 'flauto', 'fl.', 'フルート')) return findPreset('flute');
  if (has('english', 'cor anglais', 'イングリッシュ')) return findPreset('englishhorn');
  if (has('oboe', 'ob.', 'オーボエ')) return findPreset('oboe');
  if (has('bassoon', 'fagott', 'fg.', 'bsn', 'ファゴット', 'バスーン')) return findPreset('bassoon');
  if (has('contrabass clar', 'contra-alto', 'コントラバスクラ', 'cb. cl', 'cb.cl')) return findPreset('contrabassclarinet');
  if (has('bass clar', 'bass cl', 'b.cl', 'バスクラ', 'b. cl')) return findPreset('bassclarinet');
  if (has('alto clar', 'alto cl', 'a.cl', 'アルトクラ')) return findPreset('altoclarinet');
  if (has('clar', 'cl.', 'klar', 'クラリネット', 'クラ')) return eflat && !flat ? findPreset('ebclarinet') : findPreset('clarinet');
  if (has('soprano sax', 'sop. sax', 's.sax', 'ソプラノサックス', 'ソプラノ・サックス')) return findPreset('sopranosax');
  if (has('alto sax', 'a.sax', 'a. sax', 'アルトサックス', 'アルト・サックス', 'asax')) return findPreset('altosax');
  if (has('tenor sax', 't.sax', 't. sax', 'テナーサックス', 'テナー・サックス', 'tsax')) return findPreset('tenorsax');
  if (has('bari', 'b.sax', 'b. sax', 'バリトンサックス', 'バリトン・サックス', 'バリサク')) return findPreset('baritonesax');
  if (has('flugel', 'flügel', 'フリューゲル')) return findPreset('flugelhorn');
  if (has('cornet', 'コルネット')) return findPreset('cornet');
  if (has('trumpet', 'tromba', 'trp', 'tpt', 'tp.', 'トランペット')) return /in c|\(c\)/.test(n) ? findPreset('trumpetc') : findPreset('trumpet');
  if (has('horn', 'corno', 'hr.', 'hn.', 'ホルン')) return eflat ? findPreset('hornEb') : findPreset('horn');
  if (has('bass trom', 'b.tb', 'b. tb', 'バストロ')) return findPreset('basstrombone');
  if (has('trombone', 'posaune', 'tbn', 'tb.', 'trb', 'トロンボーン')) return findPreset('trombone');
  if (has('euph', 'baritone', 'ユーフォ', 'バリトン')) return flat ? findPreset('euphoniumTC') : findPreset('euphonium');
  if (has('tuba', 'テューバ', 'チューバ')) return findPreset('tuba');
  if (has('string bass', 'contrabass', 'double bass', 'kontrabass', 'st.b', 'コントラバス', '弦バス')) return findPreset('contrabass');
  if (has('timp', 'pauken', 'ティンパニ')) return findPreset('timpani');
  if (has('glock', 'bells', 'グロッケン', '鉄琴')) return findPreset('glockenspiel');
  if (has('xylo', 'シロフォン', '木琴')) return findPreset('xylophone');
  if (has('marimba', 'マリンバ')) return findPreset('marimba');
  if (has('vib', 'ヴィブラ', 'ビブラ')) return findPreset('vibraphone');
  if (has('chime', 'tubular', 'チャイム')) return findPreset('chimes');
  if (has('perc', 'drum', 'cymb', 'snare', 's.d', 'b.d', '打楽器', 'ドラム', 'シンバル', 'スネア')) return findPreset('percussion');
  if (has('harp', 'ハープ')) return findPreset('harp');
  if (has('piano', 'pf.', 'pno', 'ピアノ')) return findPreset('piano');
  if (has('voice', 'vocal', 'soprano', 'alto', 'tenor', 'bass', '声', '歌')) return findPreset('voice');
  return undefined;
}

/** 移調楽器の「調」表示（例: chromatic -2 → B♭） */
export function transpositionLabel(chromatic: number): string {
  const c = ((chromatic % 12) + 12) % 12;
  return ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'][c];
}

// General MIDI 音色名（0-based, smplr/MIDI.js soundfont 名）
export const GM_NAMES = [
  'acoustic_grand_piano', 'bright_acoustic_piano', 'electric_grand_piano', 'honkytonk_piano',
  'electric_piano_1', 'electric_piano_2', 'harpsichord', 'clavinet',
  'celesta', 'glockenspiel', 'music_box', 'vibraphone', 'marimba', 'xylophone', 'tubular_bells', 'dulcimer',
  'drawbar_organ', 'percussive_organ', 'rock_organ', 'church_organ', 'reed_organ', 'accordion', 'harmonica', 'tango_accordion',
  'acoustic_guitar_nylon', 'acoustic_guitar_steel', 'electric_guitar_jazz', 'electric_guitar_clean',
  'electric_guitar_muted', 'overdriven_guitar', 'distortion_guitar', 'guitar_harmonics',
  'acoustic_bass', 'electric_bass_finger', 'electric_bass_pick', 'fretless_bass',
  'slap_bass_1', 'slap_bass_2', 'synth_bass_1', 'synth_bass_2',
  'violin', 'viola', 'cello', 'contrabass', 'tremolo_strings', 'pizzicato_strings', 'orchestral_harp', 'timpani',
  'string_ensemble_1', 'string_ensemble_2', 'synth_strings_1', 'synth_strings_2',
  'choir_aahs', 'voice_oohs', 'synth_choir', 'orchestra_hit',
  'trumpet', 'trombone', 'tuba', 'muted_trumpet', 'french_horn', 'brass_section', 'synth_brass_1', 'synth_brass_2',
  'soprano_sax', 'alto_sax', 'tenor_sax', 'baritone_sax', 'oboe', 'english_horn', 'bassoon', 'clarinet',
  'piccolo', 'flute', 'recorder', 'pan_flute', 'blown_bottle', 'shakuhachi', 'whistle', 'ocarina',
  'lead_1_square', 'lead_2_sawtooth', 'lead_3_calliope', 'lead_4_chiff',
  'lead_5_charang', 'lead_6_voice', 'lead_7_fifths', 'lead_8_bass__lead',
  'pad_1_new_age', 'pad_2_warm', 'pad_3_polysynth', 'pad_4_choir',
  'pad_5_bowed', 'pad_6_metallic', 'pad_7_halo', 'pad_8_sweep',
  'fx_1_rain', 'fx_2_soundtrack', 'fx_3_crystal', 'fx_4_atmosphere',
  'fx_5_brightness', 'fx_6_goblins', 'fx_7_echoes', 'fx_8_scifi',
  'sitar', 'banjo', 'shamisen', 'koto', 'kalimba', 'bagpipe', 'fiddle', 'shanai',
  'tinkle_bell', 'agogo', 'steel_drums', 'woodblock', 'taiko_drum', 'melodic_tom', 'synth_drum', 'reverse_cymbal',
  'guitar_fret_noise', 'breath_noise', 'seashore', 'bird_tweet', 'telephone_ring', 'helicopter', 'applause', 'gunshot',
];

/**
 * 楽器ごとの記譜上の音域（MIDI 番号、少し余裕を持たせた値）。
 * 読み取り（OMR）でオクターブや加線を読み間違えた音を見つけるのに使う。
 */
export const WRITTEN_RANGE: Record<string, [number, number]> = {
  piccolo: [60, 98],
  flute: [58, 98],
  oboe: [57, 93],
  englishhorn: [58, 91],
  bassoon: [33, 77],
  ebclarinet: [51, 96],
  clarinet: [51, 96],
  altoclarinet: [51, 91],
  bassclarinet: [47, 91],
  contrabassclarinet: [47, 86],
  sopranosax: [57, 93],
  altosax: [57, 93],
  tenorsax: [57, 93],
  baritonesax: [55, 93],
  trumpet: [53, 88],
  trumpetc: [53, 88],
  cornet: [53, 88],
  flugelhorn: [53, 86],
  horn: [40, 86],
  hornEb: [40, 86],
  trombone: [38, 79],
  basstrombone: [28, 74],
  euphonium: [33, 79],
  euphoniumTC: [50, 91],
  tuba: [24, 67],
  contrabass: [38, 79],
  timpani: [36, 60],
  glockenspiel: [53, 86],
  xylophone: [53, 96],
  marimba: [33, 96],
  vibraphone: [53, 89],
  chimes: [58, 79],
};

/** パートの移調設定・名前から楽器プリセットを探す */
export function presetForPart(p: { name: string; program: number; chromatic: number; octaveChange: number }): InstrumentPreset | undefined {
  const g = guessPreset(p.name);
  if (g && g.chromatic === p.chromatic) return g;
  return PRESETS.find((x) => x.program === p.program && x.chromatic === p.chromatic && x.octaveChange === p.octaveChange) || g;
}
