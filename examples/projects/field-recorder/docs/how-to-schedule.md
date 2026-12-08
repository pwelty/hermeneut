---
title: How to schedule a dawn recording
tags: [how-to, audio]
---
# How to schedule a dawn recording

1. Find the device number with `field-recorder --list-devices`.
2. Add a line to `schedule.toml`:

```toml
[[recording]]
device = 2
start = "sunrise-30m"
length = "45m"
place = "orchard"
```

3. Leave the recorder plugged in. Files land in `~/Recordings/2026-05-14 orchard.flac`.
