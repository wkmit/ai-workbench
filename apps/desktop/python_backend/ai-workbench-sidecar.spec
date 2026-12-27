# -*- mode: python ; coding: utf-8 -*-
"""Reproducible PyInstaller onedir build for the Python sidecar.

Build from this directory with:
    .venv\\Scripts\\python.exe -m PyInstaller --noconfirm --clean ai-workbench-sidecar.spec
"""
from pathlib import Path
from PyInstaller.utils.hooks import collect_all

here = Path(SPECPATH).resolve()

datas = []
binaries = []
hiddenimports = []
for package in ("chromadb", "chromadb_rust_bindings", "fastembed", "onnxruntime", "tokenizers", "pybase64"):
    package_data, package_binaries, package_imports = collect_all(package)
    datas += package_data
    binaries += package_binaries
    hiddenimports += package_imports

# Small runtime assets are read relative to Python modules in ordinary source
# mode. PyInstaller bundles them at the root of _internal, where __file__ points.
for asset in (
    "prototype_annotation_layer.html",
    "prototype_template.html",
    "builtin_skills.json",
    "workbench_tools_schema.json",
):
    datas.append((str(here / asset), "."))

# BGE-small-zh-v1.5 is shipped offline; no model download is required at runtime.
datas.append((str(here / "models"), "models"))

a = Analysis(
    [str(here / "sidecar.py")],
    pathex=[str(here)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pytest", "IPython", "notebook"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ai-workbench-sidecar",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="ai-workbench-sidecar",
)
