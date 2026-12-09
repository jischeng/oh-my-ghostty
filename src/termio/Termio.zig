//! Primary terminal IO ("termio") state. This maintains the terminal state,
//! pty, subprocess, etc. This is flexible enough to be used in environments
//! that don't have a pty and simply provides the input/output using raw
//! bytes.
pub const Termio = @This();

const std = @import("std");
const assert = @import("../quirks.zig").inlineAssert;
const Allocator = std.mem.Allocator;
const ArenaAllocator = std.heap.ArenaAllocator;
const EnvMap = std.process.Environ.Map;
const posix = std.posix;
const termio = @import("../termio.zig");
const StreamHandler = @import("stream_handler.zig").StreamHandler;
const terminalpkg = @import("../terminal/main.zig");
const global = @import("../global.zig");
const xev = global.xev;
const renderer = @import("../renderer.zig");
const apprt = @import("../apprt.zig");
const internal_os = @import("../os/main.zig");
const windows = internal_os.windows;
const configpkg = @import("../config.zig");
const ProcessInfo = @import("../pty.zig").ProcessInfo;
const compat_file = @import("../lib/compat/file.zig");

const log = std.log.scoped(.io_exec);

/// Mutex state argument for queueMessage.
pub const MutexState = enum { locked, unlocked };

/// Allocator
alloc: Allocator,

/// This is the implementation responsible for io.
backend: termio.Backend,

/// The derived configuration for this termio implementation.
config: DerivedConfig,

/// The terminal emulator internal state. This is the abstract "terminal"
/// that manages input, grid updating, etc. and is renderer-agnostic. It
/// just stores internal state about a grid.
terminal: terminalpkg.Terminal,

/// The shared render state
renderer_state: *renderer.State,

/// A handle to wake up the renderer. This hints to the renderer that
/// a repaint should happen.
renderer_wakeup: xev.Async,

/// The mailbox for notifying the renderer of things.
renderer_mailbox: *renderer.Thread.Mailbox,

/// The mailbox for communicating with the surface.
surface_mailbox: apprt.surface.Mailbox,

/// The cached size info
size: renderer.Size,

/// The mailbox implementation to use.
mailbox: termio.Mailbox,

/// The stream parser. This parses the stream of escape codes and so on
/// from the child process and calls callbacks in the stream handler.
terminal_stream: StreamHandler.Stream,

/// Last time the cursor was reset. This is used to prevent message
/// flooding with cursor resets.
last_cursor_reset: ?std.Io.Timestamp = null,

/// True while a visual-only live resize has updated `self.size` and the
/// terminal grid without yet publishing that geometry to `self.backend`.
has_uncommitted_visual_resize: bool = false,

/// True when `processOutputLocked` promoted an uncommitted visual resize to a
/// backend commit because the child entered alternate-screen or inline-TUI mode
/// while docked. Cleared on the next explicit host `resize`.
visual_dock_auto_committed: bool = false,

/// State we have for thread enter. This may be null if we don't need
/// to keep track of any state or if its already been freed.
thread_enter_state: ?*ThreadEnterState = null,

/// The state we need to keep around only until we enter the IO
/// thread. Then we can throw it all away.
const ThreadEnterState = struct {
    arena: ArenaAllocator,

    /// Initial input to send to the subprocess after starting. This
    /// memory is freed once the subprocess start is attempted, even
    /// if it fails, because Exec only starts once.
    input: configpkg.io.RepeatableReadableIO,

    pub fn create(
        alloc: Allocator,
        config: *const configpkg.Config,
    ) !?*ThreadEnterState {
        // If we have no input then we have no thread enter state
        if (config.input.list.items.len == 0) return null;

        // Create our arena allocator
        var arena = ArenaAllocator.init(alloc);
        errdefer arena.deinit();
        const arena_alloc = arena.allocator();

        // Allocate our ThreadEnterState
        const ptr = try arena_alloc.create(ThreadEnterState);

        // Copy the input from the config
        const input = try config.input.cloneParsed(arena_alloc);

        // Return the initialized state
        ptr.* = .{
            .arena = arena,
            .input = input,
        };
        return ptr;
    }

    pub fn destroy(self: *ThreadEnterState) void {
        self.arena.deinit();
    }

    /// Prepare the inputs for use. Allocations happen on the arena.
    pub fn prepareInput(
        self: *ThreadEnterState,
    ) (Allocator.Error || error{InputNotFound})![]const Input {
        const alloc = self.arena.allocator();

        var inputs: std.ArrayList(Input) = try .initCapacity(
            alloc,
            self.input.list.items.len,
        );
        errdefer for (inputs.items) |item| item.deinit();

        for (self.input.list.items) |item| {
            inputs.appendAssumeCapacity(switch (item) {
                .raw => |v| .{ .string = try alloc.dupe(u8, v) },
                .path => |path| file: {
                    const f = std.Io.Dir.cwd().openFile(
                        global.io(),
                        path,
                        .{},
                    ) catch |err| {
                        log.warn("failed to open input file={s} err={}", .{
                            path,
                            err,
                        });
                        return error.InputNotFound;
                    };

                    break :file .{ .file = f };
                },
            });
        }

        return inputs.items;
    }

    const Input = union(enum) {
        string: []const u8,
        file: std.Io.File,

        fn deinit(self: Input) void {
            switch (self) {
                .string => {},
                .file => |f| f.close(global.io()),
            }
        }
    };
};

/// The configuration for this IO that is derived from the main
/// configuration. This must be exported so that we don't need to
/// pass around Config pointers which makes memory management a pain.
/// Convert the vt-xt-checksum-extension config, whose values are named for
/// what they turn on, to the XTCHECKSUM bits, which turn things off.
fn xtChecksumFlags(
    ext: configpkg.Config.XtChecksumExtension,
) terminalpkg.xt_checksum.Flags {
    return .{
        .positive = !ext.negate,
        .no_attributes = !ext.attributes,
        .no_trim = !ext.trim,
        .undrawn = ext.undrawn,
        .full = ext.full,
    };
}

pub const DerivedConfig = struct {
    arena: ArenaAllocator,

    palette: terminalpkg.color.Palette,
    image_storage_limit: usize,
    cursor_style: terminalpkg.CursorStyle,
    cursor_blink: ?bool,
    cursor_color: ?configpkg.Config.TerminalColor,
    foreground: configpkg.Config.Color,
    background: configpkg.Config.Color,
    osc_color_report_format: configpkg.Config.OSCColorReportFormat,
    clipboard_write: configpkg.ClipboardAccess,
    clipboard_write_limit: usize,
    enquiry_response: []const u8,
    xt_checksum_report: bool,
    xt_checksum_extension: terminalpkg.xt_checksum.Flags,
    conditional_state: configpkg.ConditionalState,

    pub fn init(
        alloc_gpa: Allocator,
        config: *const configpkg.Config,
    ) !DerivedConfig {
        var arena = ArenaAllocator.init(alloc_gpa);
        errdefer arena.deinit();
        const alloc = arena.allocator();

        const palette: terminalpkg.color.Palette = palette: {
            if (config.@"palette-generate") generate: {
                if (config.palette.mask.findFirstSet() == null) {
                    // If the user didn't set any values manually, then
                    // we're using the default palette and we don't need
                    // to apply the generation code to it.
                    break :generate;
                }

                break :palette terminalpkg.color.generate256Color(config.palette.value, config.palette.mask, config.background.toTerminalRGB(), config.foreground.toTerminalRGB(), config.@"palette-harmonious");
            }

            break :palette config.palette.value;
        };

        return .{
            .palette = palette,
            .image_storage_limit = config.@"image-storage-limit",
            .cursor_style = config.@"cursor-style",
            .cursor_blink = config.@"cursor-style-blink",
            .cursor_color = config.@"cursor-color",
            .foreground = config.foreground,
            .background = config.background,
            .osc_color_report_format = config.@"osc-color-report-format",
            .clipboard_write = config.@"clipboard-write",
            .clipboard_write_limit = config.@"clipboard-write-limit-bytes".value,
            .enquiry_response = try alloc.dupe(u8, config.@"enquiry-response"),
            .xt_checksum_report = config.@"vt-xt-checksum-report",
            .xt_checksum_extension = xtChecksumFlags(config.@"vt-xt-checksum-extension"),
            .conditional_state = config._conditional_state,

            // This has to be last so that we copy AFTER the arena allocations
            // above happen (Zig assigns in order).
            .arena = arena,
        };
    }

    pub fn deinit(self: *DerivedConfig) void {
        self.arena.deinit();
    }
};

