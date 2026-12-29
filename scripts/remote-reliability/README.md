# OMG 1.0 Remote Runtime Reliability Stress & Soak Harness

Reproducible, strictly isolated empirical benchmarks for OMG 1.0 (`nex/main` Protocol 10 + `omgd` remote runtime) running inside `omg-dev-ubuntu24` against the isolated `omg-ssh-target` container (`omg-ssh-test`).

## Isolation Guarantees

- **Zero host or sibling impact:** Never runs `omg-dev ssh-cut`, never connects outside `omg-ssh-target` / `127.0.0.1`, never touches host `~/.ssh`, `~/.omg`, or shared `known_hosts`.
- **Per-test TCP fault proxy (`tcp_fault_proxy.py`):** Binds `127.0.0.1:<ephemeral>` → `omg-ssh-target:22` (enforcing an allowlist of isolated targets only) with programmable `pass`, `drop` (FIN), `rst` (TCP RST via `SO_LINGER`), `blackhole` (silent stall), and `delay` modes.
- **Isolated `nexd` instances (`nex_client.py`):** Each benchmark launches its own `nexd` with fresh temporary `NEX_HOME`, `XDG_CONFIG_HOME`, `NEX_REX_LISTEN=none`, `OMG_SSH_CONFIG`, and unset `LD_LIBRARY_PATH`.
- **Targeted remote cleanup (`metrics.py`):** Tracks every remote session UUID created by the run (`PaneLocation::Ssh.session`) and cleans up **only** those exact active session shells on teardown, leaving unrelated sessions on `omg-ssh-target` untouched.

## Files

| Script | Role |
| --- | --- |
| `tcp_fault_proxy.py` | Reusable per-test TCP fault-injecting proxy + temp SSH config / pinned `known_hosts` generator |
| `nex_client.py` | Pure-Python Nex Protocol 10 (with Protocol 9 fallback) postcard client + `IsolatedNexd` lifecycle manager |
| `metrics.py` | Local `/proc` (RSS, threads, FD types, descendants, orphans, `/tmp/omg-nex-*`, TCP conns) & remote `omg-ssh-target` (`omgd` host + UUID-scoped sessions) sampler |
| `bench_churn.py` | Benchmark 1: Repeated remote pane churn (`ClosePane` vs clean `exit` vs mid-flight close) & retained-session vs true-leak analysis |
| `bench_reconnect.py` | Benchmark 2: Multi-round disconnect/reconnect (`rst`, `drop`, optional 45s `blackhole`) resource & recovery latency trends |
| `bench_concurrency.py` | Benchmark 3: 4–5 concurrent heavy-streaming remote panes vs interactive remote/local PTY & `ExecPane` latency (shared vs dedicated client) |
| `bench_soak.py` | Benchmark 4: Multi-minute continuous mixed-activity soak (probes, bursts, churn, reconnects, idle windows) with time-series CPU/RSS/FD telemetry |
| `run_all.py` | Unified runner supporting `--quick` and `--suite churn|reconnect|concurrency|soak|all` |

## Prerequisites

Build `nexd` in the worktree first (once):

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability
omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml
```

## Quick Verification (`--quick`, ~2 min total)

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py --quick
```

Or run individual benchmarks in `--quick` mode:

```sh
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_churn.py --quick
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_reconnect.py --quick
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_concurrency.py --quick
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_soak.py --quick
```

## Full Empirical Stress & Soak Suite (~8–9 min total)

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py --json-out /tmp/omg-remote-reliability-full.json
```

The churn check measures remote records before fixture cleanup. The host normally
acknowledges a pending close before its five-second termination grace period ends.
Missing or still-active records for explicitly closed panes fail the benchmark.
For a quota regression run, pass `--close-pane-cycles 66` to `bench_churn.py`.

Individual full commands follow.

```sh
# 1. 36-cycle churn (20 ClosePane + 12 clean exit + 4 mid-flight close)
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_churn.py

# 2. 10-round disconnect/reconnect (includes 1 real silent blackhole round ~45s)
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_reconnect.py

# 3. 5 concurrent streaming remote panes + 20 probes per scenario (shared vs dedicated client)
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_concurrency.py

# 4. 4-minute (240s) sustained mixed-activity soak with 5s sampling
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_soak.py --duration 240 --sample-interval 5
```

## Standalone TCP Fault Proxy Usage

```sh
omg-dev exec python3 scripts/remote-reliability/tcp_fault_proxy.py \
  --upstream-host omg-ssh-target --upstream-port 22 \
  --port-file /tmp/proxy.port --control-file /tmp/proxy.ctl
# Control modes:
# echo '{"mode":"drop"}' > /tmp/proxy.ctl
# echo '{"mode":"rst"}' > /tmp/proxy.ctl
# echo '{"mode":"blackhole"}' > /tmp/proxy.ctl
# echo '{"mode":"pass","delay_ms":100}' > /tmp/proxy.ctl
# echo '{"mode":"pass"}' > /tmp/proxy.ctl
```
