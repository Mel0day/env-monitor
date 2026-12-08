export type ViewMode = 'auto' | 'single' | 'overview'

export type HostKind = 'local' | 'ssh'

export type HostTarget = {
  id: string
  name: string
  kind: HostKind
  sshAlias?: string
  orcaHostIds: string[]
  connected: boolean
  machineName?: string
  platform?: string
}

export type SessionInfo = {
  workspaceId: string | null
  displayName: string | null
  branch: string | null
  rawHostId: string | null
  resolvedHostId: string
  resolvedHostName: string
}

export type CpuMetrics = {
  percent: number | null
  cores: number
  load1: number
  load5: number
  load15: number
}

export type MemoryMetrics = {
  totalBytes: number
  usedBytes: number
  availableBytes: number
  percent: number
  swapTotalBytes: number
  swapUsedBytes: number
  swapPercent: number
}

export type DiskMount = {
  mount: string
  filesystem: string
  totalBytes: number
  usedBytes: number
  availableBytes: number
  percent: number
}

export type DockerStackGroup = {
  stack: string
  running: number
  exited: number
  other: number
}

export type DockerOverview = {
  available: boolean
  running: number
  exited: number
  total: number
  stacks: DockerStackGroup[]
  error?: string
}

export type ProcessItem = {
  pid: number
  user: string
  cpu: number
  mem: number
  stat: string
  command: string
}

export type ProcessOverview = {
  total: number
  running: number
  zombies: number
  topCpu: ProcessItem[]
  topMem: ProcessItem[]
}

export type GpuMetric = {
  index: number
  name: string
  utilizationPct: number | null
  memoryUsedMiB: number | null
  memoryTotalMiB: number | null
  unifiedMemory: boolean
  temperatureC: number | null
  powerW: number | null
}

export type HostSnapshot = {
  hostId: string
  hostName: string
  kind: HostKind
  ok: boolean
  error?: string
  staleWarning?: string
  collectedAt: number
  latencyMs: number
  hostname?: string
  arch?: string
  uptimeSec?: number | null
  cpu?: CpuMetrics
  memory?: MemoryMetrics
  disks: DiskMount[]
  docker?: DockerOverview
  processes?: ProcessOverview
  gpus: GpuMetric[]
}

export type HistoryPoint = {
  ts: number
  cpuPct: number | null
  memPct: number | null
  load1: number | null
  gpuPct: number | null
}

export type ThresholdSettings = {
  pollIntervalSec: number
  diskWarnPercent: number
  memWarnPercent: number
  zombieWarnCount: number
  includeDocker: boolean
}

export type MonitorState = {
  mode: ViewMode
  selectedHostId: string
  effectiveHostId: string
  paused: boolean
  session: SessionInfo
  hosts: HostTarget[]
  snapshots: Record<string, HostSnapshot>
  history: Record<string, HistoryPoint[]>
  settings: ThresholdSettings
  updatedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'monitor.getState': { output: MonitorState }
    'monitor.setTarget': {
      input: { mode: ViewMode; hostId?: string }
      output: MonitorState
    }
    'monitor.refresh': {
      input?: { hostId?: string; rediscover?: boolean }
      output: MonitorState
    }
    'monitor.setPaused': {
      input: { paused: boolean }
      output: MonitorState
    }
  }

  interface PluginPanelEvents {
    'monitor.update': MonitorState
  }
}
