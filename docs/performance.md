# Performance

How fast Rex NSH moves terminal output from a program to the screen, how that is measured, and what changed to
make it faster. Every number here comes from benchmarks in the repo; the commands to rerun them are at the end.

## OMG 1.0 的 Linux GTK4 基准

2026 年 12 月 29 日，Cloud 隔离开发容器。应用基线为 `275f975`，测试脚本为 `e0f85d0`。运行 [固定负载](../scripts/performance/workload.ts) 和 [采样器](../scripts/performance/run.py) 得到 [8 轮原始记录](../scripts/performance/linux-2026-12-29.json)，共 400 个界面事件和 3,402 个进程树采样点。以下时间包含 NSH 自动化驱动、输入和等待目标控件的耗时，不能当作键盘到屏幕的硬件延迟或帧时间。

### 结论

- 48 次切换中，两组 P95 均约为 315 ms。四个窗格持续输出时，应用进程的 CPU 中位数分别为 43.81% 和 43.21%（100% 代表一个逻辑核）。打开再关闭命令面板的 P95 从 669 ms 到 797 ms。机器在共享编译，不能由这四对样本断定差别完全由插件引起。
- 大 Diff 是值得下一步拆开测的操作。启用组完成 20 次 Diff 打开，P50 为 1,154 ms。应用峰值 RSS 中位数从关闭组 349.55 MiB 到启用组 387.29 MiB。启用组第一次打开到第二次打开的最近采样分别增加约 30 MiB，第三次至第五次的读数趋于稳定。两组初始 RSS 都在约 198 MiB，查看大 Diff 后才出现主要差距。建议对采集输出、跨语言传递、解析与列表挂载分别计时。本次未调整产品逻辑，也未把内存保留认定为泄漏。
- 退出后首次、0.5 秒和 2 秒三个检查点，8 轮中已跟踪的存活进程、僵尸进程、RSS、FD、线程数均为零。采样无法捕获短于采样间隔且从未被观察到的进程。

### 追加对照，分开看插件启用和 Diff 打开

在同一应用基线上用 `2b694c5` 运行[第二批 8 轮](../scripts/performance/linux-diff-2026-12-29.json)，再记录 400 个界面事件和 3,397 个采样点。两组都启用相同插件，执行相同的命令行 Diff、目录、标签与持续输出任务。一组保持 Inspector 关闭，另一组打开 Git、连续查看同一大 Diff 五次并关闭面板。沿用首批交错顺序，第二批 1 分钟系统负载约 9.4–22.0，表中全部比较只使用本批数据。

| 应用进程指标 | 启用但不打开 Inspector | 打开 Git 并查看大 Diff |
| --- | ---: | ---: |
| 峰值 RSS 中位数 | 348.24 MiB | 387.12 MiB |
| 末次目录补全至首次空闲面板操作的 RSS 增量中位数 | 2.71 MiB | 41.16 MiB |
| 四个持续输出窗格下开关命令面板 P50 / P95 | 570 / 648 ms | 548 / 672 ms |
| 退出后 2 秒残留进程，四轮合计 | 0 | 0 |

本批峰值 RSS 中位数相差 **38.88 MiB**。按与每次操作结束时间最近的进程采样点，Git 状态出现到第一次打开 Diff 增加 7.29 MiB，第一次到第二次增加 30.62 MiB，第二次到第五次仅增加 0.41 MiB（每轮先取差值，再取四轮中位数）。20 次 Diff 打开的 P50 / P95 为 1,196 / 1,267 ms。建议先比较首开、第二次及后续打开时的分配峰值和仍存活的对象，区分解析数据、界面缓存和分配器保留页。此对照一起改变了 Git 面板和 Diff 交互，无法进一步区分单个组件的贡献。

### 实测延迟

