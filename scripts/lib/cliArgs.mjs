// A CLI's arguments, read the same way in every command that uses this: `--name=value` is the same as
// `--name value`, and a flag the command does not know stops it with its usage line. PowerShell passes a value that
// starts with a minus (`--at -3.6,0.8,0`) only in the `=` form, and a flag dropped without a word leaves the command
// doing something other than what was asked (a snap at the default place, every test instead of one).

/**
 * The arguments after the script's path, with each `--name=value` split in two. `known.flags` are the flags that
 * take no value, `known.valued` those that take the argument after them; any other `--name` prints `usage` and exits
 * with 2. `-h` and `--help` pass through for the command to answer.
 */
export function cliArgs(known, usage) {
  const valued = new Set(known.valued ?? [])
  const flags = new Set([...(known.flags ?? []), '--help', '-h'])
  const out = splitEqualsArgs()
  for (let i = 0; i < out.length; i++) {
    const a = out[i]
    if (valued.has(a)) {
      if (i + 1 >= out.length) fail(`${a} needs a value`, usage)
      i++
    } else if (a.startsWith('--') && !flags.has(a)) fail(`unknown option ${a}`, usage)
  }
  return out
}

function fail(why, usage) {
  console.error(`✗ ${why}`)
  if (usage) console.error(usage)
  process.exit(2)
}

/** The arguments after the script's path, with each `--name=value` split into `--name` and `value`. For a command
 *  that reads its own flags and already refuses one it does not know. */
export function splitEqualsArgs() {
  const out = []
  for (const a of process.argv.slice(2)) {
    const m = /^(--[A-Za-z][\w-]*)=(.*)$/s.exec(a)
    if (m) out.push(m[1], m[2])
    else out.push(a)
  }
  return out
}
