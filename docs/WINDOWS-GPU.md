# Windows GPU counters for Accord

Set `ACCORD_WINDOWS_GPU=1` in the coordinator service environment on an English
Windows or WSL2 host and restart Accord. On WSL, this requires Windows interop,
PowerShell under /mnt/c/Windows/System32 and a working WSL_INTEROP socket
(default /run/WSL/1_interop). The opt-in launches Windows PowerShell as the
signed-in Windows user. Only enable this across a trusted WSL/Windows boundary.

Accord reads NVIDIA adapter IDs and dedicated capacity from the DirectX registry.
It matches the current physical adapter 0 by LUID, reads dedicated usage in bytes
and reports MiB. Utilization is the busiest GPU engine, summed across processes
over a short sampling interval. Desktop rendering can contribute. This does not
measure CUDA occupancy, throughput, or model health. It excludes shared memory.

This backend avoids nvidia-smi for host readings, inventory, and process
attribution. CUDA metadata, GPU power, temperature, and Linux GPU process
attribution are unavailable. Docker and provider reports remain independent.
Missing counters return unavailable without falling back to the driver.
Inspect `accord telemetry` for host.gpu.backend = windows-pdh, host.collectors,
stale and ageMs. Remove the setting and restart to return to the default probes.

On either backend, a stuck GPU child holds its probe slot until exit. Readers
stop waiting at the deadline and discard late samples. A later poll can retry
after exit. This bounds the number of stuck probes per coordinator. A service
restart cannot clear an existing kernel wait.
