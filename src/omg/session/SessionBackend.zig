//! Native daemon transport. The relay owns reconnection; the surface stays alive.
const Self = @This();
const std = @import("std");
const global = @import("../../global.zig");
const HostIO = @import("../../omg_session_host.zig").HostIO;
const terminal = @import("../../terminal/main.zig");
const renderer = @import("../../renderer.zig");
const apprt = @import("../../apprt.zig");
const ProcessInfo = @import("../../pty.zig").ProcessInfo;
const LocalLaunch = @import("LocalLaunch.zig");
const internal_os = @import("../../os/main.zig");
const SnapshotPresentation = @import("SnapshotPresentation.zig");
const build_config = @import("../../build_config.zig");
const connect_wait_budget_us: u64 = 60_000_000;
const c = struct {
    const struct_sockaddr_un = std.c.sockaddr.un;
    const struct_timeval = std.c.timeval;
    const AF_UNIX: c_int = std.c.AF.UNIX;
    const SOCK_STREAM: c_int = std.c.SOCK.STREAM;
    const SOL_SOCKET: c_int = std.c.SOL.SOCKET;
    const SO_SNDTIMEO: c_int = std.c.SO.SNDTIMEO;
    const SHUT_RDWR: c_int = std.c.SHUT.RDWR;
    const MSG_DONTWAIT: c_int = std.c.MSG.DONTWAIT;
    extern "c" fn socket(domain: c_int, sock_type: c_int, protocol: c_int) c_int;
    extern "c" fn socketpair(domain: c_int, sock_type: c_int, protocol: c_int, sv: *[2]c_int) c_int;
    extern "c" fn setsockopt(sockfd: c_int, level: c_int, optname: c_int, optval: ?*const anyopaque, optlen: std.c.socklen_t) c_int;
    extern "c" fn shutdown(sockfd: c_int, how: c_int) c_int;
    extern "c" fn close(fd: c_int) c_int;
    extern "c" fn send(sockfd: c_int, buf: *const anyopaque, len: usize, flags: c_int) isize;
    extern "c" fn recv(sockfd: c_int, buf: *anyopaque, len: usize, flags: c_int) isize;
    extern "c" fn read(fd: c_int, buf: [*]u8, nbyte: usize) isize;
    extern "c" fn connect(sockfd: c_int, sock_addr: *const std.c.sockaddr, addrlen: std.c.socklen_t) c_int;
};
const max_pre_ready_input = 64 * 1024;
alloc: std.mem.Allocator,
path: [:0]u8,
pane_id: ?[]u8 = null,
is_local: bool = false,
creating: bool = false,
remote_term: ?[]u8 = null,
remote_foreground: ?[3]u8 = null,
remote_background: ?[3]u8 = null,
remote_cursor: ?[3]u8 = null,
remote_dark_scheme: ?bool = null,
pending_resurrect: std.atomic.Value(bool) = .init(false),
initial_cwd: ?[]u8 = null,
initial_input: std.ArrayList(u8) = .empty,
startup_input: std.ArrayList(u8) = .empty,
startup_input_enabled: std.atomic.Value(bool) = .init(false),
first_generation: std.atomic.Value(u64) = .init(0),
foreground_pid: std.atomic.Value(u64) = .init(0),
tty_name: std.atomic.Value(usize) = .init(0),
tty_names: std.ArrayList([:0]u8) = .empty,
protocol_version: std.atomic.Value(u32) = .init(1),
runtime_ms: u64 = 1,
password_input: bool = false,
fd: c_int = -1,
write_mutex: std.Io.Mutex = .init,
ready: std.atomic.Value(bool) = .init(false),
snapshot_ready: std.atomic.Value(bool) = .init(false),
writer_transfer: std.atomic.Value(bool) = .init(false),
activity_acknowledge: std.atomic.Value(bool) = .init(false),
activity_revision: std.atomic.Value(u64) = .init(0),
takeover_pending: bool = false,
takeover_input: std.ArrayList(u8) = .empty,
generation: std.atomic.Value(u64) = .init(0),
stopping: std.atomic.Value(bool) = .init(false),
close_requested: std.atomic.Value(bool) = .init(false),
attachment_enabled: std.atomic.Value(bool) = .init(true),
attachment_epoch: std.atomic.Value(u64) = .init(1),
force_attach: std.atomic.Value(bool) = .init(false),
attachment_changed: std.Io.Condition = .init,
requested_size: std.atomic.Value(u32) = .init((80 << 16) | 24),
requested_pixels: std.atomic.Value(u32) = .init((640 << 16) | 384),
has_explicit_size: std.atomic.Value(bool) = .init(false),
writer_resize_generation: std.atomic.Value(u64) = .init(0),

pub const Options = struct {
    is_local: bool = false,
    working_directory: ?[]const u8 = null,
    remote_term: ?[]const u8 = null,
    foreground: ?[3]u8 = null,
    background: ?[3]u8 = null,
    cursor: ?[3]u8 = null,
    dark_scheme: ?bool = null,
};

pub fn init(alloc: std.mem.Allocator, path: []const u8, pane_id: ?[]const u8, options: Options) !Self {
    const owned_path = try alloc.dupeSentinel(u8, path, 0);
    errdefer alloc.free(owned_path);
    const owned_id = if (pane_id) |id| try alloc.dupe(u8, id) else null;
    errdefer if (owned_id) |id| alloc.free(id);
    const owned_term = if (!options.is_local)
        if (options.remote_term) |term| try alloc.dupe(u8, term) else null
    else
        null;
    errdefer if (owned_term) |term| alloc.free(term);
    const creating = LocalLaunch.createsSession(alloc, pane_id);
    const pending_resurrect = options.is_local and !creating and LocalLaunch.hasResurrectLaunch(alloc, pane_id);
    return .{
        .alloc = alloc,
        .path = owned_path,
        .pane_id = owned_id,
        .is_local = options.is_local,
        .creating = creating,
        .remote_term = owned_term,
        .remote_foreground = options.foreground,
        .remote_background = options.background,
        .remote_cursor = options.cursor,
        .remote_dark_scheme = options.dark_scheme,
        .pending_resurrect = .init(pending_resurrect),
        .startup_input_enabled = .init(options.is_local and creating),
        .initial_cwd = if (options.working_directory) |cwd| try alloc.dupe(u8, cwd) else null,
    };
}
pub fn deinit(self: *Self) void {
    self.alloc.free(self.path);
    if (self.pane_id) |id| {
        std.crypto.secureZero(u8, id);
        self.alloc.free(id);
    }
    if (self.remote_term) |term| self.alloc.free(term);
    if (self.initial_cwd) |cwd| self.alloc.free(cwd);
    std.crypto.secureZero(u8, self.initial_input.items);
    self.initial_input.deinit(self.alloc);
    self.clearStartupInput();
    self.startup_input.deinit(self.alloc);
    std.crypto.secureZero(u8, self.takeover_input.items);
    self.takeover_input.deinit(self.alloc);
    for (self.tty_names.items) |name| self.alloc.free(name);
    self.tty_names.deinit(self.alloc);
}
pub fn initTerminal(self: *Self, term: *terminal.Terminal) void {
    if (self.initial_cwd) |cwd| term.setPwd(cwd) catch {};
}
pub fn acceptsInitialInput(self: *const Self) bool {
    return self.is_local and self.creating;
}
pub fn isLocal(self: *const Self) bool {
    return self.is_local;
}
pub fn appendInitialInput(self: *Self, bytes: []const u8) !void {
    if (!self.acceptsInitialInput()) return;
    if (bytes.len > LocalLaunch.max_initial_input -| self.initial_input.items.len) return error.InitialInputTooLarge;
    try self.initial_input.appendSlice(self.alloc, bytes);
}
pub const ThreadData = struct {
    thread: std.Thread,
    pub fn deinit(_: *ThreadData, _: std.mem.Allocator) void {}
};
pub fn threadEnter(self: *Self, _: std.mem.Allocator, io: *HostIO, td: *HostIO.ThreadData) !void {
    const address: c.struct_sockaddr_un = undefined;
    if (self.path.len >= address.path.len) return error.SocketPathTooLong;
    const grid = io.size.grid();
    self.requested_size.store((@as(u32, grid.columns) << 16) | grid.rows, .release);
    self.requested_pixels.store(packedPixels(io.size.terminal()), .release);
    td.backend = .{ .omg_session = .{ .thread = try std.Thread.spawn(.{}, reader, .{ self, io }) } };
}
fn openSocket(self: *Self) !void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire)) return error.Disconnected;
    if (!self.attachment_enabled.load(.acquire) or self.close_requested.load(.acquire)) return error.SessionPaused;
    self.fd = c.socket(c.AF_UNIX, c.SOCK_STREAM, 0);
    if (self.fd < 0) return error.SocketFailed;
    if (@hasDecl(std.c.SO, "NOSIGPIPE")) {
        var enabled: c_int = 1;
        _ = c.setsockopt(self.fd, c.SOL_SOCKET, std.c.SO.NOSIGPIPE, &enabled, @sizeOf(c_int));
    }
    var timeout = c.struct_timeval{ .sec = 1, .usec = 0 };
    _ = c.setsockopt(self.fd, c.SOL_SOCKET, c.SO_SNDTIMEO, &timeout, @sizeOf(@TypeOf(timeout)));
}
fn closeSocket(self: *Self) void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    self.ready.store(false, .release);
    self.writer_resize_generation.store(0, .release);
    self.snapshot_ready.store(false, .release);
    self.activity_acknowledge.store(false, .release);
    self.activity_revision.store(0, .release);
    self.clearTakeoverInputLocked();
    self.disableStartupInputLocked();
    self.clearProcessInfo();
    if (self.fd >= 0) {
        _ = c.shutdown(self.fd, c.SHUT_RDWR);
        _ = c.close(self.fd);
        self.fd = -1;
    }
}

/// Pause transport I/O while retaining the server-side session and this Surface.
pub fn setSessionAttached(self: *Self, attached: bool) bool {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());

    if (self.stopping.load(.acquire)) return false;
    if (attached) {
        if (self.close_requested.load(.acquire)) return false;
        if (!self.attachment_enabled.load(.acquire)) {
            self.attachment_enabled.store(true, .release);
            self.attachment_changed.broadcast(global.io());
        }
        return true;
    }

    if (!self.attachment_enabled.load(.acquire)) return true;
    self.attachment_enabled.store(false, .release);
    _ = self.attachment_epoch.fetchAdd(1, .acq_rel);
    if (!self.is_local or (!self.creating and !self.pending_resurrect.load(.acquire))) {
        self.force_attach.store(true, .release);
    }
    self.ready.store(false, .release);
    self.writer_resize_generation.store(0, .release);
    self.snapshot_ready.store(false, .release);
    self.activity_acknowledge.store(false, .release);
    self.activity_revision.store(0, .release);
    self.clearTakeoverInputLocked();
    self.disableStartupInputLocked();
    self.clearProcessInfo();
    if (self.fd >= 0) _ = c.shutdown(self.fd, c.SHUT_RDWR);
    self.attachment_changed.broadcast(global.io());
    return true;
}

pub fn acknowledgeActivity(self: *Self) void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire) or
        !self.attachment_enabled.load(.acquire) or
        self.close_requested.load(.acquire) or
        !self.snapshot_ready.load(.acquire) or
        !self.activity_acknowledge.load(.acquire)) return;
    var payload: [8]u8 = undefined;
    std.mem.writeInt(u64, &payload, self.activity_revision.load(.acquire), .big);
    self.sendFrameLocked('C', self.generation.load(.acquire), &payload) catch {};
}

