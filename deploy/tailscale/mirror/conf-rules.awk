# Turns one project's hermeneut.conf into rclone filter rules for that project's folder (see src/projectconf.ts for
# the format; this mirrors parseProjectConf). ENVIRON["P"] is the folder name with glob characters already escaped.
# rclone takes the first rule that matches, so the conf's ! lines come before its includes, and both before the
# default rules in filter.txt, which is how the indexer's "an exclude always wins" reads too. Includes only ever add
# Markdown, HTML and plain text, the formats Hermeneut indexes; anything they'd copy beyond what the indexer takes is
# harmless (it filters again), while ! rules are passed through as written so the copy is never narrower than the index.
BEGIN { P = ENVIRON["P"]; n = 0 }
{
  line = $0; sub(/\r$/, "", line); gsub(/^[ \t]+|[ \t]+$/, "", line)
  if (line == "" || substr(line, 1, 1) == "#") next
  if (n >= 200) exit
  neg = substr(line, 1, 1) == "!"
  g = neg ? substr(line, 2) : line
  sub(/^[ \t]+/, "", g); sub(/^\.\//, "", g); sub(/^\/+/, "", g)
  if (g ~ /\/$/) g = g "**"
  if (g == "" || g ~ /(^|\/)\.\.(\/|$)/ || index(g, "\\") > 0) next
  n++
  if (neg) ex[++ne] = g; else inc[++ni] = g
}
END {
  print "+ /" P "/hermeneut.conf"
  for (i = 1; i <= ne; i++) print "- /" P "/" ex[i]
  for (i = 1; i <= ni; i++) {
    g = inc[i]
    # minimatch's "**/" also matches no folder at all; rclone's needs one, so widen it ("**/*.md" becomes "**.md").
    gsub(/\*\*\/\*/, "**", g); gsub(/\*\*\//, "**", g)
    if (g ~ /\*$/) { split("md markdown html htm txt", ext, " "); for (e = 1; e <= 5; e++) print "+ /" P "/" g "." ext[e] }
    else if (tolower(g) ~ /\.(md|markdown|html?|txt)$/) print "+ /" P "/" g
  }
}
