#!/bin/sh
# Print one key's value from a runner env file: env-value.sh KEY [FILE].
# Used by sandbox.sh on the host and, as `tb-env`, inside the image. The rules
# match parseValue in src/envFile.ts; tests/unit/runnerSandbox.test.ts holds
# the two together.
file=${2:-/etc/taskboard/runner.env}
[ -r "$file" ] || exit 0
LC_ALL=C exec awk -v key="$1" -v file="$file" '
  function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
  function fail(msg) { print file ":" NR ": " msg > "/dev/stderr"; failed = 1; exit 1 }
  function quoted(s, q,    i, c, n, out, rest) {
    for (i = 2; i <= length(s); i++) {
      c = substr(s, i, 1)
      if (q == "\"" && c == "\\") {
        n = substr(s, ++i, 1)
        if (n == "n") out = out "\n"
        else if (n == "r") out = out "\r"
        else if (n == "t") out = out "\t"
        else if (n == "\"" || n == "\\" || n == "\047") out = out n
        else fail("unsupported escape in double-quoted value")
        continue
      }
      if (c == q) {
        rest = trim(substr(s, i + 1))
        if (rest != "" && substr(rest, 1, 1) != "#") fail("unexpected trailing characters after quoted value")
        return out
      }
      out = out c
    }
    fail("quoted value is not closed")
  }
  NR == 1 { sub(/^\357\273\277/, "") }
  {
    sub(/\r$/, "")
    line = trim($0)
    if (line == "" || substr(line, 1, 1) == "#") next
    if (substr(line, 1, 7) == "export ") line = trim(substr(line, 8))
    eq = index(line, "=")
    if (!eq || trim(substr(line, 1, eq - 1)) != key) next
    raw = trim(substr(line, eq + 1))
    first = substr(raw, 1, 1)
    if (first == "\"" || first == "\047") value = quoted(raw, first)
    else {
      if (match(raw, /[ \t]#/)) raw = substr(raw, 1, RSTART - 1)
      value = trim(raw)
    }
    found = 1
  }
  END { if (!failed && found) print value }
' "$file"
