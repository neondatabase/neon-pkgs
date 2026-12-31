---
"neon": major
---

**Breaking:** `neon functions new <template>` no longer installs a template: the argument is now always the name of the function, and `--template` picks the template.

```sh
# before
neon functions new basic
neon functions new basic --slug hello
# after
neon functions add basic --template basic
neon functions add hello --template basic
```

`neon functions add` and `neon functions new` are now one command with two names. In a terminal it asks whether to start from an empty handler or from a template. `--yes`, CI, a run without a terminal and `-o json` add an empty handler unless `--template` or `--source` is given, so `neon functions new basic` in a script now creates an empty function called `basic`.

Also breaking:

- `--slug` is gone. Pass the name as the argument.
- `functions new` without a terminal now installs the packages. `--no-install` skips that.
- The command exits with 1 when an install fails. The files stay, and the output has the command to retry.
- `functions new --config` needs a file that exists.

`neon functions add --help` lists the templates.