fn isRemoteSshBackend(backend: *const termio.Backend) bool {
    return backend.* == .omg_session and !backend.omg_session.isLocal();
}

/// Initialize the termio state.
///
/// This will also start the child process if the termio is configured
/// to run a child process.
pub fn init(self: *Termio, alloc: Allocator, opts: termio.Options) !void {
    // The default terminal modes based on our config.
    const default_modes: terminalpkg.ModePacked = modes: {
        var modes: terminalpkg.ModePacked = .{};

        // Setup our initial grapheme cluster support if enabled. We use a
        // switch to ensure we get a compiler error if more cases are added.
        switch (opts.full_config.@"grapheme-width-method") {
            .unicode => modes.grapheme_cluster = true,
            .legacy => {},
        }

        // Set default cursor blink settings
        modes.cursor_blinking = opts.config.cursor_blink orelse true;

        break :modes modes;
    };

    // Create our terminal
    var term = try terminalpkg.Terminal.init(global.io(), alloc, opts: {
        const grid_size = opts.size.grid();
        break :opts .{
            .cols = grid_size.columns,
            .rows = grid_size.rows,
            .max_scrollback_bytes = opts.full_config.@"scrollback-limit-bytes".optional(),
            .max_scrollback_lines = opts.full_config.@"scrollback-limit-lines".optional(),
            .default_modes = default_modes,
            .default_cursor_style = opts.config.cursor_style,
            .default_cursor_blink = opts.config.cursor_blink,
            .default_xt_checksum = opts.config.xt_checksum_extension,
            .colors = .{
                .background = .init(opts.config.background.toTerminalRGB()),
                .foreground = .init(opts.config.foreground.toTerminalRGB()),
                .cursor = cursor: {
                    const color = opts.config.cursor_color orelse break :cursor .unset;
                    const rgb = color.toTerminalRGB() orelse break :cursor .unset;
                    break :cursor .init(rgb);
                },
                .palette = .default,
            },
            .kitty_image_storage_limit = opts.config.image_storage_limit,
            .kitty_image_loading_limits = .allWithTempDir(global.tmpDirPath()),
        };
    });
    errdefer term.deinit(alloc);

    // The default palette may be an allocator-owned copy, so it is set
    // once the terminal owns its memory and can release it on deinit.
    try term.colors.palette.changeDefault(alloc, opts.config.palette);

    // Setup our terminal size in pixels for certain requests.
    term.width_px = term.cols * opts.size.cell.width;
    term.height_px = term.rows * opts.size.cell.height;

    // Setup our backend.
    var backend = opts.backend;
    backend.initTerminal(&term);

    // Create our stream handler. This points to memory in self so it
    // isn't safe to use until self.* is set.
    const handler: StreamHandler = .{
        .alloc = alloc,
        .remote_session = backend == .omg_session,
        .remote_ssh_session = isRemoteSshBackend(&backend),
        .termio_mailbox = &self.mailbox,
        .surface_mailbox = opts.surface_mailbox,
        .renderer_state = opts.renderer_state,
        .renderer_wakeup = opts.renderer_wakeup,
        .renderer_mailbox = opts.renderer_mailbox,
        .size = &self.size,
        .terminal = &self.terminal,
        .osc_color_report_format = opts.config.osc_color_report_format,
        .clipboard_write = opts.config.clipboard_write,
        .clipboard_write_limit = opts.config.clipboard_write_limit,
        .enquiry_response = opts.config.enquiry_response,
        .xt_checksum_report = opts.config.xt_checksum_report,
    };

    const thread_enter_state = try ThreadEnterState.create(
        alloc,
        opts.full_config,
    );

    self.* = .{
        .alloc = alloc,
        .terminal = term,
        .config = opts.config,
        .renderer_state = opts.renderer_state,
        .renderer_wakeup = opts.renderer_wakeup,
        .renderer_mailbox = opts.renderer_mailbox,
        .surface_mailbox = opts.surface_mailbox,
        .size = opts.size,
        .backend = backend,
        .mailbox = opts.mailbox,
        .terminal_stream = .init(.{
            .allocator = alloc,
            .handler = handler,
            .osc_unknown_max_bytes = StreamHandler.osc_unknown_max_bytes,
        }),
        .thread_enter_state = thread_enter_state,
    };
}

pub fn deinit(self: *Termio) void {
    self.backend.deinit();
    self.terminal.deinit(self.alloc);
    self.config.deinit();
    self.mailbox.deinit(self.alloc);

    // Clear any StreamHandler state
    self.terminal_stream.deinit();

    // Clear any initial state if we have it
    if (self.thread_enter_state) |v| v.destroy();
}

pub fn threadEnter(
    self: *Termio,
    thread: *termio.Thread,
    data: *ThreadData,
) !void {
    // Always free our thread enter state when we're done.
    defer if (self.thread_enter_state) |v| {
        v.destroy();
        self.thread_enter_state = null;
    };

    // If we have thread enter state then we're going to validate
    // and set that all up now so that we can error before we actually
    // start the command and pty.
    const runtime = if (self.backend == .omg_session) &self.backend.omg_session else null;
    const inputs: ?[]const ThreadEnterState.Input = if (runtime != null and !runtime.?.acceptsInitialInput())
        null
    else if (self.thread_enter_state) |v|
        try v.prepareInput()
    else
        null;
    defer if (inputs) |items| {
        for (items) |input| input.deinit();
    };

    data.* = .{
        .alloc = self.alloc,
        .loop = &thread.loop,
        .renderer_state = self.renderer_state,
        .surface_mailbox = self.surface_mailbox,
        .mailbox = &self.mailbox,
        .backend = undefined, // Backend must replace this on threadEnter
    };

    // A durable local process consumes startup input exactly once at creation.
    // It must reach the daemon before the asynchronous attachment becomes ready.
    if (runtime) |session| {
        for (inputs orelse &.{}) |input| switch (input) {
            .string => |v| try session.appendInitialInput(v),
            .file => |f| {
                const bytes = try compat_file.readToEndAlloc(f, self.alloc, 10 * 1024 * 1024);
                defer self.alloc.free(bytes);
                try session.appendInitialInput(bytes);
            },
        };
    }

    // Setup our backend
    try self.backend.threadEnter(self.alloc, self, data);
    errdefer self.backend.threadExit(data);

    // If we have inputs, then queue them all up.
    if (runtime != null) return;
    for (inputs orelse &.{}) |input| switch (input) {
        .string => |v| self.queueWrite(data, v, false) catch |err| {
            log.warn("failed to queue input string err={}", .{err});
            return error.InputFailed;
        },
        .file => |f| {
            const contents = compat_file.readToEndAlloc(
                f,
                self.alloc,
                10 * 1024 * 1024, // 10 MiB max
            ) catch |err| {
                log.warn("failed to read input file err={}", .{err});
                return error.InputFailed;
            };
            defer self.alloc.free(contents);

            self.queueWrite(data, contents, false) catch |err| {
                log.warn("failed to queue input file err={}", .{err});
                return error.InputFailed;
            };
        },
    };
}

