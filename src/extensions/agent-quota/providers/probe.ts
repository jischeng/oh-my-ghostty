// Run on the pane's host, including for local panes. ExecPane has no stdin.
// Don't source login files, search the project for executables, or let Python
// import modules from the current directory. Raw files, CLI responses and
// stderr stay on the host. Only allowlisted scalar fields leave the probe.
import { shellQuote } from "./shared";

const prelude = String.raw`
import base64, json, math, os, re, shutil, stat, subprocess, sys
home = os.environ['HOME']

def configured(name, fallback):
    value = os.environ.get(name)
    return value if value and os.path.isabs(value) else fallback

def regular(path, tail=0):
    # Refuse links, special devices, pipes and unexpectedly large files.
    parent = os.path.dirname(path)
    while parent and parent != '/' and parent != home:
        if os.path.islink(parent):
            return None
        parent = os.path.dirname(parent)
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode):
            return None
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as f:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                return None
            if tail:
                f.seek(max(0, info.st_size - tail))
            elif info.st_size > 1024 * 1024:
                return None
            return f.read(tail or 1024 * 1024)
    except OSError:
        return None

def read_json(path):
    try:
        obj = json.loads(regular(path) or b'null')
        return obj if isinstance(obj, dict) else None
    except (ValueError, RecursionError):
        return None

def safe(value):
    if isinstance(value, (float, int)):
        return math.isfinite(value)
    if not isinstance(value, str) or len(value) > 160:
        return False
    return not re.search(r'[\x00-\x1f\x7f]|(?:bearer|basic)\s+|(?:token|secret|password|api.?key|cookie|authorization)\s*[:=]|(?:sk-|gh[pousr]_|glpat-|AIza|eyJ)[\w.-]{6,}', value, re.I)

def fields(obj, keys):
    if not isinstance(obj, dict):
        return {}
    return {k: obj[k] for k in keys.split() if safe(obj.get(k))}

def email(value):
    if isinstance(value, str) and safe(value) and re.fullmatch(r"[^\s@:;/<>]+@[^\s@:;/<>]+", value.strip()):
        return value.strip()
    return None

def pack(obj):
    return base64.b64encode(json.dumps(obj).encode()).decode('ascii')
`;

export function quotaProbe(body: string, ...args: string[]): string {
  return [
    'case "$HOME" in /*) cd "$HOME" || exit 1 ;; *) exit 1 ;; esac',
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:/usr/bin:/bin"',
    "unset SDKROOT",
    "if ! command -v python3 >/dev/null 2>&1; then",
    `  echo '{"error":"Python 3 is required to check quota","code":"python_missing"}'`,
    "  exit 0",
    "fi",
    `exec python3 -I -c ${shellQuote(prelude + body)} ${args.map(shellQuote).join(" ")} 2>/dev/null`,
  ].join("\n");
}