fn attachmentIsCurrent(self: *Self, epoch: u64) bool {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    return self.attachment_enabled.load(.acquire) and
        !self.stopping.load(.acquire) and
        self.attachment_epoch.load(.acquire) == epoch;
}

fn waitForAttachment(self: *Self) bool {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());

    while (!self.stopping.load(.acquire) and
        !self.close_requested.load(.acquire) and
        !self.attachment_enabled.load(.acquire))
    {
        self.attachment_changed.waitUncancelable(global.io(), &self.write_mutex);
    }
    return !self.stopping.load(.acquire) and !self.close_requested.load(.acquire);
}

pub fn threadExit(self: *Self, td: *HostIO.ThreadData) void {
    self.write_mutex.lockUncancelable(global.io());
    self.stopping.store(true, .release);
    self.disableStartupInputLocked();
    if (self.fd >= 0) _ = c.shutdown(self.fd, c.SHUT_RDWR);
    self.attachment_changed.broadcast(global.io());
    self.write_mutex.unlock(global.io());
    td.backend.omg_session.thread.join();
}
pub fn closeSession(self: *Self) void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    self.close_requested.store(true, .release);
    const was_ready = self.ready.load(.acquire);
    const generation = self.generation.load(.acquire);
    self.ready.store(false, .release);
    self.disableStartupInputLocked();
    if (was_ready) self.sendFrameLocked('K', generation, &.{}) catch {};
    self.attachment_changed.broadcast(global.io());
}
pub fn focusGained(self: *Self, _: *HostIO.ThreadData, focused: bool) !void {
    if (!focused) return;
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (!self.ready.load(.acquire) and self.snapshot_ready.load(.acquire) and
        self.writer_transfer.load(.acquire) and !self.takeover_pending and
        self.attachment_enabled.load(.acquire) and !self.stopping.load(.acquire))
    {
        try self.sendFrameLocked('W', self.generation.load(.acquire), "takeover/1");
        self.takeover_pending = true;
    }
}
pub fn resize(self: *Self, grid: renderer.GridSize, screen: renderer.ScreenSize) !void {
    self.requested_size.store((@as(u32, grid.columns) << 16) | grid.rows, .release);
    self.requested_pixels.store(packedPixels(screen), .release);
    self.has_explicit_size.store(true, .release);
    if (!self.ready.load(.acquire)) return;
    try self.sendDimensions();
}

fn sendDimensions(self: *Self) !void {
    const generation = self.generation.load(.acquire);
    self.writer_resize_generation.store(generation, .release);
    var bytes: [8]u8 = undefined;
    std.mem.writeInt(u32, bytes[0..4], self.requested_size.load(.acquire), .big);
    std.mem.writeInt(u32, bytes[4..8], self.requested_pixels.load(.acquire), .big);
    const length: usize = if (self.protocol_version.load(.acquire) >= 2) 8 else 4;
    try self.send('R', generation, bytes[0..length]);
}

fn applyResizeFrame(self: *const Self, io: anytype, bytes: []const u8) !bool {
    if (bytes.len != 4 and bytes.len != 8) return error.InvalidResize;
    const cols = std.mem.readInt(u16, bytes[0..2], .big);
    const rows = std.mem.readInt(u16, bytes[2..4], .big);
    const packed_grid = (@as(u32, cols) << 16) | rows;
    const generation = self.generation.load(.acquire);
    if (self.ready.load(.acquire) and generation != 0 and
        self.writer_resize_generation.load(.acquire) == generation)
    {
        if (packed_grid != self.requested_size.load(.acquire)) return false;
    }

    io.renderer_state.mutex.lockUncancelable(global.io());
    defer io.renderer_state.mutex.unlock(global.io());
    const grid_changed = io.terminal.cols != cols or io.terminal.rows != rows;
    if (grid_changed) {
        try io.resizeTerminalLocked(.{
            .cols = cols,
            .rows = rows,
        });
    }
    if (bytes.len == 8) {
        io.terminal.width_px = std.mem.readInt(u16, bytes[4..6], .big);
        io.terminal.height_px = std.mem.readInt(u16, bytes[6..8], .big);
    }
    if (grid_changed) {
        try io.renderer_wakeup.notify();
    }
    return grid_changed;
}
pub fn queueWrite(self: *Self, _: std.mem.Allocator, _: *HostIO.ThreadData, data: []const u8, linefeed: bool) !void {
    const generation = self.inputGeneration() orelse return error.SessionNotReady;
    try self.queueWriteGeneration(generation, data, linefeed);
}
pub fn inputGeneration(self: *Self) ?u64 {
    if (self.stopping.load(.acquire) or !self.attachment_enabled.load(.acquire)) return null;
    const generation = self.generation.load(.acquire);
    if (self.ready.load(.acquire) and generation != 0) return generation;
    if (self.snapshot_ready.load(.acquire) and self.writer_transfer.load(.acquire) and generation != 0) return generation;
    if (self.startup_input_enabled.load(.acquire)) return 0;
    return null;
}
pub fn queueWriteGeneration(self: *Self, generation: u64, data: []const u8, linefeed: bool) !void {
    if (data.len == 0) return;
    const extra = if (linefeed) std.mem.count(u8, data, "\r") else 0;
    const payload_len = std.math.add(usize, data.len, extra) catch std.math.maxInt(usize);
    if (generation == 0 and payload_len > max_pre_ready_input) {
        self.write_mutex.lockUncancelable(global.io());
        defer self.write_mutex.unlock(global.io());
        const first = self.first_generation.load(.acquire);
        if (first == 0 and self.startup_input_enabled.load(.acquire)) {
            self.disableStartupInputLocked();
            return error.InitialInputTooLarge;
        }
        if (!self.ready.load(.acquire) or first == 0 or first != self.generation.load(.acquire)) {
            return error.SessionNotReady;
        }
    }
    var converted: ?[]u8 = null;
    defer if (converted) |bytes| self.alloc.free(bytes);
    var payload = data;
    if (extra > 0) {
        converted = self.alloc.alloc(u8, payload_len) catch |err| {
            if (generation == 0) self.discardUncommittedStartupInput();
            return err;
        };
        var offset: usize = 0;
        for (data) |byte| {
            converted.?[offset] = byte;
            offset += 1;
            if (byte == '\r') {
                converted.?[offset] = '\n';
                offset += 1;
            }
        }
        payload = converted.?;
    }

    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire) or !self.attachment_enabled.load(.acquire)) return error.SessionNotReady;

    if (generation == 0) {
        const first = self.first_generation.load(.acquire);
        if (self.ready.load(.acquire) and first != 0 and first == self.generation.load(.acquire)) {
            return self.sendFrameLocked('I', first, payload);
        }
        if (first == 0 and self.startup_input_enabled.load(.acquire)) {
            if (payload.len > max_pre_ready_input -| self.startup_input.items.len) {
                self.disableStartupInputLocked();
                return error.InitialInputTooLarge;
            }
            self.startup_input.appendSlice(self.alloc, payload) catch |err| {
                self.disableStartupInputLocked();
                return err;
            };
            return;
        }
        return error.SessionNotReady;
    }

    if (generation != self.generation.load(.acquire)) {
        return error.SessionNotReady;
    }
    if (!self.ready.load(.acquire)) {
        if (!self.snapshot_ready.load(.acquire) or !self.writer_transfer.load(.acquire)) return error.SessionNotReady;
        if (payload.len > max_pre_ready_input -| self.takeover_input.items.len) return error.InitialInputTooLarge;
        if (!self.takeover_pending) {
            try self.sendFrameLocked('W', generation, "takeover/1");
            self.takeover_pending = true;
        }
        try self.takeover_input.appendSlice(self.alloc, payload);
        return;
    }
    try self.sendFrameLocked('I', generation, payload);
}

/// Sends a terminal-emulated protocol reply only when this viewer is already
/// the active writer. Read-only viewers drop the reply without taking over.
pub fn queueProtocolReply(self: *Self, data: []const u8) !void {
    if (data.len == 0) return;
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire) or
        !self.attachment_enabled.load(.acquire) or
        !self.ready.load(.acquire)) return error.SessionNotReady;
    const generation = self.generation.load(.acquire);
    if (generation == 0) return error.SessionNotReady;
    try self.sendFrameLocked('I', generation, data);
}

fn clearTakeoverInputLocked(self: *Self) void {
    self.takeover_pending = false;
    std.crypto.secureZero(u8, self.takeover_input.items);
    self.takeover_input.clearAndFree(self.alloc);
}
pub fn getProcessInfo(self: *Self, comptime info: ProcessInfo) ?ProcessInfo.Type(info) {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (!self.is_local or
        !self.attachment_enabled.load(.acquire) or
        !self.ready.load(.acquire)) return null;
    return switch (info) {
        .foreground_pid => pid: {
            const value = self.foreground_pid.load(.acquire);
            break :pid if (value > 1) value else null;
        },
        .tty_name => tty: {
            const pointer = self.tty_name.load(.acquire);
            break :tty if (pointer == 0) null else std.mem.span(@as([*:0]const u8, @ptrFromInt(pointer)));
        },
    };
}

fn packedPixels(screen: renderer.ScreenSize) u32 {
    return (@as(u32, @min(screen.width, std.math.maxInt(u16))) << 16) | @min(screen.height, std.math.maxInt(u16));
}

fn clearProcessInfo(self: *Self) void {
    self.foreground_pid.store(0, .release);
    self.tty_name.store(0, .release);
}

fn clearStartupInput(self: *Self) void {
    std.crypto.secureZero(u8, self.startup_input.items);
    self.startup_input.clearAndFree(self.alloc);
}

fn disableStartupInputLocked(self: *Self) void {
    self.startup_input_enabled.store(false, .release);
    self.first_generation.store(0, .release);
    self.clearStartupInput();
}

fn invalidateStartupInput(self: *Self) void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    self.ready.store(false, .release);
    self.writer_resize_generation.store(0, .release);
    self.clearTakeoverInputLocked();
    self.disableStartupInputLocked();
}

fn discardUncommittedStartupInput(self: *Self) void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.first_generation.load(.acquire) == 0 and self.startup_input_enabled.load(.acquire)) {
        self.disableStartupInputLocked();
    }
}

fn updateStatusGeneration(self: *Self, generation: u64, expected_epoch: ?u64) !void {
    if (generation == 0) return error.InvalidMetadata;
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire)) return error.Disconnected;
    if (!self.attachment_enabled.load(.acquire)) return error.SessionPaused;
    if (expected_epoch) |epoch| {
        if (self.attachment_epoch.load(.acquire) != epoch) return error.SessionPaused;
    }
    const previous = self.generation.load(.acquire);
    if (previous != 0 and previous != generation) self.disableStartupInputLocked();
    self.ready.store(false, .release);
    self.snapshot_ready.store(false, .release);
    self.activity_revision.store(0, .release);
    self.clearTakeoverInputLocked();
    self.generation.store(generation, .release);
}

