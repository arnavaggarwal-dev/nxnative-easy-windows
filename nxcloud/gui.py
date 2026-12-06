"""The desktop app (Tk, so it runs unchanged on Windows and Linux)."""
from __future__ import annotations

import os
import queue
import shutil
import sys
import threading
import time
import tkinter as tk
import webbrowser
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from . import VERSION, catalog, pipeline
from .cli import resolve_token
from .config import Config, State, gh_cli_token
from .ghapi import Cancelled, GitHub, GitHubError
from .pipeline import AmbiguousGame, BuildError, Ctx, Job

BG, CARD, TEXT, MUTED = "#f3f4f6", "#ffffff", "#111827", "#6b7280"
ACCENT, ACCENT_DK, OK, ERR, LINE = "#2563eb", "#1d4ed8", "#15803d", "#b91c1c", "#e5e7eb"
TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo,workflow&description=nxnative+Easy+Cloud"


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("nxnative Easy Cloud")
        self.geometry("940x1000")
        self.minsize(840, 860)
        self.configure(bg=BG)
        self.cfg = Config.load()
        self.state_store = State()
        self.events: queue.Queue = queue.Queue()
        self.worker: threading.Thread | None = None
        self.ctx: Ctx | None = None
        self.scan_seq = 0
        self.scan_after = None
        self.title_choice = ""
        self.scan_ok = False
        self._style()
        self._build_ui()
        self._load_into_ui()
        self.protocol("WM_DELETE_WINDOW", self._close)
        self.after(100, self._poll)
        self._schedule_scan(0)
        if self._resumable():
            self.log(f"A build is in progress ({self.state_store.get().get('title', '')}). Use “Resume” to continue.")

    # ------------------------------------------------------------ styling --
    def _style(self):
        st = ttk.Style(self)
        st.theme_use("clam")
        base = ("Segoe UI" if sys.platform == "win32" else "DejaVu Sans" if sys.platform.startswith("linux") else "Helvetica")
        self.f = {"n": (base, 10), "b": (base, 10, "bold"), "h": (base, 20, "bold"), "s": (base, 9), "c": (base, 11, "bold"),
                  "m": ("Consolas" if sys.platform == "win32" else "DejaVu Sans Mono", 9)}
        st.configure(".", background=BG, foreground=TEXT, font=self.f["n"], fieldbackground=CARD, bordercolor=LINE)
        st.configure("Card.TFrame", background=CARD, relief="flat")
        st.configure("Card.TLabel", background=CARD)
        st.configure("Muted.TLabel", background=CARD, foreground=MUTED, font=self.f["s"])
        st.configure("Head.TLabel", background=CARD, font=self.f["c"])
        st.configure("TEntry", padding=6, bordercolor=LINE, lightcolor=LINE, darkcolor=LINE)
        st.configure("TCombobox", padding=5)
        st.configure("TButton", padding=(12, 6), background="#e5e7eb", bordercolor="#d1d5db", focuscolor=BG)
        st.map("TButton", background=[("active", "#d1d5db"), ("disabled", "#f3f4f6")], foreground=[("disabled", "#9ca3af")])
        st.configure("Accent.TButton", background=ACCENT, foreground="white", font=self.f["b"], padding=(18, 9), bordercolor=ACCENT)
        st.map("Accent.TButton", background=[("active", ACCENT_DK), ("disabled", "#93c5fd")], foreground=[("disabled", "white")])
        st.configure("Link.TButton", background=CARD, foreground=ACCENT, bordercolor=CARD, lightcolor=CARD, darkcolor=CARD, borderwidth=0, relief="flat", padding=(2, 2))
        st.map("Link.TButton", background=[("active", CARD)], foreground=[("active", ACCENT_DK)])
        st.configure("Horizontal.TProgressbar", troughcolor=LINE, background=ACCENT, bordercolor=LINE, lightcolor=ACCENT, darkcolor=ACCENT)

    def card(self, parent, title, step):
        outer = ttk.Frame(parent, style="Card.TFrame", padding=(18, 14))
        outer.pack(fill="x", pady=(0, 10))
        head = ttk.Frame(outer, style="Card.TFrame")
        head.pack(fill="x", pady=(0, 8))
        tk.Label(head, text=str(step), bg=ACCENT, fg="white", font=self.f["b"], width=2).pack(side="left")
        ttk.Label(head, text=title, style="Head.TLabel").pack(side="left", padx=10)
        body = ttk.Frame(outer, style="Card.TFrame")
        body.pack(fill="x")
        body.columnconfigure(1, weight=1)
        body.columnconfigure(2, minsize=190)
        return outer, head, body

    # --------------------------------------------------------------- UI ----
    def _build_ui(self):
        root = ttk.Frame(self, padding=(22, 16))
        root.pack(fill="both", expand=True)
        top = ttk.Frame(root)
        top.pack(fill="x", pady=(0, 12))
        ttk.Label(top, text="nxnative Easy Cloud", font=self.f["h"]).pack(side="left")
        ttk.Label(top, text=f"v{VERSION} · iPhone IPAs without a Mac", foreground=MUTED).pack(side="left", padx=14, pady=(8, 0))

        # 1 GitHub
        self.v_token = tk.StringVar()
        self.v_acct = tk.StringVar(value="Not connected")
        self.v_owner = tk.StringVar()
        self.v_runner = tk.StringVar()
        self.v_build = tk.StringVar()
        _, head, b = self.card(root, "GitHub", 1)
        ttk.Label(b, text="Access token", style="Card.TLabel").grid(row=0, column=0, sticky="w", pady=3)
        self.e_token = ttk.Entry(b, textvariable=self.v_token, show="•")
        self.e_token.grid(row=0, column=1, sticky="ew", padx=8)
        btns = ttk.Frame(b, style="Card.TFrame")
        btns.grid(row=0, column=2, sticky="e")
        self.b_gh = ttk.Button(btns, text="Use GitHub CLI login", command=self._use_gh)
        self.b_gh.pack(side="left", padx=(0, 6))
        ttk.Button(btns, text="Connect", command=self._connect).pack(side="left")
        self.l_acct = ttk.Label(b, textvariable=self.v_acct, style="Muted.TLabel")
        self.l_acct.grid(row=1, column=1, sticky="w", padx=8)
        ttk.Button(b, text="Create a token on GitHub ↗", style="Link.TButton",
                   command=lambda: webbrowser.open(TOKEN_URL)).grid(row=1, column=2, sticky="e")
        self.adv_open = tk.BooleanVar(value=False)
        self.adv = ttk.Frame(b, style="Card.TFrame")
        self.adv.columnconfigure(1, weight=1)
        for i, (lab, var) in enumerate((("Account / organisation", self.v_owner), ("Runner repository (public)", self.v_runner),
                                        ("Storage repository (private)", self.v_build))):
            ttk.Label(self.adv, text=lab, style="Card.TLabel").grid(row=i, column=0, sticky="w", pady=2)
            ttk.Entry(self.adv, textvariable=var).grid(row=i, column=1, sticky="ew", padx=8)
        self.b_adv = ttk.Button(b, text="Advanced ▸", style="Link.TButton", command=self._toggle_adv)
        self.b_adv.grid(row=2, column=0, sticky="w", pady=(4, 0))

        # 2 files
        self.v_keys, self.v_game, self.v_dlc = tk.StringVar(), tk.StringVar(), tk.StringVar()
        _, _, b = self.card(root, "Your game", 2)
        rows = (("prod.keys", self.v_keys, "file", "Choose prod.keys", [("prod.keys", "*.keys"), ("All files", "*")]),
                ("Game files", self.v_game, "both", "Folder with the base game + update (.nsp .nsz .xci .xcz)", None),
                ("DLC (optional)", self.v_dlc, "dir", "Folder with DLC", None))
        for r, (lab, var, kind, tip, types) in enumerate(rows):
            ttk.Label(b, text=lab, style="Card.TLabel").grid(row=r, column=0, sticky="w", pady=3)
            ttk.Entry(b, textvariable=var).grid(row=r, column=1, sticky="ew", padx=8)
            f = ttk.Frame(b, style="Card.TFrame")
            f.grid(row=r, column=2, sticky="e")
            if kind in ("dir", "both"):
                ttk.Button(f, text="Folder…", command=lambda v=var, t=tip: self._pick_dir(v, t)).pack(side="left", padx=(0, 4))
            if kind in ("file", "both"):
                ttk.Button(f, text="File…", command=lambda v=var, t=tip, ty=types: self._pick_file(v, t, ty)).pack(side="left")
            var.trace_add("write", lambda *a: self._schedule_scan())
        self.v_found = tk.StringVar(value="Pick your prod.keys and game files; everything else is automatic.")
        self.l_found = ttk.Label(b, textvariable=self.v_found, style="Muted.TLabel", justify="left", wraplength=800)
        self.l_found.grid(row=3, column=0, columnspan=3, sticky="w", pady=(8, 0))
        self.v_pick = tk.StringVar()
        self.cb_pick = ttk.Combobox(b, textvariable=self.v_pick, state="readonly")
        self.cb_pick.bind("<<ComboboxSelected>>", self._picked_game)

        # 3 build
        self.v_out = tk.StringVar()
        self.v_engine = tk.StringVar()
        _, _, b = self.card(root, "Build", 3)
        ttk.Label(b, text="Save the IPA to", style="Card.TLabel").grid(row=0, column=0, sticky="w", pady=3)
        ttk.Entry(b, textvariable=self.v_out).grid(row=0, column=1, sticky="ew", padx=8)
        ttk.Button(b, text="Folder…", command=lambda: self._pick_dir(self.v_out, "Where to save the IPA")).grid(row=0, column=2, sticky="e")
        ttk.Label(b, text="nxnative version", style="Card.TLabel").grid(row=1, column=0, sticky="w", pady=3)
        self.cb_engine = ttk.Combobox(b, textvariable=self.v_engine, state="normal",
                                      values=["Latest from seedds/nxnative", "Same as the workflow's pinned commit"])
        self.cb_engine.grid(row=1, column=1, sticky="ew", padx=8)
        ttk.Label(b, text="or paste a commit sha", style="Muted.TLabel").grid(row=1, column=2, sticky="w")
        self.v_space = tk.StringVar()
        ttk.Label(b, textvariable=self.v_space, style="Muted.TLabel").grid(row=2, column=1, sticky="w", padx=8)
        self.v_out.trace_add("write", lambda *a: self._update_space())
        act = ttk.Frame(b, style="Card.TFrame")
        act.grid(row=3, column=0, columnspan=3, sticky="ew", pady=(10, 0))
        self.b_build = ttk.Button(act, text="Build iPhone IPA", style="Accent.TButton", command=self._start_build)
        self.b_build.pack(side="left")
        self.b_resume = ttk.Button(act, text="Resume last build", command=self._resume)
        self.b_resume.pack(side="left", padx=8)
        self.b_older = ttk.Button(act, text="Download an earlier build…", command=self._older)
        self.b_older.pack(side="left")
        self.b_cancel = ttk.Button(act, text="Stop", command=self._stop, state="disabled")
        self.b_cancel.pack(side="right")

        # progress
        outer = ttk.Frame(root, style="Card.TFrame", padding=(18, 14))
        outer.pack(fill="both", expand=True)
        self.stage_w = {}
        grid = ttk.Frame(outer, style="Card.TFrame")
        grid.pack(fill="x")
        grid.columnconfigure(2, weight=1)
        for i, s in enumerate(pipeline.STAGES):
            ic = tk.Label(grid, text="○", bg=CARD, fg="#9ca3af", font=self.f["c"], width=2)
            ic.grid(row=i, column=0, sticky="w")
            ttk.Label(grid, text=pipeline.STAGE_TITLES[s], style="Card.TLabel").grid(row=i, column=1, sticky="w", padx=(4, 14))
            det = ttk.Label(grid, text="", style="Muted.TLabel")
            det.grid(row=i, column=2, sticky="w")
            self.stage_w[s] = (ic, det)
        self.bar = ttk.Progressbar(outer, mode="determinate", maximum=1000)
        self.bar.pack(fill="x", pady=(10, 8))
        lf = ttk.Frame(outer, style="Card.TFrame")
        lf.pack(fill="both", expand=True)
        self.txt = tk.Text(lf, height=9, wrap="word", bg="#f9fafb", fg="#374151", relief="flat", font=self.f["m"], padx=8, pady=6,
                           state="disabled", highlightthickness=1, highlightbackground=LINE)
        sb = ttk.Scrollbar(lf, command=self.txt.yview)
        self.txt.configure(yscrollcommand=sb.set)
        self.txt.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.txt.tag_configure("err", foreground=ERR)
        self.txt.tag_configure("ok", foreground=OK)

    # ------------------------------------------------------- settings io ---
    def _load_into_ui(self):
        c = self.cfg
        self.v_token.set(c.token)
        self.v_owner.set(c.owner)
        self.v_runner.set(c.runner_repo)
        self.v_build.set(c.build_repo)
        self.v_keys.set(c.keys_path)
        self.v_game.set(c.game_path)
        self.v_dlc.set(c.dlc_path)
        self.v_out.set(c.output_dir)
        self.v_engine.set({"latest": "Latest from seedds/nxnative", "pinned": "Same as the workflow's pinned commit"}.get(c.engine, c.engine))
        self._update_space()
        self._update_buttons()
        if c.token:
            self._connect(quiet=True)

    def _save_from_ui(self):
        c = self.cfg
        c.token = self.v_token.get().strip()
        c.owner = self.v_owner.get().strip()
        c.runner_repo = self.v_runner.get().strip() or "nxnative-runner"
        c.build_repo = self.v_build.get().strip() or "nxnative-build"
        c.keys_path, c.game_path, c.dlc_path = (v.get().strip() for v in (self.v_keys, self.v_game, self.v_dlc))
        c.output_dir = self.v_out.get().strip()
        e = self.v_engine.get().strip()
        c.engine = "latest" if e.startswith("Latest") or not e else "pinned" if e.startswith("Same as") else e
        c.save()

    # --------------------------------------------------------- UI helpers --
    def log(self, msg: str, tag: str = ""):
        self.txt.configure(state="normal")
        self.txt.insert("end", msg + "\n", tag)
        self.txt.see("end")
        self.txt.configure(state="disabled")

    def _toggle_adv(self):
        if self.adv_open.get():
            self.adv.grid_forget()
            self.b_adv.configure(text="Advanced ▸")
        else:
            self.adv.grid(row=3, column=0, columnspan=3, sticky="ew", pady=(6, 0))
            self.b_adv.configure(text="Advanced ▾")
        self.adv_open.set(not self.adv_open.get())

    def _pick_dir(self, var, title):
        d = filedialog.askdirectory(title=title, initialdir=var.get() or str(Path.home()))
        if d:
            var.set(d)

    def _pick_file(self, var, title, types):
        f = filedialog.askopenfilename(title=title, initialdir=os.path.dirname(var.get()) or str(Path.home()),
                                       filetypes=types or [("Switch packages", "*.nsp *.nsz *.xci *.xcz"), ("All files", "*")])
        if f:
            var.set(f)

    def _update_space(self):
        d = self.v_out.get().strip()
        probe = Path(d) if d else None
        while probe is not None and not probe.exists() and probe != probe.parent:
            probe = probe.parent
        try:
            self.v_space.set(f"{pipeline.fmt_size(shutil.disk_usage(probe).free)} free there" if probe else "")
        except OSError:
            self.v_space.set("")

    def _resumable(self) -> bool:
        s = self.state_store.get()
        return s.get("phase") in ("build", "download") and bool(s.get("run_id"))

    def _busy(self) -> bool:
        return self.worker is not None and self.worker.is_alive()

    def _update_buttons(self):
        busy = self._busy()
        self.b_build.configure(state="disabled" if busy or not self.scan_ok else "normal")
        self.b_resume.configure(state="normal" if (not busy and self._resumable()) else "disabled")
        self.b_older.configure(state="disabled" if busy else "normal")
        self.b_cancel.configure(state="normal" if busy else "disabled")

    # ------------------------------------------------------------- scan ----
    def _schedule_scan(self, delay=500):
        if self.scan_after:
            self.after_cancel(self.scan_after)
        self.scan_after = self.after(delay, self._scan)

    def _scan(self):
        self.scan_after = None
        keys, game, dlc = (v.get().strip() for v in (self.v_keys, self.v_game, self.v_dlc))
        self.scan_seq += 1
        seq = self.scan_seq
        if not (keys and game):
            self.scan_ok = False
            self._update_buttons()
            return
        self.v_found.set("Reading files…")
        tid = self.title_choice

        def work():
            try:
                res = pipeline.scan_inputs(keys, game, dlc, tid)
                self.events.put(("scan", seq, res))
            except AmbiguousGame as e:
                self.events.put(("scan_ambiguous", seq, e.ids))
            except Exception as e:           # BuildError, OSError ...
                self.events.put(("scan_error", seq, str(e)))
        threading.Thread(target=work, daemon=True).start()

    def _picked_game(self, _evt=None):
        self.title_choice = self.v_pick.get().split(" ")[0]
        self._schedule_scan(0)

    def _show_scan(self, res):
        self.cb_pick.grid_forget()
        lines = [f"{res.name or 'Game not in the catalog'} · {res.title_id} · {len(res.packages)} file(s), {pipeline.fmt_size(res.total_bytes)}"]
        for p in res.packages:
            lines.append(f"   {p.nice_kind}: {p.name}")
        for p, why in res.skipped:
            lines.append(f"   skipped {p.name} ({why})")
        if not catalog.in_catalog(res.title_id):
            lines.append("⚠ nxnative's catalog does not list this title; the build is checked against nxnative itself and may be refused.")
        lines += [f"⚠ {w}" for w in res.warnings]
        self.v_found.set("\n".join(lines))
        self.l_found.configure(foreground=OK if catalog.in_catalog(res.title_id) else "#b45309")
        self.scan_ok = True

    # ----------------------------------------------------------- GitHub ----
    def _use_gh(self):
        t = gh_cli_token()
        if not t:
            messagebox.showinfo("GitHub CLI", "No GitHub CLI login found. Install gh and run “gh auth login”, or create a token with the link below.")
            return
        self.v_token.set(t)
        self._connect()

    def _connect(self, quiet=False):
        tok = self.v_token.get().strip()
        if not tok:
            if not quiet:
                messagebox.showinfo("GitHub", "Paste an access token (or use the GitHub CLI login).")
            return
        self.v_acct.set("Checking…")

        def work():
            try:
                gh = GitHub(tok)
                me = gh.whoami()
                miss = gh.missing_scopes()
                self.events.put(("acct", me["login"], miss))
            except Exception as e:
                self.events.put(("acct_err", str(e)))
        threading.Thread(target=work, daemon=True).start()

    # --------------------------------------------------------- workers -----
    def _run(self, fn, label):
        if self._busy():
            return
        self._save_from_ui()
        for s in pipeline.STAGES:
            self._set_stage(s, "idle", "")
        self.bar.configure(mode="determinate", value=0)
        self.ctx = Ctx(log=lambda m: self.events.put(("log", m)),
                       progress=lambda s, f, t: self.events.put(("progress", s, f, t)))

        def work():
            try:
                self.events.put(("done", fn(self.ctx)))
            except Cancelled:
                self.events.put(("stopped",))
            except AmbiguousGame as e:
                self.events.put(("scan_ambiguous", self.scan_seq, e.ids))
                self.events.put(("fail", str(e)))
            except (BuildError, GitHubError) as e:
                self.events.put(("fail", str(e)))
            except Exception as e:           # surface anything unexpected instead of dying silently
                import traceback
                self.events.put(("log_err", traceback.format_exc()))
                self.events.put(("fail", f"Unexpected error: {e}"))
        self.log(f"— {label} —")
        self.worker = threading.Thread(target=work, daemon=True)
        self.worker.start()
        self._update_buttons()

    def _start_build(self):
        self._save_from_ui()
        c = self.cfg
        if not c.token:
            messagebox.showinfo("GitHub", "Add your GitHub token first (section 1).")
            return
        if not c.output_dir:
            messagebox.showinfo("Output", "Choose where to save the IPA.")
            return
        job = Job(c.keys_path, c.game_path, c.dlc_path, c.output_dir, self.title_choice)
        self._run(lambda ctx: pipeline.run_build(c, job, ctx, self.state_store), "Building")

    def _resume(self):
        self._save_from_ui()
        self._run(lambda ctx: pipeline.resume_build(self.cfg, ctx, self.state_store), "Resuming")

    def _stop(self):
        if not self._busy():
            return
        also = False
        if self.state_store.get().get("phase") == "build" and self.state_store.get().get("run_id"):
            ans = messagebox.askyesnocancel(
                "Stop", "Stop the cloud build as well?\n\nYes: cancel it on GitHub.\nNo: just stop watching; it keeps building and you can resume later.")
            if ans is None:
                return
            also = ans
        if also:
            s = self.state_store.get()
            try:
                GitHub(self.cfg.token).cancel_run(s["owner"], s["runner"], s["run_id"])
                self.state_store.clear()
                self.log("Cancelled the cloud build.")
            except Exception as e:
                self.log(f"Could not cancel the cloud build: {e}", "err")
        if self.ctx:
            self.ctx.cancel.set()

    def _older(self):
        self._save_from_ui()
        c = self.cfg
        if not c.token:
            messagebox.showinfo("GitHub", "Add your GitHub token first.")
            return
        try:
            gh = GitHub(c.token)
            owner = c.owner or gh.whoami()["login"]
            builds = pipeline.list_builds(gh, owner, c.build_repo)
        except Exception as e:
            messagebox.showerror("GitHub", str(e))
            return
        if not builds:
            messagebox.showinfo("Earlier builds", "No finished builds in your storage yet.")
            return
        win = tk.Toplevel(self)
        win.title("Earlier builds")
        win.configure(bg=BG)
        win.geometry("560x360")
        win.transient(self)
        lb = tk.Listbox(win, activestyle="none", font=self.f["n"], relief="flat", highlightthickness=1, highlightbackground=LINE)
        for b in builds:
            lb.insert("end", f"{b['created'][:10]}   {b['title']}   (run {b['run_id']})")
        lb.pack(fill="both", expand=True, padx=14, pady=(14, 8))
        lb.selection_set(0)

        def go():
            sel = lb.curselection()
            if not sel:
                return
            run_id = builds[sel[0]]["run_id"]
            win.destroy()
            self._run(lambda ctx: pipeline.download_ipa(gh, owner, c.build_repo, run_id, c.output_dir, ctx), f"Downloading run {run_id}")
        ttk.Button(win, text="Download", style="Accent.TButton", command=go).pack(pady=(0, 14))

    # ------------------------------------------------------------ events ---
    def _set_stage(self, s, mode, text):
        ic, det = self.stage_w[s]
        sym, col = {"idle": ("○", "#9ca3af"), "active": ("◔", ACCENT), "done": ("✓", OK), "fail": ("✕", ERR)}[mode]
        ic.configure(text=sym, fg=col)
        det.configure(text=text)

    def _poll(self):
        try:
            while True:
                ev = self.events.get_nowait()
                self._handle(ev)
        except queue.Empty:
            pass
        self.after(100, self._poll)

    def _handle(self, ev):
        k = ev[0]
        if k == "log":
            self.log(ev[1])
        elif k == "log_err":
            self.log(ev[1], "err")
        elif k == "progress":
            _, s, frac, text = ev
            i = pipeline.STAGES.index(s)
            for prev in pipeline.STAGES[:i]:
                if self.stage_w[prev][0].cget("text") != "✓":
                    self._set_stage(prev, "done", self.stage_w[prev][1].cget("text"))
            self._set_stage(s, "done" if frac >= 1 else "active", text)
            if frac < 0:
                if str(self.bar.cget("mode")) != "indeterminate":
                    self.bar.configure(mode="indeterminate")
                    self.bar.start(15)
            else:
                self.bar.stop()
                self.bar.configure(mode="determinate", value=int(frac * 1000))
        elif k == "done":
            self.bar.stop()
            self.bar.configure(mode="determinate", value=1000)
            for s in pipeline.STAGES:
                self._set_stage(s, "done", self.stage_w[s][1].cget("text"))
            self.log(f"Finished: {ev[1]}", "ok")
            self._update_buttons()
            if messagebox.askyesno("Done", f"Saved:\n{ev[1]}\n\nShow it in the folder?"):
                self._reveal(ev[1])
        elif k == "stopped":
            self.bar.stop()
            self.log("Stopped. Use “Resume last build” to continue." if self._resumable() else "Stopped.")
            self._update_buttons()
        elif k == "fail":
            self.bar.stop()
            for s in pipeline.STAGES:
                if self.stage_w[s][0].cget("text") == "◔":
                    self._set_stage(s, "fail", "")
            self.log(ev[1], "err")
            self._update_buttons()
            messagebox.showerror("Build problem", ev[1][:900])
        elif k == "scan" and ev[1] == self.scan_seq:
            self._show_scan(ev[2])
            self._update_buttons()
        elif k == "scan_ambiguous":
            self.scan_ok = False
            ids = ev[2]
            self.cb_pick.configure(values=[f"{i}  {n}".rstrip() for i, n in ids.items()])
            self.cb_pick.grid(row=4, column=1, sticky="ew", padx=8, pady=(6, 0))
            self.v_found.set("These files belong to more than one game. Choose which one to build:")
            self._update_buttons()
        elif k == "scan_error" and ev[1] == self.scan_seq:
            self.scan_ok = False
            self.cb_pick.grid_forget()
            self.v_found.set("⚠ " + ev[2])
            self.l_found.configure(foreground=ERR)
            self._update_buttons()
        elif k == "acct":
            _, login, miss = ev
            if miss:
                self.v_acct.set("Signed in as " + login + " · token needs: " + ", ".join(miss))
                self.l_acct.configure(foreground=ERR)
            else:
                self.v_acct.set(f"✓ Signed in as {login}")
                self.l_acct.configure(foreground=OK)
        elif k == "acct_err":
            self.v_acct.set("✕ " + ev[1])
            self.l_acct.configure(foreground=ERR)

    def _reveal(self, path):
        p = Path(path)
        try:
            if sys.platform == "win32":
                os.startfile(str(p.parent))     # noqa
            elif sys.platform == "darwin":
                os.system(f'open "{p.parent}"')
            else:
                os.system(f'xdg-open "{p.parent}" >/dev/null 2>&1 &')
        except OSError:
            pass

    def _close(self):
        self._save_from_ui()
        if self._busy():
            if not messagebox.askokcancel("Quit", "A build is running. Quit anyway?\n(A cloud build keeps going; use Resume next time.)"):
                return
            if self.ctx:
                self.ctx.cancel.set()
        self.destroy()


def main() -> int:
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            pass
    try:
        app = App()
    except tk.TclError as e:
        print(f"Cannot open a window ({e}). Use the command line: nxcloud build --help", file=sys.stderr)
        return 1
    app.mainloop()
    return 0
