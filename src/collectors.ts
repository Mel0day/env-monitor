import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  CpuMetrics,
  DiskMount,
  DockerOverview,
  DockerStackGroup,
  GpuMetric,
  HostSnapshot,
  HostTarget,
  MemoryMetrics,
  ProcessItem,
  ProcessOverview
} from './protocol.ts'

const execFileAsync = promisify(execFile)

export const ORCA_BIN_CANDIDATES = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/usr/local/bin/orca',
  'orca'
]

export type CpuTickSample = {
  idle: number
  total: number
}

const prevCpuTicks = new Map<string, CpuTickSample>()

async function runCmd(
  bin: string,
  args: string[],
  timeoutMs = 6000
): Promise<{ stdout: string; stderr: string }> {
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH ?? ''}`
  }
  return execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env
  })
}

export async function runOrcaCli(args: string[], timeoutMs = 5000): Promise<string | null> {
  for (const bin of ORCA_BIN_CANDIDATES) {
    try {
      const { stdout } = await runCmd(bin, args, timeoutMs)
      return stdout
    } catch {
      // try next candidate
    }
  }
  return null
}

export function formatExecError(err: unknown, timeoutMs: number): string {
  const e = err as {
    killed?: boolean
    signal?: string | null
    code?: string | number | null
    stderr?: string
    message?: string
  } | null
  if (e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT') {
    return `SSH 采集超时 (>${Math.round(timeoutMs / 1000)}s)，目标主机繁忙或连接暂卡`
  }
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : ''
  if (stderr) {
    const clean = stderr
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-2)
      .join(' | ')
    if (clean) return clean.slice(0, 180)
  }
  if (e?.code !== undefined && e?.code !== null) {
    return `SSH 连接异常 (exit=${String(e.code)})`
  }
  return 'SSH 连接失败或已断开'
}

export function computeCpuPercent(
  prev: CpuTickSample | undefined,
  curr: CpuTickSample
): number | null {
  if (!prev) return null
  const deltaTotal = curr.total - prev.total
  const deltaIdle = curr.idle - prev.idle
  if (deltaTotal <= 0) return null
  const busy = Math.max(0, deltaTotal - deltaIdle)
  return Math.min(100, Math.max(0, Number(((busy / deltaTotal) * 100).toFixed(1))))
}

export function parseProcStatLine(line: string): CpuTickSample | null {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 5 || !parts[0].startsWith('cpu')) return null
  const nums = parts.slice(1).map((v) => Number.parseInt(v, 10) || 0)
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0) // idle + iowait
  const total = nums.reduce((acc, n) => acc + n, 0)
  return { idle, total }
}

export function parseNvidiaSmi(raw: string): GpuMetric[] {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const gpus: GpuMetric[] = []
  for (const line of lines) {
    const parts = line.split(',').map((s) => s.trim())
    if (parts.length < 7) continue
    const num = (v: string): number | null => {
      if (!v || v.includes('N/A') || v.includes('Not Supported')) return null
      const parsed = Number.parseFloat(v)
      return Number.isFinite(parsed) ? parsed : null
    }
    const index = Number.parseInt(parts[0], 10)
    const name = parts[1] || 'GPU'
    const utilizationPct = num(parts[2])
    const memoryUsedMiB = num(parts[3])
    const memoryTotalMiB = num(parts[4])
    const temperatureC = num(parts[5])
    const powerW = num(parts[6])
    gpus.push({
      index: Number.isFinite(index) ? index : gpus.length,
      name,
      utilizationPct,
      memoryUsedMiB,
      memoryTotalMiB,
      unifiedMemory: memoryTotalMiB === null && memoryUsedMiB === null,
      temperatureC,
      powerW
    })
  }
  return gpus
}

export function parseDockerLines(raw: string, available: boolean, err?: string): DockerOverview {
  if (!available) {
    return err
      ? { available: false, running: 0, exited: 0, total: 0, stacks: [], error: err }
      : { available: false, running: 0, exited: 0, total: 0, stacks: [] }
  }
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  let running = 0
  let exited = 0
  const stackMap = new Map<string, DockerStackGroup>()

  for (const line of lines) {
    const [name = '', stateRaw = '', _status = '', projectRaw = ''] = line.split('\t')
    const state = stateRaw.toLowerCase()
    const isRunning = state === 'running'
    const isExited = state === 'exited' || state === 'dead' || state === 'created'
    if (isRunning) running += 1
    else if (isExited) exited += 1

    const stackName = projectRaw.trim() || inferStackName(name)
    let group = stackMap.get(stackName)
    if (!group) {
      group = { stack: stackName, running: 0, exited: 0, other: 0 }
      stackMap.set(stackName, group)
    }
    if (isRunning) group.running += 1
    else if (isExited) group.exited += 1
    else group.other += 1
  }

  const stacks = Array.from(stackMap.values()).sort((a, b) => {
    if (b.running !== a.running) return b.running - a.running
    return b.exited + b.other - (a.exited + a.other)
  })

  return {
    available: true,
    running,
    exited,
    total: lines.length,
    stacks: stacks.slice(0, 12)
  }
}

function inferStackName(containerName: string): string {
  const clean = containerName.replace(/^\//, '')
  const match = clean.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]{1,32})[-_][a-zA-Z0-9]+[-_]\d+$/)
  if (match) return match[1]
  return 'standalone'
}

export function parseProcessLines(raw: string): ProcessOverview {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  let total = 0
  let running = 0
  let zombies = 0
  const items: ProcessItem[] = []

  for (const line of lines) {
    // Format: PID USER %CPU %MEM STAT COMM...
    const match = line.match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.+)$/)
    if (!match) continue
    total += 1
    const pid = Number.parseInt(match[1], 10)
    const user = match[2]
    const cpu = Number.parseFloat(match[3]) || 0
    const mem = Number.parseFloat(match[4]) || 0
    const stat = match[5]
    const rawCmd = match[6].trim()
    const command = rawCmd.includes('/') ? path.basename(rawCmd) : rawCmd

    if (stat.includes('Z')) zombies += 1
    if (stat.startsWith('R')) running += 1

    items.push({ pid, user, cpu, mem, stat, command })
  }

  const topCpu = [...items]
    .sort((a, b) => b.cpu - a.cpu || b.mem - a.mem)
    .slice(0, 8)
  const topMem = [...items]
    .sort((a, b) => b.mem - a.mem || b.cpu - a.cpu)
    .slice(0, 8)

  return { total, running, zombies, topCpu, topMem }
}

function isInterestingLinuxMount(mount: string, fsName: string): boolean {
  if (!mount.startsWith('/')) return false
  if (mount === '/') return true
  if (
    mount.startsWith('/boot') ||
    mount.startsWith('/snap') ||
    mount.startsWith('/run') ||
    mount.startsWith('/sys') ||
    mount.startsWith('/proc') ||
    mount.startsWith('/dev') ||
    mount.includes('/docker/') ||
    mount.includes('/containerd/') ||
    mount.includes('/kubelet/')
  ) {
    return false
  }
  if (fsName === 'tmpfs' || fsName === 'devtmpfs' || fsName === 'overlay') return false
  return true
}

export function parseLinuxProbeOutput(
  host: HostTarget,
  stdout: string,
  latencyMs: number,
  collectedAt: number
): HostSnapshot {
  const sections = new Map<string, string>()
  const regex = /===([A-Z0-9_]+)===\n([\s\S]*?)(?=\n===[A-Z0-9_]+===|$)/g
  let m: RegExpExecArray | null
  while ((m = regex.exec(stdout)) !== null) {
    sections.set(m[1], m[2].trim())
  }

  // META
  const metaLines = (sections.get('META') ?? '').split('\n')
  const meta: Record<string, string> = {}
  for (const l of metaLines) {
    const idx = l.indexOf('=')
    if (idx > 0) meta[l.slice(0, idx).trim()] = l.slice(idx + 1).trim()
  }
  const hostname = meta.HOSTNAME || host.name
  const arch = meta.ARCH || ''
  const cores = Math.max(1, Number.parseInt(meta.CORES || '1', 10) || 1)
  const uptimeSec = meta.UPTIME ? Number.parseFloat(meta.UPTIME.split(/\s+/)[0]) || null : null
  const loadParts = (meta.LOAD || '0 0 0').split(/\s+/).map((v) => Number.parseFloat(v) || 0)

  // CPU
  const cpuLines = (sections.get('CPU') ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('cpu'))
  let cpuPct: number | null = null
  if (cpuLines.length >= 2) {
    const s1 = parseProcStatLine(cpuLines[0])
    const s2 = parseProcStatLine(cpuLines[cpuLines.length - 1])
    if (s1 && s2) {
      cpuPct = computeCpuPercent(s1, s2)
      prevCpuTicks.set(host.id, s2)
    }
  } else if (cpuLines.length === 1) {
    const curr = parseProcStatLine(cpuLines[0])
    if (curr) {
      cpuPct = computeCpuPercent(prevCpuTicks.get(host.id), curr)
      prevCpuTicks.set(host.id, curr)
    }
  }

  const cpu: CpuMetrics = {
    percent: cpuPct,
    cores,
    load1: Number((loadParts[0] ?? 0).toFixed(2)),
    load5: Number((loadParts[1] ?? 0).toFixed(2)),
    load15: Number((loadParts[2] ?? 0).toFixed(2))
  }

  // MEM
  const memMap: Record<string, number> = {}
  for (const line of (sections.get('MEM') ?? '').split('\n')) {
    const mm = line.match(/^(\w+):\s+(\d+)/)
    if (mm) memMap[mm[1]] = Number.parseInt(mm[2], 10) * 1024
  }
  const totalBytes = memMap.MemTotal ?? 0
  const availableBytes =
    memMap.MemAvailable ??
    (memMap.MemFree ?? 0) + (memMap.Buffers ?? 0) + (memMap.Cached ?? 0)
  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const swapTotalBytes = memMap.SwapTotal ?? 0
  const swapFreeBytes = memMap.SwapFree ?? 0
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes)
  const memory: MemoryMetrics = {
    totalBytes,
    usedBytes,
    availableBytes,
    percent: totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
    swapTotalBytes,
    swapUsedBytes,
    swapPercent: swapTotalBytes > 0 ? Number(((swapUsedBytes / swapTotalBytes) * 100).toFixed(1)) : 0
  }

  // DISK
  const disks: DiskMount[] = []
  const seenMounts = new Set<string>()
  const diskLines = (sections.get('DISK') ?? '').split('\n').slice(1)
  for (const line of diskLines) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 6) continue
    const fsName = cols[0]
    const totalB = Number.parseInt(cols[1], 10) || 0
    const usedB = Number.parseInt(cols[2], 10) || 0
    const availB = Number.parseInt(cols[3], 10) || 0
    const pctStr = cols[4].replace('%', '')
    const mount = cols.slice(5).join(' ')
    if (totalB < 100 * 1024 * 1024) continue // skip tiny <100MB mounts
    if (!isInterestingLinuxMount(mount, fsName) || seenMounts.has(mount)) continue
    seenMounts.add(mount)
    const pct =
      Number.isFinite(Number.parseFloat(pctStr))
        ? Number.parseFloat(pctStr)
        : totalB > 0
          ? Number(((usedB / totalB) * 100).toFixed(1))
          : 0
    disks.push({
      mount,
      filesystem: fsName,
      totalBytes: totalB,
      usedBytes: usedB,
      availableBytes: availB,
      percent: pct
    })
  }
  disks.sort((a, b) => {
    if (a.mount === '/') return -1
    if (b.mount === '/') return 1
    if (a.mount === '/data') return -1
    if (b.mount === '/data') return 1
    return b.totalBytes - a.totalBytes
  })

  // PROC
  const processes = parseProcessLines(sections.get('PROC') ?? '')

  // DOCKER
  const dockerRaw = sections.get('DOCKER') ?? ''
  let docker: DockerOverview
  if (!dockerRaw || dockerRaw === '__DOCKER_SKIP__') {
    docker = { available: false, running: 0, exited: 0, total: 0, stacks: [] }
  } else if (dockerRaw.startsWith('__DOCKER_ERR__:')) {
    docker = {
      available: false,
      running: 0,
      exited: 0,
      total: 0,
      stacks: [],
      error: dockerRaw.slice('__DOCKER_ERR__:'.length).trim()
    }
  } else {
    docker = parseDockerLines(dockerRaw, true)
  }

  // GPU
  const gpuRaw = sections.get('GPU') ?? ''
  const gpus =
    gpuRaw && !gpuRaw.startsWith('__GPU_NONE__') ? parseNvidiaSmi(gpuRaw) : []

  return {
    hostId: host.id,
    hostName: host.name,
    kind: host.kind,
    ok: true,
    collectedAt,
    latencyMs,
    hostname,
    arch,
    uptimeSec,
    cpu,
    memory,
    disks,
    docker,
    processes,
    gpus
  }
}

export async function collectRemoteLinux(
  host: HostTarget,
  includeDocker: boolean
): Promise<HostSnapshot> {
  const start = Date.now()
  const sshTarget = host.sshAlias || host.name
  const needTwoCpuSamples = !prevCpuTicks.has(host.id)

  const probeScript = [
    'printf "===META===\\n"',
    'printf "HOSTNAME=%s\\n" "$(hostname 2>/dev/null || echo unknown)"',
    'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
    'printf "CORES=%s\\n" "$(nproc 2>/dev/null || echo 1)"',
    'printf "UPTIME=%s\\n" "$(cat /proc/uptime 2>/dev/null || echo 0)"',
    'printf "LOAD=%s\\n" "$(cat /proc/loadavg 2>/dev/null || echo 0 0 0)"',
    'printf "===CPU===\\n"',
    'head -n 1 /proc/stat 2>/dev/null',
    needTwoCpuSamples ? 'sleep 0.2; head -n 1 /proc/stat 2>/dev/null' : ':',
    'printf "===MEM===\\n"',
    'grep -E "^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):" /proc/meminfo 2>/dev/null',
    'printf "===DISK===\\n"',
    'df -PB1 -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs -x nsfs -x autofs 2>/dev/null || df -PB1 2>/dev/null',
    'printf "===PROC===\\n"',
    'ps -eo pid=,user=,pcpu=,pmem=,stat=,comm= 2>/dev/null',
    'printf "===DOCKER===\\n"',
    includeDocker
      ? 'if command -v docker >/dev/null 2>&1; then out=$(timeout 4 docker ps -a --format "{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label \\"com.docker.compose.project\\"}}" 2>&1); rc=$?; if [ $rc -eq 0 ]; then printf "%s\\n" "$out"; else printf "__DOCKER_ERR__:%s\\n" "$(printf "%s" "$out" | head -n 1)"; fi; else echo "__DOCKER_SKIP__"; fi'
      : 'echo "__DOCKER_SKIP__"',
    'printf "===GPU===\\n"',
    'if command -v nvidia-smi >/dev/null 2>&1; then timeout 3 nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null || echo "__GPU_NONE__"; else echo "__GPU_NONE__"; fi'
  ].join('\n')

  const sshTimeoutMs = 12000
  const controlPath = '/tmp/orca-envmon-%C'

  try {
    const { stdout } = await runCmd(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=4',
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${controlPath}`,
        '-o', 'ControlPersist=120',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=2',
        sshTarget,
        probeScript
      ],
      sshTimeoutMs
    )
    const now = Date.now()
    return parseLinuxProbeOutput(host, stdout, now - start, now)
  } catch (err) {
    // Clean up potentially stale ControlMaster socket (e.g. after sleep/network change)
    void runCmd('ssh', ['-O', 'exit', '-o', `ControlPath=${controlPath}`, sshTarget], 2000).catch(
      () => {}
    )
    const now = Date.now()
    return {
      hostId: host.id,
      hostName: host.name,
      kind: host.kind,
      ok: false,
      error: formatExecError(err, sshTimeoutMs),
      collectedAt: now,
      latencyMs: now - start,
      disks: [],
      gpus: []
    }
  }
}