fn activateWriter(self: *Self, generation: u64, expected_epoch: ?u64) !bool {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire)) return error.Disconnected;
    if (!self.attachment_enabled.load(.acquire)) return error.SessionPaused;
    if (expected_epoch) |epoch| {
        if (self.attachment_epoch.load(.acquire) != epoch) return error.SessionPaused;
    }
    const previous = self.generation.load(.acquire);
    if (generation == 0 or (previous != 0 and previous != generation)) return error.StaleGeneration;
    if (previous == 0) self.generation.store(generation, .release);

    if (self.close_requested.load(.acquire)) {
        self.ready.store(false, .release);
        self.disableStartupInputLocked();
        try self.sendFrameLocked('K', generation, &.{});
        return false;
    }
    if (self.startup_input_enabled.load(.acquire) and self.first_generation.load(.acquire) == 0) {
        self.first_generation.store(generation, .release);
        if (self.startup_input.items.len > 0) {
            try self.sendFrameLocked('I', generation, self.startup_input.items);
        }
        self.clearStartupInput();
    }
    if (self.takeover_input.items.len > 0) try self.sendFrameLocked('I', generation, self.takeover_input.items);
    self.clearTakeoverInputLocked();
    self.ready.store(true, .release);
    return true;
}

const ProcessMetadata = struct {
    foreground_pid: ?u64 = null,
    tty_name: ?[]const u8 = null,
};

fn updateProcessInfo(self: *Self, value: ProcessMetadata) !void {
    if (!self.is_local) return;
    self.foreground_pid.store(if (value.foreground_pid) |pid|
        if (pid > 1 and pid <= std.math.maxInt(i32)) pid else 0
    else
        0, .release);
    const name = value.tty_name orelse {
        self.tty_name.store(0, .release);
        return;
    };
    if (!std.mem.startsWith(u8, name, "/dev/") or name.len > 255 or std.mem.indexOfScalar(u8, name, 0) != null) return error.InvalidMetadata;
    for (self.tty_names.items) |saved| {
        if (std.mem.eql(u8, name, saved)) {
            self.tty_name.store(@intFromPtr(saved.ptr), .release);
            return;
        }
    }
    if (self.tty_names.items.len >= 64) return error.InvalidMetadata;
    const saved = try self.alloc.dupeSentinel(u8, name, 0);
    errdefer self.alloc.free(saved);
    try self.tty_names.append(self.alloc, saved);
    self.tty_name.store(@intFromPtr(saved.ptr), .release);
}

fn updateProcessInfoForEpoch(self: *Self, value: ProcessMetadata, epoch: u64) !bool {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (!self.attachment_enabled.load(.acquire) or
        self.attachment_epoch.load(.acquire) != epoch or
        self.stopping.load(.acquire))
    {
        return false;
    }
    try self.updateProcessInfo(value);
    return true;
}

fn confirmCreation(self: *Self) !void {
    if (self.pane_id) |id| {
        if (LocalLaunch.isOpenRequest(self.alloc, id)) {
            const compact = try LocalLaunch.attachOnly(self.alloc, id);
            std.crypto.secureZero(u8, id);
            self.alloc.free(id);
            self.pane_id = compact;
        }
    }
    self.pending_resurrect.store(false, .release);
    if (!self.creating) return;
    std.crypto.secureZero(u8, self.initial_input.items);
    self.initial_input.clearAndFree(self.alloc);
    self.creating = false;
}

fn updatePasswordInput(self: *Self, io: *HostIO, value: bool) void {
    if (self.password_input == value) return;
    self.password_input = value;
    _ = self.publishSurface(io, .{ .password_input = value });
}

fn updatePasswordInputForEpoch(self: *Self, io: *HostIO, value: bool, epoch: u64) void {
    self.write_mutex.lockUncancelable(global.io());
    if (!self.attachment_enabled.load(.acquire) or
        self.attachment_epoch.load(.acquire) != epoch or
        self.stopping.load(.acquire))
    {
        self.write_mutex.unlock(global.io());
        return;
    }
    const changed = self.password_input != value;
    self.password_input = value;
    self.write_mutex.unlock(global.io());
    if (changed) _ = self.publishSurface(io, .{ .password_input = value });
}

fn publishSurface(self: *Self, io: *HostIO, message: apprt.surface.Message) bool {
    return publishUntilStopped(&self.stopping, io.surface_mailbox, message);
}

fn publishUntilStopped(stopping: *std.atomic.Value(bool), mailbox: anytype, message: apprt.surface.Message) bool {
    // Surface destruction joins this reader on the app thread. A full app
    // mailbox must not keep the reader waiting for that same thread forever.
    while (!stopping.load(.acquire)) {
        if (mailbox.push(message, .{ .ns = 50 * std.time.ns_per_ms }) != 0) return true;
    }
    return false;
}
fn send(self: *Self, kind: u8, seq: u64, data: []const u8) !void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire) or !self.attachment_enabled.load(.acquire) or
        self.close_requested.load(.acquire)) return error.SessionPaused;
    if ((kind == 'I' or kind == 'R') and
        (!self.ready.load(.acquire) or seq != self.generation.load(.acquire))) return error.SessionNotReady;
    try self.sendFrameLocked(kind, seq, data);
}

fn sendForAttachment(self: *Self, kind: u8, seq: u64, data: []const u8, expected_epoch: u64) !void {
    self.write_mutex.lockUncancelable(global.io());
    defer self.write_mutex.unlock(global.io());
    if (self.stopping.load(.acquire)) return error.Disconnected;
    if (!self.attachment_enabled.load(.acquire) or
        self.attachment_epoch.load(.acquire) != expected_epoch or
        self.close_requested.load(.acquire)) return error.SessionPaused;
    if ((kind == 'I' or kind == 'R') and
        (!self.ready.load(.acquire) or seq != self.generation.load(.acquire))) return error.SessionNotReady;
    try self.sendFrameLocked(kind, seq, data);
}

/// Caller owns write_mutex. The initial W path uses this before ready is set.
fn sendFrameLocked(self: *Self, kind: u8, seq: u64, data: []const u8) !void {
    if (self.fd < 0) return error.Disconnected;
    if (data.len > std.math.maxInt(u32)) return error.FrameTooLarge;
    // A partially written frame cannot be retried on this connection.
    errdefer {
        self.ready.store(false, .release);
        _ = c.shutdown(self.fd, c.SHUT_RDWR);
    }
    var header: [13]u8 = undefined;
    header[0] = kind;
    std.mem.writeInt(u64, header[1..9], seq, .big);
    std.mem.writeInt(u32, header[9..13], @intCast(data.len), .big);
    for ([_][]const u8{ &header, data }) |part| {
        var offset: usize = 0;
        while (offset < part.len) {
            const n = c.send(self.fd, part.ptr + offset, part.len - offset, 0);
            if (n <= 0) return error.Disconnected;
            offset += @intCast(n);
        }
    }
}
fn readExact(self: *Self, bytes: []u8) !void {
    var offset: usize = 0;
    while (offset < bytes.len) {
        const n = c.read(self.fd, bytes.ptr + offset, bytes.len - offset);
        if (n <= 0) return error.Disconnected;
        offset += @intCast(n);
    }
}
fn reader(self: *Self, io: *HostIO) void {
    defer self.closeSocket();
    var attached = false;
    var connected_once = false;
    var retry_delay_us: u32 = 100_000;
    var reconnect_attempt: u32 = 1;
    while (self.waitForAttachment()) {
        const epoch = self.attachment_epoch.load(.acquire);
        self.openSocket() catch {
            if (self.close_requested.load(.acquire)) return;
            if (!self.attachmentIsCurrent(epoch)) continue;
            self.publishFailure(io, "Could not open the local runtime connection. The session process is preserved.", false) catch {};
            return;
        };
        self.readLoop(io, epoch, &attached, &connected_once) catch |err| {
            self.closeSocket();
            if (self.stopping.load(.acquire)) return;
            if (self.close_requested.load(.acquire)) return;
            if (!self.attachmentIsCurrent(epoch)) continue;
            if (err == error.SessionPaused) continue;
            if (connected_once) {
                retry_delay_us = 100_000;
                reconnect_attempt = 1;
                connected_once = false;
            }
            self.updatePasswordInputForEpoch(io, false, epoch);
            std.log.warn("OMG session disconnected: {s}", .{@errorName(err)});
            const action = disconnectActionForError(err, retry_delay_us);
            const recoverable = switch (action) {
                .reconnecting => |retry_in_ms| blk: {
                    self.publishReconnecting(io, reconnect_attempt, retry_in_ms) catch {};
                    break :blk true;
                },
                .failed => |failure| blk: {
                    self.publishFailure(io, failure.message, failure.retryable) catch {};
                    break :blk failure.retryable;
                },
            };
            // The GUI may restart a failed relay at the same socket path.
            // Keep this Surface and its last frame while waiting for it.
            if (recoverable) {
                switch (self.waitForReconnect(retry_delay_us, epoch)) {
                    .elapsed => {},
                    .paused => continue,
                    .stopped => return,
                }
                retry_delay_us = nextReconnectDelay(retry_delay_us);
                reconnect_attempt +|= 1;
                continue;
            }
            return;
        };
        return; // A real session exit is not a transport reconnect.
    }
}

const DisconnectAction = union(enum) {
    reconnecting: u64,
    failed: struct {
        message: []const u8,
        retryable: bool,
    },
};

fn disconnectActionForError(err: anyerror, retry_delay_us: u32) DisconnectAction {
    return switch (err) {
        error.Disconnected, error.OutputGap => .{ .reconnecting = retry_delay_us / 1000 },
        error.ConnectFailed => .{ .failed = .{
            .message = "The session connection ended. Retry to reconnect to the existing session.",
            .retryable = true,
        } },
        else => .{ .failed = .{
            .message = "The terminal protocol could not be restored. The session process is preserved; use a compatible app.",
            .retryable = false,
        } },
    };
}

fn reconnectingMetadata(alloc: std.mem.Allocator, attempt: u32, retry_in_ms: u64) ![]u8 {
    return std.json.Stringify.valueAlloc(alloc, .{
        .state = "reconnecting",
        .attempt = attempt,
        .retry_in_ms = retry_in_ms,
    }, .{});
}

fn publishReconnecting(self: *Self, io: *HostIO, attempt: u32, retry_in_ms: u64) !void {
    const metadata = try reconnectingMetadata(self.alloc, attempt, retry_in_ms);
    defer self.alloc.free(metadata);
    try self.publishState(io, metadata);
}

fn publishState(self: *Self, io: *HostIO, metadata: []const u8) !void {
    const signal = try apprt.surface.Message.ContextSignal.init(self.alloc, .{
        .action = .start,
        .id = "omg-runtime-state",
        .metadata = metadata,
    });
    if (!self.publishSurface(io, .{ .context_signal = signal })) signal.deinit();
}

fn publishFailure(self: *Self, io: *HostIO, message: []const u8, retryable: bool) !void {
    const metadata = try std.json.Stringify.valueAlloc(self.alloc, .{
        .state = "failed",
        .attempt = @as(u32, 0),
        .message = message,
        .retryable = retryable,
    }, .{});
    defer self.alloc.free(metadata);
    try self.publishState(io, metadata);
}

fn sessionGoneMetadata(alloc: std.mem.Allocator, message: []const u8) ![]u8 {
    return std.json.Stringify.valueAlloc(alloc, .{
        .state = "session_gone",
        .session_gone = true,
        .attempt = @as(u32, 0),
        .message = message,
    }, .{});
}

fn publishSessionGone(self: *Self, io: *HostIO, message: []const u8) !void {
    const metadata = try sessionGoneMetadata(self.alloc, message);
    defer self.alloc.free(metadata);
    try self.publishState(io, metadata);
}

fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    var i: usize = 0;
    while (i <= haystack.len - needle.len) : (i += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[i .. i + needle.len], needle)) return true;
    }
    return false;
}

fn isSessionGoneError(bytes: []const u8) bool {
    if (containsIgnoreCase(bytes, "local session ended")) return false;
    return containsIgnoreCase(bytes, "unknown session") or
        containsIgnoreCase(bytes, "session ended");
}

const ReconnectWait = enum { elapsed, paused, stopped };

fn waitForReconnect(self: *Self, delay_us: u32, expected_epoch: u64) ReconnectWait {
    var remaining = delay_us;
    while (remaining > 0) {
        self.write_mutex.lockUncancelable(global.io());
        if (self.stopping.load(.acquire) or self.close_requested.load(.acquire)) {
            self.write_mutex.unlock(global.io());
            return .stopped;
        }
        if (!self.attachment_enabled.load(.acquire)) {
            self.write_mutex.unlock(global.io());
            return .paused;
        }
        const interval = @min(remaining, 100_000);
        _ = @import("../../lib/compat/thread.zig").waitTimeout(
            &self.attachment_changed,
            global.io(),
            &self.write_mutex,
            .{ .duration = .{
                .raw = .fromNanoseconds(@as(i96, interval) * std.time.ns_per_us),
                .clock = .awake,
            } },
        ) catch {};
        const stopping = self.stopping.load(.acquire) or self.close_requested.load(.acquire);
        const paused = !self.attachment_enabled.load(.acquire);
        const changed = self.attachment_epoch.load(.acquire) != expected_epoch;
        self.write_mutex.unlock(global.io());
        if (stopping) return .stopped;
        if (paused or changed) return .paused;
        remaining -= interval;
    }
    return .elapsed;
}

fn nextReconnectDelay(delay_us: u32) u32 {
    return @min(delay_us * 2, 2_000_000);
}

fn readLoop(self: *Self, io: *HostIO, epoch: u64, attached: *bool, connected_once: *bool) !void {
    var address: c.struct_sockaddr_un = std.mem.zeroes(c.struct_sockaddr_un);
    address.family = c.AF_UNIX;
    @memcpy(@as([*]u8, @ptrCast(&address.path))[0..self.path.len], self.path);
    // Deployment may upload the runtime before publishing the local socket.
    // This runs on the dedicated reader, never the AppKit thread.
    var retry_delay_us: u32 = 100_000;
    var waited_us: u64 = 0;
    while (c.connect(self.fd, @ptrCast(&address), @sizeOf(@TypeOf(address))) != 0) {
        if (!self.attachmentIsCurrent(epoch)) return error.SessionPaused;
        if (waited_us >= connect_wait_budget_us) return error.ConnectFailed;
        const remaining_budget = connect_wait_budget_us - waited_us;
        const wait_us: u32 = @intCast(@min(@as(u64, retry_delay_us), remaining_budget));
        switch (self.waitForReconnect(wait_us, epoch)) {
            .elapsed => {},
            .paused => return error.SessionPaused,
            .stopped => return error.Disconnected,
        }
        waited_us += wait_us;
        retry_delay_us = nextReconnectDelay(retry_delay_us);
    }
    if (!self.attachmentIsCurrent(epoch)) return error.SessionPaused;
    if (self.pane_id) |id| {
        if (attached.* or self.force_attach.load(.acquire)) {
            const request = try reattachRequestForBackend(self.alloc, id, !self.is_local);
            defer self.alloc.free(request);
            try self.sendForAttachment('H', 0, request, epoch);
        } else if (self.acceptsInitialInput()) {
            const request = try LocalLaunch.withInitialInput(self.alloc, id, self.initial_input.items, self.requested_size.load(.acquire), self.requested_pixels.load(.acquire));
            defer {
                std.crypto.secureZero(u8, request);
                self.alloc.free(request);
            }
            try self.sendForAttachment('H', 0, request, epoch);
        } else if (!self.is_local) {
            const request = try LocalLaunch.withRemoteClientContext(
                self.alloc,
                id,
                self.requested_size.load(.acquire),
                self.requested_pixels.load(.acquire),
                .{
                    .term = self.remote_term,
                    .version = build_config.version_string,
                    .dark_scheme = self.remote_dark_scheme,
                    .foreground = self.remote_foreground,
                    .background = self.remote_background,
                    .cursor = self.remote_cursor,
                },
            );
            defer self.alloc.free(request);
            try self.sendForAttachment('H', 0, request, epoch);
        } else {
            try self.sendForAttachment('H', 0, id, epoch);
        }
    }
    var sequence: ?u64 = null;
    var activity_hydrated = false;
    while (true) {
        var h: [13]u8 = undefined;
        try self.readExact(&h);
        const seq = std.mem.readInt(u64, h[1..9], .big);
        const len = std.mem.readInt(u32, h[9..13], .big);
        if (len > 16 * 1024 * 1024 + 13) return error.FrameTooLarge;
        const bytes = try self.alloc.alloc(u8, len);
        defer self.alloc.free(bytes);
        try self.readExact(bytes);
        if (!self.attachmentIsCurrent(epoch)) return error.SessionPaused;
        switch (h[0]) {
            'T' => {
                if (bytes.len > 8192) return error.InvalidMetadata;
                const Status = struct {
                    state: enum { connecting, reconnecting, attention, session_gone },
                    attempt: u32,
                    retry_in_ms: ?u64 = null,
                    message: ?[]const u8 = null,
                    session_gone: bool = false,
                };
                const status = try std.json.parseFromSlice(Status, self.alloc, bytes, .{ .ignore_unknown_fields = true });
                defer status.deinit();
                try self.updateStatusGeneration(seq, epoch);
                self.clearProcessInfo();
                self.updatePasswordInputForEpoch(io, false, epoch);
                sequence = null;
                activity_hydrated = false;
                try self.publishState(io, bytes);
            },
            'J' => {
                const Metadata = struct {
                    version: u32,
                    foreground_pid: ?u64 = null,
                    tty_name: ?[]const u8 = null,
                    password_input: bool = false,
                    runtime_ms: ?u64 = null,
                    writer_transfer: bool = false,
                    activity_acknowledge: bool = false,
                };
                if (bytes.len > 16 * 1024) return error.InvalidMetadata;
                const metadata = try std.json.parseFromSlice(Metadata, self.alloc, bytes, .{ .ignore_unknown_fields = true });
                defer metadata.deinit();
                if (metadata.value.version != 1 and metadata.value.version != 2) return error.UnsupportedProtocol;
                self.protocol_version.store(metadata.value.version, .release);
                self.writer_transfer.store(metadata.value.writer_transfer, .release);
                self.activity_acknowledge.store(metadata.value.activity_acknowledge, .release);
                self.runtime_ms = metadata.value.runtime_ms orelse 1;
                self.updatePasswordInputForEpoch(io, metadata.value.password_input, epoch);
                if (!try self.updateProcessInfoForEpoch(.{
                    .foreground_pid = metadata.value.foreground_pid,
                    .tty_name = metadata.value.tty_name,
                }, epoch)) return error.SessionPaused;
            },
            'S' => {
                {
                    self.write_mutex.lockUncancelable(global.io());
                    defer self.write_mutex.unlock(global.io());
                    self.ready.store(false, .release);
                    self.writer_resize_generation.store(0, .release);
                    self.snapshot_ready.store(false, .release);
                    self.activity_revision.store(0, .release);
                    self.clearTakeoverInputLocked();
                }
                self.restore(io, bytes) catch |err| {
                    std.log.warn("OMG session snapshot restore failed, continuing attachment: {s}", .{@errorName(err)});
                };
                attached.* = true;
                try self.confirmCreation();
                sequence = seq;
                activity_hydrated = false;
                var acknowledgement: [8]u8 = undefined;
                std.mem.writeInt(u64, &acknowledgement, self.generation.load(.acquire), .big);
                try self.sendForAttachment('A', seq, &acknowledgement, epoch);
                try self.sendForAttachment('W', self.generation.load(.acquire), &.{}, epoch);
                self.snapshot_ready.store(true, .release);
            },
            'O' => {
                const previous = sequence orelse return error.MissingSnapshot;
                if (seq != previous + len) return error.OutputGap;
                io.processOutput(bytes);
                sequence = seq;
            },
            'W' => {
                const generation = self.generation.load(.acquire);
                if (generation != 0 and seq != generation) {
                    self.invalidateStartupInput();
                    continue;
                }
                if (sequence == null) return error.MissingSnapshot;
                if (!try self.activateWriter(seq, epoch)) continue;
                connected_once.* = true;
                if (self.has_explicit_size.load(.acquire)) {
                    try self.sendDimensions();
                }
                try self.publishState(io, "{\"state\":\"ready\",\"attempt\":0}");
            },
            'R' => {
                _ = try self.applyResizeFrame(io, bytes);
            },
            'M' => {
                const Metadata = struct {
                    cwd: ?[]const u8 = null,
                    foreground_pid: ?u64 = null,
                    tty_name: ?[]const u8 = null,
                    password_input: bool = false,
                    runtime_ms: ?u64 = null,
                };
                if (bytes.len > 16 * 1024) return error.InvalidMetadata;
                const metadata = try std.json.parseFromSlice(Metadata, self.alloc, bytes, .{ .ignore_unknown_fields = true });
                defer metadata.deinit();
                const path = metadata.value.cwd orelse "";
                if (path.len > 4096 or (path.len > 0 and path[0] != '/') or std.mem.indexOfScalar(u8, path, 0) != null) return error.InvalidMetadata;
                self.runtime_ms = metadata.value.runtime_ms orelse self.runtime_ms;
                self.updatePasswordInputForEpoch(io, metadata.value.password_input, epoch);
                if (!try self.updateProcessInfoForEpoch(.{
                    .foreground_pid = metadata.value.foreground_pid,
                    .tty_name = metadata.value.tty_name,
                }, epoch)) return error.SessionPaused;
                {
                    // Seed native inheritance and relative path links for commands without
                    // OSC 7. Process sampling must not overwrite shell-reported cwd.
                    io.renderer_state.mutex.lockUncancelable(global.io());
                    defer io.renderer_state.mutex.unlock(global.io());
                    if (io.terminal.getPwd() == null and path.len > 0) {
                        seedRestoredPwd(&io.terminal, path);
                        io.renderer_state.omg_link_checks.revision +%= 1;
                        try io.renderer_wakeup.notify();
                    }
                }
                const Message = @import("../../apprt.zig").surface.Message;
                const req = try Message.WriteReq.init(self.alloc, path);
                if (!self.publishSurface(io, .{ .pwd_change = req })) req.deinit();
            },
            'G' => {
                if (sequence == null or sequence.? != seq) return error.OutputGap;
                const is_restore = !activity_hydrated;
                try self.publishActivitySnapshot(io, bytes, is_restore);
                activity_hydrated = true;
            },
            'B' => {
                self.invalidateStartupInput();
                if (self.writer_transfer.load(.acquire)) {
                    connected_once.* = true;
                    try self.publishState(io, "{\"state\":\"ready\",\"attempt\":0}");
                } else {
                    try self.publishState(io, "{\"state\":\"attention\",\"attempt\":0,\"message\":\"This session is attached in another terminal. It is available here as read-only.\"}");
                }
            },
            'E' => {
                self.invalidateStartupInput();
                self.clearProcessInfo();
                self.updatePasswordInput(io, false);
                if (bytes.len > 8192 or !std.unicode.utf8ValidateSlice(bytes)) return error.InvalidMetadata;
                // A connection failure must not overwrite the retained terminal.
                if (!self.is_local and isSessionGoneError(bytes)) {
                    try self.publishSessionGone(io, bytes);
                } else {
                    try self.publishFailure(io, bytes, true);
                }
                sequence = null;
                activity_hydrated = false;
                self.activity_revision.store(0, .release);
            },
            'X' => {
                const code = std.fmt.parseInt(i32, bytes, 10) catch -1;
                self.invalidateStartupInput();
                self.clearProcessInfo();
                self.updatePasswordInput(io, false);
                const metadata = try std.json.Stringify.valueAlloc(self.alloc, .{
                    .state = "exited",
                    .attempt = @as(u32, 0),
                    .exit_code = code,
                }, .{});
                defer self.alloc.free(metadata);
                try self.publishState(io, metadata);
                _ = self.publishSurface(io, .{ .child_exited = .{
                    .exit_code = if (code < 0) 1 else @intCast(code),
                    .runtime_ms = self.runtime_ms,
                } });
                return;
            },
            else => return error.InvalidFrame,
        }
    }
}

