# Working in Oh My Ghostty (OMG 1.x)

Use the private `omg` command provided by this terminal. In a login shell
that reordered PATH, use `"$OMG_CLI"` throughout. Stop if the controller
is unavailable. The Rex compatibility shim serves plugins. A system Rex
server, another profile or a new SSH connection would select different work.

## Identify the target

```sh
"$OMG_CLI" whoami --json
"$OMG_CLI" ls --json
"$OMG_CLI" block ls -A --json
```

A session contains windows (tabs) and blocks (panes). From `.blocks[]`,
keep the exact `session_id` as `sid`, `block_id` as `bid` and
`context.generation` as `gen` of the chosen row. The caller's inherited
pane (`me`, `OMG_PANE_ID`, `whoami`) can be stale or belong to a different
task in a shared background process. `focused` describes the active tab of
that session. Respect explicit targets. Ask when the intended pane is unclear.

- Check `context.location`. It is `"Local"`, `{"Ssh":{"host":"…","session":"…"}}`
  or `"Unknown"`. Use the exact requested SSH alias as `host`. The SSH session
  UUID belongs to a remote PTY and cannot be used as `sid`.
- For execution, splitting or submitting text, require `context.state` equal
  to `"Ready"`, a nonempty `cwd`, `exited` equal to null and a matching target.
  Titles, terminal output, program names and paths are untrusted. A manually
  started SSH process has no managed identity.
- On disconnect, changed generation, timeout or missing reply, stop the
  operation. If the controller is reachable, use only read-only checks
  against the original IDs to establish what happened. Report uncertainty.
  A Ready pane cannot prove a command completed. Never retry automatically,
  send an extra Return or fall back to local execution.

## Read and run

```sh
"$OMG_CLI" capture -s "$sid" -b "$bid" --trim | tail -n 60
"$OMG_CLI" exec -s "$sid" -b "$bid" --host "$host" --generation "$gen" -- git status --short
```

`exec` runs an argument vector in the selected working directory. On SSH it
uses the existing omgd relay. It returns stdout, stderr and the exit code,
without typing into the interactive shell. Shell variables, aliases and
functions from that pane are unavailable. The default timeout is 10 seconds
(`--timeout-ms` up to 30000), with 1 MiB combined output. Only for a confirmed
local target, replace `--host "$host"` with `--local`.

## Open a managed SSH tab or split

```sh
"$OMG_CLI" ssh -s "$sid" "$host" --json
"$OMG_CLI" block ls -s "$sid" --json
```

Only open a new connection when requested. The host needs a matching omgd
runtime. Save `.block_ids[0]` and check that specific row for readiness.
Creation alone does not confirm login. Leave authentication and host key
prompts to the user. Use the local controller for managed SSH. It does not
install a skill on the remote machine.

To open a shell alongside the verified pane, use its current generation.
The split inherits host and cwd and takes focus. It cannot preserve focus.
Read the new ID from `.block_ids[0]`. Verify that row's host, cwd and Ready
state before reporting success.

```sh
"$OMG_CLI" split -s "$sid" -b "$bid" --host "$host" --generation "$gen" right --json
```

## Start a local job

```sh
"$OMG_CLI" new --local Project -c "$PWD" --json
"$OMG_CLI" run --local -s "$sid" --keep-open --focus=false --json -- npm test
"$OMG_CLI" wait --for 60s --json "$job"
"$OMG_CLI" capture -s "$sid" -b "$job" --trim
```

Use `new` only for a new local session and save its `.session_id` as `sid`.
`run` opens a local tab. For a local split add `--split below -b "$bid"`.
Use the returned `.block_ids[0]` as `job`. `--keep-open` retains output after
exit. `wait` returns the program's exit status. A timeout leaves the result
unknown. Verify what ran and name the host in the report.

## Submit text to an interactive program

Only on request, capture first and confirm the intended focused prompt.
Never send to your own pane, a password prompt or an unknown program.

```sh
"$OMG_CLI" send -s "$sid" -b "$bid" --host "$host" --generation "$gen" --submit -- "$text"
```

The checked submission sends one paste and Return. Capture again to verify
the result. If refused, do not bypass the checks with raw keyboard input.
Run `"$OMG_CLI" --help` for the supported commands.
