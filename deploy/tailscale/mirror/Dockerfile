# The copier: rclone's own image, run as uid 10001 (the same user as Hermeneut) so the copy it writes is readable there.
FROM rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466
RUN adduser -D -H -u 10001 hermeneut && mkdir -m 0755 /mirror /etc/hermeneut && chown hermeneut /mirror
COPY --chmod=0555 mirror.sh /usr/local/bin/mirror.sh
COPY --chmod=0444 filter.txt conf-rules.awk /etc/hermeneut/
USER hermeneut
ENTRYPOINT ["/usr/local/bin/mirror.sh"]