pub fn threadExit(self: *Termio, data: *ThreadData) void {
    self.backend.threadExit(data);
}

/// Send a message to the mailbox. Depending on the mailbox type in use
/// this may process now or it may just enqueue and process later.
///
/// This will also notify the mailbox thread to process the message. If
/// you're sending a lot of messages, it may be more efficient to use
/// the mailbox directly and then call notify separately.
pub fn queueMessage(
    self: *Termio,
    msg: termio.Message,
    mutex: MutexState,
) void {
    self.mailbox.send(msg, switch (mutex) {
        .locked => self.renderer_state.mutex,
        .unlocked => null,
    });
    self.mailbox.notify();
}

/// Queue a write directly to the pty.
///
/// If you're using termio.Thread, this must ONLY be called from the
/// mailbox thread. If you're not on the thread, use queueMessage with
/// mailbox messages instead.
///
/// If you're not using termio.Thread, this is not threadsafe.
pub inline fn queueWrite(
    self: *Termio,
    td: *ThreadData,
    data: []const u8,
    linefeed: bool,
) !void {
    try self.backend.queueWrite(self.alloc, td, data, linefeed);
}

/// Queue a protocol query reply to the active session PTY without triggering
/// passive-viewer takeover or linefeed conversion.
pub fn queueProtocolReply(
    self: *Termio,
    td: *ThreadData,
    data: []const u8,
) !void {
    switch (self.backend) {
        .omg_session => |*session| session.queueProtocolReply(data) catch |err| switch (err) {
            error.SessionNotReady, error.Disconnected, error.FrameTooLarge => {},
        },
        else => try self.backend.queueWrite(self.alloc, td, data, false),
    }
}

/// Update the configuration.
pub fn changeConfig(self: *Termio, td: *ThreadData, config: *DerivedConfig) !void {
    // The remainder of this function is modifying terminal state or
    // the read thread data, all of which requires holding the renderer
    // state lock.
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());

    // Deinit our old config. We do this in the lock because the
    // stream handler may be referencing the old config (i.e. enquiry resp)
    self.config.deinit();
    self.config = config.*;

    // Update our stream handler. The stream handler uses the same
    // renderer mutex so this is safe to do despite being executed
    // from another thread.
    self.terminal_stream.handler.changeConfig(&self.config);
    td.backend.changeConfig(&self.config);

    // Update the configuration that we know about.
    //
    // Specific things we don't update:
    //   - command, working-directory: we never restart the underlying
    //   process so we don't care or need to know about these.

    // Update the default palette. A config change must not fail here, so
    // if we can't allocate the copy of the configured palette we fall back
    // to the built-in default, which never allocates.
    self.terminal.colors.palette.changeDefault(
        self.alloc,
        config.palette,
    ) catch |err| {
        log.warn("error changing default palette, using built-in default err={}", .{err});
        self.terminal.colors.palette.resetDefault(self.alloc);
    };
    self.terminal.flags.dirty.palette = true;

    // Update all our other colors
    self.terminal.colors.background.default = config.background.toTerminalRGB();
    self.terminal.colors.foreground.default = config.foreground.toTerminalRGB();
    self.terminal.colors.cursor.default = cursor: {
        const color = config.cursor_color orelse break :cursor null;
        break :cursor color.toTerminalRGB() orelse break :cursor null;
    };

    // Set the image limits
    self.terminal.setKittyGraphicsSizeLimit(self.alloc, config.image_storage_limit);
    self.terminal.setKittyGraphicsLoadingLimits(.allWithTempDir(global.tmpDirPath()));

    // The config could have changed any of our colors so update mode 2031.
    // This is written directly rather than queued as a color_scheme_report
    // message because we're on the io thread, the only reader of our
    // mailbox: if the mailbox were full, queueing would wait forever.
    self.colorSchemeReportLocked(td, false) catch |err| {
        log.warn("error sending color scheme report err={}", .{err});
    };
}

/// Resize the terminal grid and renderer, then publish the new geometry to
/// the child PTY. Ordinary window/configuration resizes use this path.
pub fn resize(
    self: *Termio,
    td: *ThreadData,
    size: renderer.Size,
) !void {
    try self.resizeVisual(size, true);
    try self.commitResize(td, size);
    self.renderer_state.mutex.lockUncancelable(global.io());
    self.visual_dock_auto_committed = false;
    self.renderer_state.mutex.unlock(global.io());
}

/// Resize the terminal model and renderer without notifying the child PTY.
///
/// Interactive app-shell layout changes use this to keep reflow continuous
/// while avoiding repeated SIGWINCH-driven application redraws. This runs on
/// the IO thread, so reflow never blocks AppKit's drag tracking.
pub fn resizeVisual(
    self: *Termio,
    size: renderer.Size,
    redraw_prompt: bool,
) !void {
    if (std.meta.eql(self.size, size)) return;
    self.size = size;
    const grid_size = size.grid();

    // Enter the critical area that we want to keep small.
    var wake_termio = false;
    {
        self.renderer_state.mutex.lockUncancelable(global.io());
        defer self.renderer_state.mutex.unlock(global.io());

        if (!redraw_prompt) {
            self.has_uncommitted_visual_resize = true;
        }
        try self.resizeTerminalLocked(
            .{
                .cols = grid_size.columns,
                .rows = grid_size.rows,
                .cell_size_px = .{
                    .width = self.size.cell.width,
                    .height = self.size.cell.height,
                },
                // OSC 133 prompts are cleared only when the child will also
                // receive this resize and can redraw them. Live visual-only
                // reflow must preserve Starship/powerline prompt cells.
                .prompt_redraw = if (redraw_prompt)
                    self.terminal.flags.shell_redraws_prompt
                else
                    .false,
            },
        );
        if (self.terminal_stream.handler.termio_messaged) {
            self.terminal_stream.handler.termio_messaged = false;
            wake_termio = true;
        }
    }

    if (wake_termio) self.mailbox.notify();

    // Mail the renderer so that it can update the GPU and re-render.
    _ = self.renderer_mailbox.push(global.io(), .{ .resize = size }, .{ .forever = {} });
    self.renderer_wakeup.notify() catch {};
}

