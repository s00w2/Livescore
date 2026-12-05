"""FumenLive 用 OMR サーバー（homr を HTTP から使えるようにする薄いラッパー）

エンドポイント
  GET  /health          … 動作確認（使える認識エンジンも返す）
  POST /jobs            … 画像（PNG/JPEG）と mode（accurate / fast）を送るとジョブ ID を返す
  GET  /jobs/{id}       … 状態（queued / running / done / error）と、完了時は MusicXML と確認が必要な小節

読み間違いを減らすため、精度優先（accurate）では 1 ページを
  1. homr（元の画像）  2. homr（影・傾き・ノイズを取った画像）  3. Audiveris（入っていれば）
で読み、小節ごとに比べて多数決・拍の数の検査で一番確かなものを選ぶ（consensus.py）。

CPU で 1 ページ数十秒〜数分かかるため、HTTP 接続を待たせずにジョブ方式にしている。
処理は 1 つずつ順番に行う（無料の CPU 環境でメモリを使いすぎないように）。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from importlib import metadata
from pathlib import Path

import zipfile

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

import consensus
import preprocess

HOMR_CMD = os.environ.get("HOMR_CMD", "homr")
HOMR_ARGS = os.environ.get("HOMR_ARGS", "").split()
AUDIVERIS_TIMEOUT = int(os.environ.get("AUDIVERIS_TIMEOUT", "600"))
TIMEOUT_SEC = int(os.environ.get("OMR_TIMEOUT", "900"))
MAX_BYTES = int(os.environ.get("OMR_MAX_BYTES", str(25 * 1024 * 1024)))
KEEP_SEC = int(os.environ.get("OMR_KEEP_SEC", "3600"))
MAX_QUEUE = int(os.environ.get("OMR_MAX_QUEUE", "50"))
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]

app = FastAPI(title="FumenLive OMR server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)



@app.middleware("http")
async def private_network_access(request, call_next):
    """https の公開サイトから http://localhost を呼ぶとき、Chrome/Edge が求める許可ヘッダーを付ける"""
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network"):
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


WORK = Path(tempfile.mkdtemp(prefix="omr-"))
jobs: "OrderedDict[str, dict]" = OrderedDict()
lock = threading.Lock()
wake = threading.Event()


def find_audiveris() -> str | None:
    """Audiveris（もう1つの認識エンジン・任意）の場所"""
    env = os.environ.get("AUDIVERIS_CMD")
    if env:
        return env if Path(env).exists() or shutil.which(env) else None
    for name in ("audiveris", "Audiveris"):
        w = shutil.which(name)
        if w:
            return w
    candidates = []
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if base:
            candidates += [Path(base) / "Audiveris" / "Audiveris.exe", Path(base) / "Programs" / "Audiveris" / "Audiveris.exe"]
    candidates += [Path("/opt/audiveris/bin/Audiveris"), Path("/Applications/Audiveris.app/Contents/MacOS/Audiveris")]
    for c in candidates:
        if c.exists():
            return str(c)
    return None


def engines() -> list[str]:
    out = ["homr"]
    if find_audiveris():
        out.append("audiveris")
    return out


def homr_version() -> str:
    try:
        return metadata.version("homr")
    except metadata.PackageNotFoundError:
        return "unknown"


@app.get("/health")
def health():
    with lock:
        waiting = sum(1 for j in jobs.values() if j["status"] in ("queued", "running"))
    return {
        "status": "ok",
        "engine": "homr",
        "version": homr_version(),
        "engines": engines(),
        "preprocess": preprocess.available(),
        "queue": waiting,
    }


@app.post("/jobs")
async def create_job(file: UploadFile = File(...), mode: str = Form("accurate")):
    data = await file.read()
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "ファイルが大きすぎます")
    if not (data[:8] == b"\x89PNG\r\n\x1a\n" or data[:3] == b"\xff\xd8\xff"):
        raise HTTPException(415, "PNG または JPEG の画像を送ってください")
    with lock:
        waiting = sum(1 for j in jobs.values() if j["status"] in ("queued", "running"))
        if waiting >= MAX_QUEUE:
            raise HTTPException(503, "混雑しています。しばらくしてから試してください")
        job_id = uuid.uuid4().hex
        job_dir = WORK / job_id
        job_dir.mkdir()
        ext = ".png" if data[:4] == b"\x89PNG" else ".jpg"
        img = job_dir / ("page" + ext)
        img.write_bytes(data)
        jobs[job_id] = {
            "status": "queued",
            "image": str(img),
            "created": time.time(),
            "mode": "fast" if mode == "fast" else "accurate",
            "stage": "",
        }
    wake.set()
    return {"id": job_id}