单位为 ms，每格依次为 P50、P95、P99，分位数使用 [远端审计的线性插值算法](../scripts/remote-reliability/metrics.py)。样本数为每组总数。只有启用组有 Git Inspector，命令行耗时只作为生成原始 Diff 的参考。

| 操作 | 样本数 | 内置插件关闭 | 内置插件启用 |
| --- | ---: | ---: | ---: |
| 出现首个终端 | 4 | 1687 / 2052 / 2082 | 1411 / 2912 / 3104 |
| 新建标签 | 20 | 374 / 466 / 490 | 395 / 505 / 514 |
| 切换到指定目录的标签 | 48 | 257 / 315 / 359 | 264 / 315 / 336 |
| 目录补全出现首个子目录 | 20 | 480 / 549 / 559 | 466 / 527 / 631 |
| 空闲时开关命令面板 | 32 | 592 / 670 / 683 | 604 / 776 / 801 |
| 持续输出时开关命令面板 | 48 | 586 / 669 / 715 | 611 / 797 / 847 |
| 命令行生成 Diff | 20 | 13 / 19 / 31 | 12 / 36 / 36 |
| Inspector 出现首个改动 | 4 | — | 423 / 461 / 467 |
| Inspector 打开 12,005 行 Diff | 20 | — | 1154 / 1344 / 1386 |

### 资源与复测

| 统计范围 | 关闭组 | 启用组 |
| --- | ---: | ---: |
| 应用进程持续输出期间平均 CPU 的中位数 | 43.81% | 43.21% |
| 完整测试进程树同期平均 CPU 的中位数 | 47.63% | 47.11% |
| 应用进程工作阶段峰值 RSS 的中位数 | 349.55 MiB | 387.29 MiB |
| 进程树工作阶段峰值 RSS 的中位数 | 666.74 MiB | 703.10 MiB |
| 应用进程最大 FD / 线程 | 47 / 129 | 47 / 129 |
| 进程树最大 FD / 线程 | 135 / 173 | 134 / 172 |

1. Ubuntu 24.04.5，AMD EPYC-Genoa，容器上限 20 vCPU / 28 GiB，进程亲和范围 32 个逻辑核，1 分钟系统负载约 19.8–31.1。NSH 0.11.1、Rust 1.101.0、Git 2.43.0、Python 3.12.3，GTK4 开发版、Xvfb、Cairo 软件渲染，窗口 1440 × 850。预热后每轮启动独立应用、Shell、设置和临时仓库。顺序为关、开、开、关、开、关、关、开。Git、Quick Input、Quota 和 AI Rename 一起切换，未使用真实付费服务。仅启用组执行 Inspector 交互，查看后关闭。
2. 每轮 6 标签，按固定顺序切换 12 次。目录含 5,000 个子目录，补全测试到首项出现。Diff 把 6,000 行全替换，420,119 字节。4 个 PTY 各写入 1,050 个 2,016 字节的彩色中文块，目标间隔 20 ms，持续 21 秒。每个输出期间的面板操作都校验与四个写入区间同时重叠。
3. 采样器复用远端审计的 /proc 读取与 CPU 计算。每次采样后等待 150 ms，两组实际间隔中位数均为 176 ms。应用进程内嵌会话服务器，进程树另含 NSH 驱动、Xvfb、Shell 和负载进程。树的 RSS 简单相加可能重复计入共享页。原始记录的时间为 Unix 毫秒，CPU 为累计 tick，内存为 KiB。基准本身不连接 SSH。

```sh
omg-dev exec python3 scripts/performance/run.py --summarize scripts/performance/linux-2026-12-29.json
omg-dev exec python3 scripts/performance/run.py --pilot --out .nsh/pilot
omg-dev exec python3 scripts/performance/run.py --out .nsh/performance
omg-dev exec python3 scripts/performance/run.py --diff-control --out .nsh/diff-control
omg-dev exec python3 scripts/performance/run.py --summarize scripts/performance/linux-diff-2026-12-29.json
```

## The path output takes

