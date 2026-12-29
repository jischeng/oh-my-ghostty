# Using rex in OMG

You run in an OMG terminal. OMG has its own `rex` command, first on your PATH,
which speaks Rex's protocol to the OMG server on this machine. Use it to open
tabs and panes, run commands, read what other terminals show, and work with
agents running in other panes.

Terms: a **session** holds **windows** (tabs), and a window holds **blocks**
(panes). `REX_BLOCK` names your own pane. Commands work within the session that
contains your pane unless you pass `-s SESSION`.

IDs look like `block:00000000-0000-4000-8000-000000000007`. Wherever a command
takes a block, you can also give its number (`7`, as in `REX_BLOCK`), its label,
or the end of its ID. Sessions take their label, number or ID.

## Where am I

```sh
rex whoami          # server, and the session, window and block you run in
rex ls              # sessions
rex block ls        # blocks in this session, with the program each one runs
rex block ls -A     # blocks in every session
```

Add `--json` to any of these for output to parse.

## Run a command

```sh
rex run -- htop                                  # in a new tab
rex run --split right -- lazygit                 # beside your pane
rex run --split below --ratio 30 -- tail -f app.log
rex run -c "$project_dir" --label tests --focus=false --keep-open --wait -- npm test
```

- `run` prints the new block's ID (`--json` prints the creation result).
- The command runs through your login shell's environment (`$SHELL -l`), so
  your PATH applies. `--interactive` also reads `~/.zshrc` and friends;
  `--shell=none` starts the command directly.
- `--split DIR` places the block `right`, `left`, `above` or `below` the
  anchor: `-b BLOCK`, else your own pane. Without `--split`, a new tab.
- `--focus=false` keeps the focus where it is. `--label TEXT` names the
  block. `-c DIR` sets its directory. `--env NAME=VALUE` sets a variable.
- A block closes when its program ends. `--keep-open` keeps it, showing the
  last screen, so it can be read with `capture`.
- `--wait` waits for the program and exits with its status.
- `-s SESSION` runs in that session, creating it if there is none.

To start a new session: `rex new LABEL [-c DIR] [-- COMMAND...]`.

## Read a terminal

```sh
rex capture -b 7 --trim          # screen and scrollback as text
rex capture -b tests --format=html
```

## Type into a terminal

```sh
rex send --submit -b 7 'make test'               # paste, then press Enter
rex send --submit -b agent -- "$(cat prompt.txt)"   # submit a prompt to another agent
printf 'y\n' | rex send -b 7                      # from stdin, exactly as given
rex send-key -b 7 ctrl+c
rex send-key -b 7 escape
```

- `--submit` pastes the text and presses Enter in one write, so nothing lands
  in between. It works in shells and in programs that take long input as a
  paste, such as coding agents. One trailing newline is dropped first.
- Without `--submit`, `send` enters the text exactly and presses nothing.
- The text is everything from the first word on (`rex send -b 7 ls -l`).
  Put `--` before text that may start with `-`, such as a prompt read from
  a file; an option `send` doesn't know is refused, not dropped.
- Don't send input to your own pane (`REX_BLOCK`), where you are running.

## Wait for a program

```sh
rex wait 7               # exits with the program's status
rex wait --for 10m 7 || echo timed out
```

`wait` returns 3 when the block is unknown, and 1 when it closed without
reporting a status. A block that ended is no longer in its session: wait for
it by the ID `rex run` printed (or its number), not by its label, unless it
was started with `--keep-open`.

## Work with other agents

Start another agent beside you, give it a task, and read its answer:

```sh
B=$(rex run --split right --focus=false --label reviewer -c "$PWD" -- claude)
sleep 5                                    # let it start
rex send --submit -b "$B" -- 'Review the diff in this repo and list the bugs you find.'
# … later
rex capture -b "$B" --trim | tail -n 60
```

To find agents that are already running, use `rex block ls` and look at the
PROGRAM column (`claude`, `codex`, …). Read a block with `capture` before you
send to it, so you know it is waiting for input. Agents can't tell your
messages from their user's, so say who you are and what you want back.

## Supported commands

OMG's `rex` covers the commands above and those Rex plugins use (`do`,
`split`, `focus`, `window new`, `api call`, `block close|inspect|call`). Rex's
hosts, port forwarding, `cp`, `open`, floating layers and client actions are
not available. A command OMG doesn't have says so and exits with status 2.
