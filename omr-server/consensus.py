"""複数の認識結果（エンジン・前処理の違い）を小節ごとに比べて、いちばん確かなものを選ぶ

- 拍の数が拍子と合っている小節を優先
- 3つ以上の結果があれば多数決
- 結果が食い違った小節は「要確認」として報告する
"""
from __future__ import annotations

import copy
import xml.etree.ElementTree as ET
from collections import Counter
from dataclasses import dataclass, field
from fractions import Fraction

STEP_SEMI = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
CONTENT_TAGS = {"note", "backup", "forward"}


def _txt(el: ET.Element | None, path: str, default: str | None = None) -> str | None:
    if el is None:
        return default
    c = el.find(path)
    return c.text.strip() if c is not None and c.text else default


@dataclass
class MeasureInfo:
    el: ET.Element
    divisions: int
    expected: Fraction  # 拍子からの小節の長さ（4分音符 = 1）
    fifths: int
    time: str
    voices: dict = field(default_factory=dict)  # voice -> 長さ
    events: tuple = ()
    has_notes: bool = False

    @property
    def valid(self) -> bool:
        if not self.has_notes:
            return False
        return all(v == self.expected for v in self.voices.values())

    @property
    def signature(self) -> str:
        return repr(self.events)


@dataclass
class Candidate:
    name: str
    tree: ET.ElementTree
    parts: list  # list[list[MeasureInfo]]
    staves: list  # list[int]

    @property
    def measure_count(self) -> int:
        return max((len(p) for p in self.parts), default=0)

    def valid_ratio(self) -> float:
        total = sum(len(p) for p in self.parts)
        if not total:
            return 0.0
        return sum(1 for p in self.parts for m in p if m.valid) / total


def analyze(name: str, xml: str) -> Candidate | None:
    try:
        root = ET.fromstring(xml.encode("utf-8") if isinstance(xml, str) else xml)
    except ET.ParseError:
        return None
    if root.tag == "score-timewise":
        return None  # homr / Audiveris は partwise を出す
    parts = []
    staves = []
    for part in root.findall("part"):
        divisions = 1
        beats, beat_type = 4, 4
        fifths = 0
        nstaves = 1
        infos = []
        for m in part.findall("measure"):
            for a in m.findall("attributes"):
                divisions = int(_txt(a, "divisions", str(divisions)) or divisions) or 1
                t = a.find("time")
                if t is not None and _txt(t, "beats"):
                    try:
                        beats = int((_txt(t, "beats") or "4").split("+")[0])
                        beat_type = int(_txt(t, "beat-type", "4") or 4)
                    except ValueError:
                        pass
                k = a.find("key")
                if k is not None and _txt(k, "fifths") is not None:
                    try:
                        fifths = int(_txt(k, "fifths") or 0)
                    except ValueError:
                        pass
                st = _txt(a, "staves")
                if st:
                    nstaves = int(st)
            info = MeasureInfo(m, divisions, Fraction(beats * 4, beat_type), fifths, f"{beats}/{beat_type}")
            pos = Fraction(0)
            ends: dict = {}
            events = []
            last_onset = Fraction(0)
            for c in m:
                if c.tag == "backup":
                    pos -= Fraction(int(_txt(c, "duration", "0") or 0), divisions)
                elif c.tag == "forward":
                    pos += Fraction(int(_txt(c, "duration", "0") or 0), divisions)
                elif c.tag == "note":
                    if c.find("grace") is not None or c.find("cue") is not None:
                        continue
                    dur = Fraction(int(_txt(c, "duration", "0") or 0), divisions)
                    voice = _txt(c, "voice", "1")
                    staff = _txt(c, "staff", "1")
                    chord = c.find("chord") is not None
                    onset = last_onset if chord else pos
                    p = c.find("pitch")
                    if p is not None:
                        midi = (int(_txt(p, "octave", "4") or 4) + 1) * 12 + STEP_SEMI.get(_txt(p, "step", "C") or "C", 0) + int(float(_txt(p, "alter", "0") or 0))
                        info.has_notes = True
                    else:
                        midi = -1  # 休符・打楽器
                        if c.find("unpitched") is not None:
                            info.has_notes = True
                    if c.find("rest") is not None:
                        info.has_notes = True
                    events.append((staff, onset, midi, dur))
                    if not chord:
                        last_onset = pos
                        pos += dur
                        ends[voice] = max(ends.get(voice, Fraction(0)), pos)
            info.voices = ends
            info.events = tuple(sorted(events))
            infos.append(info)
        parts.append(infos)
        staves.append(nstaves)
    return Candidate(name, ET.ElementTree(root), parts, staves)


