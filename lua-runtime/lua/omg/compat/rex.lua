-- omg.compat.rex — Rex Lua Compatibility Layer for Oh My Ghostty (OMG)
--
-- Loaded via `require("omg.compat.rex")`. Sets global `rex` and returns it.
-- Covers pure-Lua Rex configs and plugins per Section 14 of
-- `docs/omg-extensibility-design.md`.

local rex = {}

-- Exported diagnostics / warnings collected at load or runtime (in addition to omg.log.warn).
rex._warnings = {}

local function warn(msg)
  rex._warnings[#rex._warnings + 1] = msg
  if omg and omg.log and omg.log.warn then
    omg.log.warn("omg.compat.rex:", msg)
  end
end

local function make_error(code, message, extra)
  local err = {
    code = code,
    message = message,
  }
  if extra then
    for k, v in pairs(extra) do
      err[k] = v
    end
  end
  return setmetatable(err, {
    __tostring = function(t)
      return t.message or tostring(t.code)
    end,
  })
end

local function make_unsupported(api_name, reason)
  local msg = api_name .. " is not supported in OMG"
  if reason and reason ~= "" then
    msg = msg .. " (" .. reason .. ")"
  end
  return nil, make_error("unsupported", msg, {
    status = "unsupported",
    api = api_name,
  })
end

local function unsupported_fn(api_name, reason)
  return function()
    return make_unsupported(api_name, reason)
  end
end

local function unsupported_namespace(ns_name, reason)
  return setmetatable({}, {
    __call = function()
      return make_unsupported(ns_name, reason)
    end,
    __index = function(_, key)
      return unsupported_fn(ns_name .. "." .. tostring(key), reason)
    end,
  })
end

local function shallow_copy(tbl)
  local out = {}
  if type(tbl) == "table" then
    for k, v in pairs(tbl) do
      out[k] = v
    end
  end
  return out
end

-- ---------------------------------------------------------------------------
-- Action name mapping (Rex -> OMG)
-- ---------------------------------------------------------------------------

rex._action_map = {
  -- Tabs
  ["client.tab.new"] = "tab.new",
  ["client.tab.close"] = "tab.close",
  ["client.tab.next"] = "tab.next",
  ["client.tab.previous"] = "tab.previous",
  ["client.tab.prev"] = "tab.previous",
  ["client.tab.goto"] = "tab.goto",
  ["client.tab.select"] = "tab.goto",
  ["client.tab.focus"] = "tab.focus",
  ["client.tab.move"] = "tab.move",
  ["tab.new"] = "tab.new",
  ["tab.close"] = "tab.close",
  ["tab.next"] = "tab.next",
  ["tab.previous"] = "tab.previous",
  ["tab.goto"] = "tab.goto",
  ["tab.focus"] = "tab.focus",
  ["tab.move"] = "tab.move",

  -- Windows
  ["client.window.new"] = "window.new",
  ["client.window.close"] = "window.close",
  ["client.window.focus"] = "window.focus",
  ["window.new"] = "window.new",
  ["window.close"] = "window.close",
  ["window.focus"] = "window.focus",

  -- Workspaces
  ["client.workspace.new"] = "workspace.new",
  ["client.workspace.switch"] = "workspace.switch",
  ["workspace.new"] = "workspace.new",
  ["workspace.switch"] = "workspace.switch",

  -- Panes / Splits
  ["pane.split"] = "pane.split",
  ["pane.close"] = "pane.close",
  ["pane.zoom"] = "pane.zoom",
  ["pane.focus"] = "pane.focus",
  ["pane.focus.next"] = "pane.focus_next",
  ["pane.focus.previous"] = "pane.focus_previous",
  ["pane.focus.prev"] = "pane.focus_previous",
  ["pane.focus.direction"] = "pane.focus",
  ["pane.focus_next"] = "pane.focus_next",
  ["pane.focus_previous"] = "pane.focus_previous",
  ["pane.resize"] = "pane.resize",
  ["pane.swap"] = "pane.swap",
  ["pane.move"] = "pane.move",
  ["client.pane.split"] = "pane.split",
  ["client.pane.close"] = "pane.close",
  ["client.pane.zoom"] = "pane.zoom",
  ["client.pane.focus"] = "pane.focus",
  ["client.pane.resize"] = "pane.resize",
  ["client.pane.swap"] = "pane.swap",
  ["client.pane.move"] = "pane.move",

  -- Modes
  ["client.mode.enter"] = "mode.enter",
  ["client.mode.exit"] = "mode.exit",
  ["mode.enter"] = "mode.enter",
  ["mode.exit"] = "mode.exit",

  -- Layers & Blocks
  ["layer.open"] = "layer.open",
  ["layer.close"] = "layer.close",
  ["layer.toggle"] = "layer.toggle",
  ["layer.focus"] = "layer.focus",
  ["layer.focus_next"] = "layer.focus_next",
  ["layer.raise"] = "layer.raise",
  ["layer.lower"] = "layer.lower",
  ["client.layer.close"] = "layer.close",
  ["client.layer.focus_next"] = "layer.focus_next",
  ["block.float"] = "block.float",
  ["block.dock"] = "block.dock",
  ["block.move"] = "block.move",

  -- Palette, Config, Quick Terminal, Clipboard
  ["client.palette.open"] = "palette.open",
  ["client.command_palette"] = "palette.open",
  ["palette.open"] = "palette.open",
  ["client.config.reload"] = "config.reload",
  ["config.reload"] = "config.reload",
  ["client.quick_terminal.toggle"] = "quick_terminal.toggle",
  ["quick_terminal.toggle"] = "quick_terminal.toggle",
  ["quick_input.toggle"] = "quick_input.toggle",
  ["client.copy"] = "clipboard.copy",
  ["client.paste"] = "clipboard.paste",
  ["clipboard.copy"] = "clipboard.copy",
  ["clipboard.paste"] = "clipboard.paste",
}

local registered_actions = {}

local function translate_action(name)
  if type(name) ~= "string" then
    return name
  end
  local mapped = rex._action_map[name]
  if mapped ~= nil then
    return mapped
  end
  if registered_actions[name] then
    return name
  end
  warn("unmapped Rex action '" .. name .. "'; passing through as-is")
  return name
end

rex._translate_action = translate_action

-- ---------------------------------------------------------------------------
-- Icon mapping (Rex icon name -> SF Symbol)
-- ---------------------------------------------------------------------------

rex._default_icon = "circle"

rex._icon_map = {
  terminal = "terminal",
  shell = "terminal",
  folder = "folder",
  directory = "folder",
  file = "doc",
  document = "doc",
  git = "arrow.triangle.branch",
  branch = "arrow.triangle.branch",
  search = "magnifyingglass",
  find = "magnifyingglass",
  settings = "gearshape",
  gear = "gearshape",
  config = "gearshape",
  play = "play.fill",
  run = "play.fill",
  stop = "stop.fill",
  refresh = "arrow.clockwise",
  reload = "arrow.clockwise",
  trash = "trash",
  delete = "trash",
  plus = "plus",
  add = "plus",
  minus = "minus",
  check = "checkmark",
  checkmark = "checkmark",
  close = "xmark",
  xmark = "xmark",
  warning = "exclamationmark.triangle",
  error = "xmark.octagon",
  info = "info.circle",
  star = "star",
  bookmark = "bookmark",
  clock = "clock",
  history = "clock",
  globe = "globe",
  network = "network",
  lock = "lock",
  key = "key",
  code = "chevron.left.forwardslash.chevron.right",
  window = "macwindow",
  tab = "rectangle.stack",
  split = "rectangle.split.2x1",
  layer = "square.3.layers.3d",
  edit = "pencil",
  copy = "doc.on.doc",
  link = "link",
  server = "server.rack",
  cloud = "cloud",
}

local function map_icon(icon)
  if icon == nil then
    return nil
  end
  if type(icon) ~= "string" or icon == "" then
    return rex._default_icon
  end
  return rex._icon_map[icon] or rex._default_icon
end

rex._map_icon = map_icon

-- ---------------------------------------------------------------------------
-- Block flavor mapping (Rex -> OMG)
-- ---------------------------------------------------------------------------

rex._flavor_map = {
  ["com.superlogical.terminal.shell"] = "omg.terminal",
  ["com.superlogical.terminal"] = "omg.terminal",
  ["terminal"] = "omg.terminal",
  ["shell"] = "omg.terminal",
  ["omg.terminal"] = "omg.terminal",
  ["omg.editor"] = "omg.editor",
  ["omg.viewer"] = "omg.viewer",
  ["omg.widget"] = "omg.widget",
}

-- ---------------------------------------------------------------------------
-- Keybindings & Modes
-- ---------------------------------------------------------------------------

function rex.bind(key, target, args, opts)
  if type(target) == "string" then
    local mapped = translate_action(target)
    return omg.bind(key, mapped, args, opts)
  elseif type(target) == "function" then
    -- Note: Rex `return true` passthrough semantics are not supported in OMG;
    -- use `{ passthrough = true }` in opts instead.
    return omg.bind(key, target, args)
  else
    return omg.bind(key, target, args, opts)
  end
end

function rex.unbind(key)
  return omg.unbind(key)
end

rex.mode = setmetatable({
  enter = function(name_or_opts)
    return omg.mode.enter(name_or_opts)
  end,
  exit = function(opts)
    return omg.mode.exit(opts)
  end,
}, {
  __call = function(_, ...)
    return omg.mode(...)
  end,
})

function rex.bindings()
  return omg.bindings()
end

function rex.modes()
  return omg.modes()
end

-- ---------------------------------------------------------------------------
-- Actions
-- ---------------------------------------------------------------------------

function rex.action(spec_or_name, fn_or_opts, maybe_fn)
  local spec
  if type(spec_or_name) == "table" then
    spec = shallow_copy(spec_or_name)
    if spec.title == nil and type(spec.name) == "string" then
      spec.title = spec.name
    end
  elseif type(spec_or_name) == "string" then
    if type(fn_or_opts) == "function" then
      spec = {
        name = spec_or_name,
        title = spec_or_name,
        run = fn_or_opts,
      }
    elseif type(fn_or_opts) == "table" then
      spec = shallow_copy(fn_or_opts)
      spec.name = spec_or_name
      if spec.title == nil then
        spec.title = spec_or_name
      end
      if type(maybe_fn) == "function" then
        spec.run = maybe_fn
      end
    else
      spec = { name = spec_or_name }
    end
  else
    return omg.action(spec_or_name)
  end

  local ok, err = omg.action(spec)
  if ok and type(spec.name) == "string" then
    registered_actions[spec.name] = true
  end
  return ok, err
end

function rex.invoke(name, args)
  local mapped = translate_action(name)
  return omg.invoke(mapped, args)
end

-- ---------------------------------------------------------------------------
-- UI prompts
-- ---------------------------------------------------------------------------

rex.ui = {}

function rex.ui.pick(opts)
  if type(opts) ~= "table" then
    return omg.ui.pick(opts)
  end
  local mapped = shallow_copy(opts)
  if mapped.icon ~= nil then
    mapped.icon = map_icon(mapped.icon)
  end
  if type(opts.items) == "table" then
    local items = {}
    for i = 1, #opts.items do
      local item = opts.items[i]
      if type(item) == "table" then
        local copy = shallow_copy(item)
        if copy.title == nil and copy.label ~= nil then
          copy.title = copy.label
        end
        if copy.id == nil and copy.value ~= nil then
          copy.id = tostring(copy.value)
        end
        if copy.icon ~= nil then
          copy.icon = map_icon(copy.icon)
        end
        items[i] = copy
      else
        items[i] = item
      end
    end
    mapped.items = items
  end
  return omg.ui.pick(mapped)
end

function rex.ui.input(opts)
  if type(opts) ~= "table" then
    return omg.ui.input(opts)
  end
  local mapped = shallow_copy(opts)
  if mapped.icon ~= nil then
    mapped.icon = map_icon(mapped.icon)
  end
  return omg.ui.input(mapped)
end

function rex.ui.notify(opts)
  return omg.ui.notify(opts)
end

-- ---------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------

function rex.on(topic, fn)
  return omg.on(topic, fn)
end

function rex.off(id)
  return omg.off(id)
end

function rex.wait(topic, opts)
  return omg.wait(topic, opts)
end

-- ---------------------------------------------------------------------------
-- Layout builders
-- ---------------------------------------------------------------------------

rex.layout = {}

local TERMINAL_OPTION_KEYS = {
  "command",
  "cwd",
  "env",
  "session",
  "initial_input",
  "exit",
}

function rex.layout.block(spec_or_flavor, options, label)
  local flavor
  local opts_tbl
  local lbl

  if type(spec_or_flavor) == "string" then
    flavor = spec_or_flavor
    opts_tbl = options
    lbl = label
  elseif type(spec_or_flavor) == "table" then
    flavor = spec_or_flavor.flavor or spec_or_flavor.type or "omg.terminal"
    lbl = spec_or_flavor.label
    if type(spec_or_flavor.options) == "table" then
      opts_tbl = shallow_copy(spec_or_flavor.options)
    end
    for i = 1, #TERMINAL_OPTION_KEYS do
      local k = TERMINAL_OPTION_KEYS[i]
      if spec_or_flavor[k] ~= nil then
        if opts_tbl == nil then
          opts_tbl = {}
        end
        if opts_tbl[k] == nil then
          opts_tbl[k] = spec_or_flavor[k]
        end
      end
    end
  else
    return omg.layout.block(spec_or_flavor)
  end

  local mapped_flavor = rex._flavor_map[flavor] or flavor
  return omg.layout.block({
    flavor = mapped_flavor,
    options = opts_tbl,
    label = lbl,
  })
end

function rex.layout.horizontal(ratio, first, second)
  if type(ratio) == "table" and second == nil then
    return omg.layout.horizontal(0.5, ratio, first)
  end
  return omg.layout.horizontal(ratio, first, second)
end

function rex.layout.vertical(ratio, first, second)
  if type(ratio) == "table" and second == nil then
    return omg.layout.vertical(0.5, ratio, first)
  end
  return omg.layout.vertical(ratio, first, second)
end

-- ---------------------------------------------------------------------------
-- Session & topology operations
-- ---------------------------------------------------------------------------

rex.session = {}

function rex.session.new_window(opts)
  return omg.call("tab.new", opts)
end

function rex.session.new_split(opts)
  return omg.call("pane.split", opts)
end

function rex.session.new_layer(bounds_or_opts, layout, extra_opts)
  local params
  if type(bounds_or_opts) == "table" and bounds_or_opts.bounds == nil and bounds_or_opts[1] ~= nil then
    params = shallow_copy(extra_opts)
    params.bounds = bounds_or_opts
    params.layout = layout or params.layout
  elseif type(bounds_or_opts) == "table" then
    params = shallow_copy(bounds_or_opts)
    if params.layout == nil and params.block ~= nil then
      params.layout = params.block
      params.block = nil
    end
  else
    params = bounds_or_opts
  end
  return omg.layer.open(params)
end

function rex.session.close_layer(opts)
  return omg.layer.close(opts)
end

function rex.session.resize_layer(layer_id_or_opts, bounds)
  if type(layer_id_or_opts) == "string" then
    return omg.layer.update({
      layer_id = layer_id_or_opts,
      bounds = bounds,
    })
  elseif type(layer_id_or_opts) == "table" then
    local params = shallow_copy(layer_id_or_opts)
    if bounds ~= nil and params.bounds == nil then
      params.bounds = bounds
    end
    return omg.layer.update(params)
  else
    return omg.layer.update(layer_id_or_opts)
  end
end

function rex.session.raise_layer(opts)
  return omg.layer.raise(opts)
end

function rex.session.lower_layer(opts)
  return omg.layer.lower(opts)
end

function rex.session.focus_next(opts)
  local params = shallow_copy(opts)
  params.direction = "next"
  return omg.call("pane.focus", params)
end

function rex.session.focus_previous(opts)
  local params = shallow_copy(opts)
  params.direction = "previous"
  return omg.call("pane.focus", params)
end

function rex.session.focus_direction(direction_or_opts, extra)
  local params
  if type(direction_or_opts) == "string" then
    params = shallow_copy(extra)
    params.direction = direction_or_opts
  elseif type(direction_or_opts) == "table" then
    params = shallow_copy(direction_or_opts)
  else
    return nil, make_error("invalid_params", "rex.session.focus_direction expects a direction string or table")
  end
  return omg.call("pane.focus", params)
end

function rex.session.zoom_block(block_id_or_opts)
  local params
  if block_id_or_opts == nil then
    params = {}
  elseif type(block_id_or_opts) == "string" then
    params = { pane_id = block_id_or_opts }
  elseif type(block_id_or_opts) == "table" then
    params = shallow_copy(block_id_or_opts)
    if params.pane_id == nil and params.block_id ~= nil then
      params.pane_id = params.block_id
    end
  else
    return nil, make_error("invalid_params", "rex.session.zoom_block expects nil, block_id string, or table")
  end
  return omg.call("pane.zoom", params)
end

function rex.session.swap_blocks(first_or_opts, second)
  local params
  if type(first_or_opts) == "table" then
    params = shallow_copy(first_or_opts)
    if params.pane_id == nil and params.block_id ~= nil then
      params.pane_id = params.block_id
    end
    if params.target_pane_id == nil and params.target_block_id ~= nil then
      params.target_pane_id = params.target_block_id
    end
  elseif type(first_or_opts) == "string" and type(second) == "string" then
    params = {
      pane_id = first_or_opts,
      target_pane_id = second,
    }
  else
    return nil, make_error("invalid_params", "rex.session.swap_blocks expects (block_a, block_b) or a table")
  end
  return omg.call("pane.swap", params)
end

function rex.session.move_block(block_id_or_opts, target_opts)
  if type(block_id_or_opts) == "string" then
    local params = shallow_copy(target_opts)
    params.block_id = block_id_or_opts
    return omg.block.move(params)
  end
  return omg.block.move(block_id_or_opts)
end

function rex.session.float_block(block_id_or_opts, extra)
  if type(block_id_or_opts) == "string" then
    if type(extra) == "table" then
      local params = shallow_copy(extra)
      params.block_id = block_id_or_opts
      return omg.block.float(params)
    end
    return omg.block.float(block_id_or_opts)
  end
  return omg.block.float(block_id_or_opts)
end

function rex.session.detach_block(block_id_or_opts)
  -- Maps to omgd session detach (or detaching a floating layer if layer_id/key is given).
  if type(block_id_or_opts) == "string" then
    return omg.call("session.detach", { block_id = block_id_or_opts })
  elseif type(block_id_or_opts) == "table" then
    local params = shallow_copy(block_id_or_opts)
    if params.layer_id ~= nil or params.key ~= nil then
      params.on_close = "detach"
      return omg.layer.close(params)
    end
    return omg.call("session.detach", params)
  else
    return nil, make_error("invalid_params", "rex.session.detach_block expects a block_id string or table")
  end
end

function rex.session.set_session_label(id_or_label, maybe_label)
  local params
  if type(id_or_label) == "table" then
    params = shallow_copy(id_or_label)
    if params.name == nil and params.label ~= nil then
      params.name = params.label
    end
  elseif type(id_or_label) == "string" and type(maybe_label) == "string" then
    params = { workspace_id = id_or_label, name = maybe_label }
  elseif type(id_or_label) == "string" then
    params = { name = id_or_label }
  else
    return nil, make_error("invalid_params", "rex.session.set_session_label expects a label string or table")
  end
  return omg.call("workspace.rename", params)
end

function rex.session.set_window_label(id_or_label, maybe_label)
  local params
  if type(id_or_label) == "table" then
    params = shallow_copy(id_or_label)
    if params.title == nil and params.label ~= nil then
      params.title = params.label
    end
  elseif type(id_or_label) == "string" and type(maybe_label) == "string" then
    params = { tab_id = id_or_label, title = maybe_label }
  elseif type(id_or_label) == "string" then
    params = { title = id_or_label }
  else
    return nil, make_error("invalid_params", "rex.session.set_window_label expects a label string or table")
  end
  return omg.call("tab.rename", params)
end

function rex.session.set_block_label(id_or_opts, maybe_label)
  local params
  if type(id_or_opts) == "table" then
    params = shallow_copy(id_or_opts)
  elseif type(id_or_opts) == "string" and type(maybe_label) == "string" then
    params = { block_id = id_or_opts, label = maybe_label }
  else
    return nil, make_error("invalid_params", "rex.session.set_block_label expects (block_id, label) or a table")
  end
  return omg.call("block.set_label", params)
end

rex.session.own_block = unsupported_fn("rex.session.own_block", "no multi-client ownership model")
rex.session.list_clients = unsupported_fn("rex.session.list_clients", "no multi-client ownership model")

-- ---------------------------------------------------------------------------
-- Blocks (terminal method mapping)
-- ---------------------------------------------------------------------------

rex._block_method_map = {
  format = "read",
  write = "send",
  input = "send",
  title = "title",
  pwd = "pwd",
  process = "process",
  size = "size",
}

local function normalize_block_call_params(rex_method, params)
  if rex_method == "write" or rex_method == "input" then
    if type(params) == "string" then
      return { text = params }
    elseif type(params) == "table" then
      local copy = shallow_copy(params)
      if copy.text == nil and copy.data ~= nil then
        copy.text = copy.data
      end
      return copy
    end
  end
  return params
end

local function rex_block_call(block_id_or_tbl, method_name, params)
  local block_id = block_id_or_tbl
  local m = method_name
  local p = params

  if type(block_id_or_tbl) == "table" then
    block_id = block_id_or_tbl.block_id or block_id_or_tbl.id
    m = block_id_or_tbl.method
    p = block_id_or_tbl.params
  end

  if type(block_id) ~= "string" or block_id == "" then
    return nil, make_error("invalid_params", "rex.block.call requires a non-empty string `block_id`")
  end
  if type(m) ~= "string" or m == "" then
    return nil, make_error("invalid_params", "rex.block.call requires a non-empty string `method`")
  end

  local mapped_method = rex._block_method_map[m]
  if not mapped_method then
    return make_unsupported("rex.block.call(" .. m .. ")", "only terminal methods format, write, input, title, pwd, process, size are supported")
  end

  local norm_params = normalize_block_call_params(m, p)
  return omg.block.call(block_id, mapped_method, norm_params)
end

local block_handle_mt = {
  __index = {
    call = function(self, method_name, params)
      return rex_block_call(self.id, method_name, params)
    end,
    format = function(self, params)
      return rex_block_call(self.id, "format", params)
    end,
    write = function(self, text_or_params)
      return rex_block_call(self.id, "write", text_or_params)
    end,
    input = function(self, text_or_params)
      return rex_block_call(self.id, "input", text_or_params)
    end,
    title = function(self)
      return rex_block_call(self.id, "title")
    end,
    pwd = function(self)
      return rex_block_call(self.id, "pwd")
    end,
    process = function(self)
      return rex_block_call(self.id, "process")
    end,
    size = function(self)
      return rex_block_call(self.id, "size")
    end,
    describe = function(self)
      return omg.block.describe(self.id)
    end,
    float = function(self, opts)
      return rex.session.float_block(self.id, opts)
    end,
    dock = function(self, opts)
      if type(opts) == "table" then
        local params = shallow_copy(opts)
        params.block_id = self.id
        return omg.block.dock(params)
      end
      return omg.block.dock(self.id)
    end,
    move = function(self, opts)
      return rex.session.move_block(self.id, opts)
    end,
  },
}

rex.block = setmetatable({
  call = rex_block_call,
  list = function(opts)
    return omg.block.list(opts)
  end,
  describe = function(block_id)
    return omg.block.describe(block_id)
  end,
}, {
  __call = function(_, block_id)
    if type(block_id) ~= "string" or block_id == "" then
      return nil, make_error("invalid_params", "rex.block requires a non-empty string `block_id`")
    end
    return setmetatable({ id = block_id }, block_handle_mt)
  end,
})

-- ---------------------------------------------------------------------------
-- Client actions
-- ---------------------------------------------------------------------------

rex.client = {}

function rex.client.perform(action, args)
  local mapped = translate_action(action)
  return omg.invoke(mapped, args)
end

function rex.client.queue(action, args)
  local mapped = translate_action(action)
  local timer_id = omg.after(0, function()
    omg.invoke(mapped, args)
  end)
  return timer_id ~= nil, timer_id
end

-- ---------------------------------------------------------------------------
-- Process execution
-- ---------------------------------------------------------------------------

rex.exec = setmetatable({
  start = function(argv, opts)
    return omg.exec.start(argv, opts)
  end,
  session = unsupported_fn("rex.exec.session", "remote session execution is not supported in OMG"),
}, {
  __call = function(_, argv, opts)
    return omg.exec(argv, opts)
  end,
})

-- ---------------------------------------------------------------------------
-- Timers
-- ---------------------------------------------------------------------------

function rex.after(ms, fn)
  return omg.after(ms, fn)
end

function rex.every(ms, fn)
  return omg.every(ms, fn)
end

function rex.sleep(ms)
  return omg.sleep(ms)
end

function rex.stop(id)
  return omg.stop(id)
end

-- ---------------------------------------------------------------------------
-- JSON & Logging
-- ---------------------------------------------------------------------------

rex.json = {
  encode = function(val)
    return omg.json.encode(val)
  end,
  decode = function(raw)
    return omg.json.decode(raw)
  end,
}

rex.log = setmetatable({
  debug = function(...)
    return omg.log.debug(...)
  end,
  info = function(...)
    return omg.log.info(...)
  end,
  warn = function(...)
    return omg.log.warn(...)
  end,
  error = function(...)
    return omg.log.error(...)
  end,
}, {
  __call = function(_, ...)
    return omg.log.info(...)
  end,
})

-- ---------------------------------------------------------------------------
-- Settings (best-effort mapped settings or warning)
-- ---------------------------------------------------------------------------

rex._setting_map = {
  ["theme"] = "theme",
  ["font.size"] = "font-size",
  ["font.family"] = "font-family",
  ["shell"] = "command",
  ["scrollback"] = "scrollback-limit",
  ["cursor.style"] = "cursor-style",
}

rex._settings_overrides = {}

function rex.set(key, value)
  if type(key) ~= "string" or key == "" then
    return nil, make_error("invalid_params", "rex.set requires a non-empty string `key`")
  end
  if key:sub(1, 7) == "resume." then
    warn("rex.set('" .. key .. "') is not supported (resume.* rules have no OMG mapping)")
    return make_unsupported("rex.set(" .. key .. ")", "resume.* rules are not supported in OMG")
  end
  local mapped = rex._setting_map[key]
  if mapped then
    rex._settings_overrides[mapped] = value
    warn("rex.set('" .. key .. "') mapped to '" .. mapped .. "' (recorded; OMG settings are read-only in Lua)")
    return true, mapped
  end
  warn("rex.set('" .. key .. "') has no OMG setting mapping; ignored")
  return false, make_error("unsupported", "rex.set key '" .. key .. "' has no OMG mapping", {
    status = "unsupported",
    api = "rex.set",
  })
end

function rex.get(key)
  if type(key) ~= "string" or key == "" then
    return nil, make_error("invalid_params", "rex.get requires a non-empty string `key`")
  end
  local mapped = rex._setting_map[key] or key
  return omg.settings.get(mapped)
end

-- ---------------------------------------------------------------------------
-- Explicitly unsupported Rex APIs
-- ---------------------------------------------------------------------------

rex.host = unsupported_namespace("rex.host", "no multi-server model in OMG")
rex.server = unsupported_namespace("rex.server", "no multi-server model in OMG")
rex.servers = unsupported_fn("rex.servers", "no multi-server model in OMG")
rex.call = unsupported_fn("rex.call", "private Rex RPC is not supported in OMG; use omg.call for OMG control plane")
rex.match = unsupported_namespace("rex.match", "Rex resume rules are not supported in OMG")

-- Export global `rex` and return module table.
_G.rex = rex
return rex
