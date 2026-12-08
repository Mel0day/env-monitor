import type { OrcaWorkerApi } from 'orca/worker'
import {
  collectLocalMac,
  collectRemoteLinux,
  discoverOrcaHosts,
  runOrcaCli
} from './collectors.ts'
import type {
  HistoryPoint,
  HostSnapshot,
  HostTarget,
  MonitorState,
  SessionInfo,
  ThresholdSettings,
  ViewMode
} from './protocol.ts'

const STORAGE_PREFS_KEY = 'monitor.prefs.v1'
const MAX_HISTORY = 60
const DISCOVER_TTL_MS = 30_000

type StoredPrefs = {
  mode?: ViewMode
  selectedHostId?: string
}

type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

let pollTimer: ReturnType<typeof setInterval> | null = null
let pollingInFlight = false
let lastDiscoverAt = 0

let hosts: HostTarget[] = [
  {
    id: 'local',
    name: 'local',
    kind: 'local',
    orcaHostIds: ['local'],
    connected: true
  }
]

let mode: ViewMode = 'auto'
let selectedHostId = 'local'
let paused = false

let session: SessionInfo = {
  workspaceId: null,
  displayName: null,
  branch: null,
  rawHostId: 'local',
  resolvedHostId: 'local',
  resolvedHostName: 'local'
}

let settings: ThresholdSettings = {
  pollIntervalSec: 5,
  diskWarnPercent: 80,
  memWarnPercent: 85,
  zombieWarnCount: 1000,
  includeDocker: true
}

const snapshots: Record<string, HostSnapshot> = {}
const history: Record<string, HistoryPoint[]> = {}
const consecutiveFailures: Record<string, number> = {}
const MAX_TRANSIENT_FAILURES = 2

function resolveHostByRawId(rawHostId: string | null | undefined): HostTarget {
  if (!rawHostId || rawHostId === 'local') {
    return hosts.find((h) => h.id === 'local') ?? hosts[0]
  }
  const needle = rawHostId.trim()
  for (const h of hosts) {
    if (h.id === needle || h.name === needle || h.orcaHostIds.includes(needle)) {
      return h
    }
  }
  // Strip ssh: or runtime: prefix and try matching name
  const stripped = needle.replace(/^(ssh|runtime):/, '')
  for (const h of hosts) {
    if (h.name === stripped || h.orcaHostIds.includes(stripped)) {
      return h
    }
  }
  return hosts.find((h) => h.id === 'local') ?? hosts[0]
}

function getEffectiveHostId(): string {
  if (mode === 'auto') {
    return session.resolvedHostId || 'local'
  }
  if (hosts.some((h) => h.id === selectedHostId)) {
    return selectedHostId
  }
  return session.resolvedHostId || 'local'
}

function buildState(): MonitorState {
  return {
    mode,
    selectedHostId,
    effectiveHostId: getEffectiveHostId(),
    paused,
    session,
    hosts,
    snapshots: { ...snapshots },
    history: Object.fromEntries(
      Object.entries(history).map(([k, arr]) => [k, arr.slice()])
    ),
    settings: { ...settings },
    updatedAt: Date.now()
  }
}