fn activeHasContentBelowCursor(screen: *const terminalpkg.Screen) bool {
    if (screen.cursor.y + 1 >= screen.pages.rows) return false;
    var y = screen.cursor.y + 1;
    while (y < screen.pages.rows) : (y += 1) {
        const pin = screen.pages.pin(.{ .active = .{ .y = y } }) orelse continue;
        const page = pin.node.page();
        const rac = pin.rowAndCell();
        for (rac.row.cells.ptr(page.memory)[0..page.size.cols]) |cell| {
            if (!cell.isEmpty()) return true;
        }
    }
    return false;
}

/// True when the active terminal program addresses grid coordinates relative to
/// TIOCSWINSZ (alternate screen or primary-screen inline TUI such as BubbleTea
/// cursedRenderer/agy, Ink/claude, Ratatui/codex, or fzf), or when a visual
/// dock resize has already been promoted to a backend commit.
/// Caller must hold `renderer_state.mutex`.
pub fn requiresCommittedDockResizeLocked(self: *const Termio) bool {
    if (self.visual_dock_auto_committed) return true;
    if (self.terminal_stream.handler.isRemoteSshSession()) return true;
    const t = &self.terminal;
    if (t.screens.active_key == .alternate) return true;
    if (self.terminal_stream.handler.seen_synchronized_output) return true;
    if (t.modes.get(.synchronized_output)) return true;
    if (!t.modes.get(.cursor_visible)) return true;
    if (t.modes.get(.in_band_size_reports)) return true;
    if (t.flags.mouse_event != .none) return true;
    if (t.scrolling_region.top != 0 or t.scrolling_region.bottom + 1 != t.rows) return true;
    if (activeHasContentBelowCursor(t.screens.active)) return true;
    return false;
}

/// Resize the terminal while preserving primary-screen scrollback position and
/// arming post-resize TUI redraw coalescing. Caller must hold `renderer_state.mutex`.
pub fn resizeTerminalLocked(
    self: *Termio,
    opts: terminalpkg.Terminal.Resize,
) !void {
    const grid_changed = self.terminal.cols != opts.cols or self.terminal.rows != opts.rows;
    if (!grid_changed) {
        if (opts.cell_size_px) |cell_size| {
            self.terminal.width_px = std.math.mul(
                u32,
                opts.cols,
                cell_size.width,
            ) catch std.math.maxInt(u32);
            self.terminal.height_px = std.math.mul(
                u32,
                opts.rows,
                cell_size.height,
            ) catch std.math.maxInt(u32);
        }
        return;
    }

    const was_primary = self.terminal.screens.active_key == .primary;
    const was_scrolled_up = was_primary and !self.terminal.screens.active.viewportIsBottom();
    const pre_sb = self.terminal.screens.active.pages.scrollbar();
    const pre_cursor_y = self.terminal.screens.active.cursor.y;

    var resize_opts = opts;
    if (was_primary and opts.rows > self.terminal.rows and (pre_sb.total > pre_sb.len) and
        (self.terminal_stream.handler.seen_synchronized_output or
            activeHasContentBelowCursor(self.terminal.screens.active)))
    {
        resize_opts.force_pull_scrollback = true;
    }

    try self.terminal.resize(self.alloc, resize_opts);

    if (was_scrolled_up and self.terminal.screens.active_key == .primary) {
        const post_sb = self.terminal.screens.active.pages.scrollbar();
        const max_post = post_sb.total -| post_sb.len;
        if (max_post > 0) {
            if (self.terminal.screens.active.viewportIsBottom()) {
                const pre_max = pre_sb.total -| pre_sb.len;
                const pre_dist = pre_max -| pre_sb.offset;
                const target = if (pre_dist > 0 and pre_dist <= max_post)
                    max_post - pre_dist
                else
                    @min(pre_sb.offset, max_post - 1);
                self.terminal.scrollViewport(.{ .row = target });
                self.renderer_state.scroll.snapTo(
                    @floatFromInt(target),
                    @floatFromInt(max_post),
                );
            } else {
                self.renderer_state.scroll.snapTo(
                    @floatFromInt(post_sb.offset),
                    @floatFromInt(max_post),
                );
            }
        }
    }

    self.terminal_stream.handler.noteTerminalResize(was_scrolled_up, pre_sb, pre_cursor_y);
    self.renderer_state.terminal_generation +%= 1;
}

/// Publish an already-reflowed size to the child PTY. This deliberately does
/// not resize the terminal model or renderer a second time.
pub fn commitResize(
    self: *Termio,
    td: *ThreadData,
    size: renderer.Size,
) !void {
    self.size = size;
    const grid_size = size.grid();

    var wake_termio = false;
    {
        self.renderer_state.mutex.lockUncancelable(global.io());
        defer self.renderer_state.mutex.unlock(global.io());
        self.has_uncommitted_visual_resize = false;
        const committed_now = try self.backend.resize(td, grid_size, size.terminal());
        if (committed_now) {
            self.terminal_stream.handler.noteChildResizeCommitted();
        }
        if (self.backend != .omg_session and self.terminal.modes.get(.in_band_size_reports)) {
            try self.sizeReportLocked(td, .mode_2048);
        }
        if (self.terminal_stream.handler.termio_messaged) {
            self.terminal_stream.handler.termio_messaged = false;
            wake_termio = true;
        }
    }
    if (wake_termio) self.mailbox.notify();
}

/// Make a size report.
pub fn sizeReport(self: *Termio, td: *ThreadData, style: termio.Message.SizeReport) !void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());
    try self.sizeReportLocked(td, style);
}

fn sizeReportLocked(self: *Termio, td: *ThreadData, style: termio.Message.SizeReport) !void {
    const grid_size = self.size.grid();
    const report_size: terminalpkg.size_report.Size = .{
        .rows = grid_size.rows,
        .columns = grid_size.columns,
        .cell_width = self.size.cell.width,
        .cell_height = self.size.cell.height,
    };

    // 1024 bytes should be enough for size report since report
    // in columns and pixels.
    var buf: [1024]u8 = undefined;
    var writer: std.Io.Writer = .fixed(&buf);
    try terminalpkg.size_report.encode(
        &writer,
        style,
        report_size,
    );

    try self.queueWrite(td, writer.buffered(), false);
}

/// Reset the synchronized output mode. This is usually called by timer
/// expiration from the termio thread.
pub fn resetSynchronizedOutput(self: *Termio) void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());
    if (!self.terminal.modes.get(.synchronized_output) and
        !self.terminal_stream.handler.post_resize.held_sync_output and
        !self.terminal_stream.handler.tui_wipe_hold.held_sync_output)
    {
        return;
    }
    self.terminal_stream.handler.sync_output_started_at = null;
    self.terminal_stream.handler.sync_output_last_renewed_at = null;
    if (self.terminal_stream.handler.post_resize.held_sync_output) {
        self.terminal_stream.handler.finishPostResizeHold();
    } else if (self.terminal_stream.handler.tui_wipe_hold.held_sync_output or
        self.terminal_stream.handler.tui_wipe_hold.active)
    {
        self.terminal_stream.handler.finishTuiWipeHold();
    } else {
        _ = self.terminal_stream.handler.postResizeIsActive();
        _ = self.terminal_stream.handler.tuiWipeHoldIsActive();
    }
    self.terminal.modes.set(.synchronized_output, false);
    self.terminal_stream.handler.maybeNotifyResizeRedrawSettled();
    self.renderer_wakeup.notify() catch {};
}

