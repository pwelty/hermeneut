# The copier: rclone's own image, run as uid 10001 (the same user as Hermeneut) so the copy it writes is readable there.
FROM rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466
RUN adduser -D -H -u 10001 hermeneut && mkdir -m 0755 /mirror /etc/hermeneut && chown hermeneut /mirror
COPY --chmod=0555 mirror.sh /usr/local/bin/mirror.sh
COPY --chmod=0444 filter.txt conf-rules.awk /etc/hermeneut/
USER hermeneut
# Healthy once a copy has finished in the last 20 minutes. A full pass over a large share on a slow link can take
# 10-15 minutes plus the pause between passes, so 10 minutes flapped; 20 sits just past the copy-stale alert's window.
HEALTHCHECK --interval=15s --start-period=20m --start-interval=5s \
  CMD test -n "$(find /mirror/.last-sync -mmin -20 2>/dev/null)"
ENTRYPOINT ["/usr/local/bin/mirror.sh"]