function sampleLocalCpuTicks(): CpuTickSample {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle
  }
  return { idle, total }
}

export function parseMacVmStat(raw: string, totalMemBytes: number, swapRaw: string): MemoryMetrics {
  const pageMatch = raw.match(/page size of (\d+) bytes/)
  const pageSize = pageMatch ? Number.parseInt(pageMatch[1], 10) : 16384
  const getPages = (label: string): number => {
    const re = new RegExp(`${label}:\\s+(\\d+)\\.`)
    const m = raw.match(re)
    return m ? Number.parseInt(m[1], 10) : 0
  }
  const active = getPages('Pages active')
  const wired = getPages('Pages wired down')
  const compressed = getPages('Pages occupied by compressor')
  const usedBytes = Math.min(totalMemBytes, (active + wired + compressed) * pageSize)
  const availableBytes = Math.max(0, totalMemBytes - usedBytes)

  let swapTotalBytes = 0
  let swapUsedBytes = 0
  const swTotal = swapRaw.match(/total\s*=\s*([\d.]+)([KMG])/i)
  const swUsed = swapRaw.match(/used\s*=\s*([\d.]+)([KMG])/i)
  const unitMul = (u: string): number => {
    const up = u.toUpperCase()
    if (up === 'G') return 1024 * 1024 * 1024
    if (up === 'M') return 1024 * 1024
    return 1024
  }
  if (swTotal) swapTotalBytes = Math.round(Number.parseFloat(swTotal[1]) * unitMul(swTotal[2]))
  if (swUsed) swapUsedBytes = Math.round(Number.parseFloat(swUsed[1]) * unitMul(swUsed[2]))

  return {
    totalBytes: totalMemBytes,
    usedBytes,
    availableBytes,
    percent: totalMemBytes > 0 ? Number(((usedBytes / totalMemBytes) * 100).toFixed(1)) : 0,
    swapTotalBytes,
    swapUsedBytes,
    swapPercent: swapTotalBytes > 0 ? Number(((swapUsedBytes / swapTotalBytes) * 100).toFixed(1)) : 0
  }
}

