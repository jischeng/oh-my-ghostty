#!/usr/bin/env python3
"""Build the macOS omg-lua runtime binary (arm64, x86_64, or universal) and stage Lua resources."""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CACHE_ROOT = ROOT / ".release-build" / "_cache" / "lua-runtime"


def run(args, **kwargs):
    subprocess.run(args, cwd=ROOT, check=True, **kwargs)


def sign_adhoc(paths):
    """Re-sign copied/lipo'd Mach-O files so Apple Silicon can execute them before bundle signing."""
    for path in paths:
        run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", str(path)])


def resolve_targets(macos_mode: str, machine: str | None = None) -> list[tuple[str, str | None]]:
    """Return list of (apple_arch, rust_target_or_none) pairs to build."""
    host_machine = machine or platform.machine()
    native_apple = "arm64" if host_machine == "arm64" else "x86_64"
    native_rust = "aarch64-apple-darwin" if native_apple == "arm64" else "x86_64-apple-darwin"
    if macos_mode == "native":
        return [(native_apple, None)]
    if macos_mode == "arm64":
        return [("arm64", None if native_apple == "arm64" else "aarch64-apple-darwin")]
    if macos_mode == "x86_64":
        return [("x86_64", None if native_apple == "x86_64" else "x86_64-apple-darwin")]
    if macos_mode == "all":
        other_apple = "x86_64" if native_apple == "arm64" else "arm64"
        other_rust = "x86_64-apple-darwin" if native_apple == "arm64" else "aarch64-apple-darwin"
        return [(native_apple, None), (other_apple, other_rust)]
    raise ValueError(f"unsupported --macos mode: {macos_mode} (native={native_rust})")


def compute_source_revision(root: Path = ROOT, script_path: Path | None = None) -> str:
    """Compute a content-derived revision hash of all lua-runtime build inputs."""
    digest = hashlib.sha256()
    for base in (
        "control-protocol/src",
        "control-protocol/schema",
        "lua-runtime/src",
        "lua-runtime/lua",
    ):
        base_dir = root / base
        if not base_dir.is_dir():
            continue
        for path in sorted(base_dir.rglob("*")):
            if path.is_file():
                digest.update(str(path.relative_to(root)).encode())
                digest.update(path.read_bytes())
    for rel in (
        "control-protocol/Cargo.toml",
        "control-protocol/Cargo.lock",
        "lua-runtime/Cargo.toml",
        "lua-runtime/Cargo.lock",
        "rust-toolchain.toml",
    ):
        p = root / rel
        if p.is_file():
            digest.update(rel.encode())
            digest.update(p.read_bytes())
    script = script_path or Path(__file__).resolve()
    if script.is_file():
        digest.update(b"build-lua-runtime.py")
        digest.update(script.read_bytes())
    return digest.hexdigest()[:20]


def compute_cache_key(revision: str, macos_mode: str, rustc_ver: str, machine: str | None = None) -> str:
    h = hashlib.sha256()
    for token in (revision, macos_mode, machine or platform.machine(), rustc_ver):
        h.update(token.encode())
        h.update(b"\0")
    return h.hexdigest()


