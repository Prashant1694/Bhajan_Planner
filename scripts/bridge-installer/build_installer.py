"""Builds dist/BhajanPlannerBridgeSetup.exe: the audio bridge with a Python of its own, for computers that
have neither Python nor this project.

  python scripts/bridge-installer/build_installer.py [--allow-origin https://your-site ...]

Needs 64-bit Python from python.org with numpy (the runtime is a trimmed copy of the Python that runs this
script) and Inno Setup 6. The sites given (default: the dev site) may use the bridge without the question on
the laptop. Rebuild after changing the bridge or its launcher, and run the new installer over the old one.
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent
sys.path.insert(0, str(SCRIPTS))
from bp_bridge.origin import normalize_origin  # noqa: E402
from bp_bridge.protocol import BRIDGE_VERSION  # noqa: E402

DEFAULT_ORIGINS = [
    "https://bhajanplanner.ssssogandhinagar.org",
    "https://bhajanschedular-development.up.railway.app",
]
SKIP_LIB = {"test", "idlelib", "ensurepip", "turtledemo", "site-packages", "__pycache__", "pydoc_data", "venv"}


def find_iscc():
    bases = [os.environ.get("LOCALAPPDATA", "") + r"\Programs", os.environ.get("ProgramFiles(x86)", ""), os.environ.get("ProgramFiles", "")]
    for base in bases:
        exe = Path(base) / "Inno Setup 6" / "ISCC.exe"
        if exe.is_file():
            return exe
    sys.exit("Inno Setup 6 was not found. Install it from https://jrsoftware.org/isinfo.php")


def copy_runtime(dest):
    import numpy

    base = Path(sys.base_prefix)
    dest.mkdir(parents=True)
    dll = f"python{sys.version_info.major}{sys.version_info.minor}"
    for name in ("python.exe", "pythonw.exe", "python3.dll", f"{dll}.dll", "vcruntime140.dll", "vcruntime140_1.dll", "LICENSE.txt"):
        shutil.copy2(base / name, dest / name)
    shutil.copytree(base / "DLLs", dest / "DLLs", ignore=shutil.ignore_patterns("_test*", "*.ico", "*.cat"))
    shutil.copytree(base / "tcl", dest / "tcl", ignore=shutil.ignore_patterns("*.lib", "*.sh", "nmake", "demos"))
    lib = base / "Lib"
    shutil.copytree(
        lib, dest / "Lib",
        ignore=lambda folder, names: [n for n in names if n == "__pycache__" or (Path(folder) == lib and n in SKIP_LIB)],
    )
    site = dest / "Lib" / "site-packages"
    site.mkdir()
    packages = Path(numpy.__file__).resolve().parent.parent
    skip = shutil.ignore_patterns("__pycache__", "tests", "*.lib", "*.pyi")
    for name in ("numpy", "numpy.libs", f"numpy-{numpy.__version__}.dist-info"):
        shutil.copytree(packages / name, site / name, ignore=skip)
    # Isolated: this runtime never picks up another Python's packages, PYTHONPATH or registry entries.
    (dest / f"{dll}._pth").write_text("Lib\nDLLs\nLib\\site-packages\n", encoding="ascii")


def build_payload(payload):
    copy_runtime(payload / "runtime")
    scripts = payload / "scripts"
    scripts.mkdir()
    for name in ("local_asio_bridge.py", "bridge_launcher.pyw"):
        shutil.copy2(SCRIPTS / name, scripts / name)
    shutil.copytree(SCRIPTS / "bp_bridge", scripts / "bp_bridge", ignore=shutil.ignore_patterns("__pycache__"))


def origin_args(origins):
    out = []
    for raw in origins:
        origin = normalize_origin(raw)
        parts = urlsplit(origin)
        if parts.scheme != "https" or not parts.hostname or any(c in origin for c in " \"'{}"):
            sys.exit(f"Not a site address: {raw!r} (expected https://your-site)")
        out.append(f"--allow-origin {origin}")
    return " ".join(out)


def main():
    ap = argparse.ArgumentParser(description="Build the audio bridge installer")
    ap.add_argument("--allow-origin", action="append", help="site that may use the bridge without asking (repeatable)")
    ap.add_argument("--out", default=str(SCRIPTS.parent / "dist"))
    ap.add_argument("--test-build", action="store_true", help="copies files only: no registry, Start menu or uninstaller")
    args = ap.parse_args()
    if sys.platform != "win32" or sys.maxsize < 2**32:
        sys.exit("Build this on Windows with 64-bit Python.")
    origins = origin_args(args.allow_origin or DEFAULT_ORIGINS)
    iscc = find_iscc()
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="bridge-build-", dir=out) as tmp:
        payload = Path(tmp) / "payload"
        build_payload(payload)
        cmd = [str(iscc), "/Qp", f"/DPayload={payload}", f"/DOutDir={out}", f"/DAppVer={BRIDGE_VERSION}", f"/DOrigins={origins}"]
        if args.test_build:
            cmd.append("/DTestBuild")
        subprocess.run(cmd + [str(HERE / "bhajan-bridge.iss")], check=True)
    exe = out / ("BhajanPlannerBridgeTest.exe" if args.test_build else "BhajanPlannerBridgeSetup.exe")
    print(f"{exe} ({exe.stat().st_size / 1e6:.0f} MB)")


if __name__ == "__main__":
    main()