```text
program -> PTY (ConPTY) -> pane reader -> pane emulator thread ----------------------> client socket
                                           | Output frame sent first                   |
                                           | libghostty feed (server copy)             | read_frame
                                           | OSC side-channel scan                     | client libghostty feed
                                                                                       | Renderer::frame (dirty rows -> RowPaint)
                                                                                       | draw::draw (RowPaint -> canvas ops)
```

What each stage is measured with:

| Stage | Benchmark |
| --- | --- |
| libghostty feed, snapshots, wire framing, OSC scan | `crates/nex-core/benches/emu.rs` |
| The server's pane pipeline without a PTY (emulator thread, frames, subscribers decoding them) | `crates/nex-core/src/server/bench.rs` (`#[ignore]`d test) |
| End to end through a real server, ConPTY and TCP | `crates/nex-core/benches/server.rs` |
| `Renderer::frame` and `draw::draw` for a 200x60 terminal | `ext/nex-native/src/paint.rs`, `mod bench` (`#[ignore]`d test) |

## Method

- **Workload.** A deterministic generator (`benches/common/mod.rs`) writes about 50 MB of mixed output: `ls --color`
  lines, 256-colour and truecolor SGR (foreground and background, bold, italic, underline), CJK, and plain log
  lines. Every line ends in CRLF, so the terminal scrolls throughout. The native bench builds a 200x60 screen of
  similar content, plus box drawing and block elements.
- **Timing.** No bench crate: the benches use `std::time::Instant` and report the best (and median) of several
  runs. Throughput is MB/s (10^6 bytes) of program output.
- **Before and after in one run.** The native bench keeps the old renderer (`paint::reference`) and the old drawing
  code (`draw_reference.rs`) as test-only modules and times both alternately in the same process, so both see the
  same machine state. Server-side "before" numbers come from the same benches built against the previous
  `proto.rs` / `server.rs`.
- **Noise.** The i7-13700KF has performance and efficiency cores; a thread placed on an E-core runs at about half
  speed, which made early runs swing by 2x. All numbers below were taken pinned to one logical CPU per P-core
  (`start /affinity 5555`).
- **Identical behaviour.** The optimized renderer is checked against the reference renderer on every style,
  wide and combining characters, hyperlinks, background-only cells, selection, search highlights and minimum
  contrast, for full and incremental frames (`paint::reference::optimized_frames_equal_the_reference`). The
  optimized drawing is replayed against the reference drawing and must paint the same shapes and text with the
  same fill, font and alignment (`draw::tests::draws_what_the_reference_draws`). The new frame encoder is checked
  byte for byte against the generic one (`proto::tests::output_frames_match_the_generic_encoder`), and the wire
  format is checked to be unchanged (`proto::tests::byte_fields_keep_the_wire_format`).

Machine: Intel Core i7-13700KF, Windows 11 (build 28000), Rust 1.100.1 stable, release profile.

## Results

### Rendering (client): `Renderer::frame` and `draw::draw`, 200x60

| Per frame | Before | After | Budget |
| --- | ---: | ---: | ---: |
| Full frame (first paint, theme change, resize) | 690 µs | 304 µs | < 3 ms |
| Full frame with search highlights | 699 µs | 313 µs | |
| Nothing changed | 0.4 µs | 0.4 µs | |
| One row changed (incl. feeding the keystroke) | 6.8 µs | 4.2 µs | < 0.5 ms |
| Full scroll: one new line, all 60 rows rebuilt (incl. feed) | 666 µs | 303 µs | < 0.5 ms |
| `draw::draw` for all 60 rows | 224 µs | 152 µs | |
| Canvas ops per row (average / maximum) | 80 / 207 | 57 / 137 | |

### Frames on screen (macOS)

On macOS a canvas whose content changes is drawn again on the main thread by CoreGraphics, glyph by glyph; one that
only moves is not. Profiles of a scrolling terminal showed 58-80% of the main thread there, against under 1 ms per
frame for JavaScript and the engine together. So what matters is how many canvases change:

