import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  computeCpuPercent,
  formatExecError,
  parseDockerLines,
  parseLinuxProbeOutput,
  parseMacVmStat,
  parseNvidiaSmi,
  parseProcessLines
} from './collectors'
import * as main from './worker'
import { buildStatusBarPayload } from './worker'

test('computes CPU percent from tick deltas', () => {
  assert.equal(computeCpuPercent(undefined, { idle: 100, total: 200 }), null)
  assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50)
  assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 100, total: 300 }), 100)
})

test('parses NVIDIA GB10 unified memory and discrete VRAM', () => {
  const unified = parseNvidiaSmi('0, NVIDIA GB10, 96, [N/A], [N/A], 75, 49.71')
  assert.equal(unified.length, 1)
  assert.equal(unified[0].name, 'NVIDIA GB10')
  assert.equal(unified[0].utilizationPct, 96)
  assert.equal(unified[0].unifiedMemory, true)
  assert.equal(unified[0].temperatureC, 75)
  assert.equal(unified[0].powerW, 49.71)

  const discrete = parseNvidiaSmi('0, NVIDIA RTX 4090, 42, 10240, 24576, 61, 210.5')
  assert.equal(discrete[0].unifiedMemory, false)
  assert.equal(discrete[0].memoryUsedMiB, 10240)
  assert.equal(discrete[0].memoryTotalMiB, 24576)
})

test('parses Linux probe output including disks, docker stacks, zombies and GPU', () => {
  const sample = [
    '===META===',
    'HOSTNAME=dell7',
    'ARCH=x86_64',
    'CORES=32',
    'UPTIME=86400.5 12345.0',
    'LOAD=1.25 0.90 0.75 2/512 12345',
    '===CPU===',
    'cpu  1000 0 500 8500 0 0 0 0 0 0',
    'cpu  1200 0 600 9200 0 0 0 0 0 0',
    '===MEM===',
    'MemTotal:       65536000 kB',
    'MemAvailable:   49152000 kB',
    'SwapTotal:       8388608 kB',
    'SwapFree:        8388608 kB',
    '===DISK===',
    'Filesystem     1B-blocks        Used    Available Use% Mounted on',
    '/dev/nvme0n1p2 234000000000 21000000000 201000000000 9% /',
    '/dev/sda1 6000000000000 1300000000000 4400000000000 22% /data',
    '/dev/nvme0n1p1 536870912 6000000 530000000 2% /boot/efi',
    '===PROC===',
    '101 root 12.5 1.2 R python3',
    '102 dell7 0.0 0.0 Z defunct_worker',
    '103 dell7 4.2 8.5 S postgres',
    '===DOCKER===',
    'artex-web-1\trunning\tUp 2h\tartex',
    'artex-db-1\trunning\tUp 2h\tartex',
    'old-preview-1\texited\tExited (0)\tpreview-a',
    '===GPU===',
    '__GPU_NONE__'
  ].join('\n')

  const snap = parseLinuxProbeOutput(
    { id: 'ssh:dell7', name: 'dell7', kind: 'ssh', orcaHostIds: ['dell7'], connected: true },
    sample,
    85,
    1700000000000
  )

  assert.equal(snap.ok, true)
  assert.equal(snap.hostname, 'dell7')
  assert.equal(snap.cpu?.cores, 32)
  assert.equal(snap.cpu?.percent, 30)
  assert.equal(snap.memory?.percent, 25)
  assert.equal(snap.disks.length, 2)
  assert.equal(snap.disks[0].mount, '/')
  assert.equal(snap.disks[1].mount, '/data')
  assert.equal(snap.processes?.zombies, 1)
  assert.equal(snap.processes?.topCpu[0].command, 'python3')
  assert.equal(snap.processes?.topMem[0].command, 'postgres')
  assert.equal(snap.docker?.running, 2)
  assert.equal(snap.docker?.exited, 1)
  assert.equal(snap.docker?.stacks[0].stack, 'artex')
})

