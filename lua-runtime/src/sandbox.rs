use std::cell::{Cell, RefCell};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use control_protocol::RpcId;
use mlua::{HookTriggers, Lua, RegistryKey, Thread, Value};
use tokio::sync::Notify;

use crate::exec::spawn_kill_group_graceful;

pub const USER_MEMORY_LIMIT_BYTES: usize = 512 * 1024 * 1024; // 512 MiB
pub const PLUGIN_MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024; // 64 MiB
pub const CPU_HOOK_INSTRUCTION_COUNT: u32 = 100_000;
pub const DEFAULT_CPU_SLICE_LIMIT: Duration = Duration::from_millis(200);
pub const DEFAULT_ACTION_WALL_BUDGET: Duration = Duration::from_secs(30);
pub const CANCELLED_ERROR_PREFIX: &str = "__omg_cancelled:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceKind {
    User,
    Plugin,
}

impl InstanceKind {
    pub fn from_instance_str(instance: &str) -> Self {
        if instance == "user" {
            Self::User
        } else {
            Self::Plugin
        }
    }

    pub fn memory_limit_bytes(self) -> usize {
        match self {
            Self::User => USER_MEMORY_LIMIT_BYTES,
            Self::Plugin => PLUGIN_MEMORY_LIMIT_BYTES,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskKind {
    Load,
    Action,
    Event,
    Timer,
    RunScript,
}

pub struct TaskHandle {
    pub id: u64,
    pub kind: TaskKind,
    cancelled: Cell<bool>,
    finished: Cell<bool>,
    cancel_reason: RefCell<Option<String>>,
    pub cancel_notify: Notify,
    budget_paused: Cell<bool>,
    pub budget_pause_notify: Notify,
    child_pgids: RefCell<Vec<i32>>,
    in_flight_rpc_id: RefCell<Option<RpcId>>,
}

impl TaskHandle {
    pub fn new(id: u64, kind: TaskKind) -> Rc<Self> {
        Rc::new(Self {
            id,
            kind,
            cancelled: Cell::new(false),
            finished: Cell::new(false),
            cancel_reason: RefCell::new(None),
            cancel_notify: Notify::new(),
            budget_paused: Cell::new(false),
            budget_pause_notify: Notify::new(),
            child_pgids: RefCell::new(Vec::new()),
            in_flight_rpc_id: RefCell::new(None),
        })
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.get()
    }

    pub fn is_finished(&self) -> bool {
        self.finished.get()
    }

    pub fn cancel_reason(&self) -> Option<String> {
        self.cancel_reason.borrow().clone()
    }

    pub fn cancel(&self, reason: impl Into<String>) {
        if !self.cancelled.replace(true) {
            *self.cancel_reason.borrow_mut() = Some(reason.into());
            self.kill_children();
            self.cancel_notify.notify_waiters();
            self.budget_pause_notify.notify_waiters();
        }
    }

    pub fn mark_finished(&self) {
        if !self.finished.replace(true) {
            self.kill_children();
            self.cancel_notify.notify_waiters();
            self.budget_pause_notify.notify_waiters();
        }
    }

    pub fn set_budget_paused(&self, paused: bool) {
        if self.budget_paused.replace(paused) != paused {
            self.budget_pause_notify.notify_waiters();
        }
    }

    pub fn is_budget_paused(&self) -> bool {
        self.budget_paused.get()
    }

    pub fn register_child_pgid(&self, pgid: i32) {
        self.child_pgids.borrow_mut().push(pgid);
    }

    pub fn unregister_child_pgid(&self, pgid: i32) {
        self.child_pgids.borrow_mut().retain(|&p| p != pgid);
    }

    pub fn kill_children(&self) {
        let pgids: Vec<i32> = self.child_pgids.borrow_mut().drain(..).collect();
        for pgid in pgids {
            spawn_kill_group_graceful(pgid);
        }
    }

    pub fn set_in_flight_rpc(&self, id: Option<RpcId>) {
        *self.in_flight_rpc_id.borrow_mut() = id;
    }

    pub fn take_in_flight_rpc(&self) -> Option<RpcId> {
        self.in_flight_rpc_id.borrow_mut().take()
    }
}

/// Shared single-threaded execution state for the CPU slice hook and active task tracking.
pub struct ExecContext {
    pub current_task: RefCell<Option<Rc<TaskHandle>>>,
    pub slice_start: Cell<Instant>,
    pub cpu_slice_limit: Cell<Duration>,
    pub action_wall_budget: Cell<Duration>,
    next_task_id: Cell<u64>,
}

impl ExecContext {
    pub fn new() -> Rc<Self> {
        Rc::new(Self {
            current_task: RefCell::new(None),
            slice_start: Cell::new(Instant::now()),
            cpu_slice_limit: Cell::new(DEFAULT_CPU_SLICE_LIMIT),
            action_wall_budget: Cell::new(DEFAULT_ACTION_WALL_BUDGET),
            next_task_id: Cell::new(1),
        })
    }

    pub fn new_task(&self, kind: TaskKind) -> Rc<TaskHandle> {
        let id = self.next_task_id.get();
        self.next_task_id.set(id + 1);
        TaskHandle::new(id, kind)
    }

    pub fn current_task(&self) -> Option<Rc<TaskHandle>> {
        self.current_task.borrow().clone()
    }

    pub fn reset_slice(&self) {
        self.slice_start.set(Instant::now());
    }
}

impl Default for ExecContext {
    fn default() -> Self {
        Self {
            current_task: RefCell::new(None),
            slice_start: Cell::new(Instant::now()),
            cpu_slice_limit: Cell::new(DEFAULT_CPU_SLICE_LIMIT),
            action_wall_budget: Cell::new(DEFAULT_ACTION_WALL_BUDGET),
            next_task_id: Cell::new(1),
        }
    }
}

struct CurrentTaskGuard {
    ctx: Rc<ExecContext>,
    prev: Option<Rc<TaskHandle>>,
}

impl CurrentTaskGuard {
    fn enter(ctx: Rc<ExecContext>, task: Rc<TaskHandle>) -> Self {
        let prev = ctx.current_task.borrow_mut().replace(task);
        ctx.reset_slice();
        Self { ctx, prev }
    }
}

impl Drop for CurrentTaskGuard {
    fn drop(&mut self) {
        *self.ctx.current_task.borrow_mut() = self.prev.take();
    }
}

/// Wraps an `mlua::AsyncThread` so every `poll` sets the active `TaskHandle`, resets the
/// CPU slice timer, and short-circuits if the task's sticky cancellation flag is set.
pub struct BudgetedAsyncFuture<F> {
    ctx: Rc<ExecContext>,
    task: Rc<TaskHandle>,
    inner: Pin<Box<F>>,
}

impl<F> BudgetedAsyncFuture<F> {
    pub fn new(ctx: Rc<ExecContext>, task: Rc<TaskHandle>, inner: F) -> Self {
        Self {
            ctx,
            task,
            inner: Box::pin(inner),
        }
    }
}

impl<F, R> Future for BudgetedAsyncFuture<F>
where
    F: Future<Output = mlua::Result<R>>,
{
    type Output = mlua::Result<R>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        if self.task.is_cancelled() {
            let reason = self
                .task
                .cancel_reason()
                .unwrap_or_else(|| "cancelled".to_owned());
            return Poll::Ready(Err(mlua::Error::RuntimeError(format!(
                "{CANCELLED_ERROR_PREFIX}{reason}"
            ))));
        }

        let _guard = CurrentTaskGuard::enter(self.ctx.clone(), self.task.clone());
        self.inner.as_mut().poll(cx)
    }
}

/// Spawns a wall-clock budget watchdog for an action task that pauses while awaiting `ui.*`.
pub fn spawn_budget_watchdog(task: Rc<TaskHandle>, budget: Duration) {
    tokio::task::spawn_local(async move {
        let mut remaining = budget;
        loop {
            if task.is_cancelled() || task.is_finished() {
                return;
            }
            if task.is_budget_paused() {
                tokio::select! {
                    _ = task.budget_pause_notify.notified() => continue,
                    _ = task.cancel_notify.notified() => return,
                }
            }
            if remaining.is_zero() {
                task.cancel("action_timeout");
                return;
            }
            let started = Instant::now();
            tokio::select! {
                _ = tokio::time::sleep(remaining) => {
                    if !task.is_finished() && !task.is_budget_paused() {
                        task.cancel("action_timeout");
                        return;
                    }
                }
                _ = task.budget_pause_notify.notified() => {
                    remaining = remaining.saturating_sub(started.elapsed());
                }
                _ = task.cancel_notify.notified() => {
                    return;
                }
            }
        }
    });
}

/// Attach the CPU instruction-slice hook to the main Lua state AND return a helper that
/// attaches the same hook to any newly created Lua `Thread` (coroutine).
pub fn attach_cpu_hook_to_lua(lua: &Lua, ctx: Rc<ExecContext>) {
    lua.set_hook(
        HookTriggers::new().every_nth_instruction(CPU_HOOK_INSTRUCTION_COUNT),
        move |_lua, _debug| check_cpu_slice(&ctx),
    );
}

pub fn attach_cpu_hook_to_thread(thread: &Thread, ctx: Rc<ExecContext>) {
    thread.set_hook(
        HookTriggers::new().every_nth_instruction(CPU_HOOK_INSTRUCTION_COUNT),
        move |_lua, _debug| check_cpu_slice(&ctx),
    );
}

fn check_cpu_slice(ctx: &ExecContext) -> mlua::Result<mlua::VmState> {
    if let Some(task) = ctx.current_task() {
        if task.is_cancelled() {
            let reason = task
                .cancel_reason()
                .unwrap_or_else(|| "cancelled".to_owned());
            return Err(mlua::Error::RuntimeError(format!(
                "{CANCELLED_ERROR_PREFIX}{reason}"
            )));
        }
        if ctx.slice_start.get().elapsed() > ctx.cpu_slice_limit.get() {
            task.cancel("cpu_slice_exceeded");
            return Err(mlua::Error::RuntimeError(format!(
                "{CANCELLED_ERROR_PREFIX}cpu_slice_exceeded"
            )));
        }
    }
    Ok(mlua::VmState::Continue)
}

/// Configure a fresh Lua 5.1 VM with memory limits, `package.path`, sandbox restrictions,
/// CPU slice hook, and coroutine-safe `pcall`/`xpcall` with sticky cancellation.
pub fn configure_sandbox(
    lua: &Lua,
    instance_kind: InstanceKind,
    config_dir: Option<&Path>,
    resources_lua: Option<&Path>,
    ctx: Rc<ExecContext>,
) -> mlua::Result<()> {
    lua.set_memory_limit(instance_kind.memory_limit_bytes())?;

    // Configure package.path
    configure_package_path(lua, config_dir, resources_lua)?;

    // Restrict dangerous stdlib functions
    apply_stdlib_restrictions(lua, instance_kind)?;

    // Install internal helpers for coroutine-safe pcall/xpcall and sticky cancellation
    let ctx_cancel = ctx.clone();
    let is_cancelled_fn = lua.create_function(move |_, ()| {
        if let Some(task) = ctx_cancel.current_task() {
            if task.is_cancelled() {
                let reason = task
                    .cancel_reason()
                    .unwrap_or_else(|| "cancelled".to_owned());
                return Ok((true, Some(format!("{CANCELLED_ERROR_PREFIX}{reason}"))));
            }
        }
        Ok((false, None))
    })?;

    let ctx_hook = ctx.clone();
    let attach_hook_fn = lua.create_function(move |_, thread: Thread| {
        attach_cpu_hook_to_thread(&thread, ctx_hook.clone());
        Ok(())
    })?;

    let globals = lua.globals();
    globals.set("__omg_is_cancelled", is_cancelled_fn)?;
    globals.set("__omg_attach_hook", attach_hook_fn)?;

    // Install coroutine-safe pure-Lua pcall/xpcall wrapper + coroutine.create hook wrapper
    lua.load(PCALL_WRAPPER_LUA)
        .set_name("@omg_sandbox_pcall")
        .exec()?;

    // Clean up internal globals after wrapper captures them as upvalues
    globals.set("__omg_is_cancelled", Value::Nil)?;
    globals.set("__omg_attach_hook", Value::Nil)?;

    // Attach CPU slice hook on main state
    attach_cpu_hook_to_lua(lua, ctx);

    Ok(())
}

fn configure_package_path(
    lua: &Lua,
    config_dir: Option<&Path>,
    resources_lua: Option<&Path>,
) -> mlua::Result<()> {
    let package: mlua::Table = lua.globals().get("package")?;
    let mut parts: Vec<String> = Vec::new();
    if let Some(dir) = config_dir {
        let lua_dir = dir.join("lua");
        parts.push(format!("{}/?.lua", lua_dir.display()));
        parts.push(format!("{}/?/init.lua", lua_dir.display()));
    }
    if let Some(res) = resources_lua {
        parts.push(format!("{}/?.lua", res.display()));
        parts.push(format!("{}/?/init.lua", res.display()));
    }
    if !parts.is_empty() {
        let existing: String = package.get("path").unwrap_or_default();
        if !existing.is_empty() {
            parts.push(existing);
        }
        package.set("path", parts.join(";"))?;
    }
    Ok(())
}

fn apply_stdlib_restrictions(lua: &Lua, instance_kind: InstanceKind) -> mlua::Result<()> {
    let globals = lua.globals();

    // Disable os.execute and os.exit for all instances
    if let Ok(os_tbl) = globals.get::<mlua::Table>("os") {
        let os_execute = lua.create_function(|_, _: mlua::MultiValue| -> mlua::Result<()> {
            Err(mlua::Error::RuntimeError(
                "os.execute is disabled in omg-lua; use omg.exec(argv, opts) instead".to_owned(),
            ))
        })?;
        let os_exit = lua.create_function(|_, _: mlua::MultiValue| -> mlua::Result<()> {
            Err(mlua::Error::RuntimeError(
                "os.exit is disabled in omg-lua to prevent terminating the runtime".to_owned(),
            ))
        })?;
        os_tbl.set("execute", os_execute)?;
        os_tbl.set("exit", os_exit)?;

        if instance_kind == InstanceKind::Plugin {
            // Keep only clock, time, date, difftime for third-party plugins
            let allowed = ["clock", "time", "date", "difftime"];
            let mut to_remove = Vec::new();
            for (k, _) in os_tbl.pairs::<String, Value>().flatten() {
                if !allowed.contains(&k.as_str()) {
                    to_remove.push(k);
                }
            }
            for k in to_remove {
                os_tbl.set(k, Value::Nil)?;
            }
        }
    }

    // Disable io.popen (for user) or entire io (for plugin)
    if instance_kind == InstanceKind::Plugin {
        globals.set("io", Value::Nil)?;
        globals.set("debug", Value::Nil)?;
        globals.set("dofile", Value::Nil)?;
        globals.set("loadfile", Value::Nil)?;
        if let Ok(pkg) = globals.get::<mlua::Table>("package") {
            pkg.set("loadlib", Value::Nil)?;
        }
    } else if let Ok(io_tbl) = globals.get::<mlua::Table>("io") {
        let io_popen = lua.create_function(|_, _: mlua::MultiValue| -> mlua::Result<()> {
            Err(mlua::Error::RuntimeError(
                "io.popen is disabled in omg-lua; use omg.exec(argv, opts) instead".to_owned(),
            ))
        })?;
        io_tbl.set("popen", io_popen)?;
    }

    Ok(())
}

/// Runs a synchronous Lua chunk under a `TaskHandle` (with CPU slice hook active).
pub fn run_sync_with_task<R>(
    ctx: &Rc<ExecContext>,
    task: &Rc<TaskHandle>,
    f: impl FnOnce() -> mlua::Result<R>,
) -> mlua::Result<R> {
    let _guard = CurrentTaskGuard::enter(ctx.clone(), task.clone());
    f()
}

/// Runs a stored Lua function in its own coroutine with CPU slice hook & `BudgetedAsyncFuture`.
pub async fn run_lua_func_async(
    lua: &Lua,
    ctx: &Rc<ExecContext>,
    task: &Rc<TaskHandle>,
    func_key: &RegistryKey,
    args: mlua::MultiValue,
) -> mlua::Result<Value> {
    let func: mlua::Function = lua.registry_value(func_key)?;
    let thread = lua.create_thread(func)?;
    attach_cpu_hook_to_thread(&thread, ctx.clone());
    let async_thread = thread.into_async::<Value>(args);
    BudgetedAsyncFuture::new(ctx.clone(), task.clone(), async_thread).await
}

/// Pure-Lua 5.1 coroutine-safe `pcall` and `xpcall` wrapper with sticky cancellation
/// propagation and automatic CPU-hook attachment to newly created coroutines.
const PCALL_WRAPPER_LUA: &str = r##"
local _raw_pcall = pcall
local _raw_xpcall = xpcall
local _co_create = coroutine.create
local _co_resume = coroutine.resume
local _co_status = coroutine.status
local _co_yield = coroutine.yield
local _co_running = coroutine.running
local _unpack = unpack
local _select = select
local _error = error
local _type = type
local _is_cancelled = __omg_is_cancelled
local _attach_hook = __omg_attach_hook

local function _pack(...)
  return { n = _select("#", ...), ... }
end

local function _rethrow_if_cancelled()
  local cancelled, reason = _is_cancelled()
  if cancelled then
    _error(reason or "__omg_cancelled:cancelled", 0)
  end
end

-- Wrap coroutine.create so every user coroutine also receives the CPU slice hook.
coroutine.create = function(fn)
  local co = _co_create(fn)
  _attach_hook(co)
  return co
end

local function _drive_pcall(co, ...)
  local res = _pack(_co_resume(co, ...))
  _rethrow_if_cancelled()
  if not res[1] then
    return false, res[2]
  end
  if _co_status(co) == "dead" then
    return true, _unpack(res, 2, res.n)
  end
  -- Forward yields (including mlua async yield sentinels) to parent coroutine.
  return _drive_pcall(co, _co_yield(_unpack(res, 2, res.n)))
end

pcall = function(fn, ...)
  _rethrow_if_cancelled()
  if _type(fn) ~= "function" then
    local res = _pack(_raw_pcall(fn, ...))
    _rethrow_if_cancelled()
    return _unpack(res, 1, res.n)
  end
  -- Only use coroutine-based pcall when running inside a coroutine (where async yield is possible).
  if _co_running() == nil then
    local res = _pack(_raw_pcall(fn, ...))
    _rethrow_if_cancelled()
    return _unpack(res, 1, res.n)
  end
  local co = _co_create(fn)
  _attach_hook(co)
  return _drive_pcall(co, ...)
end

xpcall = function(fn, err_handler, ...)
  _rethrow_if_cancelled()
  if _type(fn) ~= "function" then
    local res = _pack(_raw_xpcall(fn, err_handler))
    _rethrow_if_cancelled()
    return _unpack(res, 1, res.n)
  end
  if _co_running() == nil then
    local args = _pack(...)
    local ok, val = _raw_xpcall(function() return fn(_unpack(args, 1, args.n)) end, err_handler)
    _rethrow_if_cancelled()
    return ok, val
  end
  local co = _co_create(fn)
  _attach_hook(co)
  local res = _pack(_drive_pcall(co, ...))
  _rethrow_if_cancelled()
  if res[1] then
    return _unpack(res, 1, res.n)
  end
  if _type(err_handler) == "function" then
    local h_ok, h_res = _raw_pcall(err_handler, res[2])
    _rethrow_if_cancelled()
    if h_ok then
      return false, h_res
    end
    return false, "error in error handling"
  end
  return false, res[2]
end
"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn infinite_loop_aborted_under_200ms_and_sticky_cancel_through_pcall() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let lua = Lua::new();
                let ctx = ExecContext::new();
                ctx.cpu_slice_limit.set(Duration::from_millis(80));
                configure_sandbox(&lua, InstanceKind::User, None, None, ctx.clone()).unwrap();

                // 1. Infinite loop wrapped in nested pcall/xpcall cannot swallow cancellation!
                let func: mlua::Function = lua
                    .load(
                        r#"
                        return function()
                          local ok, err = pcall(function()
                            local ok2, err2 = xpcall(function()
                              while true do end
                            end, function(e) return "caught:" .. tostring(e) end)
                            return ok2, err2
                          end)
                          return "swallowed", ok, err
                        end
                        "#,
                    )
                    .eval()
                    .unwrap();
                let key = lua.create_registry_value(func).unwrap();
                let task = ctx.new_task(TaskKind::Action);
                let start = Instant::now();
                let err = run_lua_func_async(&lua, &ctx, &task, &key, mlua::MultiValue::new())
                    .await
                    .expect_err("infinite loop inside pcall must abort");
                let elapsed = start.elapsed();
                assert!(
                    elapsed < Duration::from_millis(200),
                    "took too long: {elapsed:?}"
                );
                assert!(task.is_cancelled());
                assert!(
                    err.to_string().contains("cpu_slice_exceeded"),
                    "unexpected error: {err}"
                );

                // 2. Runtime still serves subsequent healthy tasks cleanly!
                let healthy: mlua::Function = lua
                    .load("return function(x) return x + 1 end")
                    .eval()
                    .unwrap();
                let healthy_key = lua.create_registry_value(healthy).unwrap();
                let task2 = ctx.new_task(TaskKind::Action);
                let mut args = mlua::MultiValue::new();
                args.push_back(Value::Integer(41));
                let val = run_lua_func_async(&lua, &ctx, &task2, &healthy_key, args)
                    .await
                    .unwrap();
                assert_eq!(val.as_i64(), Some(42));
            })
            .await;
    }

    #[tokio::test]
    async fn pcall_across_async_yield_works_in_lua51() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let lua = Lua::new();
                let ctx = ExecContext::new();
                configure_sandbox(&lua, InstanceKind::User, None, None, ctx.clone()).unwrap();

                let async_double = lua
                    .create_async_function(|_, n: i64| async move {
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        if n < 0 {
                            return Err(mlua::Error::RuntimeError("negative".to_owned()));
                        }
                        Ok(n * 2)
                    })
                    .unwrap();
                lua.globals().set("async_double", async_double).unwrap();

                let func: mlua::Function = lua
                    .load(
                        r#"
                        return function()
                          local ok1, val1 = pcall(async_double, 21)
                          local ok2, err2 = pcall(async_double, -1)
                          return ok1 and val1 == 42 and (not ok2) and tostring(err2):find("negative") ~= nil
                        end
                        "#,
                    )
                    .eval()
                    .unwrap();
                let key = lua.create_registry_value(func).unwrap();
                let task = ctx.new_task(TaskKind::Action);
                let val = run_lua_func_async(&lua, &ctx, &task, &key, mlua::MultiValue::new())
                    .await
                    .unwrap();
                assert_eq!(val.as_boolean(), Some(true));
            })
            .await;
    }

    #[test]
    fn disabled_stdlib_functions_error_with_guidance() {
        let lua = Lua::new();
        let ctx = ExecContext::new();
        configure_sandbox(&lua, InstanceKind::User, None, None, ctx).unwrap();

        let e1 = lua.load("os.execute('echo hi')").exec().unwrap_err();
        assert!(e1.to_string().contains("omg.exec"));

        let e2 = lua.load("io.popen('echo hi')").exec().unwrap_err();
        assert!(e2.to_string().contains("omg.exec"));

        let e3 = lua.load("os.exit(0)").exec().unwrap_err();
        assert!(e3.to_string().contains("os.exit is disabled"));
    }

    #[tokio::test]
    async fn wall_clock_budget_pauses_while_awaiting_ui_and_fires_on_resume() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let ctx = ExecContext::new();
                let task = ctx.new_task(TaskKind::Action);
                spawn_budget_watchdog(task.clone(), Duration::from_millis(80));

                // Pause immediately (simulating ui.pick) for longer than the 80ms budget
                task.set_budget_paused(true);
                tokio::time::sleep(Duration::from_millis(140)).await;
                assert!(
                    !task.is_cancelled(),
                    "budget must pause while awaiting ui.*"
                );

                // Resume budget; task should now cancel within ~80ms
                task.set_budget_paused(false);
                tokio::time::sleep(Duration::from_millis(140)).await;
                assert!(task.is_cancelled());
                assert_eq!(task.cancel_reason().as_deref(), Some("action_timeout"));
            })
            .await;
    }
}