def _replace_content(target: MeasureInfo, source: MeasureInfo) -> bool:
    """target の小節の音符を source のものに入れ替える（divisions を合わせる）"""
    factor = Fraction(target.divisions, source.divisions)
    new_items = []
    for c in source.el:
        if c.tag not in CONTENT_TAGS:
            continue
        nc = copy.deepcopy(c)
        d = nc.find("duration")
        if d is not None and d.text:
            v = Fraction(int(d.text.strip())) * factor
            if v.denominator != 1:
                return False
            d.text = str(v.numerator)
        new_items.append(nc)
    keep_front = [c for c in target.el if c.tag in ("attributes", "print", "direction", "sound")]
    keep_back = [c for c in target.el if c.tag == "barline" and c.get("location") != "left"]
    keep_left = [c for c in target.el if c.tag == "barline" and c.get("location") == "left"]
    for c in list(target.el):
        target.el.remove(c)
    for c in keep_left + keep_front + new_items + keep_back:
        target.el.append(c)
    return True


@dataclass
class Result:
    xml: str
    engines: list
    base: str
    replaced: int
    uncertain: list  # [part, measure]
    aligned: bool
    valid_ratio: float


def combine(results: list[tuple[str, str]]) -> Result | None:
    """results: [(エンジン名, MusicXML)]"""
    cands = [c for c in (analyze(n, x) for n, x in results) if c is not None and c.parts]
    if not cands:
        return None
    # 基準：拍が合っている小節の割合が高いもの（同じなら先に渡したもの）
    base = max(cands, key=lambda c: (round(c.valid_ratio(), 3), -cands.index(c)))
    others = [c for c in cands if c is not base]
    aligned = [
        c for c in others
        if len(c.parts) == len(base.parts) and c.staves == base.staves and all(len(a) == len(b) for a, b in zip(c.parts, base.parts))
    ]
    replaced = 0
    uncertain: list = []
    for pi, measures in enumerate(base.parts):
        for mi, bm in enumerate(measures):
            versions = [bm] + [c.parts[pi][mi] for c in aligned]
            sig_counts = Counter(v.signature for v in versions)
            # 調号・拍子の食い違いも要確認
            attr_disagree = len({(v.fifths, v.time) for v in versions}) > 1
            if len(versions) == 1:
                if not bm.valid:
                    uncertain.append([pi, mi])
                continue
            if len(sig_counts) == 1:
                # 全員一致
                if not bm.valid or attr_disagree:
                    uncertain.append([pi, mi])
                continue
            top_sig, top_n = sig_counts.most_common(1)[0]
            choice = bm
            majority = [v for v in versions if v.signature == top_sig]
            if top_n >= 2 and top_n > sig_counts[bm.signature] and majority[0].valid:
                choice = majority[0]
            elif not bm.valid:
                valid = [v for v in versions if v.valid]
                if valid:
                    choice = valid[0]
            agree = sig_counts[choice.signature]
            if choice is not bm and _replace_content(bm, choice):
                replaced += 1
            # 過半数が同じ結果で、拍も合っていれば確認は不要。それ以外は確認してもらう
            if not (agree * 2 > len(versions) and choice.valid and not attr_disagree):
                uncertain.append([pi, mi])
    xml = ET.tostring(base.tree.getroot(), encoding="unicode")
    return Result(
        xml='<?xml version="1.0" encoding="UTF-8"?>\n' + xml,
        engines=[c.name for c in cands],
        base=base.name,
        replaced=replaced,
        uncertain=uncertain,
        aligned=bool(aligned),
        valid_ratio=round(base.valid_ratio(), 3),
    )
