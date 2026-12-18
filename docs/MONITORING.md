# Monitoring Hermeneut

Hermeneut serves Prometheus metrics at `/metrics`. The files in [`deploy/monitoring/`](../deploy/monitoring/) add it to an existing Prometheus, Alertmanager and Grafana stack. Nothing there runs on its own.

| File | Goes to |
|---|---|
| `deploy/monitoring/scrape-job.yml` | the `hermeneut` job into `prometheus/prometheus.yml`; `https://hermeneut.<your tailnet>/health/ready` into a `blackbox-http` job's targets, if you run one |
| `deploy/monitoring/hermeneut.rules.yml` | an app rule file, mounted and listed in `rule_files` |
| `deploy/monitoring/hermeneut.rules.test.yml` | `promtool test rules hermeneut.rules.test.yml` (healthy, failure, recovery and missing-series cases for all 10 alerts) |
| `deploy/monitoring/hermeneut-overview.dashboard.json` | `grafana/dashboards/` (uid `hermeneut-overview`, datasource uid `prometheus`) |

**Scrape token.** `up.sh` creates it on the Docker host at `/srv/apps/hermeneut/shared/secrets/metrics-token` (mode 400, uid 10001). Copy it, without printing it, to the monitoring host as `/etc/prometheus/secrets/hermeneut-metrics-token`, readable by the Prometheus container's UID. To rotate it, replace the file on both hosts. Hermeneut reads it on every request, so no restart is needed.

**What `/metrics` reports.** No sign-in or session is involved, only the bearer token. Without a token file configured it answers 404, and with a wrong token 401. Labels are fixed words (`status`, `class`, `sha`), never people, paths or queries.

| Metric | Meaning |
|---|---|
| `hermeneut_build_info{sha}` | Running revision |
| `hermeneut_database_up` | 1 when SQLite answers and is migrated |
| `hermeneut_worker_heartbeat_age_seconds` | Since the scan scheduler renewed its lease (every 5 s; -1 never) |
| `hermeneut_queue_oldest_age_seconds` | Oldest due scan still waiting |
| `hermeneut_sources{status}` | Projects by scan status: fresh, stale, degraded, unavailable, never_scanned, disabled |
| `hermeneut_sources_never_succeeded`, `hermeneut_scan_success_oldest_age_seconds` | Scan coverage |
| `hermeneut_documents` | Documents in the index |
| `hermeneut_mirror_last_sync_age_seconds` | Since the copier last finished a full copy of the projects share (-1 never) |
| `hermeneut_event_loop_stall_seconds` | Longest time in the last minute that the web process couldn't answer anything (readiness, metrics, search) |
| `hermeneut_http_responses_total{class}` | Responses by 2xx…5xx |

## Alerts

Endpoint-down and stale backups are left to your stack's generic blackbox and heartbeat alerts. Commands below run in `/srv/apps/hermeneut/current/deploy/tailscale` on the Docker host, as root.

### HermeneutMetricsScrapeFailing
Prometheus can't scrape `/metrics` for 2 minutes. Check `docker compose ps` (all three containers should be up, `hermeneut` healthy), then that the token files match on both hosts, then the sidecar: `docker compose logs ts | tail`.

### HermeneutMetricsMissing
The `hermeneut` scrape job is gone from Prometheus. Someone removed or broke the scrape config; restore `scrape-job.yml`.

### HermeneutDatabaseNotReady
SQLite isn't answering. `docker compose logs hermeneut | tail -50`; check free disk on the host (`df -h /`). If the database is damaged, restore the last backup (see [DEPLOY.md](DEPLOY.md)).

### HermeneutScannerStalled
The scanner's lease hasn't been renewed for 5 minutes. Pages still load, but nothing new is indexed. `docker compose restart hermeneut`. If it happens again, keep the logs and report.

### HermeneutScanBacklog
A due scan has waited over 10 minutes. Usually a very slow scan, or the scanner is stuck (see above).

### HermeneutCopyStale
The copier hasn't finished a copy of the projects share for 15 minutes; Hermeneut serves the last good copy. `docker compose logs mirror | tail`. `could not list the share` means the file server, its Samba service, or the tailnet path to it is down. `NT_STATUS_LOGON_FAILURE` means the Samba password changed: rerun `setup-share.sh` on the file server.

### HermeneutSourcesUnavailable
Some projects have had no successful scan for 15 minutes. Usually follows `HermeneutCopyStale`. Otherwise see the Sources page in Hermeneut (as admin) for which one and why.

### HermeneutIndexEmpty
The index has no documents for 10 minutes. Check `docker compose logs hermeneut | grep Adopted`; `Adopted 0 projects` means the copy was empty when Hermeneut started. Fix the copy, then `docker compose restart hermeneut`.

### HermeneutServerErrors
At least 5 of 20+ responses in 10 minutes were 5xx. `docker compose logs hermeneut | grep '"level":"error"'`. The logs give request ids and error classes, not document text.

### HermeneutBackupHeartbeatMissing
The nightly backup's heartbeat series (`job_last_success_unixtime_seconds{batch="hermeneut-backup"}`, written by your backup job, for example through node_exporter's textfile collector) is gone, so a stale backup can no longer alert. Check the backup timer and its heartbeat file.