@app.get("/jobs/{job_id}")
def get_job(job_id: str):
    with lock:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(404, "ジョブが見つかりません（期限切れの可能性があります）")
        out = {"status": job["status"]}
        if job["status"] == "queued":
            queued = [k for k, j in jobs.items() if j["status"] == "queued"]
            out["position"] = queued.index(job_id) + 1
        if job["status"] == "running":
            out["stage"] = job.get("stage", "")
        if job["status"] == "done":
            out["musicxml"] = job["musicxml"]
            out["report"] = job.get("report", {})
        if job["status"] == "error":
            out["error"] = job.get("error", "")
        return out


def run_homr(image: str) -> str:
    cmd = [HOMR_CMD, *HOMR_ARGS, image]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT_SEC)
    xml_path = Path(image).with_suffix(".musicxml")
    if proc.returncode != 0 or not xml_path.exists():
        tail = (proc.stderr or proc.stdout or "")[-800:]
        raise RuntimeError(f"homr が失敗しました (code {proc.returncode}): {tail}")
    return xml_path.read_text(encoding="utf-8")


def read_mxl(path: Path) -> str:
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        root = None
        if "META-INF/container.xml" in names:
            import re

            m = re.search(r'full-path="([^"]+)"', z.read("META-INF/container.xml").decode("utf-8", "replace"))
            root = m.group(1) if m else None
        if not root:
            root = next(n for n in names if n.lower().endswith((".xml", ".musicxml")) and not n.startswith("META-INF"))
        return z.read(root).decode("utf-8")


def run_audiveris(image: str) -> str:
    exe = find_audiveris()
    if not exe:
        raise RuntimeError("Audiveris が見つかりません")
    out = Path(image).parent / "audiveris-out"
    out.mkdir(exist_ok=True)
    cmd = [exe, "-batch", "-transcribe", "-export", "-output", str(out), "--", image]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=AUDIVERIS_TIMEOUT)
    found = sorted(out.rglob("*.mxl")) + sorted(p for p in out.rglob("*.xml") if p.name != "container.xml") + sorted(out.rglob("*.musicxml"))
    if not found:
        tail = (proc.stderr or proc.stdout or "")[-800:]
        raise RuntimeError(f"Audiveris が失敗しました (code {proc.returncode}): {tail}")
    # 複数の楽章に分かれた場合は最初のもの
    f = found[0]
    return read_mxl(f) if f.suffix == ".mxl" else f.read_text(encoding="utf-8")


def recognize(job: dict) -> tuple[str, dict]:
    """1 ページを読み取る。精度優先なら複数の方法で読んで小節ごとに比べる"""
    image = job["image"]
    results: list[tuple[str, str]] = []
    errors: list[str] = []
    steps: list[tuple[str, object]] = [("homr", lambda: run_homr(image))]
    if job.get("mode") != "fast":
        if preprocess.available():
            cleaned = str(Path(image).parent / "clean" / "page.png")

            def cleaned_homr() -> str:
                info = preprocess.clean_image(image, cleaned)
                if not info.get("done"):
                    raise RuntimeError("前処理できませんでした")
                return run_homr(cleaned)

            steps.append(("homr+補正", cleaned_homr))
        if find_audiveris():
            steps.append(("audiveris", lambda: run_audiveris(image)))
    for i, (name, fn) in enumerate(steps):
        job["stage"] = f"{name} で読み取り中（{i + 1}/{len(steps)}）"
        try:
            results.append((name, fn()))  # type: ignore[operator]
        except Exception as e:  # noqa: BLE001
            errors.append(f"{name}: {e}")
    if not results:
        raise RuntimeError(" / ".join(errors) or "認識できませんでした")
    job["stage"] = "結果を比べています"
    combined = consensus.combine(results)
    if combined is None:
        return results[0][1], {"engines": [results[0][0]], "errors": errors}
    report = {
        "engines": combined.engines,
        "base": combined.base,
        "replaced": combined.replaced,
        "uncertain": combined.uncertain,
        "aligned": combined.aligned,
        "validRatio": combined.valid_ratio,
        "errors": errors,
    }
    return combined.xml, report


def worker():
    while True:
        wake.wait(timeout=30)
        wake.clear()
        while True:
            with lock:
                job_id = next((k for k, j in jobs.items() if j["status"] == "queued"), None)
                if job_id is None:
                    break
                jobs[job_id]["status"] = "running"
                job = jobs[job_id]
                image = job["image"]
            try:
                xml, report = recognize(job)
                result = {"status": "done", "musicxml": xml, "report": report}
            except Exception as e:  # noqa: BLE001
                result = {"status": "error", "error": str(e)}
            with lock:
                jobs[job_id].update(result)
                jobs[job_id]["finished"] = time.time()
            shutil.rmtree(Path(image).parent, ignore_errors=True)
        cleanup()


def cleanup():
    now = time.time()
    with lock:
        old = [k for k, j in jobs.items() if j.get("finished") and now - j["finished"] > KEEP_SEC]
        for k in old:
            jobs.pop(k, None)


threading.Thread(target=worker, daemon=True).start()
