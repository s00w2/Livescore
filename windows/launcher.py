# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "homr[cpu]==0.7.1",
#   "fastapi>=0.115,<1",
#   "uvicorn>=0.30,<1",
#   "python-multipart>=0.0.9",
#   "qrcode[pil]>=7.4",
# ]
# ///
"""FumenLive OMR（Windows 用）

起動するだけで、楽譜認識（OMR）サーバーの準備・起動・FumenLive の起動までを自動で行う。
ウィンドウを閉じるとすべて停止する。

  FumenLive-OMR.bat から起動される（uv が Python と必要なライブラリを自動で用意する）
  python launcher.py --nogui      … 画面なしで起動（動作確認用）
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TOOLS = HERE / ".tools"
CONFIG = TOOLS / "config.json"
DEFAULT_PORT = 7860
IS_WIN = os.name == "nt"
NO_WINDOW = 0x08000000 if IS_WIN else 0  # 子プロセスの黒い画面を出さない
CLOUDFLARED_URL = (
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
    if IS_WIN
    else "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
)
# もう1つの認識エンジン Audiveris（読み間違いを減らすため、homr と結果を比べる）
AUDIVERIS_DIR = TOOLS / "audiveris"
AUDIVERIS_RELEASES = "https://api.github.com/repos/Audiveris/audiveris/releases/latest"
AUDIVERIS_FALLBACK = "5.10.0"


# ---------------------------------------------------------------- 設定

def load_config() -> dict:
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_config(cfg: dict) -> None:
    TOOLS.mkdir(parents=True, exist_ok=True)
    CONFIG.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def normalize_app_url(url: str) -> str:
    url = url.strip().rstrip("/")
    if url and not url.startswith("http"):
        url = "https://" + url
    return url


# ---------------------------------------------------------------- 本体

def homr_command() -> str:
    """この Python 環境に入っている homr の実行ファイル"""
    name = "homr.exe" if IS_WIN else "homr"
    exe = Path(sys.executable).parent / name
    if exe.exists():
        return str(exe)
    return shutil.which("homr") or "homr"


def port_state(port: int) -> str:
    """'free' / 'ours'（FumenLive OMR が動いている）/ 'busy'（他のソフトが使用中）"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1.5) as r:
            if b'"engine"' in r.read():
                return "ours"
    except Exception:
        pass
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
            return "free"
        except OSError:
            return "busy"


