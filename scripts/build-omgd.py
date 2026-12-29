#!/usr/bin/env python3
"""Build the pinned OMG session runtime without a 0.x checkout or installed app."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
# Keep the original VT ABI, snapshot epoch and remote revision. Nex's own
# renderer links a different version of libghostty-vt in another process.
SOURCE = "e74d541d4800d96e361f69d3b6178b7daba0296d"
PATHS = ("build.zig", "build.zig.zon", "LICENSE", "include", "pkg", "src", "deps", "vendor",
         "session-runtime", "macos/Ghostty-Info.plist", "dist/macos", "dist/cmake")
SOURCE_TAR_SHA256 = "682ca1c21e15b6eddc04994c24c6b5983ede38cebf6818cbad67c5cdd4066de6"
REVISION = "22abe423807aa35a05a7"
SNAPSHOT = "7abe5365444c63ee8df6"
NOTICES = {"LICENSE.herdr", "LICENSE.termio", "LICENSE.ghostty", "THIRD-PARTY-NOTICES"}


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def export_source(path):
    if subprocess.run(["git", "cat-file", "-e", SOURCE], cwd=ROOT, stderr=subprocess.DEVNULL).returncode:
        raise SystemExit(f"Missing omgd source. Run git fetch --no-tags origin {SOURCE} or supply --source-tar.")
    with path.open("xb") as out:
        subprocess.run(["git", "archive", "--format=tar", SOURCE, *PATHS], cwd=ROOT, stdout=out, check=True)


def contents(directory):
    files = []
    for p in sorted(directory.iterdir()):
        if p.is_symlink() or not p.is_file():
            raise ValueError(f"unexpected runtime entry {p}")
        if p.name == "manifest.json":
            continue
        files.append({"name": p.name, "sha256": digest(p)})
    return files


def verify(bundle):
    native = "macos-" + {"arm64": "aarch64", "x86_64": "x86_64"}[platform.machine()]
    if (bundle / "revision").read_text().strip() != REVISION or (bundle / "snapshot-revision").read_text().strip() != SNAPSHOT:
        raise ValueError("Unexpected runtime or snapshot revision")
    platforms = {p.name for p in bundle.iterdir() if p.is_dir()}
    if platforms not in ({native}, {native, "linux-x86_64", "linux-aarch64"}):
        raise ValueError(f"Unexpected runtime targets {platforms}")
    expected = platforms | {"revision"}
    for name in sorted(platforms):
        directory = bundle / name
        manifest_path = directory / "manifest.json"
        if directory.is_symlink() or manifest_path.is_symlink():
            raise ValueError("Unexpected symlink in runtime")
        manifest = json.loads(manifest_path.read_text())
        files = {item["name"]: item["sha256"] for item in manifest["files"]}
        required = NOTICES | {"omgd", "snapshot-revision"}
        if name.startswith("linux-"):
            required.add("libghostty-vt.so.1")
        elif not any(p.startswith("libghostty-vt.") and p.endswith(".dylib") for p in files):
            raise ValueError(f"Missing VT library in {name}")
        if not required <= files.keys() or not os.access(directory / "omgd", os.X_OK):
            raise ValueError(f"Incomplete runtime for {name}")
        if manifest["revision"] != REVISION or manifest["platform"] != name:
            raise ValueError(f"Mismatched revision or platform for {name}")
        if contents(directory) != manifest["files"]:
            raise ValueError(f"Runtime checksum mismatch for {name}")
        if (directory / "snapshot-revision").read_text().strip() != SNAPSHOT:
            raise ValueError(f"Wrong snapshot format for {name}")
        if b"omg-runtime-build-" in (directory / "omgd").read_bytes():
            raise ValueError(f"Development RPATH in {name}")
        if name == native:
            expected |= files.keys()
            for filename, sha in files.items():
                p = bundle / filename
                if p.is_symlink() or digest(p) != sha:
                    raise ValueError(f"Local dependency differs from {name}/{filename}")
                if filename == "omgd" or filename.endswith(".dylib"):
                    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", p], check=True)
        else:
            machine = {"linux-aarch64": 183, "linux-x86_64": 62}[name]
            for filename in ("omgd", "libghostty-vt.so.1"):
                with (directory / filename).open("rb") as f:
                    header = f.read(20)
                if header[:6] != b"\x7fELF\x02\x01" or int.from_bytes(header[18:20], "little") != machine:
                    raise ValueError(f"Wrong ELF architecture for {name}/{filename}")
    if any(p.is_symlink() for p in bundle.iterdir()) or {p.name for p in bundle.iterdir()} != expected:
        raise ValueError("Unexpected entry in the local runtime")
    subprocess.run([bundle / "omgd", "version"], check=True, timeout=10)
    print(f"Verified omgd {REVISION} ({', '.join(sorted(platforms))})")


# The 0.x build script adds a second, absolute RPATH for development
# tests. Keep only the sibling-library path when linking distributable
# artifacts, without changing the source-based remote compatibility ID.
RUSTC_WRAPPER = """#!/usr/bin/env python3
import os, sys
args = []
for arg in sys.argv[1:]:
    if arg.removeprefix("-C").startswith("link-arg=-Wl,-rpath,/") and "omg-runtime-build-" in arg:
        if args[-1:] == ["-C"]:
            args.pop()
        continue
    args.append(arg)