export async function collectLocalMac(
  host: HostTarget,
  includeDocker: boolean
): Promise<HostSnapshot> {
  const start = Date.now()
  try {
    let prev = prevCpuTicks.get(host.id)
    if (!prev) {
      prev = sampleLocalCpuTicks()
      await new Promise((r) => setTimeout(r, 150))
    }
    const curr = sampleLocalCpuTicks()
    const cpuPct = computeCpuPercent(prev, curr)
    prevCpuTicks.set(host.id, curr)

    const [load1, load5, load15] = os.loadavg()
    const cpu: CpuMetrics = {
      percent: cpuPct,
      cores: os.cpus().length || 1,
      load1: Number(load1.toFixed(2)),
      load5: Number(load5.toFixed(2)),
      load15: Number(load15.toFixed(2))
    }

    const [vmStatRes, swapRes, dfRes, psRes] = await Promise.all([
      runCmd('vm_stat', [], 3000).catch(() => ({ stdout: '', stderr: '' })),
      runCmd('sysctl', ['-n', 'vm.swapusage'], 3000).catch(() => ({ stdout: '', stderr: '' })),
      runCmd('df', ['-k'], 3000).catch(() => ({ stdout: '', stderr: '' })),
      runCmd('ps', ['-Ao', 'pid=,user=,pcpu=,pmem=,stat=,comm='], 4000).catch(() => ({
        stdout: '',
        stderr: ''
      }))
    ])

    const totalMemBytes = os.totalmem()
    const memory = vmStatRes.stdout
      ? parseMacVmStat(vmStatRes.stdout, totalMemBytes, swapRes.stdout)
      : {
          totalBytes: totalMemBytes,
          usedBytes: totalMemBytes - os.freemem(),
          availableBytes: os.freemem(),
          percent: Number((((totalMemBytes - os.freemem()) / totalMemBytes) * 100).toFixed(1)),
          swapTotalBytes: 0,
          swapUsedBytes: 0,
          swapPercent: 0
        }

    // Parse macOS df -k cleanly (prefer /System/Volumes/Data as / on APFS)
    const disks: DiskMount[] = []
    const dfLines = dfRes.stdout.split('\n').slice(1)
    let rootDataDisk: DiskMount | null = null
    let fallbackRootDisk: DiskMount | null = null
    for (const line of dfLines) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 9) continue
      const fsName = cols[0]
      if (!fsName.startsWith('/dev/')) continue
      const totalB = (Number.parseInt(cols[1], 10) || 0) * 1024
      const availB = (Number.parseInt(cols[3], 10) || 0) * 1024
      const mount = cols.slice(8).join(' ')
      if (totalB < 1024 * 1024 * 1024) continue
      // On APFS, true used space = total - available
      const usedB = Math.max(0, totalB - availB)
      const pct = totalB > 0 ? Number(((usedB / totalB) * 100).toFixed(1)) : 0
      const entry: DiskMount = {
        mount: mount === '/System/Volumes/Data' ? '/' : mount,
        filesystem: fsName,
        totalBytes: totalB,
        usedBytes: usedB,
        availableBytes: availB,
        percent: pct
      }
      if (mount === '/System/Volumes/Data') {
        rootDataDisk = entry
      } else if (mount === '/') {
        fallbackRootDisk = entry
      } else if (mount.startsWith('/Volumes/')) {
        disks.push(entry)
      }
    }
    if (rootDataDisk) disks.unshift(rootDataDisk)
    else if (fallbackRootDisk) disks.unshift(fallbackRootDisk)

    const processes = parseProcessLines(psRes.stdout)

    let docker: DockerOverview = { available: false, running: 0, exited: 0, total: 0, stacks: [] }
    if (includeDocker) {
      try {
        const { stdout } = await runCmd(
          'docker',
          ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.project"}}'],
          2500
        )
        docker = parseDockerLines(stdout, true)
      } catch {
        docker = { available: false, running: 0, exited: 0, total: 0, stacks: [] }
      }
    }

    const now = Date.now()
    return {
      hostId: host.id,
      hostName: host.name,
      kind: 'local',
      ok: true,
      collectedAt: now,
      latencyMs: now - start,
      hostname: os.hostname(),
      arch: os.arch(),
      uptimeSec: os.uptime(),
      cpu,
      memory,
      disks,
      docker,
      processes,
      gpus: []
    }
  } catch (err) {
    const now = Date.now()
    return {
      hostId: host.id,
      hostName: host.name,
      kind: 'local',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      collectedAt: now,
      latencyMs: now - start,
      disks: [],
      gpus: []
    }
  }
}