/// Record whether the host currently holds a `renderFreeze` lease on this surface.
pub fn setRenderFreezeActive(self: *Termio, frozen: bool) void {
    self.terminal_stream.handler.render_freeze_active.store(frozen, .release);
    if (!frozen) {
        self.renderer_state.mutex.lockUncancelable(global.io());
        defer self.renderer_state.mutex.unlock(global.io());
        self.terminal_stream.handler.clearAwaitingResizeRedraw();
    }
}

/// Clear the screen.
pub fn clearScreen(self: *Termio, td: *ThreadData, history: bool) !void {
    {
        self.renderer_state.mutex.lockUncancelable(global.io());
        defer self.renderer_state.mutex.unlock(global.io());

        // If we're on the alternate screen, we do not clear. Since this is an
        // emulator-level screen clear, this messes up the running programs
        // knowledge of where the cursor is and causes rendering issues. So,
        // for alt screen, we do nothing.
        if (self.terminal.screens.active_key == .alternate) return;

        self.terminal_stream.handler.cancelPostResize();
        self.terminal_stream.handler.cancelTuiWipeHold();

        // Clear our selection
        self.terminal.screens.active.clearSelection();

        // Clear our scrollback
        if (history) self.terminal.eraseDisplay(.scrollback, false);

        // If we're not at a prompt, we just delete above the cursor.
        if (!self.terminal.cursorIsAtPrompt()) {
            if (self.terminal.screens.active.cursor.y > 0) {
                self.terminal.screens.active.eraseActive(
                    self.terminal.screens.active.cursor.y - 1,
                );
            }

            // Clear all Kitty graphics state for this screen. This copies
            // Kitty's behavior when Cmd+K deletes all Kitty graphics. I
            // didn't spend time researching whether it only deletes Kitty
            // graphics that are placed above the cursor or if it deletes
            // all of them. We delete all of them for now but if this behavior
            // isn't fully correct we should fix this later.
            self.terminal.screens.active.kitty_images.delete(
                self.terminal.io(),
                self.terminal.screens.active.alloc,
                &self.terminal,
                .{ .all = true },
            );

            return;
        }

        // At a prompt, we want to first fully clear the screen, and then after
        // send a FF (0x0C) to the shell so that it can repaint the screen.
        // Mark the current row as a not a prompt so we can properly
        // clear the full screen in the next eraseDisplay call.
        // TODO: fix this
        // self.terminal.markSemanticPrompt(.command);
        // assert(!self.terminal.cursorIsAtPrompt());
        self.terminal.eraseDisplay(.complete, false);
    }

    // If we reached here it means we're at a prompt, so we send a form-feed.
    try self.queueWrite(td, &[_]u8{0x0C}, false);
}

/// Scroll the viewport
pub fn scrollViewport(
    self: *Termio,
    scroll: terminalpkg.Terminal.ScrollViewport,
) void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());
    self.terminal.scrollViewport(scroll);
    self.terminal_stream.handler.noteUserScrollViewport();
}

/// Jump the viewport to the prompt.
pub fn jumpToPrompt(self: *Termio, delta: isize) !void {
    {
        self.renderer_state.mutex.lockUncancelable(global.io());
        defer self.renderer_state.mutex.unlock(global.io());
        self.terminal.screens.active.scroll(.{ .delta_prompt = delta });
        self.terminal_stream.handler.noteUserScrollViewport();
    }

    try self.renderer_wakeup.notify();
}

/// Called when focus is gained or lost (when focus events are enabled)
pub fn focusGained(self: *Termio, td: *ThreadData, focused: bool) !void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    const focus_event = self.renderer_state.terminal.modes.get(.focus_event);
    self.renderer_state.mutex.unlock(global.io());

    // If we have focus events enabled, we send the focus event.
    if (focus_event) {
        var buf: [terminalpkg.focus.max_encode_size]u8 = undefined;
        var writer: std.Io.Writer = .fixed(&buf);
        terminalpkg.focus.encode(&writer, if (focused) .gained else .lost) catch |err| {
            log.err("error encoding focus event err={}", .{err});
            return;
        };
        try self.queueWrite(td, writer.buffered(), false);
    }

    // We always notify our backend of focus changes.
    try self.backend.focusGained(td, focused);
}

/// Process output from the pty. This is the manual API that users can
/// call with pty data but it is also called by the read thread when using
/// an exec subprocess.
pub fn processOutput(self: *Termio, buf: []const u8) void {
    // We are modifying terminal state from here on out and we need
    // the lock to grab our read data.
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());
    self.processOutputLocked(buf);
}

/// Process output from readdata but the lock is already held.
fn processOutputLocked(self: *Termio, buf: []const u8) void {
    // Schedule a render. We can call this first because we have the lock.
    self.terminal_stream.handler.queueRender() catch unreachable;

    // Whenever a character is typed, we ensure the cursor is in the
    // non-blink state so it is rendered if visible. If we're under
    // HEAVY read load, we don't want to send a ton of these so we
    // use a timer under the covers
    const now = std.Io.Timestamp.now(global.io(), .awake);
    cursor_reset: {
        if (self.last_cursor_reset) |last| {
            if (last.durationTo(now).toMilliseconds() <= 500) {
                break :cursor_reset;
            }
        }

        self.last_cursor_reset = now;
        _ = self.renderer_mailbox.push(global.io(), .{
            .reset_cursor_blink = {},
        }, .{ .instant = {} });
    }

    // If we have an inspector, we enter SLOW MODE because we need to
    // process a byte at a time alternating between the inspector handler
    // and the termio handler. This is very slow compared to our optimizations
    // below but at least users only pay for it if they're using the inspector.
    if (self.renderer_state.inspector) |insp| {
        for (buf, 0..) |byte, i| {
            insp.recordPtyRead(
                self.alloc,
                &self.terminal,
                buf[i .. i + 1],
            ) catch |err| {
                log.err("error recording pty read in inspector err={}", .{err});
            };

            self.terminal_stream.next(byte);
        }
    } else {
        self.terminal_stream.nextSlice(buf);
    }

    if (buf.len > 0) {
        self.terminal_stream.handler.noteActiveSynchronizedOutput(now);
        if (self.has_uncommitted_visual_resize and self.requiresCommittedDockResizeLocked()) {
            self.has_uncommitted_visual_resize = false;
            self.visual_dock_auto_committed = true;
            self.mailbox.send(.{ .resize_commit = self.size }, self.renderer_state.mutex);
            self.terminal_stream.handler.termio_messaged = true;
        }
        self.terminal_stream.handler.maybeNotifyResizeRedrawSettled();
    }

    // If our stream handling caused messages to be sent to the mailbox
    // thread, then we need to wake it up so that it processes them.
    if (self.terminal_stream.handler.termio_messaged) {
        self.terminal_stream.handler.termio_messaged = false;
        self.mailbox.notify();
    }
}

/// Sends a DSR response for the current color scheme to the pty.
/// Record a Kitty clipboard protocol session grant so future requests
/// carrying the password skip the permission prompt.
pub fn kittyClipboardGrant(
    self: *Termio,
    pw: []const u8,
    dir: terminalpkg.kitty.clipboard.Grants.Direction,
) error{OutOfMemory}!void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());

    try self.terminal_stream.handler.kittyClipboardGrant(pw, dir);
}

