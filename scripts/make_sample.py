#!/usr/bin/env python3
"""サンプル曲（吹奏楽・オリジナル）の MusicXML を生成する。

実音（コンサートピッチ）で書いた音を、各楽器の記譜音に移調して出力する。
  python3 scripts/make_sample.py > public/samples/sample-band.musicxml
"""
from xml.sax.saxutils import escape

STEPS = "CDEFGAB"
SEMI = [0, 2, 4, 5, 7, 9, 11]
DIV = 2  # 4分音符 = 2
DUR = {"whole": 8, "half": 4, "quarter": 2, "eighth": 1}

# (名前, 略称, GM program 1-based, diatonic, chromatic, octave-change, 音部記号)
PARTS = [
    ("Flute", "Fl.", 74, 0, 0, 0, ("G", 2)),
    ("Clarinet in B♭", "Cl.", 72, -1, -2, 0, ("G", 2)),
    ("Alto Saxophone", "A.Sax.", 66, -5, -9, 0, ("G", 2)),
    ("Trumpet in B♭", "Tp.", 57, -1, -2, 0, ("G", 2)),
    ("Horn in F", "Hr.", 61, -4, -7, 0, ("G", 2)),
    ("Trombone", "Tb.", 58, 0, 0, 0, ("F", 4)),
    ("Tuba", "Tuba", 59, 0, 0, 0, ("F", 4)),
]


def p(name):
    """'Bb4' → (step, alter, octave)"""
    step = name[0]
    rest = name[1:]
    alter = 0
    while rest and rest[0] in "b#":
        alter += -1 if rest[0] == "b" else 1
        rest = rest[1:]
    return (step, alter, int(rest))


def n(pitch, typ, dots=0):
    return (p(pitch) if pitch else None, typ, dots)


# 実音のメロディ（1〜8小節）
MELODY = [
    [n("Bb4", "quarter"), n("D5", "quarter"), n("F5", "half")],
    [n("Eb5", "quarter"), n("D5", "quarter"), n("C5", "quarter"), n("Bb4", "quarter")],
    [n("C5", "half", 1), n("A4", "quarter")],
    [n("Bb4", "whole")],
    [n("D5", "quarter", 1), n("Eb5", "eighth"), n("F5", "quarter"), n("D5", "quarter")],
    [n("G5", "quarter"), n("F5", "quarter"), n("Eb5", "half")],
    [n("D5", "quarter"), n("C5", "quarter"), n("F4", "quarter"), n("A4", "quarter")],
    [n("Bb4", "half"), n(None, "half")],
]
MELODY_END = [n("Bb4", "whole")]

# 和音（2拍ごと）
CHORDS = [["Bb", "Bb"], ["Eb", "Bb"], ["F", "F7"], ["Bb", "Bb"], ["Bb", "Bb"], ["Eb", "Eb"], ["Bb", "F7"], ["Bb", None]]
VOICING = {
    "Alto Saxophone": {"Bb": "F4", "Eb": "G4", "F": "A4", "F7": "A4"},
    "Horn in F": {"Bb": "D4", "Eb": "Eb4", "F": "C4", "F7": "Eb4"},
    "Trombone": {"Bb": "D3", "Eb": "Eb3", "F": "C3", "F7": "Eb3"},
    "Tuba": {"Bb": "Bb1", "Eb": "Eb2", "F": "F1", "F7": "F1"},
}


def octave_up(notes):
    return [((pt[0], pt[1], pt[2] + 1) if pt else None, t, d) for (pt, t, d) in notes]


def harmony(part, measure_idx, last):
    v = VOICING[part]
    ch = CHORDS[measure_idx % 8]
    if last:
        return [n(v["Bb"], "whole")]
    out = []
    for c in ch:
        out.append(n(v[c], "half") if c else n(None, "half"))
    return out


def transpose(pitch, dia, chrom):
    s, a, o = pitch
    idx = STEPS.index(s)
    semi = o * 12 + SEMI[idx] + a + chrom
    ndi = o * 7 + idx + dia
    no, ni = divmod(ndi, 7)
    na = semi - (no * 12 + SEMI[ni])
    return (STEPS[ni], na, no)


def fifths_delta(chrom):
    d = (chrom * 7) % 12
    return d - 12 if d > 6 else d


def key_alter(fifths, step):
    if fifths > 0 and step in "FCGDAEB"[:fifths]:
        return 1
    if fifths < 0 and step in "BEADGCF"[:-fifths]:
        return -1
    return 0


ACC = {-2: "flat-flat", -1: "flat", 0: "natural", 1: "sharp", 2: "double-sharp"}