class Controller:
    """GUI からも画面なしモードからも使う、処理の本体"""

    def __init__(self, log, on_state):
        self.log = log  # log(str)
        self.on_state = on_state  # on_state(key, value)
        self.cfg = load_config()
        self.port = DEFAULT_PORT
        self.server = None
        self.tunnel: subprocess.Popen | None = None
        self.public_url: str | None = None
        self.ready = False

    # ---- 起動の流れ（すべて自動） ----
    def start(self, skip_init: bool = False) -> None:
        try:
            self.on_state("status", "準備しています…")
            state = port_state(DEFAULT_PORT)
            if state == "ours":
                self.log("FumenLive OMR はすでに起動しています。")
                self.port = DEFAULT_PORT
                self.ready = True
                self.on_state("status", "✅ すでに起動しています")
                self.on_state("ready", True)
                return
            if state == "busy":
                self.port = next(p for p in range(DEFAULT_PORT + 1, DEFAULT_PORT + 50) if port_state(p) == "free")
                self.log(f"ポート {DEFAULT_PORT} は使用中のため {self.port} を使います。")
            if not skip_init:
                self.init_models()
            self.start_server()
            # Audiveris はサーバーを動かしたまま裏で準備する（準備できたら自動で使われる）
            if not getattr(self, "no_audiveris", False):
                threading.Thread(target=self.setup_audiveris, daemon=True).start()
            self.ready = True
            self.on_state("status", "✅ 準備完了（このウィンドウを開いている間だけ動きます）")
            self.on_state("ready", True)
            if IS_WIN and not self.cfg.get("shortcut_done"):
                self.create_shortcut()
        except Exception as e:  # noqa: BLE001
            self.on_state("status", "❌ 起動できませんでした")
            self.log(f"エラー: {e}")
            self.on_state("error", str(e))

    def init_models(self) -> None:
        """認識モデルをダウンロード（初回のみ。2回目以降はすぐ終わる）"""
        self.on_state("status", "認識モデルを確認しています…（初回は数分かかります）")
        cmd = [homr_command(), "--init"]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
        assert proc.stdout
        for line in proc.stdout:
            line = line.strip()
            if line:
                self.log(line)
        if proc.wait() != 0:
            raise RuntimeError("認識モデルの準備に失敗しました（インターネット接続を確認してください）")

    def start_server(self) -> None:
        os.environ["HOMR_CMD"] = os.environ.get("HOMR_CMD") or homr_command()
        sys.path.insert(0, str(ROOT / "omr-server"))
        import uvicorn  # noqa: PLC0415
        import app as omr_app  # noqa: PLC0415

        config = uvicorn.Config(omr_app.app, host="127.0.0.1", port=self.port, log_level="warning")
        self.server = uvicorn.Server(config)
        threading.Thread(target=self.server.run, daemon=True).start()
        for _ in range(100):
            if port_state(self.port) == "ours":
                self.log(f"OMR サーバーを起動しました: http://localhost:{self.port}")
                return
            time.sleep(0.2)
        raise RuntimeError("OMR サーバーが起動しませんでした")

    # ---- Audiveris（任意・自動） ----
    def setup_audiveris(self) -> None:
        try:
            if os.environ.get("AUDIVERIS_CMD"):
                return
            exe = next(AUDIVERIS_DIR.rglob("Audiveris.exe"), None) if AUDIVERIS_DIR.exists() else None
            if exe is None:
                sys.path.insert(0, str(ROOT / "omr-server"))
                import app as omr_app  # noqa: PLC0415

                found = omr_app.find_audiveris()  # PC にインストール済みならそれを使う
                if found:
                    self.log(f"Audiveris を使います: {found}")
                    self.on_state("audiveris", True)
                    return
            if exe is None and IS_WIN:
                failed = self.cfg.get("audiveris_failed", 0)
                if time.time() - failed < 7 * 86400:
                    return  # 失敗したら 1 週間は試さない
                exe = self.install_audiveris()
            if exe:
                os.environ["AUDIVERIS_CMD"] = str(exe)
                self.log("Audiveris も使って、2つの方法で読み取って比べます（読み間違いが減ります）")
                self.on_state("audiveris", True)
        except Exception as e:  # noqa: BLE001
            self.log(f"Audiveris は使えませんでした（homr だけで読み取ります）: {e}")
            self.cfg["audiveris_failed"] = time.time()
            save_config(self.cfg)

    def install_audiveris(self) -> Path | None:
        self.log("読み取り精度を上げるため、Audiveris（約70MB・初回のみ）を準備しています…")
        url = None
        try:
            with urllib.request.urlopen(urllib.request.Request(AUDIVERIS_RELEASES, headers={"User-Agent": "FumenLive-OMR"}), timeout=20) as r:
                assets = json.load(r).get("assets", [])
            names = [(a["name"], a["browser_download_url"]) for a in assets]
            for want in ("windowsConsole-x86_64.msi", "windows-x86_64.msi"):
                url = next((u for n, u in names if n.endswith(want)), None)
                if url:
                    break
        except Exception:  # noqa: BLE001
            url = None
        if not url:
            v = AUDIVERIS_FALLBACK
            url = f"https://github.com/Audiveris/audiveris/releases/download/{v}/Audiveris-{v}-windowsConsole-x86_64.msi"
        TOOLS.mkdir(parents=True, exist_ok=True)
        msi = TOOLS / "audiveris.msi"
        urllib.request.urlretrieve(url, msi)
        # インストールせずにフォルダへ展開する（管理者権限・PC の設定変更なし）
        AUDIVERIS_DIR.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            ["msiexec", "/a", str(msi), "/qn", f"TARGETDIR={AUDIVERIS_DIR}"],
            capture_output=True, text=True, creationflags=NO_WINDOW, timeout=900,
        )
        msi.unlink(missing_ok=True)
        exe = next(AUDIVERIS_DIR.rglob("Audiveris.exe"), None)
        if exe is None:
            raise RuntimeError(f"展開に失敗しました (code {proc.returncode})")
        self.log("Audiveris の準備ができました")
        return exe

    # ---- FumenLive を開く ----
    def app_link(self, server_url: str | None = None) -> str | None:
        app = normalize_app_url(self.cfg.get("app_url", ""))
        if not app:
            return None
        server_url = server_url or (None if self.port == DEFAULT_PORT else f"http://localhost:{self.port}")
        return f"{app}/?omr={server_url}" if server_url else app

    def open_app(self) -> bool:
        link = self.app_link()
        if not link:
            return False
        webbrowser.open(link)
        return True

    def set_app_url(self, url: str) -> None:
        self.cfg["app_url"] = normalize_app_url(url)
        save_config(self.cfg)

    # ---- iPad・スマホから使う（必要なときだけ） ----
    def start_tunnel(self) -> str:
        if self.public_url and self.tunnel and self.tunnel.poll() is None:
            return self.public_url
        exe = TOOLS / ("cloudflared.exe" if IS_WIN else "cloudflared")
        if not exe.exists():
            self.log("インターネット経由で使うための部品（cloudflared）をダウンロードしています…")
            TOOLS.mkdir(parents=True, exist_ok=True)
            tmp = exe.with_suffix(".download")
            urllib.request.urlretrieve(CLOUDFLARED_URL, tmp)
            tmp.replace(exe)
            if not IS_WIN:
                exe.chmod(0o755)
        self.tunnel = subprocess.Popen(
            [str(exe), "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{self.port}"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
            creationflags=NO_WINDOW,
        )
        assert self.tunnel.stdout
        deadline = time.time() + 60
        url = None
        for line in self.tunnel.stdout:
            m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
            if m:
                url = m.group(0)
                break
            if time.time() > deadline:
                break
        if not url:
            self.stop_tunnel()
            raise RuntimeError("インターネット経由の接続を作れませんでした。もう一度お試しください")
        threading.Thread(target=lambda: [None for _ in self.tunnel.stdout], daemon=True).start()  # type: ignore[union-attr]
        # つながるまで少し待つ
        for _ in range(20):
            try:
                urllib.request.urlopen(url + "/health", timeout=4)
                break
            except Exception:
                time.sleep(1.5)
        self.public_url = url
        self.log(f"iPad・スマホ用の接続: {url}")
        return url

    def stop_tunnel(self) -> None:
        if self.tunnel and self.tunnel.poll() is None:
            self.tunnel.terminate()
        self.tunnel = None
        self.public_url = None

    def stop(self) -> None:
        self.stop_tunnel()
        if self.server:
            self.server.should_exit = True

    # ---- デスクトップにショートカット（初回のみ） ----
    def create_shortcut(self) -> None:
        bat = HERE / "FumenLive-OMR.bat"
        if not bat.exists():
            return
        ps = (
            "$s=(New-Object -ComObject WScript.Shell);"
            "$d=[Environment]::GetFolderPath('Desktop');"
            "$l=$s.CreateShortcut((Join-Path $d 'FumenLive OMR.lnk'));"
            f"$l.TargetPath='{bat}';$l.WorkingDirectory='{HERE}';"
            "$l.IconLocation='imageres.dll,103';$l.Description='FumenLive OMR（楽譜読み取り）';$l.Save()"
        )
        try:
            subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=30,
                           creationflags=NO_WINDOW)
            self.cfg["shortcut_done"] = True
            save_config(self.cfg)
            self.log("デスクトップに「FumenLive OMR」のショートカットを作りました。")
        except Exception:
            pass