export async function discoverOrcaHosts(): Promise<HostTarget[]> {
  const hostMap = new Map<string, HostTarget>()

  const localDefault: HostTarget = {
    id: 'local',
    name: 'local',
    kind: 'local',
    orcaHostIds: ['local'],
    connected: true,
    machineName: os.hostname(),
    platform: os.platform()
  }
  hostMap.set('local', localDefault)

  const [hostOut, envOut] = await Promise.all([
    runOrcaCli(['host', 'list', '--json'], 4000),
    runOrcaCli(['environment', 'list', '--json'], 4000)
  ])

  const sshTargetIdToName = new Map<string, string>()

  if (hostOut) {
    try {
      const parsed = JSON.parse(hostOut) as {
        result?: {
          hosts?: Array<{
            kind?: string
            name?: string
            id?: string
            connected?: boolean
            machineName?: string
            platform?: string
          }>
        }
      }
      const list = parsed.result?.hosts ?? []
      for (const h of list) {
        if (h.kind === 'local') {
          localDefault.machineName = h.machineName || localDefault.machineName
          localDefault.platform = h.platform || localDefault.platform
          continue
        }
        if (h.kind === 'ssh' && h.name) {
          const alias = h.name.trim()
          const id = `ssh:${alias}`
          const existing = hostMap.get(id)
          const orcaIds = new Set<string>(existing?.orcaHostIds ?? [])
          orcaIds.add(alias)
          if (h.id) {
            orcaIds.add(h.id)
            orcaIds.add(`ssh:${h.id}`)
            sshTargetIdToName.set(h.id, id)
          }
          hostMap.set(id, {
            id,
            name: alias,
            kind: 'ssh',
            sshAlias: alias,
            orcaHostIds: Array.from(orcaIds),
            connected: Boolean(h.connected) || Boolean(existing?.connected)
          })
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  if (envOut) {
    try {
      const parsed = JSON.parse(envOut) as {
        result?: {
          environments?: Array<{
            id?: string
            name?: string
            runtimeId?: string
            orcadDeployment?: { sshTargetId?: string }
          }>
        }
      }
      const envs = parsed.result?.environments ?? []
      for (const e of envs) {
        const mappedId =
          (e.orcadDeployment?.sshTargetId && sshTargetIdToName.get(e.orcadDeployment.sshTargetId)) ||
          (e.name ? `ssh:${e.name.trim()}` : null)
        if (!mappedId) continue
        const target = hostMap.get(mappedId)
        if (target) {
          const ids = new Set(target.orcaHostIds)
          if (e.id) {
            ids.add(e.id)
            ids.add(`runtime:${e.id}`)
          }
          if (e.runtimeId) {
            ids.add(e.runtimeId)
            ids.add(`runtime:${e.runtimeId}`)
          }
          if (e.name) ids.add(e.name.trim())
          target.orcaHostIds = Array.from(ids)
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  // Also include ~/.ssh/config hosts not already present (marked connected: false)
  try {
    const sshCfg = await readFile(path.join(os.homedir(), '.ssh', 'config'), 'utf8')
    for (const line of sshCfg.split('\n')) {
      const m = line.match(/^\s*Host\s+(.+)$/i)
      if (!m) continue
      for (const alias of m[1].trim().split(/\s+/)) {
        if (!alias || alias.includes('*') || alias.includes('?')) continue
        const id = `ssh:${alias}`
        if (!hostMap.has(id)) {
          hostMap.set(id, {
            id,
            name: alias,
            kind: 'ssh',
            sshAlias: alias,
            orcaHostIds: [alias],
            connected: false
          })
        }
      }
    }
  } catch {
    // no ~/.ssh/config
  }

  return Array.from(hostMap.values()).sort((a, b) => {
    if (a.id === 'local') return -1
    if (b.id === 'local') return 1
    if (a.connected !== b.connected) return a.connected ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}
