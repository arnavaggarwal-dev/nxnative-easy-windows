# PyInstaller: one folder holding the app (no console) and nxcloud (console, for the command line).
import sys
from pathlib import Path

root = Path(SPECPATH).parent
a = Analysis([str(root / "packaging" / "launcher.py")], pathex=[str(root)],
             datas=[(str(root / "nxcloud" / "data"), "nxcloud/data")],
             hiddenimports=["nacl", "nacl.bindings", "tkinter", "tkinter.ttk", "tkinter.filedialog", "tkinter.messagebox"],
             excludes=["pytest", "numpy", "PIL"])
pyz = PYZ(a.pure)
gui = EXE(pyz, a.scripts, [], exclude_binaries=True, name="nxnative-Easy-Cloud", console=False)
cli = EXE(pyz, a.scripts, [], exclude_binaries=True, name="nxcloud", console=True)
coll = COLLECT(gui, cli, a.binaries, a.datas, name="nxnative-Easy-Cloud")