fn activitySyncModeMetadata(is_restore: bool) []const u8 {
    return if (is_restore) "mode=restore" else "mode=live";
}

fn publishActivitySnapshot(self: *Self, io: *HostIO, bytes: []const u8, is_restore: bool) !void {
    const Signal = struct { id: []const u8, metadata: []const u8 };
    const Snapshot = struct {
        version: u32,
        revision: u64,
        records: []const Signal,
        pending: ?[]const Signal = null,
        sync_restore: bool = false,
    };
    if (bytes.len > 2 * 1024 * 1024) return error.InvalidMetadata;
    const parsed = try std.json.parseFromSlice(Snapshot, self.alloc, bytes, .{ .ignore_unknown_fields = true });
    defer parsed.deinit();
    if (parsed.value.version != 1 or parsed.value.records.len > 64) return error.InvalidMetadata;
    const groups = [_][]const Signal{ parsed.value.records, parsed.value.pending orelse &.{} };
    for (groups) |records| {
        if (records.len > 64) return error.InvalidMetadata;
        for (records) |signal| {
            if (signal.id.len > 64 or signal.metadata.len > 4096 or
                (!std.mem.startsWith(u8, signal.id, "omg-agent-") and
                    !std.mem.eql(u8, signal.id, "omg-program-status")) or
                std.mem.eql(u8, signal.id, "omg-agent-sync") or
                std.mem.indexOfScalar(u8, signal.id, 0) != null or
                std.mem.indexOfScalar(u8, signal.metadata, 0) != null or
                !std.unicode.utf8ValidateSlice(signal.metadata)) return error.InvalidMetadata;
        }
    }
    const mode_metadata = activitySyncModeMetadata(is_restore or parsed.value.sync_restore);
    try self.publishContext(io, "omg-agent-sync", mode_metadata);
    try self.publishContext(io, "omg-agent-sync", "begin");
    for (parsed.value.records) |signal| try self.publishContext(io, signal.id, signal.metadata);
    try self.publishContext(io, "omg-agent-sync", "end");
    if (parsed.value.pending) |records| {
        if (records.len > 0) {
            try self.publishContext(io, "omg-agent-sync", mode_metadata);
            try self.publishContext(io, "omg-agent-sync", "begin");
            for (records) |signal| try self.publishContext(io, signal.id, signal.metadata);
            try self.publishContext(io, "omg-agent-sync", "end");
        }
    }
    self.activity_revision.store(parsed.value.revision, .release);
}

fn publishContext(self: *Self, io: *HostIO, id: []const u8, metadata: []const u8) !void {
    const signal = try apprt.surface.Message.ContextSignal.init(self.alloc, .{
        .action = .start,
        .id = id,
        .metadata = metadata,
    });
    if (!self.publishSurface(io, .{ .context_signal = signal })) signal.deinit();
}

fn reattachRequest(alloc: std.mem.Allocator, original: []const u8) ![]u8 {
    return LocalLaunch.attachOnly(alloc, original);
}

fn reattachRequestForBackend(
    alloc: std.mem.Allocator,
    original: []const u8,
    hold_on_session_gone: bool,
) ![]u8 {
    return LocalLaunch.attachOnlyWithOptions(alloc, original, hold_on_session_gone);
}

fn readTestBytes(fd: c_int, bytes: []u8) !void {
    var offset: usize = 0;
    while (offset < bytes.len) {
        const n = c.read(fd, bytes.ptr + offset, bytes.len - offset);
        if (n <= 0) return error.TestReadFailed;
        offset += @intCast(n);
    }
}

test "session activity sync tags restore vs live mode" {
    try std.testing.expectEqualStrings("mode=restore", activitySyncModeMetadata(true));
    try std.testing.expectEqualStrings("mode=live", activitySyncModeMetadata(false));
}

test "session relay restart only reattaches the confirmed UUID" {
    const alloc = std.testing.allocator;
    const request = try reattachRequest(alloc, "{\"id\":\"same-pane\",\"policy\":{},\"create\":true,\"cwd\":\"/tmp\"}");
    defer alloc.free(request);
    const parsed = try std.json.parseFromSlice(std.json.Value, alloc, request, .{});
    defer parsed.deinit();
    try std.testing.expectEqualStrings("same-pane", parsed.value.object.get("id").?.string);
    try std.testing.expect(!parsed.value.object.get("create").?.bool);
    // Legacy handshakes cannot safely infer attach-only semantics.
    try std.testing.expectError(error.SyntaxError, reattachRequest(alloc, "old-pane"));
}

test "session reconnect backoff is capped at two seconds" {
    var delay: u32 = 100_000;
    delay = nextReconnectDelay(delay);
    try std.testing.expectEqual(@as(u32, 200_000), delay);
    delay = nextReconnectDelay(delay);
    try std.testing.expectEqual(@as(u32, 400_000), delay);
    while (delay < 2_000_000) delay = nextReconnectDelay(delay);
    try std.testing.expectEqual(@as(u32, 2_000_000), nextReconnectDelay(delay));
}

test "session input generation rejects delayed writes after recovery" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{});
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(3, .release);
    backend.ready.store(true, .release);
    try std.testing.expectError(error.SessionNotReady, backend.queueWriteGeneration(2, "old", false));
    try backend.queueWriteGeneration(3, "x", false);
    var frame: [14]u8 = undefined;
    try std.testing.expectEqual(@as(isize, 14), c.read(sockets[1], &frame, frame.len));
    try std.testing.expectEqual(@as(u8, 'I'), frame[0]);
    try std.testing.expectEqual(@as(u64, 3), std.mem.readInt(u64, frame[1..9], .big));
    try std.testing.expectEqual(@as(u8, 'x'), frame[13]);
    backend.ready.store(false, .release);
    try std.testing.expect(backend.inputGeneration() == null);
    try std.testing.expectError(error.SessionNotReady, backend.queueWriteGeneration(3, "offline", false));
}

test "session takeover holds first input until grant and drops it on reconnect" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{});
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(3, .release);
    backend.snapshot_ready.store(true, .release);
    backend.writer_transfer.store(true, .release);
    try std.testing.expectEqual(@as(?u64, 3), backend.inputGeneration());
    try backend.queueWriteGeneration(3, "hi", false);
    var claim: [23]u8 = undefined;
    try readTestBytes(sockets[1], &claim);
    try std.testing.expectEqual(@as(u8, 'W'), claim[0]);
    try std.testing.expectEqualStrings("takeover/1", claim[13..]);
    var probe: [1]u8 = undefined;
    try std.testing.expect(c.recv(sockets[1], &probe, 1, c.MSG_DONTWAIT) < 0);
    try std.testing.expect(try backend.activateWriter(3, null));
    var input: [15]u8 = undefined;
    try readTestBytes(sockets[1], &input);
    try std.testing.expectEqual(@as(u8, 'I'), input[0]);
    try std.testing.expectEqualStrings("hi", input[13..]);
    backend.invalidateStartupInput();
    try backend.queueWriteGeneration(3, "never replay", false);
    try readTestBytes(sockets[1], &claim);
    try backend.updateStatusGeneration(4, null);
    try std.testing.expectEqual(@as(usize, 0), backend.takeover_input.items.len);
    try std.testing.expect(backend.inputGeneration() == null);
    try std.testing.expect(try backend.activateWriter(4, null));
    try std.testing.expect(c.recv(sockets[1], &probe, 1, c.MSG_DONTWAIT) < 0);
}

test "detaching pauses writes and resumes only the same session attachment epoch" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{ .is_local = true });
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(9, .release);
    backend.ready.store(true, .release);
    try backend.updateProcessInfo(.{ .foreground_pid = 123, .tty_name = "/dev/ttys123" });
    const previous_epoch = backend.attachment_epoch.load(.acquire);

    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(!backend.attachment_enabled.load(.acquire));
    try std.testing.expect(!backend.ready.load(.acquire));
    try std.testing.expect(backend.force_attach.load(.acquire));
    try std.testing.expect(backend.inputGeneration() == null);
    try std.testing.expect(backend.getProcessInfo(.foreground_pid) == null);
    try std.testing.expect(backend.getProcessInfo(.tty_name) == null);
    var eof_byte: [1]u8 = undefined;
    try std.testing.expectEqual(@as(isize, 0), c.read(sockets[1], &eof_byte, eof_byte.len));

    try std.testing.expect(backend.setSessionAttached(true));
    try std.testing.expect(backend.attachment_enabled.load(.acquire));
    try std.testing.expectError(error.SessionPaused, backend.activateWriter(9, previous_epoch));
    try std.testing.expect(!backend.ready.load(.acquire));
}

test "an explicitly closed session cannot resume after detaching" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{});
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(2, .release);
    backend.ready.store(true, .release);

    backend.closeSession();
    var close_frame: [13]u8 = undefined;
    try readTestBytes(sockets[1], &close_frame);
    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(!backend.setSessionAttached(true));

    try std.testing.expect(backend.close_requested.load(.acquire));
    try std.testing.expect(!backend.attachment_enabled.load(.acquire));
}