def prune_cache(prefix: str, keep: int = 2, cache_root: Path = CACHE_ROOT) -> None:
    if not cache_root.is_dir():
        return
    entries = sorted(
        (p for p in cache_root.iterdir() if p.is_dir() and p.name.startswith(prefix)),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for stale in entries[keep:]:
        shutil.rmtree(stale, ignore_errors=True)


def stage_lua_resources(root: Path, destination: Path | None) -> bool:
    """Copy lua-runtime/lua/ to destination if both source exists and destination is specified."""
    if destination is None:
        return False
    source = root / "lua-runtime" / "lua"
    if not source.is_dir():
        return False
    if destination.exists():
        shutil.rmtree(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, destination)
    return True


def build_arch(
    root: Path,
    apple_arch: str,
    rust_target: str | None,
    rustc: str,
    stage_dir: Path,
) -> Path:
    env = os.environ.copy()
    env["RUSTC"] = rustc
    env.setdefault("MACOSX_DEPLOYMENT_TARGET", "13.0")
    cargo = [
        "cargo",
        "build",
        "--manifest-path",
        "lua-runtime/Cargo.toml",
        "--release",
    ]
    with tempfile.TemporaryDirectory(prefix="omg-lua-build-") as tmp:
        tmp_path = Path(tmp)
        if rust_target:
            run(["rustup", "target", "add", rust_target])
            sdk = subprocess.check_output(["xcrun", "--show-sdk-path"], text=True).strip()
            cc = tmp_path / "cc"
            cc.write_text(
                f'#!/bin/sh\nexec /usr/bin/clang -arch {apple_arch} -isysroot "{sdk}" -mmacosx-version-min=13.0 "$@"\n'
            )
            cc.chmod(0o700)
            target_env = rust_target.replace("-", "_")
            env[f"CC_{target_env}"] = str(cc)
            env[f"AR_{target_env}"] = "/usr/bin/ar"
            env["CARGO_TARGET_" + target_env.upper() + "_LINKER"] = str(cc)
            cargo += ["--target", rust_target]
        else:
            env.setdefault("CC", "/usr/bin/cc")
            env.setdefault("AR", "/usr/bin/ar")
        run(cargo, env=env)

    target_release_dir = root / "lua-runtime" / "target"
    if rust_target:
        target_release_dir /= rust_target
    target_release_dir /= "release"
    built = target_release_dir / "omg-lua"
    if not built.is_file():
        raise FileNotFoundError(f"missing built omg-lua binary: {built}")
    dest = stage_dir / f"omg-lua-{apple_arch}"
    shutil.copy2(built, dest)
    sign_adhoc([dest])
    return dest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output",
        required=True,
        type=Path,
        help="destination path for the staged omg-lua binary (e.g. Contents/Resources/bin/omg-lua)",
    )
    parser.add_argument(
        "--lua-resources-output",
        type=Path,
        default=None,
        help="optional destination directory for bundled Lua modules (e.g. Contents/Resources/lua)",
    )
    parser.add_argument(
        "--macos",
        default="native",
        choices=["native", "all", "arm64", "x86_64"],
        help="macOS architecture mode (default: native)",
    )
    parser.add_argument("--no-cache", action="store_true")
    args = parser.parse_args()

    manifest = ROOT / "lua-runtime" / "Cargo.toml"
    if not manifest.is_file():
        raise FileNotFoundError(f"missing lua-runtime crate manifest: {manifest}")

    output = args.output.resolve()
    lua_res_output = args.lua_resources_output.resolve() if args.lua_resources_output else None
    use_cache = not args.no_cache and os.environ.get("OMG_RELEASE_NO_CACHE") != "1"

    revision = compute_source_revision(ROOT)
    rustc = subprocess.check_output(["rustup", "which", "rustc"], text=True).strip()
    rustc_ver = subprocess.check_output([rustc, "--version"], text=True).strip()
    cache_prefix = f"{args.macos}-"
    cache_dir = CACHE_ROOT / f"{cache_prefix}{compute_cache_key(revision, args.macos, rustc_ver)[:24]}"
    cached_bin = cache_dir / "omg-lua"

    if use_cache and cached_bin.is_file():
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cached_bin, output)
        output.chmod(0o755)
        stage_lua_resources(ROOT, lua_res_output)
        os.utime(cache_dir, None)
        print(f"lua runtime artifact (cached {revision}): {output}", flush=True)
        return

    targets = resolve_targets(args.macos)
    with tempfile.TemporaryDirectory(prefix="omg-lua-stage-") as stage_tmp:
        stage_dir = Path(stage_tmp)
        built_slices = [
            build_arch(ROOT, apple_arch, rust_target, rustc, stage_dir)
            for apple_arch, rust_target in targets
        ]
        final_bin = stage_dir / "omg-lua"
        if len(built_slices) > 1:
            run(["/usr/bin/lipo", "-create", *(str(p) for p in built_slices), "-output", str(final_bin)])
            sign_adhoc([final_bin])
        else:
            shutil.copy2(built_slices[0], final_bin)

        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(final_bin, output)
        output.chmod(0o755)
        stage_lua_resources(ROOT, lua_res_output)

        if use_cache:
            CACHE_ROOT.mkdir(parents=True, exist_ok=True)
            stage_cache = Path(tempfile.mkdtemp(prefix=".stage-", dir=CACHE_ROOT))
            try:
                shutil.copy2(final_bin, stage_cache / "omg-lua")
                if cache_dir.exists():
                    shutil.rmtree(cache_dir, ignore_errors=True)
                stage_cache.rename(cache_dir)
            finally:
                shutil.rmtree(stage_cache, ignore_errors=True)
            prune_cache(cache_prefix)

    print(f"lua runtime artifact ({revision}): {output}", flush=True)


if __name__ == "__main__":
    main()
