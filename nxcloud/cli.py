"""Command line: the same pipeline as the app, for scripts, SSH sessions and headless Linux."""
from __future__ import annotations

import argparse
import os
import signal
import sys
import threading

from . import VERSION, pipeline
from .config import Config, State, gh_cli_token
from .ghapi import Cancelled, GitHub, GitHubError
from .pipeline import AmbiguousGame, BuildError, Ctx, Job


def resolve_token(cfg: Config, given: str = "") -> str:
    return given or os.environ.get("NXCLOUD_TOKEN") or os.environ.get("GITHUB_TOKEN") or cfg.token or gh_cli_token()


def _ctx() -> Ctx:
    cancel = threading.Event()
    signal.signal(signal.SIGINT, lambda *a: cancel.set())
    last = {"line": ""}

    def progress(stage: str, frac: float, text: str) -> None:
        line = f"[{pipeline.STAGES.index(stage) + 1}/5] {pipeline.STAGE_TITLES[stage]}: " + (
            f"{frac * 100:3.0f}% " if frac >= 0 else "") + text
        if line != last["line"] and (sys.stdout.isatty() or frac in (-1, 1) or int(frac * 20) != int(last.get("f", -1) * 20)):
            print(line, flush=True)
            last["line"] = line
        last["f"] = frac

    return Ctx(log=lambda m: print("  " + m, flush=True), progress=progress, cancel=cancel)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="nxcloud", description="Build nxnative iPhone IPAs on GitHub's macOS runners.")
    ap.add_argument("--version", action="version", version=VERSION)
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("gui", help="open the app (default)")

    def common(p):
        p.add_argument("--keys", help="prod.keys")
        p.add_argument("--game", help="folder (or file) with the base game and update")
        p.add_argument("--dlc", default="", help="folder with DLC (optional)")
        p.add_argument("--title-id", default="", help="pick one game when the folder holds several")

    s = sub.add_parser("scan", help="show what would be uploaded; no network")
    common(s)
    b = sub.add_parser("build", help="set up, upload, build in the cloud, download the IPA")
    common(b)
    b.add_argument("--out", help="folder for the finished IPA")
    b.add_argument("--engine", help="latest | pinned | <nxnative commit sha>")
    b.add_argument("--token", default="")
    b.add_argument("--allow-unprofiled", action="store_true", help="try a game nxnative has no profile for")
    r = sub.add_parser("resume", help="continue watching/downloading the last build")
    r.add_argument("--token", default="")
    ls = sub.add_parser("list", help="list finished IPAs in your storage")
    ls.add_argument("--token", default="")
    d = sub.add_parser("download", help="download a finished build by run id")
    d.add_argument("run_id", type=int)
    d.add_argument("--out")
    d.add_argument("--token", default="")
    a = ap.parse_args(argv)

    if a.cmd in (None, "gui"):
        from .gui import main as gui_main
        return gui_main()
    cfg = Config.load()
    try:
        if a.cmd == "scan":
            inp = pipeline.scan_inputs(a.keys or cfg.keys_path, a.game or cfg.game_path, a.dlc or cfg.dlc_path, a.title_id)
            print(f"{inp.name or 'Unknown game'} ({inp.title_id}) - {pipeline.fmt_size(inp.total_bytes)}")
            for p in inp.packages:
                print(f"  {p.nice_kind:<9} {p.name}  {pipeline.fmt_size(p.size)}")
            for p, why in inp.skipped:
                print(f"  skipped   {p.name}: {why}")
            for w in inp.warnings:
                print("warning:", w)
            return 0
        cfg.token = resolve_token(cfg, getattr(a, "token", ""))
        if not cfg.token:
            raise BuildError("No GitHub token. Pass --token, set GITHUB_TOKEN, or run `gh auth login`.")
        if a.cmd == "build":
            cfg.keys_path = a.keys or cfg.keys_path
            cfg.game_path = a.game or cfg.game_path
            cfg.dlc_path = a.dlc if a.dlc else cfg.dlc_path
            cfg.output_dir = a.out or cfg.output_dir
            cfg.engine = a.engine or cfg.engine
            cfg.save()
            job = Job(cfg.keys_path, cfg.game_path, cfg.dlc_path, cfg.output_dir, a.title_id, a.allow_unprofiled)
            path = pipeline.run_build(cfg, job, _ctx())
        elif a.cmd == "resume":
            path = pipeline.resume_build(cfg, _ctx())
        elif a.cmd == "download":
            gh = GitHub(cfg.token)
            owner = cfg.owner or gh.whoami()["login"]
            path = pipeline.download_ipa(gh, owner, cfg.build_repo, a.run_id, a.out or cfg.output_dir, _ctx())
        elif a.cmd == "list":
            gh = GitHub(cfg.token)
            owner = cfg.owner or gh.whoami()["login"]
            for x in pipeline.list_builds(gh, owner, cfg.build_repo):
                print(f"{x['run_id']}\t{x['created'][:10]}\t{x['title']}")
            return 0
        print(f"\nDone: {path}")
        return 0
    except Cancelled:
        print("\nStopped. Run `nxcloud resume` to continue.", file=sys.stderr)
        return 130
    except AmbiguousGame as e:
        print(f"\n{e}\nRe-run with --title-id <id>.", file=sys.stderr)
        return 2
    except (BuildError, GitHubError) as e:
        print(f"\nError: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