test "fresh local input waits for the first writer and late tag zero maps once" {
    const alloc = std.testing.allocator;
    const create = "{\"id\":\"pane\",\"policy\":{},\"create\":true}";
    var backend = try Self.init(alloc, "/unused", create, .{ .is_local = true });
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    try backend.updateStatusGeneration(7, null);

    try std.testing.expectEqual(@as(?u64, 0), backend.inputGeneration());
    backend.write_mutex.lockUncancelable(global.io());
    backend.first_generation.store(7, .release);
    const during_flush = backend.inputGeneration();
    backend.first_generation.store(0, .release);
    backend.write_mutex.unlock(global.io());
    try std.testing.expectEqual(@as(?u64, 0), during_flush);
    try backend.queueWriteGeneration(0, "first\r", true);
    try backend.queueWriteGeneration(0, "second", false);
    try std.testing.expectEqualStrings("first\r\nsecond", backend.startup_input.items);
    try std.testing.expect(!backend.ready.load(.acquire));

    try std.testing.expect(try backend.activateWriter(7, null));
    try std.testing.expect(backend.ready.load(.acquire));
    try std.testing.expectEqual(@as(usize, 0), backend.startup_input.items.len);
    var initial: [26]u8 = undefined;
    try readTestBytes(sockets[1], &initial);
    try std.testing.expectEqual(@as(u8, 'I'), initial[0]);
    try std.testing.expectEqual(@as(u64, 7), std.mem.readInt(u64, initial[1..9], .big));
    try std.testing.expectEqual(@as(u32, 13), std.mem.readInt(u32, initial[9..13], .big));
    try std.testing.expectEqualStrings("first\r\nsecond", initial[13..]);

    // A write queued by Termio before W may be dispatched after W.
    try backend.queueWriteGeneration(0, "late", false);
    var delayed: [17]u8 = undefined;
    try readTestBytes(sockets[1], &delayed);
    try std.testing.expectEqual(@as(u8, 'I'), delayed[0]);
    try std.testing.expectEqual(@as(u64, 7), std.mem.readInt(u64, delayed[1..9], .big));
    try std.testing.expectEqualStrings("late", delayed[13..]);

    try backend.updateStatusGeneration(8, null);
    try std.testing.expect(backend.inputGeneration() == null);
    try std.testing.expectError(error.SessionNotReady, backend.queueWriteGeneration(0, "stale", false));
}

test "startup input overflow drops the entire pending command" {
    const create = "{\"id\":\"pane\",\"policy\":{},\"create\":true}";
    var backend = try Self.init(std.testing.allocator, "/unused", create, .{ .is_local = true });
    defer backend.deinit();
    try backend.updateStatusGeneration(3, null);
    try backend.queueWriteGeneration(0, "echo partial\n", false);
    var too_large: [max_pre_ready_input]u8 = undefined;
    @memset(&too_large, 'x');

    try std.testing.expectError(error.InitialInputTooLarge, backend.queueWriteGeneration(0, &too_large, false));
    try std.testing.expectEqual(@as(usize, 0), backend.startup_input.items.len);
    try std.testing.expect(!backend.startup_input_enabled.load(.acquire));
    try std.testing.expect(backend.inputGeneration() == null);
}

test "startup input is disabled by generation change and failed first writer" {
    const create = "{\"id\":\"pane\",\"policy\":{},\"create\":true}";
    var changed = try Self.init(std.testing.allocator, "/unused", create, .{ .is_local = true });
    defer changed.deinit();
    try changed.updateStatusGeneration(3, null);
    try changed.queueWriteGeneration(0, "echo once\n", false);
    try changed.updateStatusGeneration(4, null);
    try std.testing.expectEqual(@as(usize, 0), changed.startup_input.items.len);
    try std.testing.expect(!changed.startup_input_enabled.load(.acquire));
    try std.testing.expectError(error.SessionNotReady, changed.queueWriteGeneration(0, "stale\n", false));

    var failed = try Self.init(std.testing.allocator, "/unused", create, .{ .is_local = true });
    defer failed.deinit();
    try failed.queueWriteGeneration(0, "echo once\n", false);
    failed.invalidateStartupInput();
    try std.testing.expectEqual(@as(usize, 0), failed.startup_input.items.len);
    try std.testing.expect(!failed.startup_input_enabled.load(.acquire));
    try std.testing.expectError(error.SessionNotReady, failed.queueWriteGeneration(0, "stale\n", false));
}

test "closing before the first writer discards early input" {
    const create = "{\"id\":\"pane\",\"policy\":{},\"create\":true}";
    var backend = try Self.init(std.testing.allocator, "/unused", create, .{ .is_local = true });
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    try backend.updateStatusGeneration(5, null);
    try backend.queueWriteGeneration(0, "do not run\n", false);
    backend.closeSession();
    try std.testing.expect(!try backend.activateWriter(5, null));

    var close_frame: [13]u8 = undefined;
    try readTestBytes(sockets[1], &close_frame);
    try std.testing.expectEqual(@as(u8, 'K'), close_frame[0]);
    try std.testing.expectEqual(@as(u64, 5), std.mem.readInt(u64, close_frame[1..9], .big));
    try std.testing.expectEqual(@as(u32, 0), std.mem.readInt(u32, close_frame[9..13], .big));
    try std.testing.expectEqual(@as(usize, 0), backend.startup_input.items.len);
    try std.testing.expect(!backend.startup_input_enabled.load(.acquire));
    try std.testing.expect(!backend.ready.load(.acquire));
}

test "startup input is limited to a fresh local session" {
    const create = "{\"id\":\"pane\",\"policy\":{},\"create\":true}";
    const attach = "{\"id\":\"pane\",\"policy\":{},\"create\":false}";
    var remote = try Self.init(std.testing.allocator, "/unused", create, .{});
    defer remote.deinit();
    var local_attach = try Self.init(std.testing.allocator, "/unused", attach, .{ .is_local = true });
    defer local_attach.deinit();

    try std.testing.expect(remote.inputGeneration() == null);
    try std.testing.expect(local_attach.inputGeneration() == null);
}

test "local session process metadata cannot expose remote or disconnected process IDs" {
    const alloc = std.testing.allocator;
    var local = try Self.init(alloc, "/unused", null, .{ .is_local = true });
    defer local.deinit();
    var remote = try Self.init(alloc, "/unused", null, .{});
    defer remote.deinit();
    const metadata: ProcessMetadata = .{ .foreground_pid = 123, .tty_name = "/dev/ttys123" };
    try local.updateProcessInfo(metadata);
    local.ready.store(true, .release);
    try remote.updateProcessInfo(metadata);
    try std.testing.expectEqual(@as(?u64, 123), local.getProcessInfo(.foreground_pid));
    const original_tty = local.getProcessInfo(.tty_name).?;
    try std.testing.expectEqualStrings("/dev/ttys123", original_tty);
    try std.testing.expect(remote.getProcessInfo(.foreground_pid) == null);
    try std.testing.expect(remote.getProcessInfo(.tty_name) == null);
    try local.updateProcessInfo(.{ .foreground_pid = 456, .tty_name = "/dev/ttys456" });
    try std.testing.expectEqualStrings("/dev/ttys456", local.getProcessInfo(.tty_name).?);
    // Borrowed strings stay valid even after a later generation gets a new TTY.
    try std.testing.expectEqualStrings("/dev/ttys123", original_tty);
    local.clearProcessInfo();
    try std.testing.expect(local.getProcessInfo(.foreground_pid) == null);
    try std.testing.expect(local.getProcessInfo(.tty_name) == null);
}

test "session writes honor Ghostty linefeed mode" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{ .is_local = true });
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(3, .release);
    backend.ready.store(true, .release);
    try backend.queueWriteGeneration(3, "a\rb", true);
    var frame: [17]u8 = undefined;
    try std.testing.expectEqual(@as(isize, 17), c.read(sockets[1], &frame, frame.len));
    try std.testing.expectEqualStrings("a\r\nb", frame[13..]);
}

test "local session confirms creation without retaining startup secrets" {
    const alloc = std.testing.allocator;
    var backend = try Self.init(alloc, "/unused", "{\"id\":\"pane\",\"policy\":{},\"create\":true,\"launch\":{\"env\":{\"SECRET\":\"value\"}}}", .{ .is_local = true });
    defer backend.deinit();
    try backend.appendInitialInput("echo one-time\n");
    try std.testing.expect(backend.acceptsInitialInput());
    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(!backend.force_attach.load(.acquire));
    try std.testing.expect(backend.setSessionAttached(true));
    try backend.confirmCreation();
    try std.testing.expect(!backend.acceptsInitialInput());
    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(backend.force_attach.load(.acquire));
    try std.testing.expect(std.mem.indexOf(u8, backend.pane_id.?, "SECRET") == null);
    try std.testing.expect(std.mem.indexOf(u8, backend.pane_id.?, "launch") == null);
    try std.testing.expectEqual(@as(usize, 0), backend.initial_input.items.len);
}

test "local session confirms resurrect without retaining resurrect launch" {
    const alloc = std.testing.allocator;
    var backend = try Self.init(
        alloc,
        "/unused",
        "{\"id\":\"pane\",\"policy\":{},\"create\":false,\"resurrect_launch\":{\"argv\":[\"/bin/zsh\",\"-l\"],\"env\":{\"SECRET\":\"resurrect\"}}}",
        .{ .is_local = true },
    );
    defer backend.deinit();
    try std.testing.expect(!backend.creating);
    try std.testing.expect(!backend.acceptsInitialInput());
    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(!backend.force_attach.load(.acquire));
    try std.testing.expect(backend.setSessionAttached(true));
    try backend.confirmCreation();
    try std.testing.expect(backend.setSessionAttached(false));
    try std.testing.expect(backend.force_attach.load(.acquire));
    try std.testing.expect(std.mem.indexOf(u8, backend.pane_id.?, "resurrect_launch") == null);
    try std.testing.expect(std.mem.indexOf(u8, backend.pane_id.?, "SECRET") == null);
}

test "local session shutdown interrupts a full app mailbox" {
    const Mailbox = struct {
        stopping: *std.atomic.Value(bool),
        attempts: usize = 0,
        fn push(self: *@This(), _: apprt.surface.Message, _: @import("../../App.zig").Mailbox.Queue.Timeout) u8 {
            self.attempts += 1;
            self.stopping.store(true, .release);
            return 0;
        }
    };
    var stopping: std.atomic.Value(bool) = .init(false);
    var mailbox: Mailbox = .{ .stopping = &stopping };
    try std.testing.expect(!publishUntilStopped(&stopping, &mailbox, .{ .password_input = false }));
    try std.testing.expectEqual(@as(usize, 1), mailbox.attempts);
    try std.testing.expect(!publishUntilStopped(&stopping, &mailbox, .{ .password_input = false }));
    try std.testing.expectEqual(@as(usize, 1), mailbox.attempts);
}
fn restore(self: *Self, io: *HostIO, bytes: []const u8) !void {
    var input: std.Io.Reader = .fixed(bytes);
    var decoded = try terminal.snapshot.decodeExact(self.alloc, global.io(), &input, .{ .max_continuation_bytes = 1024 * 1024 });
    defer decoded.deinit(self.alloc);
    {
        io.renderer_state.mutex.lockUncancelable(global.io());
        defer io.renderer_state.mutex.unlock(global.io());
        var handler = io.terminal_stream.handler;
        // Reset parser-owned allocations while retaining host routing pointers.
        handler.apc = .{};
        handler.dcs = .{};
        if (comptime @TypeOf(handler).tmux_enabled) handler.tmux_viewer = null;
        handler.termio_messaged = false;
        SnapshotPresentation.prepare(&io.terminal, &decoded.terminal.?);
        restoreCommandAndCwdHistory(self.alloc, &io.terminal, &decoded.terminal.?);
        io.terminal_stream.deinit();
        io.terminal.deinit(self.alloc);
        io.terminal = decoded.toOwned();
        normalizeRestoredPwd(self.alloc, &io.terminal);
        io.renderer_state.omg_link_checks.revision +%= 1;
        io.renderer_state.terminal_generation +%= 1;
        io.renderer_state.scroll = .{};
        io.renderer_state.visual_offset_y.store(0, .monotonic);
        io.terminal_stream = .init(.{ .allocator = self.alloc, .handler = handler });
        switch (decoded.continuation) {
            .ground => {},
            .bytes => |continuation| io.terminal_stream.nextSlice(continuation),
        }
        try io.renderer_wakeup.notify();
    }
    _ = self.publishSurface(io, .command_history_changed);
}