function formatGiB(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(1)}T`
  return `${(bytes / 1024 ** 3).toFixed(1)}G`
}

export function buildStatusBarPayload(
  snap: HostSnapshot | undefined,
  cfg: ThresholdSettings
): { text: string; tone: StatusBarTone; tooltip: string } {
  if (!snap) {
    return {
      text: 'Env Monitor',
      tone: 'neutral',
      tooltip: '正在采集当前环境指标… 点击打开监控看盘'
    }
  }
  if (!snap.ok) {
    return {
      text: `${snap.hostName} · 离线`,
      tone: 'danger',
      tooltip: `${snap.hostName} 采集失败: ${snap.error ?? '无法连接'}\n点击打开监控看盘`
    }
  }

  const cpuPct = snap.cpu?.percent
  const memPct = snap.memory?.percent ?? 0
  const rootDisk = snap.disks.find((d) => d.mount === '/') ?? snap.disks[0]
  const worstDisk = snap.disks.reduce<typeof rootDisk | undefined>(
    (acc, d) => (!acc || d.percent > acc.percent ? d : acc),
    undefined
  )
  const zombies = snap.processes?.zombies ?? 0
  const primaryGpu = snap.gpus[0]

  const parts: string[] = [snap.hostName]
  if (cpuPct !== null && cpuPct !== undefined) {
    parts.push(`CPU ${Math.round(cpuPct)}%`)
  } else if (snap.cpu) {
    parts.push(`LD ${snap.cpu.load1.toFixed(1)}`)
  }
  if (primaryGpu && primaryGpu.utilizationPct !== null) {
    parts.push(`GPU ${Math.round(primaryGpu.utilizationPct)}%`)
  }
  parts.push(`MEM ${Math.round(memPct)}%`)
  if (rootDisk) {
    parts.push(`${rootDisk.mount} ${Math.round(rootDisk.percent)}%`)
  }
  if (zombies >= cfg.zombieWarnCount) {
    parts.push(`Z:${zombies}`)
  } else if (snap.docker?.available && snap.docker.running > 0) {
    parts.push(`Docker ${snap.docker.running}`)
  }

  let tone: StatusBarTone = 'neutral'
  const worstDiskPct = worstDisk?.percent ?? 0
  if (
    worstDiskPct >= Math.min(95, cfg.diskWarnPercent + 10) ||
    memPct >= Math.min(95, cfg.memWarnPercent + 7) ||
    zombies >= Math.max(50, cfg.zombieWarnCount * 2)
  ) {
    tone = 'danger'
  } else if (
    worstDiskPct >= cfg.diskWarnPercent ||
    memPct >= cfg.memWarnPercent ||
    zombies >= cfg.zombieWarnCount ||
    (cpuPct !== null && cpuPct !== undefined && cpuPct >= 85)
  ) {
    tone = 'warning'
  } else {
    tone = 'success'
  }

  const tooltipLines: string[] = [
    `${snap.hostName}${snap.hostname && snap.hostname !== snap.hostName ? ` (${snap.hostname})` : ''} — ${snap.latencyMs}ms`,
    `CPU: ${cpuPct !== null && cpuPct !== undefined ? `${cpuPct}%` : '—'} | Load: ${snap.cpu ? `${snap.cpu.load1} / ${snap.cpu.load5} / ${snap.cpu.load15}` : '—'} (${snap.cpu?.cores ?? '?'}C)`
  ]
  if (snap.memory) {
    tooltipLines.push(
      `RAM: ${formatGiB(snap.memory.usedBytes)} / ${formatGiB(snap.memory.totalBytes)} (${snap.memory.percent}%)`
    )
  }
  for (const d of snap.disks.slice(0, 3)) {
    tooltipLines.push(
      `Disk ${d.mount}: ${formatGiB(d.usedBytes)} / ${formatGiB(d.totalBytes)} (${d.percent}%)`
    )
  }
  if (primaryGpu) {
    tooltipLines.push(
      `GPU: ${primaryGpu.name} ${primaryGpu.utilizationPct ?? '—'}%${primaryGpu.temperatureC !== null ? ` · ${primaryGpu.temperatureC}°C` : ''}`
    )
  }
  if (snap.docker?.available) {
    tooltipLines.push(
      `Docker: ${snap.docker.running} 运行中 / ${snap.docker.exited} 已退出`
    )
  }
  if (snap.processes) {
    tooltipLines.push(
      `进程: ${snap.processes.total} 总数 · ${snap.processes.zombies} 僵尸`
    )
  }
  tooltipLines.push('点击打开 Env Monitor 看盘')

  return {
    text: parts.join(' · '),
    tone,
    tooltip: tooltipLines.join('\n')
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<void> {
  try {
    const all = await orca.settings.get()
    const num = (k: string, fallback: number, min: number, max: number): number => {
      const v = all[k]
      if (typeof v === 'number' && Number.isFinite(v)) {
        return Math.min(max, Math.max(min, Math.round(v)))
      }
      return fallback
    }
    settings = {
      pollIntervalSec: num('pollIntervalSec', 5, 2, 60),
      diskWarnPercent: num('diskWarnPercent', 80, 50, 99),
      memWarnPercent: num('memWarnPercent', 85, 50, 99),
      zombieWarnCount: num('zombieWarnCount', 1000, 1, 100000),
      includeDocker: typeof all.includeDocker === 'boolean' ? all.includeDocker : true
    }
  } catch {
    // keep defaults
  }
}

async function refreshSessionContext(orca: OrcaWorkerApi): Promise<void> {
  try {
    const [ctx, wsList] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
    ])

    let rawHostId: string | null = 'local'
    if (ctx?.workspaceId && wsList?.workspaces) {
      const matched = wsList.workspaces.find(
        (w) => w.id === ctx.workspaceId || w.name === ctx.displayName
      )
      if (matched?.hostId) {
        rawHostId = matched.hostId
      }
    }

    const resolved = resolveHostByRawId(rawHostId)
    session = {
      workspaceId: ctx?.workspaceId ?? null,
      displayName: ctx?.displayName ?? null,
      branch: ctx?.branch ?? null,
      rawHostId,
      resolvedHostId: resolved.id,
      resolvedHostName: resolved.name
    }
  } catch (err) {
    orca.log(`session read warning: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function ensureHostsFresh(force = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastDiscoverAt < DISCOVER_TTL_MS && hosts.length > 0) return
  lastDiscoverAt = now
  try {
    const discovered = await discoverOrcaHosts()
    if (discovered.length > 0) hosts = discovered
  } catch {
    // keep existing host list
  }
}

