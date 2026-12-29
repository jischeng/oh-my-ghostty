-- The `rex` API for Rex plugins, on Nex. Rex plugins are plain Lua 5.1:
-- they register actions and keys, show pickers, open windows and splits,
-- and run programs. What Nex has no counterpart for answers
-- `nil, "OMG does not support …"`, as a refused Rex call does.

local N = __nex
__nex = nil

rex = { version = "1.0.1", app = "nex", json = {}, ui = {}, session = {}, layout = {}, block = {}, client = {} }

local actions, order, binds = {}, {}, {}

-- The plugin a chunk belongs to: `plugins/<name>/…`, `plugins/<name>.lua`,
-- else the file's name (init.lua for the config itself).
local function plugin_of(level)
  local info = debug.getinfo(level + 1, "S")
  local src = (info and info.source) or ""
  return src:match("[/\\]plugins[/\\]([^/\\]+)[/\\]")
    or src:match("[/\\]plugins[/\\]([^/\\]+)%.lua$")
    or src:match("([^/\\]+)$")
    or "init.lua"
end

function rex.action(spec)
  if type(spec) ~= "table" or type(spec.name) ~= "string" or type(spec.run) ~= "function" then
    error("rex.action needs { name = \"…\", run = function(ctx, args) … end }", 2)
  end
  if not actions[spec.name] then order[#order + 1] = spec.name end
  actions[spec.name] = { spec = spec, plugin = plugin_of(2) }
end

local anonymous = 0
function rex.bind(key, target)
  if type(key) ~= "string" then error("rex.bind needs a key such as \"alt+cmd+g\"", 2) end
  if type(target) == "function" then
    anonymous = anonymous + 1
    local name = "__bind" .. anonymous
    actions[name] = { spec = { name = name, run = target }, plugin = plugin_of(2), hidden = true }
    order[#order + 1] = name
    target = name
  end
  binds[#binds + 1] = { key = key, action = target }
end

function rex.log(level, message)
  N.log(tostring(level), tostring(message))
end

function rex.json.encode(value)
  local ok, r = pcall(N.json_encode, value)
  if ok then return r end
  return nil, tostring(r)
end

function rex.json.decode(text)
  local ok, r = pcall(N.json_decode, text)
  if ok then return r end
  return nil, tostring(r)
end

-- Asks the app; returns the answer, or nil and the reason.
local function host(kind, params)
  local r = N.host(kind, params or {})
  if r.error ~= nil then return nil, r.error end
  return r.value
end

function rex.ui.pick(opts)
  local value, why = host("pick", opts)
  if value == nil then return nil, why or "cancelled" end
  return value
end

function rex.ui.input(opts)
  local value, why = host("input", opts)
  if value == nil then return nil, why or "cancelled" end
  return value
end

-- The action running now: its ctx fills in the IDs Rex fills in.
local current = {}
-- What `rex.client.queue` asked for, done after `run` returns.
local queued = {}

function rex.layout.block(opts)
  local block = { type = "block" }
  for k, v in pairs(opts or {}) do block[k] = v end
  return block
end

local function exec(argv, opts)
  local ok, r = pcall(N.exec, argv, opts or {})
  if not ok then return nil, tostring(r) end
  return r
end

local rex_command
local function run(argv, opts)
  if rex_command and type(argv) == "table" and type(argv[1]) == "string" and (argv[1] == "rex" or argv[1]:match("[/\\]rex$")) then
    local answered, instead = rex_command(argv)
    if answered then return answered end
    argv = instead
  end
  return exec(argv, opts)
end

-- rex.exec(argv, opts) waits; rex.exec.start(argv, opts) returns a handle
-- whose :wait() gives the same answer. With `detach`, Nex leaves it running
-- and the handle's :wait() answers right away.
rex.exec = setmetatable({
  start = function(argv, opts)
    if opts and opts.detach then
      local ok, err = pcall(N.spawn, argv, opts)
      if not ok then return nil, tostring(err) end
      return { wait = function() return { ok = true, code = nil, stdout = "", stderr = "", timed_out = false } end }
    end
    local r, err = run(argv, opts)
    return { wait = function() return r, err end }
  end,
}, {
  __call = function(_, argv, opts) return run(argv, opts) end,
})

local calls = {
  ["session.view"] = "view",
  ["session.new_layer"] = "new_layer",
  ["session.float_block"] = "float_block",
  ["session.set_layer_state"] = "set_layer_state",
  ["session.close_layer"] = "close_layer",
  ["session.move_block"] = "move_block",
  ["session.new_block"] = "new_block",
  ["session.detach_block"] = "detach_block",
  ["session.list"] = "session_list",
  ["session.create"] = "session_create",
  ["session.close_window"] = "close_window",
  ["session.describe_block"] = "describe_block",
  ["session.select"] = "select",
  ["client.list"] = "client_list",
  ["client.perform"] = "client_perform",
  ["session.list_blocks"] = "list_blocks",
  ["session.new_split"] = "new_split",
  ["session.new_window"] = "new_window",
  ["session.focus_block"] = "focus_block",
  ["block.close"] = "block_close",
  ["block.method"] = "block_method",
}

function rex.call(method, params)
  -- A script reaches every session already.
  if method == "session.attach" or method == "session.detach" then return {} end
  local kind = calls[method]
  if not kind then return nil, "OMG does not support " .. tostring(method) .. " yet" end
  return host(kind, params)
end

-- rex.session.<method>(args): rex.call("session.<method>") with the
-- session filled in.
setmetatable(rex.session, {
  __index = function(_, name)
    return function(args)
      local a = {}
      for k, v in pairs(args or {}) do a[k] = v end
      if a.session_id == nil then a.session_id = current.session_id end
      return rex.call("session." .. name, a)
    end
  end,
})

-- rex.block.call(creator, method, args): a method of a block, the current
-- one unless args say which. A terminal is every block Nex has.
function rex.block.call(creator, method, args)
  local a = {}
  for k, v in pairs(args or {}) do a[k] = v end
  if a.block_id == nil then a.block_id = current.block_id end
  if a.block_id == nil then return nil, "there is no current block" end
  a.creator, a.method = creator, method
  return host("block_method", a)
end

-- rex.client.queue(name, args): run by the app after the action returns.
function rex.client.queue(name, args)
  if not current.running then error("rex.client.queue works only in an action", 2) end
  queued[#queued + 1] = { name = name, args = args or {} }
end

-- Nex is one server: there are no others to name.
function rex.servers() return {} end
function rex.server(label) error("there is no server named " .. tostring(label), 2) end

-- rex.stop(code) ends the action where it is, as Rex ends a script.
local STOP = setmetatable({}, { __tostring = function() return "rex.stop works only in an action" end })
function rex.stop(code) error(STOP, 0) end

-- `rex …` run by rex.exec: Nex answers `ls`, `new`, `window new` and
-- `version` itself (as Rex's CLI prints them); for the rest it gives the
-- argv to run instead.
function rex_command(argv)
  -- Global flags first (`--autostart=false`, `--autostart false`).
  local a, i = {}, 2
  while i <= #argv and tostring(argv[i]):match("^%-") do
    if not tostring(argv[i]):find("=", 1, true) and (argv[i + 1] == "true" or argv[i + 1] == "false") then i = i + 1 end
    i = i + 1
  end
  for j = i, #argv do a[#a + 1] = tostring(argv[j]) end
  local function out(value, err)
    if value == nil then return { ok = false, code = 1, stdout = "", stderr = "Error: " .. tostring(err) .. "\n", timed_out = false } end
    return { ok = true, code = 0, stdout = N.json_encode(value) .. "\n", stderr = "", timed_out = false }
  end
  -- Options before `--`, the program after it.
  local function parse(from)
    local o, rest, i = { words = {} }, nil, from
    while i <= #a do
      local v = a[i]
      if v == "--" then rest = { unpack(a, i + 1) } break
      elseif v == "--json" then o.json = true
      elseif v == "-s" or v == "--session" then o.session = a[i + 1] i = i + 1
      elseif v == "--cwd" or v == "--window" then o[v:sub(3)] = a[i + 1] i = i + 1
      elseif v:sub(1, 1) ~= "-" then o.words[#o.words + 1] = v end
      i = i + 1
    end
    return o, rest
  end
  local function layout(o, command)
    return rex.layout.block{ options = { cwd = o.cwd, command = command } }
  end
  if a[1] == "version" then return { ok = true, code = 0, stdout = "rex " .. rex.version .. " (nex)\n", stderr = "", timed_out = false } end
  if a[1] == "ls" then return out(host("session_list", {})) end
  if a[1] == "window" and a[2] == "new" then
    local o, command = parse(3)
    local w, err = host("new_window", { session_id = tonumber(o.session) or o.session, window_label = o.words[1], focus = true, layout = layout(o, command) })
    if w then w.session_id = o.session end
    return out(w, err)
  end
  if a[1] == "new" then
    local o, command = parse(2)
    return out(host("session_create", { label = o.words[1], initial_windows = { { window_label = o.window, layout = layout(o, command) } } }))
  end
  -- The rest go to Nex's `rex` command, first on the PATH of what plugins
  -- run, even when the plugin named a Rex installed beside Nex.
  local rest = { "rex" }
  for k = 2, #argv do rest[#rest + 1] = argv[k] end
  return nil, rest
end

-- rex.on(event, fn): fn(ctx, event) for the events Nex sends
-- (terminal.process_changed, terminal.title_changed, terminal.pwd_changed,
-- session_created, client_changed). Returns a handle with cancel().
local handlers = {}

function rex.on(event, fn)
  if type(event) ~= "string" or type(fn) ~= "function" then
    error("rex.on needs an event name and a function", 2)
  end
  if __nex_subscribe then __nex_subscribe() end
  local h = { fn = fn }
  handlers[event] = handlers[event] or {}
  table.insert(handlers[event], h)
  return { cancel = function() h.dead = true end }
end

function __nex_event(name, ctx, data)
  local list = handlers[name]
  if not list then return end
  for i = #list, 1, -1 do
    if list[i].dead then table.remove(list, i) end
  end
  for _, h in ipairs({ unpack(list) }) do
    local ok, err = pcall(h.fn, ctx or {}, data or {})
    if not ok then
      if err == "__nex_stop__" then error(err, 0) end
      rex.log("error", name .. " handler: " .. tostring(err))
    end
  end
end

local function listening()
  for _, list in pairs(handlers) do
    for _, h in ipairs(list) do
      if not h.dead then return true end
    end
  end
  return false
end

-- rex.invoke runs an action here, or (in a script, which has none of
-- init.lua's) the app's.
function rex.invoke(name, args)
  local a = actions[name]
  if a then
    local ok, r = pcall(a.spec.run, { session_id = rex.session_id, block_id = rex.block_id, origin = "invoke" }, args or {})
    if ok then return r end
    return nil, tostring(r)
  end
  if current.running or not rex.args then return nil, "There is no action named " .. tostring(name) end
  local r = N.invoke(tostring(name), { session_id = rex.session_id, block_id = rex.block_id, origin = "invoke" }, args or {})
  if r.error ~= nil then return nil, r.error end
  return r.value
end

-- Scripts run with `rex do`: rex.args is set for them, and only they have
-- timers, sleep and stop, as in Rex.
local timers = {}

local function timer(seconds, fn, every)
  if type(seconds) ~= "number" or type(fn) ~= "function" then
    error("needs a number of seconds and a function", 3)
  end
  local t = { at = N.now() + seconds, fn = fn, every = every and math.max(seconds, 0.01) or nil }
  timers[#timers + 1] = t
  return { cancel = function() t.dead = true end }
end

function __nex_script(args, block_id)
  rex.args = args or {}
  rex.block_id = block_id
  rex.after = function(seconds, fn) return timer(seconds, fn, false) end
  rex.every = function(seconds, fn) return timer(seconds, fn, true) end
  rex.sleep = function(seconds) N.sleep(tonumber(seconds) or 0) end
  rex.stop = function(code)
    __nex_stopped = math.floor(tonumber(code) or 0)
    error("__nex_stop__", 0)
  end
  -- rex.wait(event[, filter][, timeout]): the next such event whose
  -- fields match filter's, or nil, "timeout".
  rex.wait = function(event, filter, timeout)
    if type(filter) == "number" then filter, timeout = nil, filter end
    local got
    local h = rex.on(event, function(ctx, ev)
      if got then return end
      for k, v in pairs(filter or {}) do
        -- Ids are text; a filter may give them as numbers.
        local want = tostring(v)
        if tostring(ev[k]) ~= want and tostring(ctx[k]) ~= want then return end
      end
      got = ev
    end)
    local deadline = type(timeout) == "number" and N.now() + timeout or nil
    while not got do
      if __nex_alive and not __nex_alive() then break end
      if deadline and N.now() >= deadline then break end
      __nex_poll(0.02)
    end
    h.cancel()
    if got then return got end
    return nil, "timeout"
  end
end

-- After the script's body: runs its timers, soonest first, until none is left.
function __nex_loop()
  while true do
    local soonest
    for i = #timers, 1, -1 do
      local t = timers[i]
      if t.dead then
        table.remove(timers, i)
      elseif not soonest or t.at < soonest.at then
        soonest = t
      end
    end
    if __nex_alive and not __nex_alive() then return end
    -- A script with handlers runs until it is stopped.
    if not soonest and not listening() then return end
    local wait = soonest and soonest.at - N.now() or 0.05
    if wait > 0 then __nex_poll(math.min(wait, 0.05)) end
    if soonest and soonest.at <= N.now() then
      if soonest.every then soonest.at = soonest.at + soonest.every else soonest.dead = true end
      soonest.fn()
    end
  end
end

-- Runs an action as Rex does: rex.args and the IDs are the run's, and what
-- it queued is done once it returns.
function __nex_run(name, ctx, args)
  local a = actions[name]
  if not a then error("There is no action named " .. tostring(name), 0) end
  ctx, args = ctx or {}, args or {}
  current = { running = true, session_id = ctx.session_id, block_id = ctx.block_id }
  queued = {}
  rex.args, rex.session_id, rex.block_id, rex.client_id = args, ctx.session_id, ctx.block_id, ctx.client_id
  local ok, result = pcall(a.spec.run, ctx, args)
  current = {}
  rex.args, rex.session_id, rex.block_id, rex.client_id = nil, nil, nil, nil
  local q = queued
  queued = {}
  -- Rex drops what a failed action queued.
  if not ok and result ~= STOP then error(result, 0) end
  for _, item in ipairs(q) do
    local _, why = host("client_queue", item)
    if why then N.log("warn", tostring(item.name) .. ": " .. tostring(why)) end
  end
  if ok then return result end
end

function __nex_state()
  local list = {}
  for _, name in ipairs(order) do
    local a = actions[name]
    local s = a.spec
    list[#list + 1] = {
      name = name,
      title = s.title or name,
      description = s.description,
      category = s.category,
      keywords = s.keywords,
      plugin = a.plugin,
      hidden = a.hidden or false,
    }
  end
  return { actions = list, binds = binds }
end