/// Rebuilds `OSC 133` command history on the decoded primary screen (reconciling
/// timestamps/replay keys from `previous` when reconnecting in-process) and
/// carries over prior `OSC 7` directory transitions relative to the bottom of
/// scrollback before `normalizeRestoredPwd` seeds any missing top-of-screen pwd.
fn restoreCommandAndCwdHistory(
    alloc: std.mem.Allocator,
    previous: *terminal.Terminal,
    restored: *terminal.Terminal,
) void {
    const now_secs = std.Io.Clock.real.now(restored.io()).toSeconds();
    if (restored.screens.get(.primary)) |dst| {
        const src = previous.screens.get(.primary);
        dst.omg_command_history.rebuildFromSemanticPages(
            dst.alloc,
            &dst.pages,
            dst.cursor.page_pin.*,
            dst.cursor.semantic_content,
            if (src) |s| &s.omg_command_history else null,
            now_secs,
        ) catch {};

        if (comptime @import("builtin").target.os.tag == .macos) {
            if (src) |s| carryOverCwdHistory(alloc, s, dst);
        }
    }
}

fn carryOverCwdHistory(
    alloc: std.mem.Allocator,
    src: *terminal.Screen,
    dst: *terminal.Screen,
) void {
    if (src.omg_cwd_history.entries.items.len == 0) return;
    const src_bottom = src.pages.getBottomRight(.screen) orelse return;
    const dst_bottom = dst.pages.getBottomRight(.screen) orelse return;
    const src_bottom_pt = (src.pages.pointFromPin(.screen, src_bottom) orelse return).coord();
    const dst_bottom_pt = (dst.pages.pointFromPin(.screen, dst_bottom) orelse return).coord();

    const Saved = struct { rows_from_bottom: u32, x: u16, cwd: []const u8 };
    var saved: std.ArrayList(Saved) = .empty;
    defer saved.deinit(alloc);

    for (src.omg_cwd_history.entries.items) |entry| {
        if (entry.pin.garbage or entry.cwd.len == 0) continue;
        const pt = (src.pages.pointFromPin(.screen, entry.pin.*) orelse continue).coord();
        const delta: u32 = if (src_bottom_pt.y >= pt.y) src_bottom_pt.y - pt.y else 0;
        saved.append(alloc, .{
            .rows_from_bottom = delta,
            .x = pt.x,
            .cwd = entry.cwd,
        }) catch return;
    }

    for (saved.items) |item| {
        const dst_y: u32 = if (dst_bottom_pt.y >= item.rows_from_bottom)
            dst_bottom_pt.y - item.rows_from_bottom
        else
            0;
        const max_x: u16 = if (dst.pages.cols > 0) dst.pages.cols - 1 else 0;
        const pin = dst.pages.pin(.{ .screen = .{
            .x = @min(item.x, max_x),
            .y = dst_y,
        } }) orelse dst.pages.getTopLeft(.screen);
        dst.omg_cwd_history.record(dst.alloc, &dst.pages, pin, item.cwd) catch {};
    }
}

/// Seeds a restored session's directory at the start of its retained scrollback
/// so relative path links printed before reattachment (e.g. `ll`) remain clickable,
/// while subsequent OSC 7 transitions still record at their own prompt cursor.
fn seedRestoredPwd(term: *terminal.Terminal, path: []const u8) void {
    // `term.setPwd` on macOS records at the current cursor pin, which would pop
    // any transitions at the same cursor coordinate if not careful, or leave
    // earlier scrollback without a seed. Save/restore only when seeding cold.
    if (comptime @import("builtin").target.os.tag == .macos) {
        inline for (.{ .primary, .alternate }) |key| {
            if (term.screens.get(key)) |screen| {
                var idx = screen.omg_cwd_history.entries.items.len;
                while (idx > 0) {
                    idx -= 1;
                    const entry = screen.omg_cwd_history.entries.items[idx];
                    if (entry.cwd.len == 0 or entry.cwd[0] != '/') {
                        _ = screen.omg_cwd_history.entries.orderedRemove(idx);
                        screen.pages.untrackPin(entry.pin);
                        screen.alloc.free(entry.cwd);
                    }
                }
            }
        }
        const primary_has_history = if (term.screens.get(.primary)) |s|
            s.omg_cwd_history.entries.items.len > 0
        else
            false;
        if (primary_has_history) {
            if (path.len == 0) {
                term.pwd.clearRetainingCapacity();
                return;
            }
            const cap = std.math.add(usize, path.len, 1) catch return;
            term.pwd.ensureTotalCapacity(term.gpa(), cap) catch return;
            term.pwd.items.len = cap;
            @memcpy(term.pwd.items[0..path.len], path);
            term.pwd.items[path.len] = 0;
            return;
        }
    }
    term.setPwd(path) catch {
        term.setPwd("") catch {};
        return;
    };
    if (comptime @import("builtin").target.os.tag == .macos) {
        if (path.len == 0) return;
        inline for (.{ .primary, .alternate }) |key| {
            if (term.screens.get(key)) |screen| {
                screen.omg_cwd_history.record(
                    screen.alloc,
                    &screen.pages,
                    screen.pages.getTopLeft(.screen),
                    path,
                ) catch {};
            }
        }
    }
}

/// The runtime's VT stores OSC 7 payloads raw (`file://host/path`), while the
/// GUI terminal stores decoded paths. A restored raw URL would otherwise be
/// inherited by new tabs/splits as a bogus directory and block the runtime's
/// sampled cwd from seeding it. Keep only an absolute decoded path.
fn normalizeRestoredPwd(alloc: std.mem.Allocator, term: *terminal.Terminal) void {
    const raw = term.getPwd() orelse return;
    if (raw.len > 0 and raw[0] == '/') {
        var copy_arena: std.heap.ArenaAllocator = .init(alloc);
        defer copy_arena.deinit();
        const copy = copy_arena.allocator().dupe(u8, raw) catch return;
        seedRestoredPwd(term, copy);
        return;
    }
    var arena: std.heap.ArenaAllocator = .init(alloc);
    defer arena.deinit();
    const path: []const u8 = path: {
        const uri = internal_os.uri.parse(raw, .{
            .mac_address = comptime @import("builtin").target.os.tag != .macos,
            .raw_path = std.mem.startsWith(u8, raw, "kitty-shell-cwd://"),
        }) catch break :path "";
        if (!std.mem.eql(u8, uri.scheme, "file") and !std.mem.eql(u8, uri.scheme, "kitty-shell-cwd")) break :path "";
        const decoded = uri.path.toRawMaybeAlloc(arena.allocator()) catch break :path "";
        if (decoded.len == 0 or decoded[0] != '/') break :path "";
        break :path arena.allocator().dupe(u8, decoded) catch "";
    };
    seedRestoredPwd(term, path);
}

test "restored OSC 7 pwd becomes a decoded path and seeds scrollback cwd history" {
    const alloc = std.testing.allocator;
    var t = try terminal.Terminal.init(std.testing.io, alloc, .{ .cols = 20, .rows = 2 });
    defer t.deinit(alloc);
    try t.printString("AGENTS.md");
    try t.linefeed();
    t.carriageReturn();
    try t.printString("README.md");
    try t.linefeed();
    t.carriageReturn();
    try t.printString("prompt > ");
    try t.setPwd("file://host.local/Users/me/my%20code");
    normalizeRestoredPwd(alloc, &t);
    try std.testing.expectEqualStrings("/Users/me/my code", t.getPwd().?);
    if (comptime @import("builtin").target.os.tag == .macos) {
        const screen = t.screens.active;
        const first_row = screen.pages.getTopLeft(.screen);
        try std.testing.expectEqualStrings("/Users/me/my code", screen.omg_cwd_history.cwdAt(first_row).?);
        try t.setPwd("/Users/me/my code/sub");
        try t.printString("subfile.zig");
        try std.testing.expectEqualStrings("/Users/me/my code", screen.omg_cwd_history.cwdAt(first_row).?);
        try std.testing.expectEqualStrings("/Users/me/my code/sub", screen.omg_cwd_history.cwdAt(screen.cursor.page_pin.*).?);
    }

    var t2 = try terminal.Terminal.init(std.testing.io, alloc, .{ .cols = 20, .rows = 2 });
    defer t2.deinit(alloc);
    try t2.printString("AGENTS.md");
    try t2.linefeed();
    t2.carriageReturn();
    seedRestoredPwd(&t2, "/already/path");
    try std.testing.expectEqualStrings("/already/path", t2.getPwd().?);
    if (comptime @import("builtin").target.os.tag == .macos) {
        try std.testing.expectEqualStrings("/already/path", t2.screens.active.omg_cwd_history.cwdAt(t2.screens.active.pages.getTopLeft(.screen)).?);
    }

    try t2.setPwd("file://host.local");
    normalizeRestoredPwd(alloc, &t2);
    try std.testing.expect(t2.getPwd() == null);
}

test "OMG session restore rebuilds command history and preserves OSC 7 cwd transitions" {
    const alloc = std.testing.allocator;
    var origin = try terminal.Terminal.init(std.testing.io, alloc, .{ .cols = 60, .rows = 10 });
    defer origin.deinit(alloc);
    var stream = origin.vtStream();
    defer stream.deinit();

    try origin.setPwd("/repo/root");
    stream.nextSlice("\x1b]133;A\x07$ \x1b]133;B\x07ls\x1b]133;C\x07\r\nREADME.md\r\n");
    try origin.setPwd("/repo/root/sub");
    stream.nextSlice("\x1b]133;A\x07$ \x1b]133;B\x07cat note.txt\x1b]133;C\x07\r\nsub-note\r\n\x1b]133;A\x07$ \x1b]133;B\x07");

    var encoded: std.Io.Writer.Allocating = .init(alloc);
    defer encoded.deinit();
    try terminal.snapshot.encode(alloc, &encoded.writer, &origin, .{ .continuation = .ground });

    var snap_reader: std.Io.Reader = .fixed(encoded.written());
    var decoded = try terminal.snapshot.decodeExact(alloc, std.testing.io, &snap_reader, .{ .max_continuation_bytes = 0 });
    defer decoded.deinit(alloc);
    var restored = decoded.toOwned();
    defer restored.deinit(alloc);

    restoreCommandAndCwdHistory(alloc, &origin, &restored);
    normalizeRestoredPwd(alloc, &restored);

    const screen = restored.screens.get(.primary).?;
    try std.testing.expectEqual(@as(usize, 2), screen.omg_command_history.entries.items.len);
    try std.testing.expectEqualStrings("ls", screen.omg_command_history.entries.items[0].text);
    try std.testing.expectEqualStrings("cat note.txt", screen.omg_command_history.entries.items[1].text);
    if (comptime @import("builtin").target.os.tag == .macos) {
        try std.testing.expectEqualStrings(
            "/repo/root",
            screen.omg_cwd_history.cwdAt(screen.omg_command_history.entries.items[0].pin.*).?,
        );
        try std.testing.expectEqualStrings(
            "/repo/root/sub",
            screen.omg_cwd_history.cwdAt(screen.omg_command_history.entries.items[1].pin.*).?,
        );
    }
}

