-- A Rex-style config for tests/plugins.test.tsx.
rex.action{
  name = "hello",
  title = "Hello: Pick a Fruit",
  run = function()
    local choice, why = rex.ui.pick{ title = "Pick a fruit", items = { { id = "apple", title = "Apple" }, { id = "pear", title = "Pear" } } }
    error("picked " .. tostring(choice or why), 0)
  end,
}