pub fn colorSchemeReport(self: *Termio, td: *ThreadData, force: bool) !void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());

    try self.colorSchemeReportLocked(td, force);
}

pub fn colorSchemeReportLocked(self: *Termio, td: *ThreadData, force: bool) !void {
    if (!force and !self.renderer_state.terminal.modes.get(.report_color_scheme)) {
        return;
    }
    const scheme: terminalpkg.device_status.ColorScheme = switch (self.config.conditional_state.theme) {
        .light => .light,
        .dark => .dark,
    };

    var buf: [terminalpkg.device_status.max_color_scheme_report_encode_size]u8 = undefined;
    var writer: std.Io.Writer = .fixed(&buf);
    try terminalpkg.device_status.encodeColorSchemeReport(&writer, scheme);
    try self.queueWrite(td, writer.buffered(), false);
}

/// Sends a visibility report to the pty. Unforced reports are only sent while
/// DEC mode 2033 is enabled.
pub fn visibilityReport(
    self: *Termio,
    td: *ThreadData,
    visible: bool,
    force: bool,
) !void {
    self.renderer_state.mutex.lockUncancelable(global.io());
    defer self.renderer_state.mutex.unlock(global.io());

    if (!force and !self.renderer_state.terminal.modes.get(.report_visibility)) {
        return;
    }

    var buf: [terminalpkg.device_status.max_visibility_report_encode_size]u8 = undefined;
    var writer: std.Io.Writer = .fixed(&buf);
    try terminalpkg.device_status.encodeVisibilityReport(
        &writer,
        if (visible) .potentially_visible else .not_visible,
    );
    try self.queueWrite(td, writer.buffered(), false);
}

/// ThreadData is the data created and stored in the termio thread
/// when the thread is started and destroyed when the thread is
/// stopped.
///
/// All of the fields in this struct should only be read/written by
/// the termio thread. As such, a lock is not necessary.
pub const ThreadData = struct {
    /// Allocator used for the event data
    alloc: Allocator,

    /// The event loop associated with this thread. This is owned by
    /// the Thread but we have a pointer so we can queue new work to it.
    loop: *xev.Loop,

    /// The shared render state
    renderer_state: *renderer.State,

    /// Mailboxes for different threads
    surface_mailbox: apprt.surface.Mailbox,

    /// Data associated with the backend implementation (i.e. pty/exec state)
    backend: termio.backend.ThreadData,
    mailbox: *termio.Mailbox,

    pub fn deinit(self: *ThreadData) void {
        self.backend.deinit(self.alloc);
        self.* = undefined;
    }
};

/// Get information about the process(es) attached to the backend. Returns
/// `null` if there was an error getting the information or the information is
/// not available on a particular platform.
pub fn getProcessInfo(self: *Termio, comptime info: ProcessInfo) ?ProcessInfo.Type(info) {
    return self.backend.getProcessInfo(info);
}

test "Termio: resetSynchronizedOutput releases held sync output without dropping scroll_save" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 40,
        .rows = 10,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 400, .height = 200 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .remote_session = true,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    for (0..40) |i| {
        var buf: [32]u8 = undefined;
        const line = try std.mem.print(&buf, "history-{d:0>2}\r\n", .{i});
        io.terminal_stream.nextSlice(line);
    }
    io.terminal.scrollViewport(.{ .row = 12 });
    const pre_sb = io.terminal.screens.active.pages.scrollbar();
    const pre_cy = io.terminal.screens.active.cursor.y;
    try io.terminal.resize(alloc, .{ .cols = 40, .rows = 8, .force_pull_scrollback = true });
    io.terminal_stream.handler.noteTerminalResize(true, pre_sb, pre_cy);
    io.terminal_stream.handler.noteChildResizeCommitted();

    // Hold sync output across Phase 1 wipe.
    io.terminal_stream.nextSlice("\x1b[?2026h\x1b[2J\x1b[3J\x1b[H? for shortcuts\x1b[?2026l");
    try testing.expect(io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.post_resize.held_sync_output);

    // Timer firing `resetSynchronizedOutput` releases freeze while keeping `scroll_save` alive!
    io.resetSynchronizedOutput();
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.post_resize.held_sync_output);
    try testing.expect(io.terminal_stream.handler.postResizeIsActive());
    try testing.expectEqual(@as(usize, 12), io.terminal_stream.handler.post_resize.scroll_save.?.offset);

    // A stale timer (`synchronized_output == false`, `held_sync_output == false`) is a no-op
    // and must not disturb a newly armed hold window.
    io.terminal_stream.nextSlice("\x1b[?2026h");
    for (0..40) |i| {
        var buf: [32]u8 = undefined;
        const line = try std.mem.print(&buf, "history-{d:0>2}\r\n", .{i});
        io.terminal_stream.nextSlice(line);
    }
    io.terminal_stream.nextSlice("\x1b[?2026l");
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    io.resetSynchronizedOutput();
    try testing.expect(io.terminal_stream.handler.postResizeIsActive());
    try testing.expectEqual(@as(usize, 12), io.terminal_stream.handler.post_resize.scroll_save.?.offset);
}

test "Termio: isRemoteSshBackend detects remote omg_session only" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var remote_backend: termio.Backend = .{ .omg_session = try termio.OmgSession.init(alloc, "/unused", null, .{ .is_local = false }) };
    defer remote_backend.deinit();
    try testing.expect(isRemoteSshBackend(&remote_backend));

    var local_backend: termio.Backend = .{ .omg_session = try termio.OmgSession.init(alloc, "/unused", null, .{ .is_local = true }) };
    defer local_backend.deinit();
    try testing.expect(!isRemoteSshBackend(&local_backend));

    const exec_backend: termio.Backend = .{ .exec = undefined };
    try testing.expect(!isRemoteSshBackend(&exec_backend));
}