test "resize marks explicit geometry and emits dimensions only when ready" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{});
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(9, .release);
    backend.protocol_version.store(2, .release);

    try std.testing.expect(!backend.has_explicit_size.load(.acquire));
    try backend.resize(.{ .columns = 160, .rows = 52 }, .{ .width = 1440, .height = 936 });
    try std.testing.expect(backend.has_explicit_size.load(.acquire));
    var probe: [1]u8 = undefined;
    try std.testing.expect(c.recv(sockets[1], &probe, 1, c.MSG_DONTWAIT) < 0);

    backend.ready.store(true, .release);
    try backend.resize(.{ .columns = 160, .rows = 52 }, .{ .width = 1440, .height = 936 });
    var frame: [21]u8 = undefined;
    try readTestBytes(sockets[1], &frame);
    try std.testing.expectEqual(@as(u8, 'R'), frame[0]);
    try std.testing.expectEqual(@as(u16, 160), std.mem.readInt(u16, frame[13..15], .big));
    try std.testing.expectEqual(@as(u16, 52), std.mem.readInt(u16, frame[15..17], .big));
}

test "acknowledgeActivity sends C only when negotiated and snapshot is ready" {
    var backend = try Self.init(std.testing.allocator, "/unused", null, .{});
    defer backend.deinit();
    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(7, .release);
    var probe: [1]u8 = undefined;

    backend.acknowledgeActivity();
    try std.testing.expect(c.recv(sockets[1], &probe, 1, c.MSG_DONTWAIT) < 0);

    backend.snapshot_ready.store(true, .release);
    backend.acknowledgeActivity();
    try std.testing.expect(c.recv(sockets[1], &probe, 1, c.MSG_DONTWAIT) < 0);

    backend.activity_acknowledge.store(true, .release);
    backend.acknowledgeActivity();
    var zero_frame: [21]u8 = undefined;
    try readTestBytes(sockets[1], &zero_frame);
    try std.testing.expectEqual(@as(u8, 'C'), zero_frame[0]);
    try std.testing.expectEqual(@as(u64, 7), std.mem.readInt(u64, zero_frame[1..9], .big));
    try std.testing.expectEqual(@as(u32, 8), std.mem.readInt(u32, zero_frame[9..13], .big));
    try std.testing.expectEqual(@as(u64, 0), std.mem.readInt(u64, zero_frame[13..21], .big));

    backend.activity_revision.store(42, .release);
    backend.acknowledgeActivity();
    var watermark_frame: [21]u8 = undefined;
    try readTestBytes(sockets[1], &watermark_frame);
    try std.testing.expectEqual(@as(u8, 'C'), watermark_frame[0]);
    try std.testing.expectEqual(@as(u64, 7), std.mem.readInt(u64, watermark_frame[1..9], .big));
    try std.testing.expectEqual(@as(u32, 8), std.mem.readInt(u32, watermark_frame[9..13], .big));
    try std.testing.expectEqual(@as(u64, 42), std.mem.readInt(u64, watermark_frame[13..21], .big));

    try backend.updateStatusGeneration(8, null);
    try std.testing.expectEqual(@as(u64, 0), backend.activity_revision.load(.acquire));
}

test "session activity sync tags restore vs live mode including sync_restore snapshots" {
    const Signal = struct { id: []const u8, metadata: []const u8 };
    const Snapshot = struct {
        version: u32,
        revision: u64,
        records: []const Signal,
        pending: ?[]const Signal = null,
        sync_restore: bool = false,
    };
    const restore_json = "{\"version\":1,\"revision\":3,\"records\":[],\"sync_restore\":true}";
    const live_json = "{\"version\":1,\"revision\":4,\"records\":[]}";
    const p_restore = try std.json.parseFromSlice(Snapshot, std.testing.allocator, restore_json, .{ .ignore_unknown_fields = true });
    defer p_restore.deinit();
    const p_live = try std.json.parseFromSlice(Snapshot, std.testing.allocator, live_json, .{ .ignore_unknown_fields = true });
    defer p_live.deinit();

    try std.testing.expectEqualStrings("mode=restore", activitySyncModeMetadata(true or p_live.value.sync_restore));
    try std.testing.expectEqualStrings("mode=restore", activitySyncModeMetadata(false or p_restore.value.sync_restore));
    try std.testing.expectEqualStrings("mode=live", activitySyncModeMetadata(false or p_live.value.sync_restore));
}

test "applyResizeFrame ignores stale self-echoes while active writer and skips wakeup when grid unchanged" {
    const alloc = std.testing.allocator;
    var backend = try Self.init(alloc, "/unused", null, .{});
    defer backend.deinit();

    var sockets: [2]c_int = undefined;
    try std.testing.expectEqual(@as(c_int, 0), c.socketpair(c.AF_UNIX, c.SOCK_STREAM, 0, &sockets));
    defer _ = c.close(sockets[0]);
    defer _ = c.close(sockets[1]);
    backend.fd = sockets[0];
    backend.generation.store(11, .release);
    backend.protocol_version.store(2, .release);
    backend.ready.store(true, .release);

    const MockIO = struct {
        const RendererState = struct {
            mutex: std.Io.Mutex = .init,
        };
        const Wakeup = struct {
            count: usize = 0,
            pub fn notify(self: *@This()) !void {
                self.count += 1;
            }
        };
        alloc: std.mem.Allocator,
        terminal: terminal.Terminal,
        renderer_state: RendererState = .{},
        renderer_wakeup: Wakeup = .{},

        pub fn resizeTerminalLocked(self: *@This(), opts: terminal.Terminal.Resize) !void {
            try self.terminal.resize(self.alloc, opts);
        }
    };

    var mock_io: MockIO = .{
        .alloc = alloc,
        .terminal = try terminal.Terminal.init(std.testing.io, alloc, .{ .cols = 120, .rows = 30 }),
    };
    defer mock_io.terminal.deinit(alloc);

    // Rapid local writer resize A (120x40) -> B (120x30):
    try backend.resize(.{ .columns = 120, .rows = 40 }, .{ .width = 1200, .height = 800 });
    try backend.resize(.{ .columns = 120, .rows = 30 }, .{ .width = 1200, .height = 600 });
    var drain: [42]u8 = undefined;
    try readTestBytes(sockets[1], &drain);

    // 1. Stale in-flight 'R(A)' self-echo arrives while local terminal is already at B (120x30):
    var stale_echo: [8]u8 = undefined;
    std.mem.writeInt(u16, stale_echo[0..2], 120, .big);
    std.mem.writeInt(u16, stale_echo[2..4], 40, .big);
    std.mem.writeInt(u16, stale_echo[4..6], 1200, .big);
    std.mem.writeInt(u16, stale_echo[6..8], 800, .big);
    try std.testing.expect(!try backend.applyResizeFrame(&mock_io, &stale_echo));
    try std.testing.expectEqual(@as(terminal.size.CellCountInt, 120), mock_io.terminal.cols);
    try std.testing.expectEqual(@as(terminal.size.CellCountInt, 30), mock_io.terminal.rows);
    try std.testing.expectEqual(@as(usize, 0), mock_io.renderer_wakeup.count);

    // 2. Current 'R(B)' echo arrives when grid is already 120x30: updates pixels without waking renderer!
    var current_echo: [8]u8 = undefined;
    std.mem.writeInt(u16, current_echo[0..2], 120, .big);
    std.mem.writeInt(u16, current_echo[2..4], 30, .big);
    std.mem.writeInt(u16, current_echo[4..6], 1200, .big);
    std.mem.writeInt(u16, current_echo[6..8], 600, .big);
    try std.testing.expect(!try backend.applyResizeFrame(&mock_io, &current_echo));
    try std.testing.expectEqual(@as(u32, 1200), mock_io.terminal.width_px);
    try std.testing.expectEqual(@as(u32, 600), mock_io.terminal.height_px);
    try std.testing.expectEqual(@as(usize, 0), mock_io.renderer_wakeup.count);

    // 3. Once another peer claims writer ('B' -> invalidateStartupInput), external 'R' updates apply and wake renderer!
    backend.invalidateStartupInput();
    var remote_resize: [8]u8 = undefined;
    std.mem.writeInt(u16, remote_resize[0..2], 90, .big);
    std.mem.writeInt(u16, remote_resize[2..4], 28, .big);
    std.mem.writeInt(u16, remote_resize[4..6], 900, .big);
    std.mem.writeInt(u16, remote_resize[6..8], 560, .big);
    try std.testing.expect(try backend.applyResizeFrame(&mock_io, &remote_resize));
    try std.testing.expectEqual(@as(terminal.size.CellCountInt, 90), mock_io.terminal.cols);
    try std.testing.expectEqual(@as(terminal.size.CellCountInt, 28), mock_io.terminal.rows);
    try std.testing.expectEqual(@as(usize, 1), mock_io.renderer_wakeup.count);

    // Duplicate 'R' with unchanged (cols, rows) does not wake renderer a second time.
    try std.testing.expect(!try backend.applyResizeFrame(&mock_io, &remote_resize));
    try std.testing.expectEqual(@as(usize, 1), mock_io.renderer_wakeup.count);
}

test "mid-session disconnect publishes reconnecting state while ConnectFailed and protocol errors publish failure" {
    const alloc = std.testing.allocator;

    const disconnected = disconnectActionForError(error.Disconnected, 100_000);
    try std.testing.expectEqual(DisconnectAction{ .reconnecting = 100 }, disconnected);

    const gap = disconnectActionForError(error.OutputGap, 400_000);
    try std.testing.expectEqual(DisconnectAction{ .reconnecting = 400 }, gap);

    const connect_failed = disconnectActionForError(error.ConnectFailed, 100_000);
    try std.testing.expectEqualStrings(
        "The session connection ended. Retry to reconnect to the existing session.",
        connect_failed.failed.message,
    );
    try std.testing.expect(connect_failed.failed.retryable);

    const protocol_err = disconnectActionForError(error.UnsupportedProtocol, 100_000);
    try std.testing.expectEqualStrings(
        "The terminal protocol could not be restored. The session process is preserved; use a compatible app.",
        protocol_err.failed.message,
    );
    try std.testing.expect(!protocol_err.failed.retryable);

    const json = try reconnectingMetadata(alloc, 1, 100);
    defer alloc.free(json);
    try std.testing.expectEqualStrings("{\"state\":\"reconnecting\",\"attempt\":1,\"retry_in_ms\":100}", json);

    try std.testing.expect(isSessionGoneError("unknown session; cannot resume"));
    try std.testing.expect(isSessionGoneError("session ended: Some(Lost); inspect its record before resuming"));
    try std.testing.expect(!isSessionGoneError("session explicitly closed"));
    try std.testing.expect(!isSessionGoneError("local session ended: Lost"));

    const gone_json = try sessionGoneMetadata(alloc, "unknown session; cannot resume");
    defer alloc.free(gone_json);
    try std.testing.expect(std.mem.indexOf(u8, gone_json, "\"state\":\"session_gone\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, gone_json, "\"session_gone\":true") != null);

    const remote_reattach = try reattachRequestForBackend(alloc, "{\"id\":\"same-pane\",\"policy\":{},\"create\":true}", true);
    defer alloc.free(remote_reattach);
    try std.testing.expect(std.mem.indexOf(u8, remote_reattach, "\"hold_on_session_gone\":true") != null);
    const local_reattach = try reattachRequestForBackend(alloc, "{\"id\":\"same-pane\",\"policy\":{},\"create\":true}", false);
    defer alloc.free(local_reattach);
    try std.testing.expect(std.mem.indexOf(u8, local_reattach, "hold_on_session_gone") == null);
}

test {
    _ = LocalLaunch;
    _ = SnapshotPresentation;
}