function recordHistory(snap: HostSnapshot): void {
  if (!snap.ok) return
  const list = history[snap.hostId] ?? []
  list.push({
    ts: snap.collectedAt,
    cpuPct: snap.cpu?.percent ?? null,
    memPct: snap.memory?.percent ?? null,
    load1: snap.cpu?.load1 ?? null,
    gpuPct: snap.gpus[0]?.utilizationPct ?? null
  })
  if (list.length > MAX_HISTORY) {
    list.splice(0, list.length - MAX_HISTORY)
  }
  history[snap.hostId] = list
}

async function collectHost(target: HostTarget): Promise<HostSnapshot> {
  const snap =
    target.kind === 'local'
      ? await collectLocalMac(target, settings.includeDocker)
      : await collectRemoteLinux(target, settings.includeDocker)

  if (snap.ok) {
    consecutiveFailures[target.id] = 0
    snapshots[target.id] = snap
    recordHistory(snap)
    return snap
  }

  const fails = (consecutiveFailures[target.id] ?? 0) + 1
  consecutiveFailures[target.id] = fails
  const prev = snapshots[target.id]
  if (prev?.ok && fails <= MAX_TRANSIENT_FAILURES) {
    const retained: HostSnapshot = {
      ...prev,
      staleWarning: `${snap.error ?? '采集超时'}，已保留上次数据并自动重试 (${fails}/${MAX_TRANSIENT_FAILURES})`
    }
    snapshots[target.id] = retained
    return retained
  }

  snapshots[target.id] = snap
  return snap
}

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const effId = getEffectiveHostId()
  const snap = snapshots[effId]
  const payload = buildStatusBarPayload(snap, settings)
  try {
    await orca.host.call('statusBar.update', {
      id: 'summary',
      text: payload.text,
      icon: 'activity',
      tone: payload.tone,
      tooltip: payload.tooltip,
      visible: true
    })
  } catch {
    // desktop-only or not yet ready
  }
}

async function runPollCycle(
  orca: OrcaWorkerApi,
  opts?: { targetHostId?: string; rediscover?: boolean; force?: boolean }
): Promise<MonitorState> {
  if (pollingInFlight && !opts?.force) return buildState()
  const wasInFlight = pollingInFlight
  pollingInFlight = true
  try {
    await ensureHostsFresh(Boolean(opts?.rediscover))
    await refreshSessionContext(orca)

    const targets: HostTarget[] = []
    if (opts?.targetHostId) {
      const t = hosts.find((h) => h.id === opts.targetHostId)
      if (t) targets.push(t)
    } else if (mode === 'overview') {
      for (const h of hosts) {
        if (h.id === 'local' || h.connected) targets.push(h)
      }
    } else {
      const effId = getEffectiveHostId()
      const t = hosts.find((h) => h.id === effId) ?? hosts[0]
      if (t) targets.push(t)
    }

    await Promise.all(targets.map((t) => collectHost(t)))
    await updateStatusBar(orca)

    const state = buildState()
    orca.panels.post('monitor.update', state)
    return state
  } finally {
    if (!wasInFlight) {
      pollingInFlight = false
    }
  }
}