# ---------------------------------------------------------------- 画面

def run_gui() -> None:
    import tkinter as tk  # noqa: PLC0415
    from tkinter import messagebox, scrolledtext, simpledialog  # noqa: PLC0415

    root = tk.Tk()
    root.title("FumenLive OMR")
    root.geometry("560x620")
    root.minsize(460, 480)
    events: queue.Queue = queue.Queue()

    font = ("Yu Gothic UI", 11) if IS_WIN else ("TkDefaultFont", 11)
    big = ("Yu Gothic UI", 14, "bold") if IS_WIN else ("TkDefaultFont", 14, "bold")

    tk.Label(root, text="🎺 FumenLive OMR", font=big).pack(pady=(14, 2))
    tk.Label(root, text="楽譜（PDF・写真）を読み取るためのアプリです。開いている間だけ動きます。", font=font).pack()
    status = tk.Label(root, text="準備しています…", font=font, fg="#2563eb")
    status.pack(pady=8)

    btns = tk.Frame(root)
    btns.pack(pady=4)
    open_btn = tk.Button(btns, text="FumenLive を開く", font=font, width=18, state="disabled")
    open_btn.grid(row=0, column=0, padx=6)
    ipad_btn = tk.Button(btns, text="iPad・スマホから使う", font=font, width=18, state="disabled")
    ipad_btn.grid(row=0, column=1, padx=6)

    qr_frame = tk.Frame(root)
    qr_frame.pack(pady=4)
    qr_label = tk.Label(qr_frame)
    qr_label.pack()
    qr_text = tk.Label(qr_frame, font=font, wraplength=520, justify="center")
    qr_text.pack()

    logbox = scrolledtext.ScrolledText(root, height=10, font=("Consolas", 9) if IS_WIN else None, state="disabled")
    logbox.pack(fill="both", expand=True, padx=10, pady=(6, 10))

    def log(msg: str) -> None:
        events.put(("log", msg))

    def on_state(key: str, value) -> None:
        events.put((key, value))

    ctl = Controller(log, on_state)

    def ask_app_url() -> bool:
        url = simpledialog.askstring(
            "FumenLive の URL",
            "FumenLive を公開した URL を入力してください（1回だけ）\n例: https://xxxx.pages.dev",
            parent=root,
        )
        if not url:
            return False
        ctl.set_app_url(url)
        return True

    def do_open() -> None:
        if not ctl.cfg.get("app_url") and not ask_app_url():
            return
        ctl.open_app()

    def do_ipad() -> None:
        if not ctl.cfg.get("app_url") and not ask_app_url():
            return
        ipad_btn.configure(state="disabled", text="接続しています…")

        def work():
            try:
                url = ctl.start_tunnel()
                events.put(("qr", ctl.app_link(url)))
            except Exception as e:  # noqa: BLE001
                events.put(("error", str(e)))
                events.put(("ipad_btn", True))

        threading.Thread(target=work, daemon=True).start()

    open_btn.configure(command=do_open)
    ipad_btn.configure(command=do_ipad)

    def pump() -> None:
        try:
            while True:
                key, value = events.get_nowait()
                if key == "log":
                    logbox.configure(state="normal")
                    logbox.insert("end", value + "\n")
                    logbox.see("end")
                    logbox.configure(state="disabled")
                elif key == "status":
                    status.configure(text=value)
                elif key == "ready":
                    open_btn.configure(state="normal")
                    ipad_btn.configure(state="normal")
                    # 起動したら自動で FumenLive を開く（URL を知っている場合）
                    if ctl.cfg.get("auto_open", True) and ctl.cfg.get("app_url"):
                        ctl.open_app()
                elif key == "ipad_btn":
                    ipad_btn.configure(state="normal", text="iPad・スマホから使う")
                elif key == "qr":
                    show_qr(value)
                elif key == "error":
                    messagebox.showerror("FumenLive OMR", value, parent=root)
        except queue.Empty:
            pass
        root.after(100, pump)

    def show_qr(link: str) -> None:
        import qrcode  # noqa: PLC0415
        from PIL import ImageTk  # noqa: PLC0415

        img = qrcode.make(link, box_size=6, border=2).get_image()
        photo = ImageTk.PhotoImage(img)
        qr_label.configure(image=photo)
        qr_label.image = photo  # 参照を保持
        qr_text.configure(text="iPad・スマホのカメラでこの QR コードを読み取ってください。\n"
                               "FumenLive が開き、読み取り機能が自動で使えるようになります。")
        ipad_btn.configure(text="接続中（閉じると終了）")

    def on_close() -> None:
        ctl.stop()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    threading.Thread(target=ctl.start, daemon=True).start()
    root.after(100, pump)
    root.mainloop()