- **Scrolling.** `rows.rs` matches each new frame's rows with those on screen: a row keeps its canvas and moves with
  it. Scrolling by one line draws one row, not all of them.
- **Resizing panes.** A pane asks its program for a new size once the size has rested for 60 ms, and the panes the
  pointer passes while an edge is dragged are not hovered (that made their header buttons at every step).
- **The panes' edges** under glass had blurred inset shadows, which the window server blurs again at every size; the
  commit then waits for it, and a third of the frames of a drag were late. The glow is two gradients now
  (`paneGlassGlow`), within 3 of 255 levels of the shadows where compared.
- **The Command Palette** is a `List`; its rows, and the parts of the server's model that did not change
  (`src/nex/share.ts`), stay the same objects, so an update makes only the views of what changed again.

The FPS monitor's median with one step per display frame (`requestAnimationFrame`) for 8 seconds, a 1400x900 window on
a 120 Hz 8-core Mac, the two builds run alternately, two runs each. The machine was busy with other work (load average
30-97), which shows in the spread:

| | Before | After |
| --- | ---: | ---: |
| Scrolling a terminal by 2 lines | 12 fps | 62-109 fps |
| Moving a vertical edge between 3 panes | 21-22 fps | 87-116 fps |
| Moving a horizontal edge between them | 36-39 fps | 103 fps |
| Moving the Command Palette's selection | 110-118 fps | 97-112 fps |

At a load average of 7-8, leaving out the blurred shadows alone took the vertical edge from 107-113 to 120 fps, and late
frames from 21-32% to none. The palette's gain is in its spikes: the heaviest commit went from 410 items in 15 ms to 98
in 2.6 ms.

### Server

| | Before | After |
| --- | ---: | ---: |
| Pane pipeline, no PTY, 200x60, no subscriber | 189 MB/s | 271 MB/s |
| Pane pipeline, 64 KiB reads, 1 subscriber decoding | 196 MB/s | 260 MB/s |
| Pane pipeline, 4 KiB reads, 1 subscriber | 211 MB/s | 262 MB/s |
| Pane pipeline, 64 KiB reads, 3 subscribers | 210 MB/s | 266 MB/s |
| Output frame encode (64 KiB messages) | 1,448 MB/s | 3,672 MB/s |
| Output frame decode | 1,446 MB/s | 13,007 MB/s |
| Snapshot frame encode (3.2 MB snapshot) | 3.12 ms | 0.95 ms |
| OSC side-channel scan | 1,251 MB/s | 2,906 MB/s |
| End to end through ConPTY, 80x24 | 17-21 MB/s | 17-21 MB/s |
| End to end through ConPTY, 200x60 | 14-17 MB/s | 14-17 MB/s |

The pipeline target of 100 MB/s is met with room to spare; what remains is libghostty's own parsing.

### libghostty (unchanged, for reference)

| | |
| --- | ---: |
| Feed, 80x24, 64 KiB writes | 328 MB/s |
| Feed, 200x60, 64 KiB writes | 307-322 MB/s |
| Feed, 200x60, 256 KiB writes | 315-322 MB/s |
| Feed, 200x60, 256 B writes | 272-275 MB/s |
| Snapshot of 200x60 + 10,000 lines (3.22 MB): encode | 3.9-4.1 ms |
| Same snapshot: decode | 6.2 ms |

## What changed

**`ext/nex-native/src/paint.rs`: reading cells.** Each cell used to cost about ten calls into libghostty and a
heap allocation. Now:

- The style and the resolved foreground are read when the style id changes, not for every cell; a text cell's
  background is cached with them (a style's background), while background-only cells still ask for their own. Style
  ids belong to a page, so the cache lives for one row.
- A single-codepoint cell's character comes from the raw cell; only grapheme clusters ask for the cluster, into a
  stack buffer instead of a `Vec<char>`.
- The selection is read once per row (`RowIteration::selection`) instead of asking every cell.
- Hyperlinks are asked per cell only in rows libghostty says may have one.
- Minimum contrast is skipped up front when it is off (the default), and the row's highlights reuse one buffer.

**`ext/nex-native/src/draw.rs`: canvas ops.** A small `Pen` tracks the fill style and skips setting a fill equal to
the current one (box drawing set the same colour once per cell, decorations once per decoration); parsed fonts are
cached per thread instead of parsing the CSS font string at every bold/regular switch; the last RGB-to-HSLA
conversion is reused. The shapes, text and their colours are the same as before.

**`crates/nex-core/src/proto.rs`: framing.** Terminal bytes (`Output`, `Snapshot`, `Input` data) are serialized as one
byte string instead of a sequence of numbers. Postcard writes both the same way (a varint length, then the bytes), so
the wire format and `PROTOCOL_VERSION` are unchanged, but encoding and decoding are now a copy instead of a per-byte
visit. `encode_frame` serializes after a 4-byte gap and patches the length in, instead of serializing and then
copying behind a prefix. `output_frame(pane, &[u8])` builds an `Output` frame straight from a borrowed slice.

**`crates/nex-core/src/server.rs`: the pane emulator thread.** `process_output` sends the output frame to subscribers
before feeding the server's emulator, so clients parse in parallel with the server (ordering is unchanged: snapshots
and subscriptions are made on the same thread, between whole chunks). It no longer copies the chunk into a message
first, and makes no frame at all when nobody is subscribed (a pane in a background session).

**`crates/nex-core/src/osc.rs`: the side-channel scanner** skips text between escapes eight bytes at a time looking for
the next ESC.

## Findings

- **ConPTY is the end-to-end ceiling on Windows**: about 15-20 MB/s, the same before and after, while the server
  itself sustains about 260 MB/s. ConPTY parses and re-renders everything a program writes and hands it over in
  about 4 KiB pieces (13,000 frames for 52 MB). Lifting it means ConPTY's passthrough mode or a newer conpty than
  the system's, not changes in Rex.
- **The scrollback budget keeps fewer lines than asked for.** `Emulator::new` turns the line count into libghostty's
  byte budget at 400 bytes a line, but a 200-column row takes several times that: a "10,000 lines" budget keeps about
  4,900 lines at 80 columns and about 2,000 at 200 columns. This was not changed (it would raise memory per pane);
  scaling the budget with the column count would make the setting mean what it says.
- **Attaching to a large scrollback** costs about 4 ms to snapshot and 6 ms to rebuild for 10,000 lines at 200
  columns. libghostty's `snapshot::Decoder::ready` / `next_page` could show the screen first and restore history in
  the background if that ever matters.

## Rerunning

From the crate directories, with the repo's `.cargo/config.toml` in effect (it selects `rust-lld` and libghostty's
prebuilt library). On Windows, run the built binaries under `start /affinity 5555` for steady numbers.

```sh
# Emulator, snapshots, framing, OSC scan (add `-- quick` for an 8 MB workload)
cd crates/nex-core
cargo bench --bench emu

# End to end through a real server and ConPTY (add `-- quick`)
cargo bench --bench server

# The server's pane pipeline without a PTY
cargo test --release --lib bench_pipeline -- --ignored --nocapture

# Renderer::frame and draw::draw, before and after side by side
cd ../../ext/nex-native
cargo test --release bench_frame_and_draw -- --ignored --nocapture
```

Pinned to the P-cores (paths are where cargo put the binaries; `cargo bench --no-run` and `cargo test --no-run` print
them):

```bat
start /affinity 5555 /wait /b target\release\...\emu-<hash>.exe
start /affinity 5555 /wait /b target\release\...\nex_native-<hash>.exe bench_frame_and_draw --ignored --nocapture
```