function restartTimer(orca: OrcaWorkerApi): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  pollTimer = setInterval(() => {
    if (!paused) {
      void runPollCycle(orca)
    }
  }, settings.pollIntervalSec * 1000)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await readSettings(orca)

  try {
    const saved = (await orca.storage.get(STORAGE_PREFS_KEY)) as StoredPrefs | null
    if (saved && typeof saved === 'object') {
      if (saved.mode === 'auto' || saved.mode === 'single' || saved.mode === 'overview') {
        mode = saved.mode
      }
      if (typeof saved.selectedHostId === 'string' && saved.selectedHostId) {
        selectedHostId = saved.selectedHostId
      }
    }
  } catch {
    // ignore storage read error
  }

  orca.settings.onDidChange(() => {
    void (async () => {
      await readSettings(orca)
      restartTimer(orca)
      await updateStatusBar(orca)
      orca.panels.post('monitor.update', buildState())
    })()
  })

  orca.events.on('workspace.changed', () => {
    void (async () => {
      await refreshSessionContext(orca)
      if (mode === 'auto') {
        await runPollCycle(orca)
      } else {
        orca.panels.post('monitor.update', buildState())
      }
    })()
  })

  orca.events.on('workspace.created', () => {
    void ensureHostsFresh(true)
  })
  orca.events.on('workspace.removed', () => {
    void ensureHostsFresh(true)
  })

  orca.panels.handle('monitor.getState', async () => {
    const effId = getEffectiveHostId()
    if (!snapshots[effId]) {
      return runPollCycle(orca, { rediscover: true })
    }
    return buildState()
  })

  orca.panels.handle('monitor.setTarget', async (input) => {
    mode = input.mode
    if (input.hostId) {
      selectedHostId = input.hostId
    }
    try {
      await orca.storage.set(STORAGE_PREFS_KEY, { mode, selectedHostId })
    } catch {
      // non-fatal
    }
    return runPollCycle(orca, { force: true })
  })

  orca.panels.handle('monitor.refresh', async (input) => {
    return runPollCycle(orca, {
      targetHostId: input?.hostId,
      rediscover: input?.rediscover ?? true,
      force: true
    })
  })

  orca.panels.handle('monitor.setPaused', async (input) => {
    paused = Boolean(input.paused)
    const state = buildState()
    orca.panels.post('monitor.update', state)
    return state
  })

  orca.commands.register('env-monitor.open', async () => {
    void (async () => {
      let key = 'mel0day.env-monitor'
      const raw = await runOrcaCli(['plugin', 'list', '--json'], 3000)
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as {
            result?: { plugins?: Array<{ pluginKey?: string; status?: string }> }
          }
          const found = parsed.result?.plugins?.find(
            (p) =>
              p.pluginKey &&
              (p.pluginKey === 'mel0day.env-monitor' || p.pluginKey.endsWith('.env-monitor')) &&
              p.status !== 'disabled'
          )
          if (found?.pluginKey) key = found.pluginKey
        } catch {
          // fallback to default key
        }
      }
      const opened = await runOrcaCli(['plugin', 'open', key, '--panel', 'dashboard'], 4000)
      if (!opened && key !== 'local.env-monitor') {
        await runOrcaCli(['plugin', 'open', 'local.env-monitor', '--panel', 'dashboard'], 4000)
      }
    })()
    void runPollCycle(orca)
    return 'Opened Env Monitor'
  })

  orca.commands.register('env-monitor.refresh', async () => {
    await runPollCycle(orca, { rediscover: true })
    return 'Refreshed Env Monitor metrics'
  })

  restartTimer(orca)
  // Trigger initial background poll immediately without blocking activate()
  void runPollCycle(orca, { rediscover: true })
}

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}
