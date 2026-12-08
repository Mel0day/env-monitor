# Env Monitor for Orca

Real-time server & session environment resource monitoring plugin for **Orca Desktop (`>=1.4.291`)**.

## Features

- **Persistent Status Bar Telemetry**: Live compact readout (`host · CPU · GPU · MEM · Disk · Docker/Zombies`) with automatic threshold color coding (`success` / `warning` / `danger`), multiline hover tooltip, and one-click dashboard launch.
- **Native HTML/SVG Sidebar Dashboard** (`whenHidden: "keep"`):
  - **Session Auto-Follow + Multi-Host Switcher**: Automatically follows your active Orca workspace host (`local` or connected SSH/Environment hosts), locks onto any host manually, or switches to the **All Hosts Overview** grid.
  - **Live SVG Trend Chart**: Rolling 60-sample real-time multi-series chart for CPU, Memory, and GPU utilization.
  - **Disk Partition Bars**: Clean mountpoint breakdown (filters out `overlay`/`tmpfs` noise; highlights `/` vs `/data` and custom mounts).
  - **Docker Stack Overview**: Running vs. exited container totals grouped by Compose stack name.
  - **Process Health & Leaderboard**: Dedicated zombie process counter (`Z`) + toggleable Top CPU / Top Memory process tables.
  - **NVIDIA GPU Support**: Auto-detects `nvidia-smi` metrics (utilization, temperature, power draw, discrete VRAM or Unified Memory such as NVIDIA GB10 / DGX Spark).
- **Zero Remote Agent Required**: Collects local macOS metrics natively and remote Linux metrics over passwordless SSH with `ControlMaster` connection reuse.

## Installation

Install directly in Orca CLI from GitHub:

```bash
orca plugin install https://github.com/Mel0day/env-monitor
```

Or install from a local checkout:

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin install . --json
```

## Settings

Configure in **Orca → Settings → Plugins → Env Monitor**:

- `pollIntervalSec` (default `5`): Polling interval in seconds (`2–60`).
- `diskWarnPercent` (default `80`): Disk usage warning threshold (%).
- `memWarnPercent` (default `85`): Memory usage warning threshold (%).
- `zombieWarnCount` (default `1000`): Zombie process warning threshold (danger at 2×).
- `includeDocker` (default `true`): Enable Docker container & Compose stack telemetry.

## License

MIT