test('parses macOS vm_stat and swapusage', () => {
  const vm = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages active: 100000.',
    'Pages wired down: 200000.',
    'Pages occupied by compressor: 50000.'
  ].join('\n')
  const mem = parseMacVmStat(vm, 16 * 1024 ** 3, 'total = 2048.00M  used = 512.00M  free = 1536.00M')
  assert.equal(mem.usedBytes, 350000 * 16384)
  assert.equal(mem.swapTotalBytes, 2048 * 1024 * 1024)
  assert.equal(mem.swapPercent, 25)
})

test('builds status bar tones accurately for healthy vs danger states', () => {
  const cfg = {
    pollIntervalSec: 5,
    diskWarnPercent: 80,
    memWarnPercent: 85,
    zombieWarnCount: 1000,
    includeDocker: true
  }
  const healthy = buildStatusBarPayload(
    {
      hostId: 'ssh:dell7',
      hostName: 'dell7',
      kind: 'ssh',
      ok: true,
      collectedAt: Date.now(),
      latencyMs: 60,
      cpu: { percent: 4, cores: 32, load1: 0.4, load5: 0.3, load15: 0.2 },
      memory: {
        totalBytes: 64 * 1024 ** 3,
        usedBytes: 16 * 1024 ** 3,
        availableBytes: 48 * 1024 ** 3,
        percent: 25,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        swapPercent: 0
      },
      disks: [{ mount: '/', filesystem: '/dev/sda', totalBytes: 200e9, usedBytes: 20e9, availableBytes: 180e9, percent: 10 }],
      docker: { available: true, running: 8, exited: 0, total: 8, stacks: [] },
      processes: { total: 200, running: 2, zombies: 455, topCpu: [], topMem: [] },
      gpus: []
    },
    cfg
  )
  assert.equal(healthy.tone, 'success')
  assert.ok(healthy.text.includes('dell7'))
  assert.ok(healthy.text.includes('CPU 4%'))

  const danger = buildStatusBarPayload(
    {
      hostId: 'ssh:dell7',
      hostName: 'dell7',
      kind: 'ssh',
      ok: true,
      collectedAt: Date.now(),
      latencyMs: 60,
      cpu: { percent: 10, cores: 32, load1: 1, load5: 1, load15: 1 },
      memory: {
        totalBytes: 64 * 1024 ** 3,
        usedBytes: 16 * 1024 ** 3,
        availableBytes: 48 * 1024 ** 3,
        percent: 25,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        swapPercent: 0
      },
      disks: [{ mount: '/', filesystem: '/dev/sda', totalBytes: 200e9, usedBytes: 192e9, availableBytes: 8e9, percent: 96 }],
      docker: { available: false, running: 0, exited: 0, total: 0, stacks: [] },
      processes: { total: 200, running: 2, zombies: 2100, topCpu: [], topMem: [] },
      gpus: []
    },
    cfg
  )
  assert.equal(danger.tone, 'danger')
  assert.ok(danger.text.includes('Z:2100'))
})

test('worker activates, responds to monitor.getState and persists pause/target', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'storage:own', 'settings:own']
  })
  const worker = await mountWorker(main, { host })
  const state = (await worker.request('monitor.getState')) as { mode: string; paused: boolean }
  assert.equal(state.mode, 'auto')
  const pausedState = (await worker.request('monitor.setPaused', { paused: true })) as {
    paused: boolean
  }
  assert.equal(pausedState.paused, true)
  const overviewState = (await worker.request('monitor.setTarget', { mode: 'overview' })) as {
    mode: string
  }
  assert.equal(overviewState.mode, 'overview')
  const autoState = (await worker.request('monitor.setTarget', { mode: 'auto' })) as {
    mode: string
  }
  assert.equal(autoState.mode, 'auto')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

// Verify standalone parser helpers remain well-typed
test('docker, process & error helpers handle edge cases safely', () => {
  assert.equal(parseDockerLines('', false).available, false)
  assert.equal(parseProcessLines('').zombies, 0)
  assert.ok(formatExecError({ killed: true, signal: 'SIGTERM', message: 'ssh ... nvidia-smi' }, 12000).includes('超时'))
  assert.equal(formatExecError({ stderr: 'Permission denied (publickey)\n' }, 12000), 'Permission denied (publickey)')
})