def run_nogui(args) -> None:
    def log(msg):
        print(msg, flush=True)

    def on_state(key, value):
        if key in ("status", "error"):
            print(f"[{key}] {value}", flush=True)

    ctl = Controller(log, on_state)
    ctl.no_audiveris = args.no_audiveris
    if args.app_url:
        ctl.set_app_url(args.app_url)
    ctl.start(skip_init=args.skip_init)
    if not ctl.ready:
        sys.exit(1)
    if args.tunnel:
        print("PUBLIC", ctl.app_link(ctl.start_tunnel()), flush=True)
    print(f"READY http://localhost:{ctl.port}", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        ctl.stop()


def main() -> None:
    ap = argparse.ArgumentParser(description="FumenLive OMR")
    ap.add_argument("--nogui", action="store_true", help="画面なしで起動")
    ap.add_argument("--skip-init", action="store_true", help="モデルの確認を省略（動作確認用）")
    ap.add_argument("--tunnel", action="store_true", help="（画面なし）iPad 用の接続も作る")
    ap.add_argument("--app-url", help="FumenLive の URL を設定")
    ap.add_argument("--no-audiveris", action="store_true", help="Audiveris を使わない（homr だけで読み取る）")
    args = ap.parse_args()
    if args.nogui:
        run_nogui(args)
    else:
        run_gui()


if __name__ == "__main__":
    main()