test "Termio: resetSynchronizedOutput releases tui_wipe_hold, processOutput renews active sync, and clearScreen cancels hold" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 40,
        .rows = 10,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 400, .height = 200 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .remote_session = true,
            .remote_ssh_session = true,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    // 1. Arm `tui_wipe_hold` via Phase 1 wipe while scrolled up, then verify `resetSynchronizedOutput`
    // clears `synchronized_output`, resets `tui_wipe_hold`, pins bottom, and clears sync timestamps.
    for (0..30) |i| {
        var buf: [32]u8 = undefined;
        const line = try std.mem.print(&buf, "history-{d:0>2}\r\n", .{i});
        io.processOutput(line);
    }
    io.terminal.scrollViewport(.{ .row = 5 });
    io.renderer_state.scroll.snapTo(5, 15);
    io.processOutput("\x1b[?2026h\x1b[2J\x1b[3J\x1b[H? for shortcuts\x1b[?2026l");
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| msg.deinit();
    try testing.expect(io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.tui_wipe_hold.held_sync_output);

    io.resetSynchronizedOutput();
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.tui_wipe_hold.active);
    try testing.expect(!io.terminal_stream.handler.tui_wipe_hold.held_sync_output);
    try testing.expect(io.terminal_stream.handler.sync_output_started_at == null);
    try testing.expect(io.terminal_stream.handler.sync_output_last_renewed_at == null);
    try testing.expect(io.renderer_state.scroll.pinned_to_bottom);

    // 2. `processOutput` with active DEC 2026 renews `.start_synchronized_output` once >= 250ms elapse,
    // and `resetSynchronizedOutput` clears active sync timestamps.
    io.processOutput("\x1b[?2026hchunk-0");
    try testing.expectEqual(@as(?termio.Message, .{ .start_synchronized_output = {} }), io.mailbox.spsc.queue.pop(global.io()));
    try testing.expect(io.mailbox.spsc.queue.pop(global.io()) == null);
    io.terminal_stream.handler.sync_output_last_renewed_at =
        io.terminal_stream.handler.sync_output_last_renewed_at.?.addDuration(.fromMilliseconds(-300));
    io.processOutput("chunk-1");
    try testing.expectEqual(@as(?termio.Message, .{ .start_synchronized_output = {} }), io.mailbox.spsc.queue.pop(global.io()));
    try testing.expect(io.mailbox.spsc.queue.pop(global.io()) == null);
    io.resetSynchronizedOutput();
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.sync_output_started_at == null);

    // 3. `clearScreen` cancels held `tui_wipe_hold`.
    for (0..30) |i| {
        var buf: [32]u8 = undefined;
        const line = try std.mem.print(&buf, "line-{d:0>2}\r\n", .{i});
        io.processOutput(line);
    }
    io.processOutput("\x1b[?2026h\x1b[2J\x1b[3J\x1b[H? for shortcuts\x1b[?2026l");
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| msg.deinit();
    try testing.expect(io.terminal_stream.handler.tui_wipe_hold.held_sync_output);

    var td: ThreadData = undefined;
    try io.clearScreen(&td, true);
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.tui_wipe_hold.active);
}

test "Termio: requiresCommittedDockResizeLocked distinguishes plain shell from inline TUIs and promotes pending visual resize" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 40,
        .rows = 10,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 400, .height = 200 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    // 1. Plain shell prompt with DEC 1004 focus reporting and bracketed paste stays visual-only.
    io.processOutput("\x1b[?1004h\x1b[?2004h\x1b]133;A\x07$ \x1b]133;B\x07");
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| msg.deinit();
    try testing.expect(!io.requiresCommittedDockResizeLocked());

    // 2. Visually docking shrinks `io.size` without committing to the backend, then launching a
    // primary-screen inline TUI (`?25l` / `?2026h`) promotes `.resize_commit` immediately.
    const docked_size: renderer.Size = .{
        .screen = .{ .width = 400, .height = 140 },
        .cell = .{ .width = 10, .height = 20 },
        .padding = .{},
    };
    try io.resizeVisual(docked_size, false);
    try testing.expect(io.has_uncommitted_visual_resize);
    try testing.expect(!io.requiresCommittedDockResizeLocked());

    io.processOutput("\x1b[?25l\x1b[?2026h❯  \r\n────────\x1b[1A\x1b[?2026l");
    try testing.expect(io.requiresCommittedDockResizeLocked());
    try testing.expect(!io.has_uncommitted_visual_resize);
    try testing.expect(io.visual_dock_auto_committed);

    var saw_resize_commit = false;
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| {
        defer msg.deinit();
        switch (msg) {
            .resize_commit => |committed| {
                saw_resize_commit = true;
                try testing.expectEqual(docked_size, committed);
            },
            else => {},
        }
    }
    try testing.expect(saw_resize_commit);

    // 3. Even after the TUI exits back to a plain prompt, `visual_dock_auto_committed` keeps
    // committed resize armed until the host restores outer size, then returns to visual-only.
    io.processOutput("\x1b[2J\x1b[H\x1b[?25h\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07");
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| msg.deinit();
    try testing.expect(io.requiresCommittedDockResizeLocked());
    io.visual_dock_auto_committed = false;
    try testing.expect(!io.requiresCommittedDockResizeLocked());

    // 4. Entering an OSC 3008 `type=remote` SSH session inside an already visually docked local
    // shell immediately promotes `.resize_commit` even before any remote TUI starts, then returns
    // to visual-only once SSH exits and the host restores outer size.
    const full_size: renderer.Size = .{
        .screen = .{ .width = 400, .height = 200 },
        .cell = .{ .width = 10, .height = 20 },
        .padding = .{},
    };
    try io.resizeVisual(full_size, true);
    io.has_uncommitted_visual_resize = false;
    try io.resizeVisual(docked_size, false);
    try testing.expect(io.has_uncommitted_visual_resize);
    try testing.expect(!io.requiresCommittedDockResizeLocked());

    io.processOutput("\x1b]3008;start=omg-ssh-inline-1;type=remote;targethost=dev\x07");
    try testing.expect(io.requiresCommittedDockResizeLocked());
    try testing.expect(!io.has_uncommitted_visual_resize);
    try testing.expect(io.visual_dock_auto_committed);

    var saw_ssh_commit = false;
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| {
        defer msg.deinit();
        switch (msg) {
            .resize_commit => |committed| {
                saw_ssh_commit = true;
                try testing.expectEqual(docked_size, committed);
            },
            else => {},
        }
    }
    try testing.expect(saw_ssh_commit);

    io.processOutput("\x1b]3008;end=omg-ssh-inline-1;status=0\x07\x1b]133;A\x07$ \x1b]133;B\x07");
    while (io.mailbox.spsc.queue.pop(global.io())) |msg| msg.deinit();
    io.visual_dock_auto_committed = false;
    try testing.expect(!io.requiresCommittedDockResizeLocked());
}

test "Termio: awaiting_resize_redraw waits for DEC 2026 and post_resize hold to settle" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 40,
        .rows = 10,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 400, .height = 200 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .remote_session = false,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    // Note: keep `render_freeze_active` false in unit test where `surface_mailbox` is undefined,
    // and verify the `awaiting_resize_redraw` state machine directly.
    io.setRenderFreezeActive(false);

    // Populate primary screen so post_resize blank-wipe hold can trigger.
    io.processOutput("line1\r\nline2\r\nline3\r\nline4\r\nline5\r\n");
    try io.resizeVisual(.{
        .screen = .{ .width = 400, .height = 160 },
        .cell = .{ .width = 10, .height = 20 },
        .padding = .{},
    }, false);
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);

    // 1. Incomplete DEC 2026 frame keeps `awaiting_resize_redraw` armed.
    io.processOutput("\x1b[?2026h\x1b[2J\x1b[H");
    try testing.expect(io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);

    // 2. Closing DEC 2026 on a blank screen engages `post_resize.held_sync_output`,
    // keeping `awaiting_resize_redraw` armed until Phase 2 repaints.
    io.processOutput("\x1b[?2026l");
    try testing.expect(io.terminal_stream.handler.post_resize.held_sync_output);
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);

    // 3. Phase 2 repaint clears `held_sync_output` and settles `awaiting_resize_redraw`.
    io.processOutput("\x1b[?2026h\x1b[Hrow1\r\nrow2\r\nrow3\r\nrow4\r\nrow5\x1b[?2026l");
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.post_resize.held_sync_output);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);

    // 4. Alternate screen (where `post_resize` is inactive) also arms and settles on redraw.
    io.processOutput("\x1b[?1049h");
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    io.processOutput("\x1b[Halt-screen-redraw");
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
}