def part_music(name):
    """16小節分の実音の音符列"""
    measures = []
    for i in range(16):
        last = i == 15
        mi = i % 8
        if name == "Flute":
            mel = MELODY_END if last else MELODY[mi]
            # 前半は休み（後半から1オクターブ上でメロディ）
            measures.append(octave_up(mel) if i >= 8 else [(None, "whole", 0)])
        elif name in ("Clarinet in B♭",):
            measures.append(MELODY_END if last else MELODY[mi])
        elif name == "Trumpet in B♭":
            measures.append((MELODY_END if last else MELODY[mi]) if i >= 8 else [(None, "whole", 0)])
        else:
            measures.append(harmony(name, mi, last))
    return measures


def build():
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
           '<score-partwise version="4.0">',
           '<work><work-title>Morning Fanfare（サンプル）</work-title></work>',
           '<identification><creator type="composer">FumenLive sample</creator></identification>',
           '<part-list>']
    for i, (name, abbr, prog, dia, chrom, octc, clef) in enumerate(PARTS):
        pid = f"P{i + 1}"
        ch = i + 1 if i + 1 < 10 else i + 2
        out.append(f'<score-part id="{pid}"><part-name>{escape(name)}</part-name><part-abbreviation>{escape(abbr)}</part-abbreviation>'
                   f'<score-instrument id="{pid}-I1"><instrument-name>{escape(name)}</instrument-name></score-instrument>'
                   f'<midi-instrument id="{pid}-I1"><midi-channel>{ch}</midi-channel><midi-program>{prog}</midi-program></midi-instrument></score-part>')
    out.append('</part-list>')
    concert_fifths = -2
    for i, (name, abbr, prog, dia, chrom, octc, clef) in enumerate(PARTS):
        pid = f"P{i + 1}"
        fifths = concert_fifths - fifths_delta(chrom)
        while fifths > 7:
            fifths -= 12
        while fifths < -7:
            fifths += 12
        out.append(f'<part id="{pid}">')
        for mi, notes in enumerate(part_music(name)):
            out.append(f'<measure number="{mi + 1}">')
            if mi == 0:
                tr = ''
                if dia or chrom or octc:
                    tr = f'<transpose><diatonic>{dia}</diatonic><chromatic>{chrom}</chromatic>' + (f'<octave-change>{octc}</octave-change>' if octc else '') + '</transpose>'
                out.append(f'<attributes><divisions>{DIV}</divisions><key><fifths>{fifths}</fifths></key>'
                           f'<time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>{clef[0]}</sign><line>{clef[1]}</line></clef>{tr}</attributes>')
                if i == 0:
                    out.append('<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>112</per-minute></metronome></direction-type><sound tempo="112"/></direction>')
                out.append('<direction placement="below"><direction-type><dynamics><mf/></dynamics></direction-type><sound dynamics="93"/></direction>')
            if mi == 8:
                out.append('<direction placement="above"><direction-type><rehearsal enclosure="square">A</rehearsal></direction-type></direction>')
                out.append('<direction placement="below"><direction-type><dynamics><f/></dynamics></direction-type><sound dynamics="111"/></direction>')
            state = {}
            for pitch, typ, dots in notes:
                dur = DUR[typ] + (DUR[typ] // 2 if dots else 0)
                if pitch is None:
                    if typ == "whole":
                        out.append(f'<note><rest measure="yes"/><duration>{dur}</duration><voice>1</voice></note>')
                    else:
                        out.append(f'<note><rest/><duration>{dur}</duration><voice>1</voice><type>{typ}</type>{"<dot/>" * dots}</note>')
                    continue
                # 記譜音 = 実音を (diatonic, chromatic, octave) だけ逆に移調
                s, a, o = transpose(pitch, -(dia + 7 * octc), -(chrom + 12 * octc))
                prev = state.get((s, o), key_alter(fifths, s))
                acc = f'<accidental>{ACC[a]}</accidental>' if a != prev else ''
                state[(s, o)] = a
                alter = f'<alter>{a}</alter>' if a else ''
                out.append(f'<note><pitch><step>{s}</step>{alter}<octave>{o}</octave></pitch><duration>{dur}</duration><voice>1</voice>'
                           f'<type>{typ}</type>{"<dot/>" * dots}{acc}</note>')
            if mi == 15:
                out.append('<barline location="right"><bar-style>light-heavy</bar-style></barline>')
            out.append('</measure>')
        out.append('</part>')
    out.append('</score-partwise>')
    return "\n".join(out)


if __name__ == "__main__":
    print(build())
