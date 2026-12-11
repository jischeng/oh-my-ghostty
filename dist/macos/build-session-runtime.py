#!/usr/bin/env python3
"""Build matching native and Linux runtime artifacts, serially, without remote tools."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CACHE_ROOT = ROOT / ".release-build" / "_cache" / "session-runtime"


def load_validator():
    spec = importlib.util.spec_from_file_location(
        "check_session_runtime", Path(__file__).with_name("check-session-runtime.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.validate


def compute_cache_key(revision: str, macos_mode: str, linux_archs: str, zig_ver: str, rustc_ver: str) -> str:
    h = hashlib.sha256()
    for token in (revision, macos_mode, linux_archs, platform.machine(), zig_ver, rustc_ver):
        h.update(token.encode())
        h.update(b"\0")
    for base in ("src", "include"):
        for path in sorted((ROOT / base).rglob("*")):
            if path.is_file():
                h.update(str(path.relative_to(ROOT)).encode())
                h.update(path.read_bytes())
    for rel in ("build.zig", "build.zig.zon", "dist/macos/session-runtime-askpass.sh"):
        p = ROOT / rel
        if p.is_file():
            h.update(rel.encode())
            h.update(p.read_bytes())
    return h.hexdigest()


def prune_cache(prefix: str, keep: int = 2) -> None:
    if not CACHE_ROOT.is_dir():
        return
    entries = sorted(
        (p for p in CACHE_ROOT.iterdir() if p.is_dir() and p.name.startswith(prefix)),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for stale in entries[keep:]:
        shutil.rmtree(stale, ignore_errors=True)


def run(args, **kwargs):
    subprocess.run(args, cwd=ROOT, check=True, **kwargs)


def sign_adhoc(paths):
    """Re-sign copied Mach-O files after load-command edits.

    install_name_tool and lipo invalidate the linker's ad-hoc signature, and
    Apple silicon refuses to execute a Mach-O whose pages no longer match it.
    The installing script runs these artifacts before the app bundle is signed,
    so they must carry a usable signature here.
    """
    for path in paths:
        run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', str(path)])


SNAPSHOT_EXCLUDED_FILES = {"AGENTS.md", "fixture.zig", "verify-kaitai.py"}


def compute_snapshot_source_digest(root: Path = ROOT) -> str:
    """Hash only the wire snapshot format sources under src/terminal/snapshot."""
    snapshot_root = root / "src/terminal/snapshot"
    snapshot_digest = hashlib.sha256()
    for path in sorted(snapshot_root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(snapshot_root)
        if "testdata" in rel.parts or path.name in SNAPSHOT_EXCLUDED_FILES:
            continue
        snapshot_digest.update(str(path.relative_to(root)).encode())
        snapshot_digest.update(path.read_bytes())
    return snapshot_digest.hexdigest()


def snapshot_revision(source_digest, compatibility):
    """Only exact, verified source trees may share an earlier snapshot epoch."""
    hexadecimal = set("0123456789abcdef")
    if len(source_digest) != 64 or not set(source_digest) <= hexadecimal:
        raise ValueError("invalid snapshot source digest")
    if not isinstance(compatibility, dict) or any(
        not isinstance(key, str) or len(key) != 64 or not set(key) <= hexadecimal
        or not isinstance(value, str) or len(value) != 20 or not set(value) <= hexadecimal
        for key, value in compatibility.items()
    ):
        raise ValueError("invalid snapshot compatibility map")
    return compatibility.get(source_digest, source_digest[:20])


def ghostty_base_version(root: Path = ROOT) -> str:
    plist = root / "macos/Ghostty-Info.plist"
    if plist.is_file():
        try:
            ver = subprocess.check_output(
                ["/usr/bin/plutil", "-extract", "GhosttyBaseVersion", "raw", str(plist)],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if ver:
                return ver
        except subprocess.CalledProcessError:
            pass
    return "1.4.1-dev"


def linux_vt_library_and_soname(lib_dir: Path) -> tuple[Path, str]:
    library = next(p for p in lib_dir.glob("libghostty-vt.so.*") if not p.is_symlink())
    major = library.name.split(".so.", 1)[1].split(".", 1)[0]
    if not major.isdigit():
        raise ValueError(f"unexpected Linux VT library name: {library.name}")
    soname = f"libghostty-vt.so.{major}"
    soname_link = lib_dir / soname
    if soname_link.exists() and soname_link.resolve() != library.resolve():
        raise ValueError(f"Linux SONAME {soname} does not resolve to {library.name}")
    return library, soname


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--cli-output', type=Path, default=None,
                        help='optional destination path for the standalone macOS omg CLI binary')
    parser.add_argument('--linux', default='x86_64,aarch64')
    parser.add_argument('--macos', default='native', choices=['native', 'all'])
    parser.add_argument('--no-cache', action='store_true')
    args = parser.parse_args()
    output = args.output.resolve()
    cli_output = args.cli_output.resolve() if args.cli_output else None
    use_cache = not args.no_cache and os.environ.get('OMG_RELEASE_NO_CACHE') != '1'
    # Content-derived revision also distinguishes uncommitted development builds.
    digest = hashlib.sha256()
    for base in [
        'control-protocol/src',
        'control-protocol/schema',
        'session-runtime/src',
        'session-runtime/mobile-support',
        'include/ghostty/vt',
        'src/terminal',
    ]:
        for path in sorted((ROOT / base).rglob('*')):
            if path.is_file():
                digest.update(str(path.relative_to(ROOT)).encode())
                digest.update(path.read_bytes())
    for path in [
        ROOT/'dist/macos/build-mobile-support.py',
        ROOT/'control-protocol/Cargo.toml', ROOT/'control-protocol/Cargo.lock',
        ROOT/'session-runtime/Cargo.toml', ROOT/'session-runtime/Cargo.lock',
        ROOT/'session-runtime/build.rs', ROOT/'session-runtime/LICENSE.herdr',
        ROOT/'src/shell-integration/omg/omg.py',
        ROOT/'session-runtime/LICENSE.termio',
        ROOT/'session-runtime/THIRD-PARTY-NOTICES', Path(__file__).resolve(),
        ROOT/'dist/macos/session-runtime-snapshot-compatibility.json',
    ]:
        digest.update(str(path.relative_to(ROOT)).encode())
        digest.update(path.read_bytes())
    revision = digest.hexdigest()[:20]
    zig = Path(subprocess.check_output(['mise', 'exec', 'zig@0.17.1', '--', 'which', 'zig'], text=True).strip())
    zig_ver = subprocess.check_output([str(zig), 'version'], text=True).strip()
    rustc = subprocess.check_output(['rustup', 'which', 'rustc'], text=True).strip()
    rustc_ver = subprocess.check_output([rustc, '--version'], text=True).strip()
    native = 'aarch64' if platform.machine() == 'arm64' else 'x86_64'
    linux_archs = tuple(arch for arch in args.linux.split(',') if arch)
    validate = load_validator()
    cache_prefix = f'{args.macos}-'
    cache_dir = CACHE_ROOT / f'{cache_prefix}{compute_cache_key(revision, args.macos, args.linux, zig_ver, rustc_ver)[:24]}'
    cached_bundle = cache_dir / 'bundle'
    cached_cli = cache_dir / 'cli' / 'omg'
    if use_cache and cached_bundle.is_dir() and (cli_output is None or cached_cli.is_file()):
        try:
            validate(cached_bundle, native, all_macos=(args.macos == 'all'), linux_archs=linux_archs)
            if output.exists():
                shutil.rmtree(output)
            shutil.copytree(cached_bundle, output)
            if cli_output is not None:
                cli_output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(cached_cli, cli_output)
                cli_output.chmod(0o755)
            os.utime(cache_dir, None)
            print(f'runtime artifacts (cached {revision}): {output}', flush=True)
            return
        except Exception:
            shutil.rmtree(cache_dir, ignore_errors=True)
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True, exist_ok=True)
    compatibility = json.loads((ROOT/'dist/macos/session-runtime-snapshot-compatibility.json').read_text())
    snap_rev = snapshot_revision(compute_snapshot_source_digest(ROOT), compatibility)
    targets = [(f'macos-{native}', None, None)]
    if args.macos == 'all':
        other = 'x86_64' if native == 'aarch64' else 'aarch64'
        targets.append((f'macos-{other}', f'{other}-apple-darwin', f'{other}-macos.13.0'))
    for arch in filter(None, args.linux.split(',')):
        if arch not in {'x86_64', 'aarch64'}: raise ValueError('invalid Linux architecture')
        targets.append((f'linux-{arch}', f'{arch}-unknown-linux-gnu', f'{arch}-linux-gnu.2.28'))
    cli_stage = Path(tempfile.mkdtemp(prefix='omg-cli-stage-'))
    try:
        for name, rust_target, zig_target in targets:
            destination = output/name
            destination.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(prefix='omg-runtime-build-') as tmp:
                tmp = Path(tmp)
                prefix = tmp/'vt'
                command = [str(zig), 'build', '-Demit-lib-vt', '-Demit-macos-app=false',
                           '-Doptimize=ReleaseFast', f'-Dversion-string={ghostty_base_version(ROOT)}', '--prefix', str(prefix)]
                if zig_target: command.append('-Dtarget=' + zig_target)
                run(command)
                env = os.environ.copy()
                env['RUSTC'] = rustc
                env['OMG_VT_LIB_DIR'] = str(prefix/'lib')
                if not rust_target:
                    # A Homebrew binutils entry on PATH shadows Apple's `ar` with GNU
                    # ar, whose archives ld64 rejects as "not 8-byte aligned".
                    env.setdefault('OMG_RUNTIME_CC', '/usr/bin/cc')
                    env.setdefault('OMG_RUNTIME_AR', '/usr/bin/ar')
                cargo = ['cargo', 'build', '--manifest-path', 'session-runtime/Cargo.toml', '--release']
                if rust_target:
                    run(['rustup', 'target', 'add', rust_target])
                    cc = tmp/'cc'
                    ar = tmp/'ar'
                    if name.startswith('macos-'):
                        sdk = subprocess.check_output(['xcrun', '--show-sdk-path'], text=True).strip()
                        apple_arch = 'arm64' if name.endswith('aarch64') else 'x86_64'
                        cc.write_text(f'#!/bin/sh\nexec /usr/bin/clang -arch {apple_arch} -isysroot "{sdk}" -mmacosx-version-min=13.0 "$@"\n')
                    else:
                        cc.write_text(f'#!/bin/sh\nexec "{zig}" cc -target {zig_target} "$@"\n')
                    ar.write_text(f'#!/bin/sh\nexec "{zig}" ar "$@"\n')
                    cc.chmod(0o700)
                    ar.chmod(0o700)
                    env['OMG_RUNTIME_CC'] = str(cc)
                    env['OMG_RUNTIME_AR'] = str(ar)
                    env['CARGO_TARGET_' + rust_target.upper().replace('-', '_') + '_LINKER'] = str(cc)
                    cargo += ['--target', rust_target]
                run(cargo, env=env)
                target_release_dir = ROOT/'session-runtime/target'
                if rust_target: target_release_dir /= rust_target
                target_release_dir /= 'release'
                binary = target_release_dir/'omgd'
                shutil.copy2(binary, destination/'omgd')
                if name.startswith('linux-'):
                    library, soname = linux_vt_library_and_soname(prefix/'lib')
                    shutil.copy2(library, destination/soname)
                else:
                    library = next(p for p in (prefix/'lib').glob('libghostty-vt.*.dylib') if not p.is_symlink())
                    shutil.copy2(library, destination/library.name)
                    run(['/usr/bin/install_name_tool', '-id', '@rpath/' + library.name, str(destination/library.name)])
                    dependencies = subprocess.check_output(['/usr/bin/otool', '-L', str(destination/'omgd')], text=True)
                    for line in dependencies.splitlines()[1:]:
                        dependency = line.strip().split(' (')[0]
                        if 'libghostty-vt' in dependency:
                            run(['/usr/bin/install_name_tool', '-change', dependency, '@rpath/' + library.name, str(destination/'omgd')])
                    sign_adhoc([destination/library.name, destination/'omgd'])
                    cli_src = target_release_dir/'omg'
                    if cli_src.is_file():
                        cli_dest = cli_stage / name / 'omg'
                        cli_dest.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(cli_src, cli_dest)
                        cli_deps = subprocess.check_output(['/usr/bin/otool', '-L', str(cli_dest)], text=True)
                        for line in cli_deps.splitlines()[1:]:
                            dependency = line.strip().split(' (')[0]
                            if 'libghostty-vt' in dependency:
                                run(['/usr/bin/install_name_tool', '-change', dependency, '@rpath/' + library.name, str(cli_dest)])
                        rpaths = subprocess.check_output(['/usr/bin/otool', '-l', str(cli_dest)], text=True)
                        if '@executable_path/../session-runtime' not in rpaths:
                            run(['/usr/bin/install_name_tool', '-add_rpath', '@executable_path/../session-runtime', str(cli_dest)])
                        sign_adhoc([cli_dest])
                    elif cli_output is not None:
                        raise FileNotFoundError(f'missing built omg CLI binary: {cli_src}')
                if name.startswith('macos-'):
                    apple_arch = 'arm64' if name == 'macos-aarch64' else 'x86_64'
                    run([sys.executable, str(ROOT/'dist/macos/build-mobile-support.py'),
                         '--output', str(destination/'omg-mobile-support'), '--arch', apple_arch])
                    sign_adhoc([destination/'omg-mobile-support'])
                for notice in ('LICENSE.herdr', 'LICENSE.termio', 'THIRD-PARTY-NOTICES'):
                    shutil.copy2(ROOT/'session-runtime'/notice, destination/notice)
                (destination/'snapshot-revision').write_text(snap_rev + '\n')
                files = [{'name': p.name, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}
                         for p in sorted(destination.iterdir()) if p.name != 'manifest.json' and p.is_file()]
                (destination/'manifest.json').write_text(json.dumps({'revision': revision, 'platform': name, 'files': files}, indent=2)+'\n')
            print(f'built {name} {revision}', flush=True)
        for path in (output/f'macos-{native}').iterdir():
            if path.name != 'manifest.json': shutil.copy2(path, output/path.name)
        if args.macos == 'all':
            for path in (output/f'macos-{native}').iterdir():
                if path.name not in ('omgd', 'omg-mobile-support') and path.suffix != '.dylib': continue
                run(['/usr/bin/lipo', '-create', str(output/'macos-aarch64'/path.name),
                     str(output/'macos-x86_64'/path.name), '-output', str(output/path.name)])
                sign_adhoc([output/path.name])
        staged_cli_final = None
        native_cli = cli_stage / f'macos-{native}' / 'omg'
        if native_cli.is_file():
            staged_cli_final = cli_stage / 'omg'
            if args.macos == 'all':
                run(['/usr/bin/lipo', '-create', str(cli_stage/'macos-aarch64'/'omg'),
                     str(cli_stage/'macos-x86_64'/'omg'), '-output', str(staged_cli_final)])
                sign_adhoc([staged_cli_final])
            else:
                shutil.copy2(native_cli, staged_cli_final)
            if cli_output is not None:
                cli_output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(staged_cli_final, cli_output)
                cli_output.chmod(0o755)
        shutil.copy2(ROOT/'dist/macos/session-runtime-askpass.sh', output/'askpass')
        (output/'askpass').chmod(0o755)
        (output/'revision').write_text(revision+'\n')
        (output/'snapshot-revision').write_text(snap_rev+'\n')
        validate(output, native, all_macos=(args.macos == 'all'), linux_archs=linux_archs)
        if use_cache:
            CACHE_ROOT.mkdir(parents=True, exist_ok=True)
            stage = Path(tempfile.mkdtemp(prefix='.stage-', dir=CACHE_ROOT))
            try:
                shutil.copytree(output, stage / 'bundle')
                if staged_cli_final is not None and staged_cli_final.is_file():
                    (stage / 'cli').mkdir(parents=True, exist_ok=True)
                    shutil.copy2(staged_cli_final, stage / 'cli' / 'omg')
                if cache_dir.exists():
                    shutil.rmtree(cache_dir, ignore_errors=True)
                stage.rename(cache_dir)
            finally:
                shutil.rmtree(stage, ignore_errors=True)
            prune_cache(cache_prefix)
    finally:
        shutil.rmtree(cli_stage, ignore_errors=True)
    print(f'runtime artifacts: {output}', flush=True)


if __name__ == '__main__': main()