test "Termio: remote SSH awaiting_resize_redraw handles single-packet DEC 2026, plain fallback, and pre-existing sync hold" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 40,
        .rows = 10,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 400, .height = 200 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .remote_session = false,
            .remote_ssh_session = true,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    try testing.expect(io.terminal_stream.handler.isRemoteSshSession());

    // 1. Complete DEC 2026 frame in a single read() chunk sets `awaiting_resize_saw_hold`
    // mid-stream and settles `awaiting_resize_redraw` immediately on remote SSH sessions.
    io.setRenderFreezeActive(false);
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_saw_hold);
    io.processOutput("\x1b[?2026h\x1b[Hrow1\r\nrow2\r\nrow3\r\nrow4\r\nrow5\x1b[?2026l");
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_saw_hold);

    // 2. Plain non-DEC-2026 SSH packet must NOT settle early; host fallback
    // (`setRenderFreezeActive(false)`) clears `awaiting_resize_redraw`.
    io.setRenderFreezeActive(true);
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    io.processOutput("plain-ssh-output\r\n");
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_saw_hold);

    io.setRenderFreezeActive(false);
    try testing.expect(!io.terminal_stream.handler.render_freeze_active.load(.acquire));
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_saw_hold);

    // 3. Pre-existing active DEC 2026 sync hold is preserved across
    // `noteChildResizeCommitted()` so `resetSynchronizedOutput()` settles it.
    io.processOutput("\x1b[?2026h\x1b[2J\x1b[H");
    try testing.expect(io.terminal.modes.get(.synchronized_output));
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(io.terminal_stream.handler.awaiting_resize_saw_hold);

    io.resetSynchronizedOutput();
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_saw_hold);
}

test "Termio: agy 3-phase primary-screen resize (Phase 0 -> Phase 1 -> Phase 2) holds until Phase 2 settles" {
    const testing = std.testing;
    const alloc = testing.allocator;

    var term = try terminalpkg.Terminal.init(testing.io, alloc, .{
        .cols = 60,
        .rows = 24,
    });

    var mutex: std.Io.Mutex = .init;
    var renderer_state: renderer.State = .{
        .mutex = &mutex,
        .terminal = &term,
    };
    var renderer_mailbox: renderer.Thread.Mailbox = .{};
    const wakeup = try xev.Async.init();
    const mailbox = try termio.Mailbox.initSPSC(alloc);

    var io: Termio = .{
        .alloc = alloc,
        .backend = undefined,
        .config = undefined,
        .terminal = term,
        .renderer_state = &renderer_state,
        .renderer_wakeup = wakeup,
        .renderer_mailbox = &renderer_mailbox,
        .surface_mailbox = undefined,
        .size = .{
            .screen = .{ .width = 600, .height = 480 },
            .cell = .{ .width = 10, .height = 20 },
            .padding = .{},
        },
        .mailbox = mailbox,
        .terminal_stream = undefined,
    };
    io.renderer_state.terminal = &io.terminal;
    io.terminal_stream = .init(.{
        .allocator = alloc,
        .handler = .{
            .alloc = alloc,
            .remote_session = false,
            .size = &io.size,
            .terminal = &io.terminal,
            .termio_mailbox = &io.mailbox,
            .surface_mailbox = undefined,
            .renderer_state = io.renderer_state,
            .renderer_mailbox = io.renderer_mailbox,
            .renderer_wakeup = io.renderer_wakeup,
            .enquiry_response = "",
            .osc_color_report_format = .none,
            .clipboard_write = .deny,
        },
    });
    defer {
        io.terminal_stream.deinit();
        io.renderer_wakeup.deinit();
        io.terminal.deinit(alloc);
        io.mailbox.deinit(alloc);
    }

    io.setRenderFreezeActive(false);

    // Populate scrollback with visible cursor and DEC 2026 history (matching agy at rest).
    io.processOutput("\x1b[?2026h");
    for (0..40) |_| {
        io.processOutput("history-line-content\r\n");
    }
    io.processOutput("prompt > \x1b[?25h\x1b[?2026l");
    try testing.expect(io.terminal.modes.get(.cursor_visible));

    // Visual resize + SIGWINCH commit.
    try io.resizeVisual(.{
        .screen = .{ .width = 600, .height = 400 },
        .cell = .{ .width = 10, .height = 20 },
        .padding = .{},
    }, false);
    io.terminal_stream.handler.noteChildResizeCommitted();
    try testing.expect(io.terminal_stream.handler.post_resize.pre_cursor_visible);
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(io.terminal_stream.handler.child_resize_committed_at != null);

    // Phase 0 (+1..2ms): DEC 2026 + CSI J + stale layout with cursor still visible.
    // Must NOT settle early within primary_early_settle_guard_ms (30ms).
    io.processOutput("\x1b[?2026h\r\x1b[10A\x1b[J\nstale-phase-0-layout\x1b[?2026l");
    try testing.expect(io.terminal.modes.get(.cursor_visible));
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);

    // Phase 1 (+11..19ms): DEC 2026 + ?25l + CSI J + bottom status bar + ?2026l.
    // Must hold synchronized_output AND keep awaiting_resize_redraw armed.
    io.processOutput(
        "\x1b[?2026h\x1b[?25l\x1b[0 q\r\x1b[12A\x1b[J? for shortcuts ... auto\r\x1b[m\x1b[?2026l",
    );
    try testing.expect(!io.terminal.modes.get(.cursor_visible));
    try testing.expect(io.terminal.modes.get(.synchronized_output));
    try testing.expect(io.terminal_stream.handler.post_resize.held_sync_output);
    try testing.expect(io.terminal_stream.handler.awaiting_resize_redraw);

    // Phase 2 (+155..175ms): CSI 2J CSI 3J CSI H + DEC 2026 full reprint + ?25h + ?2026l.
    // Must release synchronized_output AND settle awaiting_resize_redraw immediately.
    io.processOutput(
        "\x1b[2J\x1b[3J\x1b[H\x1b[?2026hreprint-1\r\nreprint-2\r\nreprint-3\r\nreprint-4\r\nreprint-5\x1b[?25h\x1b[?2026l",
    );
    try testing.expect(io.terminal.modes.get(.cursor_visible));
    try testing.expect(!io.terminal.modes.get(.synchronized_output));
    try testing.expect(!io.terminal_stream.handler.post_resize.held_sync_output);
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(io.terminal_stream.handler.child_resize_committed_at == null);

    // After the 30ms early-settle guard elapses, a primary-screen redraw without CSI 2J settles.
    try io.resizeVisual(.{
        .screen = .{ .width = 600, .height = 360 },
        .cell = .{ .width = 10, .height = 20 },
        .padding = .{},
    }, false);
    io.terminal_stream.handler.noteChildResizeCommitted();
    io.terminal_stream.handler.child_resize_committed_at = std.Io.Timestamp.now(global.io(), .awake).addDuration(
        .fromMilliseconds(-(StreamHandler.primary_early_settle_guard_ms + 5)),
    );
    io.processOutput(
        "\x1b[?2026h\r\x1b[2A\x1b[Jnormal-1\r\nnormal-2\r\nnormal-3\r\nnormal-4\r\nnormal-5\x1b[?2026l",
    );
    try testing.expect(!io.terminal_stream.handler.awaiting_resize_redraw);
    try testing.expect(io.terminal_stream.handler.child_resize_committed_at == null);
}