os.execvp(args[0], args)
"""


def build(source_tar, bundle, linux):
    with tempfile.TemporaryDirectory(prefix="omg-source-") as temp:
        work = Path(temp)
        if not source_tar:
            source_tar = work / "source.tar"
            export_source(source_tar)
        if digest(source_tar) != SOURCE_TAR_SHA256:
            raise ValueError("Unexpected omgd source archive")
        with tarfile.open(source_tar, "r:") as t:
            t.extractall(work, filter="data")
        # Reuse the source's own ABI, revision calculation and Zig cross
        # compiler. All writes, including build caches, stay out of main.
        cargo = Path(subprocess.check_output(["rustup", "which", "cargo"], text=True).strip())
        env = dict(os.environ, PATH=f"{cargo.parent}:{os.environ['PATH']}")
        env.pop("CARGO_TARGET_DIR", None)
        wrapper = work / "link-omgd"
        wrapper.write_text(RUSTC_WRAPPER)
        wrapper.chmod(0o700)
        env["RUSTC_WORKSPACE_WRAPPER"] = str(wrapper)
        subprocess.run([sys.executable, "dist/macos/build-session-runtime.py",
                        "--no-cache", "--linux", linux, "--output", bundle],
                       cwd=work, env=env, check=True)
        # Only ship the terminal runtime. No updater, AppleScript askpass
        # or mobile UI helper is launched by the Nex integration.
        for name in ("askpass", "omg-mobile-support"):
            (bundle / name).unlink(missing_ok=True)
        shutil.copy2(work / "LICENSE", bundle / "LICENSE.ghostty")
        for directory in [p for p in bundle.iterdir() if p.is_dir()]:
            (directory / "omg-mobile-support").unlink(missing_ok=True)
            shutil.copy2(work / "LICENSE", directory / "LICENSE.ghostty")
            manifest = directory / "manifest.json"
            data = {"revision": REVISION, "platform": directory.name, "files": contents(directory)}
            manifest.write_text(json.dumps(data, indent=2) + "\n")
    # Check again after removal of all build products and source trees.
    verify(bundle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "target/omgd")
    parser.add_argument("--native-only", action="store_true", help="omit the two Linux target bundles")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify", type=Path, metavar="SESSION_RUNTIME")
    mode.add_argument("--source-tar", type=Path, help="use the pinned source export without any git checkout")
    mode.add_argument("--export-source", type=Path, help="write a portable build input and exit")
    args = parser.parse_args()
    if args.export_source:
        export_source(args.export_source)
        if digest(args.export_source) != SOURCE_TAR_SHA256:
            raise ValueError("Unexpected git archive checksum")
        print(f"Wrote source {SOURCE} to {args.export_source}")
        return
    if args.verify:
        verify(args.verify.resolve())
        return
    output = args.output.absolute()
    if output.exists() or output.is_symlink():
        raise SystemExit(f"Output already exists. Use --verify {output}/session-runtime or choose another --output.")
    output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix=".omgd-", dir=output.parent) as temp:
        folder = Path(temp)
        bundle = folder / "session-runtime"
        build(args.source_tar, bundle, "" if args.native_only else "x86_64,aarch64")
        archive = folder / f"omgd-{REVISION}-macos-{platform.machine()}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(bundle, arcname=bundle.name)
        archive.with_suffix(".gz.sha256").write_text(f"{digest(archive)}  {archive.name}\n")
        folder.rename(output)
    print(output / archive.name)


if __name__ == "__main__":
    main()
