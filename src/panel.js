// Env Monitor — Sandboxed HTML/SVG Panel communicating with trusted-worker via window.orca.plugin

let currentState = null
let procSort = 'cpu' // 'cpu' | 'mem'
let refreshing = false

const liveDot = document.getElementById('liveDot')
const latencyBadge = document.getElementById('latencyBadge')
const pauseBtn = document.getElementById('pauseBtn')
const refreshBtn = document.getElementById('refreshBtn')
const hostSelect = document.getElementById('hostSelect')
const sessionBar = document.getElementById('sessionBar')
const contentEl = document.getElementById('content')
const modeButtons = Array.from(document.querySelectorAll('.seg-btn'))

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function fmtBytesCompact(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0B'
  const units = ['B', 'K', 'M', 'G', 'T']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)}${units[idx]}`
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—'
  const days = Math.floor(sec / 86400)
  const hrs = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days}天 ${hrs}h`
  if (hrs > 0) return `${hrs}h ${mins}m`
  return `${mins}m`
}

function fmtClock(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

function levelClass(pct, warn, danger) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return ''
  if (pct >= danger) return 'danger'
  if (pct >= warn) return 'warn'
  return 'ok'
}

function renderSparkline(values, colorVar, width = 76, height = 22) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
  if (clean.length < 2) return ''
  const max = Math.max(100, ...clean)
  const step = width / Math.max(1, clean.length - 1)
  const pts = clean.map((v, i) => {
    const x = (i * step).toFixed(1)
    const y = (height - 2 - (Math.max(0, Math.min(max, v)) / max) * (height - 4)).toFixed(1)
    return `${x},${y}`
  })
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <polyline fill="none" stroke="var(${colorVar})" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${pts.join(' ')}" />
  </svg>`
}

function renderTrendChart(points) {
  if (!points || points.length < 2) {
    return `<div class="empty-box" style="padding:20px 10px;">正在累积趋势采样点（约 ${points?.length ?? 0}/2）…</div>`
  }

  const W = 360
  const H = 114
  const padL = 28
  const padR = 6
  const padT = 8
  const padB = 18
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const toCoords = (selector) => {
    const coords = []
    const n = points.length
    for (let i = 0; i < n; i += 1) {
      const val = selector(points[i])
      if (typeof val !== 'number' || !Number.isFinite(val)) continue
      const x = padL + (i / Math.max(1, n - 1)) * plotW
      const clamped = Math.max(0, Math.min(100, val))
      const y = padT + plotH - (clamped / 100) * plotH
      coords.push([x, y])
    }
    return coords
  }

  const cpuCoords = toCoords((p) => p.cpuPct)
  const memCoords = toCoords((p) => p.memPct)
  const gpuCoords = toCoords((p) => p.gpuPct)

  const linePath = (coords) =>
    coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')

  const areaPath = (coords) => {
    if (coords.length < 2) return ''
    const base = padT + plotH
    return `${linePath(coords)} L${coords[coords.length - 1][0].toFixed(1)},${base} L${coords[0][0].toFixed(1)},${base} Z`
  }

  const firstTime = fmtClock(points[0].ts)
  const lastTime = fmtClock(points[points.length - 1].ts)

  return `
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="资源实时趋势图">
        <defs>
          <linearGradient id="cpuGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--em-cpu)" stop-opacity="0.28" />
            <stop offset="100%" stop-color="var(--em-cpu)" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${[0, 50, 100]
          .map((pct) => {
            const y = (padT + plotH - (pct / 100) * plotH).toFixed(1)
            return `
              <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--em-border)" stroke-dasharray="${pct === 0 ? '' : '3 3'}" stroke-width="1" />
              <text x="${padL - 4}" y="${Number(y) + 3}" text-anchor="end" fill="var(--orca-muted-foreground, #9ca3af)" font-size="9" class="mono">${pct}%</text>
            `
          })
          .join('')}
        ${cpuCoords.length >= 2 ? `<path d="${areaPath(cpuCoords)}" fill="url(#cpuGrad)" />` : ''}
        ${memCoords.length >= 2 ? `<path d="${linePath(memCoords)}" fill="none" stroke="var(--em-mem)" stroke-width="1.6" stroke-dasharray="4 2" stroke-linecap="round" />` : ''}
        ${gpuCoords.length >= 2 ? `<path d="${linePath(gpuCoords)}" fill="none" stroke="var(--em-gpu)" stroke-width="1.7" stroke-linecap="round" />` : ''}
        ${cpuCoords.length >= 2 ? `<path d="${linePath(cpuCoords)}" fill="none" stroke="var(--em-cpu)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />` : ''}
        <text x="${padL}" y="${H - 3}" fill="var(--orca-muted-foreground, #9ca3af)" font-size="9" class="mono">${escapeHtml(firstTime)}</text>
        <text x="${W - padR}" y="${H - 3}" text-anchor="end" fill="var(--orca-muted-foreground, #9ca3af)" font-size="9" class="mono">${escapeHtml(lastTime)}</text>
      </svg>
    </div>
  `
}

function buildAlerts(snap, cfg) {
  const alerts = []
  if (!snap.ok) {
    alerts.push({ level: 'danger', text: `无法采集 ${snap.hostName}：${snap.error || 'SSH/连接失败'}` })
    return alerts
  }
  if (snap.staleWarning) {
    alerts.push({ level: 'warn', text: snap.staleWarning })
  }
  const diskDanger = Math.min(95, cfg.diskWarnPercent + 10)
  for (const d of snap.disks || []) {
    if (d.percent >= diskDanger) {
      alerts.push({ level: 'danger', text: `磁盘 ${d.mount} 已用 ${d.percent}%（仅剩 ${fmtBytes(d.availableBytes)}），请尽快清理或迁移！` })
    } else if (d.percent >= cfg.diskWarnPercent) {
      alerts.push({ level: 'warn', text: `磁盘 ${d.mount} 使用率偏高：${d.percent}%（剩余 ${fmtBytes(d.availableBytes)}）` })
    }
  }
  if (snap.memory && snap.memory.percent >= Math.min(95, cfg.memWarnPercent + 7)) {
    alerts.push({ level: 'danger', text: `内存告急：${snap.memory.percent}%（仅剩 ${fmtBytes(snap.memory.availableBytes)}）` })
  } else if (snap.memory && snap.memory.percent >= cfg.memWarnPercent) {
    alerts.push({ level: 'warn', text: `内存使用率偏高：${snap.memory.percent}%（可用 ${fmtBytes(snap.memory.availableBytes)}）` })
  }
  const zombies = snap.processes?.zombies ?? 0
  if (zombies >= Math.max(50, cfg.zombieWarnCount * 2)) {
    alerts.push({ level: 'danger', text: `检测到大量僵尸进程：${zombies} 个，建议检查父进程回收情况！` })
  } else if (zombies >= cfg.zombieWarnCount) {
    alerts.push({ level: 'warn', text: `检测到僵尸进程偏多：${zombies} 个` })
  }
  return alerts
}

function renderSingleHost(state) {
  const hostId = state.effectiveHostId
  const snap = state.snapshots[hostId]
  const hist = state.history[hostId] || []
  const cfg = state.settings

  if (!snap) {
    return `<div class="empty-box">正在采集 <strong>${escapeHtml(hostId)}</strong> 指标…</div>`
  }

  const alerts = buildAlerts(snap, cfg)
  const alertHtml =
    alerts.length > 0
      ? `<div class="alert-banner ${alerts.some((a) => a.level === 'danger') ? 'danger' : 'warn'}">
          ${alerts.map((a) => `<div>• ${escapeHtml(a.text)}</div>`).join('')}
        </div>`
      : ''

  if (!snap.ok) {
    return `${alertHtml}<div class="empty-box">主机 <strong>${escapeHtml(snap.hostName)}</strong> 暂不可达，请检查 SSH 连接或点击右上角“刷新”。</div>`
  }

  const cpuPct = snap.cpu?.percent
  const cpuTone = levelClass(cpuPct, 75, 90)
  const memPct = snap.memory?.percent ?? 0
  const memTone = levelClass(memPct, cfg.memWarnPercent, Math.min(95, cfg.memWarnPercent + 7))

  const worstDisk = (snap.disks || []).reduce((acc, d) => (!acc || d.percent > acc.percent ? d : acc), null)
  const diskTone = worstDisk
    ? levelClass(worstDisk.percent, cfg.diskWarnPercent, Math.min(95, cfg.diskWarnPercent + 10))
    : 'ok'

  const zombies = snap.processes?.zombies ?? 0
  const zombieChipCls =
    zombies >= Math.max(50, cfg.zombieWarnCount * 2)
      ? 'chip-danger'
      : zombies >= cfg.zombieWarnCount
        ? 'chip-warn'
        : zombies > 0
          ? 'chip-muted'
          : 'chip-ok'

  const primaryGpu = (snap.gpus || [])[0]
  const fourthCardHtml = primaryGpu
    ? `
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">GPU 算力</span>
          <span class="chip chip-ok mono">${primaryGpu.temperatureC !== null ? `${primaryGpu.temperatureC}°C` : 'GPU'}</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-value mono ${levelClass(primaryGpu.utilizationPct, 85, 97) ? `tone-${levelClass(primaryGpu.utilizationPct, 85, 97)}` : ''}">${primaryGpu.utilizationPct !== null ? `${primaryGpu.utilizationPct}%` : '—'}</span>
          ${renderSparkline(hist.map((p) => p.gpuPct), '--em-gpu')}
        </div>
        <div class="kpi-sub">${escapeHtml(primaryGpu.name)}${primaryGpu.powerW !== null ? ` · ${primaryGpu.powerW}W` : ''}</div>
      </div>
    `
    : `
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Docker / 进程</span>
          <span class="chip ${zombieChipCls} mono">僵尸 ${zombies}</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-value mono">${snap.docker?.available ? snap.docker.running : '—'}</span>
          <span class="chip chip-muted mono">${snap.docker?.available ? `退出 ${snap.docker.exited}` : '无 Docker'}</span>
        </div>
        <div class="kpi-sub">总进程 ${snap.processes?.total ?? 0} · 运行 ${snap.processes?.running ?? 0}</div>
      </div>
    `

  const gpuSectionHtml =
    snap.gpus && snap.gpus.length > 0
      ? `
        <section class="card">
          <div class="card-header">
            <div class="card-title">GPU 硬件加速 (${snap.gpus.length})</div>
            <span class="chip chip-ok mono">nvidia-smi</span>
          </div>
          ${snap.gpus
            .map((g) => {
              const util = g.utilizationPct ?? 0
              const vramPct =
                !g.unifiedMemory && g.memoryTotalMiB
                  ? Number(((g.memoryUsedMiB / g.memoryTotalMiB) * 100).toFixed(1))
                  : null
              return `
                <div class="gpu-item">
                  <div class="gpu-meta">
                    <strong class="mono">#${g.index} ${escapeHtml(g.name)}</strong>
                    <span class="mono" style="color:var(--orca-muted-foreground)">
                      ${g.temperatureC !== null ? `${g.temperatureC}°C` : ''}${g.powerW !== null ? ` · ${g.powerW}W` : ''}
                    </span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>核心利用率</span>
                      <span class="mono">${g.utilizationPct !== null ? `${g.utilizationPct}%` : '—'}</span>
                    </div>
                    <div class="bar-track"><div class="bar-fill gpu" style="width:${Math.min(100, util)}%"></div></div>
                  </div>
                  ${
                    g.unifiedMemory
                      ? `<div class="bar-meta"><span>显存模式</span><span class="chip chip-muted">统一共享内存 (Unified RAM)</span></div>`
                      : `<div class="bar-row">
                          <div class="bar-meta">
                            <span>显存 (VRAM)</span>
                            <span class="mono">${g.memoryUsedMiB ?? 0} / ${g.memoryTotalMiB ?? 0} MiB (${vramPct ?? 0}%)</span>
                          </div>
                          <div class="bar-track"><div class="bar-fill ${levelClass(vramPct, 85, 95)}" style="width:${Math.min(100, vramPct ?? 0)}%"></div></div>
                        </div>`
                  }
                </div>
              `
            })
            .join('')}
        </section>
      `
      : ''

  const disksHtml =
    snap.disks && snap.disks.length > 0
      ? snap.disks
          .map((d) => {
            const cls = levelClass(d.percent, cfg.diskWarnPercent, Math.min(95, cfg.diskWarnPercent + 10))
            return `
              <div class="bar-row">
                <div class="bar-meta">
                  <span class="bar-mount mono" title="${escapeHtml(d.filesystem)}">${escapeHtml(d.mount)}</span>
                  <span class="mono">
                    <strong>${d.percent}%</strong> · ${fmtBytes(d.usedBytes)} / ${fmtBytes(d.totalBytes)} · 余 ${fmtBytes(d.availableBytes)}
                  </span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill ${cls}" style="width:${Math.min(100, Math.max(0, d.percent))}%"></div>
                </div>
              </div>
            `
          })
          .join('')
      : `<div class="kpi-sub">未检测到可展示的磁盘分区</div>`

  const dockerHtml = snap.docker?.available
    ? `
      <section class="card">
        <div class="card-header">
          <div class="card-title">Docker 容器与栈分布</div>
          <div style="display:flex;gap:5px;">
            <span class="chip chip-ok mono">运行 ${snap.docker.running}</span>
            <span class="chip ${snap.docker.exited > 20 ? 'chip-warn' : 'chip-muted'} mono">退出 ${snap.docker.exited}</span>
          </div>
        </div>
        ${
          snap.docker.stacks.length > 0
            ? `<div class="stack-grid">
                ${snap.docker.stacks
                  .map(
                    (s) => `
                    <div class="stack-pill mono">
                      <strong>${escapeHtml(s.stack)}</strong>
                      <span class="tone-ok">${s.running}↑</span>
                      ${s.exited > 0 ? `<span style="color:var(--orca-muted-foreground)">${s.exited}↓</span>` : ''}
                    </div>
                  `
                  )
                  .join('')}
              </div>`
            : `<div class="kpi-sub">当前无容器运行</div>`
        }
      </section>
    `
    : cfg.includeDocker
      ? `
        <section class="card">
          <div class="card-header">
            <div class="card-title">Docker 状态</div>
            <span class="chip chip-muted">${snap.docker?.error ? '无权限/未运行' : '未安装或未启动'}</span>
          </div>
          ${snap.docker?.error ? `<div class="kpi-sub mono">${escapeHtml(snap.docker.error)}</div>` : ''}
        </section>
      `
      : ''

  const procList =
    procSort === 'mem' ? snap.processes?.topMem || [] : snap.processes?.topCpu || []

  const processHtml = `
    <section class="card">
      <div class="card-header">
        <div class="card-title">
          进程健康
          <span class="chip ${zombieChipCls} mono">僵尸 ${zombies}</span>
        </div>
        <div class="segmented" style="padding:1px;">
          <button class="seg-btn proc-sort-btn ${procSort === 'cpu' ? 'active' : ''}" data-sort="cpu" type="button">按 CPU</button>
          <button class="seg-btn proc-sort-btn ${procSort === 'mem' ? 'active' : ''}" data-sort="mem" type="button">按内存</button>
        </div>
      </div>
      <table class="proc-table">
        <thead>
          <tr>
            <th>PID</th>
            <th>进程</th>
            <th>状态</th>
            <th class="num">CPU%</th>
            <th class="num">MEM%</th>
          </tr>
        </thead>
        <tbody>
          ${
            procList.length > 0
              ? procList
                  .map(
                    (p) => `
                    <tr>
                      <td class="mono">${p.pid}</td>
                      <td class="cmd mono" title="${escapeHtml(`${p.user}: ${p.command}`)}">${escapeHtml(p.command)}</td>
                      <td class="mono">${escapeHtml(p.stat)}</td>
                      <td class="num mono ${p.cpu >= 80 ? 'tone-danger' : p.cpu >= 40 ? 'tone-warn' : ''}">${p.cpu.toFixed(1)}</td>
                      <td class="num mono ${p.mem >= 25 ? 'tone-warn' : ''}">${p.mem.toFixed(1)}</td>
                    </tr>
                  `
                  )
                  .join('')
              : `<tr><td colspan="5" style="text-align:center;color:var(--orca-muted-foreground)">无进程数据</td></tr>`
          }
        </tbody>
      </table>
    </section>
  `

  return `
    ${alertHtml}

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">CPU 占用</span>
          <span class="chip chip-muted mono">${snap.cpu?.cores ?? '?'}C</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-value mono ${cpuTone ? `tone-${cpuTone}` : ''}">${cpuPct !== null && cpuPct !== undefined ? `${cpuPct.toFixed(1)}%` : '—'}</span>
          ${renderSparkline(hist.map((p) => p.cpuPct), '--em-cpu')}
        </div>
        <div class="kpi-sub mono">Load ${snap.cpu ? `${snap.cpu.load1} / ${snap.cpu.load5} / ${snap.cpu.load15}` : '—'}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">物理内存</span>
          <span class="chip ${memTone === 'danger' ? 'chip-danger' : memTone === 'warn' ? 'chip-warn' : 'chip-muted'} mono">余 ${snap.memory ? fmtBytes(snap.memory.availableBytes) : '—'}</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-value mono ${memTone ? `tone-${memTone}` : ''}">${memPct.toFixed(1)}%</span>
          ${renderSparkline(hist.map((p) => p.memPct), '--em-mem')}
        </div>
        <div class="kpi-sub mono">${snap.memory ? `${fmtBytesCompact(snap.memory.usedBytes)}/${fmtBytesCompact(snap.memory.totalBytes)}` : '—'}${snap.memory && snap.memory.swapTotalBytes > 0 ? ` · Swap ${snap.memory.swapPercent}%` : ''}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">磁盘最高占用</span>
          <span class="chip ${diskTone === 'danger' ? 'chip-danger' : diskTone === 'warn' ? 'chip-warn' : 'chip-muted'} mono">${worstDisk ? escapeHtml(worstDisk.mount) : '—'}</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-value mono ${diskTone ? `tone-${diskTone}` : ''}">${worstDisk ? `${worstDisk.percent}%` : '—'}</span>
          <span class="kpi-sub mono">${worstDisk ? `余 ${fmtBytes(worstDisk.availableBytes)}` : ''}</span>
        </div>
        <div class="kpi-sub mono">共 ${snap.disks.length} 个主要分区</div>
      </div>

      ${fourthCardHtml}
    </div>

    <section class="card">
      <div class="card-header">
        <div class="card-title">实时趋势 (${hist.length} 采样点)</div>
        <div class="legend-row">
          <span class="legend-item"><span class="legend-swatch" style="background:var(--em-cpu)"></span>CPU</span>
          <span class="legend-item"><span class="legend-swatch" style="background:var(--em-mem)"></span>MEM</span>
          ${primaryGpu ? `<span class="legend-item"><span class="legend-swatch" style="background:var(--em-gpu)"></span>GPU</span>` : ''}
        </div>
      </div>
      ${renderTrendChart(hist)}
    </section>

    ${gpuSectionHtml}

    <section class="card">
      <div class="card-header">
        <div class="card-title">磁盘分区空间</div>
        <span class="chip chip-muted mono">告警 ≥ ${cfg.diskWarnPercent}%</span>
      </div>
      <div class="bar-list">${disksHtml}</div>
    </section>

    ${dockerHtml}
    ${processHtml}

    <div class="footer-meta mono">
      <span>${escapeHtml(snap.hostname || snap.hostName)}${snap.arch ? ` (${escapeHtml(snap.arch)})` : ''} · Uptime ${fmtUptime(snap.uptimeSec)}</span>
      <span>更新于 ${fmtClock(snap.collectedAt)}</span>
    </div>
  `
}

function renderOverview(state) {
  const cfg = state.settings
  const visibleHosts = state.hosts.filter((h) => h.id === 'local' || h.connected || state.snapshots[h.id])

  if (visibleHosts.length === 0) {
    return `<div class="empty-box">暂未发现可监控的主机</div>`
  }

  return `
    <div class="overview-grid">
      ${visibleHosts
        .map((h) => {
          const snap = state.snapshots[h.id]
          const hist = state.history[h.id] || []
          const isSessionHost = state.session.resolvedHostId === h.id

          if (!snap) {
            return `
              <button class="host-card" data-drill-host="${escapeHtml(h.id)}" type="button">
                <div class="host-card-head">
                  <strong class="mono">${escapeHtml(h.name)} ${isSessionHost ? '(当前 Session)' : ''}</strong>
                  <span class="chip chip-muted">采集中…</span>
                </div>
              </button>
            `
          }

          if (!snap.ok) {
            return `
              <button class="host-card" data-drill-host="${escapeHtml(h.id)}" type="button">
                <div class="host-card-head">
                  <strong class="mono">${escapeHtml(h.name)}</strong>
                  <span class="chip chip-danger">离线</span>
                </div>
                <div class="kpi-sub mono">${escapeHtml(snap.error || '无法连接')}</div>
              </button>
            `
          }

          const worstDisk = (snap.disks || []).reduce((acc, d) => (!acc || d.percent > acc.percent ? d : acc), null)
          const zombies = snap.processes?.zombies ?? 0
          const gpu = (snap.gpus || [])[0]
          const cpuTone = levelClass(snap.cpu?.percent, 75, 90)
          const memTone = levelClass(snap.memory?.percent, cfg.memWarnPercent, Math.min(95, cfg.memWarnPercent + 7))
          const diskTone = worstDisk
            ? levelClass(worstDisk.percent, cfg.diskWarnPercent, Math.min(95, cfg.diskWarnPercent + 10))
            : 'ok'

          return `
            <button class="host-card" data-drill-host="${escapeHtml(h.id)}" type="button">
              <div class="host-card-head">
                <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                  <span class="live-dot" style="width:7px;height:7px;"></span>
                  <strong class="mono">${escapeHtml(h.name)}</strong>
                  ${isSessionHost ? `<span class="chip chip-ok">Session</span>` : ''}
                  ${gpu ? `<span class="chip chip-muted mono">GPU ${gpu.utilizationPct ?? '—'}%</span>` : ''}
                </div>
                <div style="display:flex;align-items:center;gap:6px;">
                  ${renderSparkline(hist.map((p) => p.cpuPct), '--em-cpu', 54, 18)}
                  <span class="chip chip-muted mono">${snap.latencyMs}ms</span>
                </div>
              </div>
              <div class="host-card-metrics">
                <div class="mini-metric">
                  <span class="mini-metric-label">CPU</span>
                  <span class="mini-metric-val mono ${cpuTone ? `tone-${cpuTone}` : ''}">${snap.cpu?.percent !== null && snap.cpu?.percent !== undefined ? `${snap.cpu.percent.toFixed(0)}%` : '—'}</span>
                </div>
                <div class="mini-metric">
                  <span class="mini-metric-label">内存</span>
                  <span class="mini-metric-val mono ${memTone ? `tone-${memTone}` : ''}">${snap.memory ? `${snap.memory.percent.toFixed(0)}%` : '—'}</span>
                </div>
                <div class="mini-metric">
                  <span class="mini-metric-label">磁盘 ${worstDisk ? escapeHtml(worstDisk.mount) : ''}</span>
                  <span class="mini-metric-val mono ${diskTone ? `tone-${diskTone}` : ''}">${worstDisk ? `${worstDisk.percent}%` : '—'}</span>
                </div>
                <div class="mini-metric">
                  <span class="mini-metric-label">${snap.docker?.available ? 'Docker / Z' : '僵尸进程'}</span>
                  <span class="mini-metric-val mono ${zombies >= cfg.zombieWarnCount ? 'tone-danger' : ''}">${snap.docker?.available ? `${snap.docker.running}↑ / ${zombies}Z` : `${zombies}Z`}</span>
                </div>
              </div>
            </button>
          `
        })
        .join('')}
    </div>
    <div class="footer-meta mono">
      <span>点击任意主机卡片查看详细曲线、分区与进程表</span>
      <span>每 ${cfg.pollIntervalSec}s 刷新</span>
    </div>
  `
}

function render(state) {
  currentState = state

  // Update mode buttons
  for (const btn of modeButtons) {
    btn.classList.toggle('active', btn.dataset.mode === state.mode)
  }

  // Update host dropdown
  const prevVal = hostSelect.value
  hostSelect.innerHTML = state.hosts
    .map((h) => {
      const tag = h.id === 'local' ? '本机' : h.connected ? '已连接' : '未连接'
      const sel = h.id === state.effectiveHostId ? 'selected' : ''
      return `<option value="${escapeHtml(h.id)}" ${sel}>${escapeHtml(h.name)} (${tag})</option>`
    })
    .join('')
  if (state.hosts.some((h) => h.id === state.effectiveHostId)) {
    hostSelect.value = state.effectiveHostId
  } else if (prevVal) {
    hostSelect.value = prevVal
  }
  hostSelect.disabled = state.mode === 'overview'

  // Live dot & latency
  const activeSnap = state.snapshots[state.effectiveHostId]
  liveDot.className = `live-dot ${state.paused ? 'paused' : activeSnap && !activeSnap.ok ? 'error' : ''}`
  latencyBadge.textContent = state.paused
    ? '已暂停'
    : activeSnap?.ok
      ? `${activeSnap.latencyMs}ms · ${state.settings.pollIntervalSec}s`
      : '连接中'
  pauseBtn.textContent = state.paused ? '继续' : '暂停'

  // Session context ribbon
  const wsLabel = state.session.displayName
    ? `${state.session.displayName} → ${state.session.resolvedHostName}`
    : `本机 (${state.session.resolvedHostName})`
  const showBackToAuto = state.mode !== 'auto'
  sessionBar.innerHTML = `
    <span class="session-left">当前 Session: <strong class="mono">${escapeHtml(wsLabel)}</strong></span>
    ${showBackToAuto ? `<button id="backToAutoBtn" class="session-link" type="button">切回跟随</button>` : `<span class="mono">自动跟随中</span>`}
  `
  const backBtn = document.getElementById('backToAutoBtn')
  if (backBtn) {
    backBtn.addEventListener('click', () => {
      void setTarget('auto')
    })
  }

  // Main body
  contentEl.innerHTML = state.mode === 'overview' ? renderOverview(state) : renderSingleHost(state)

  // Wire dynamic event listeners (no inline onclick)
  for (const btn of contentEl.querySelectorAll('.proc-sort-btn')) {
    btn.addEventListener('click', () => {
      procSort = btn.dataset.sort === 'mem' ? 'mem' : 'cpu'
      if (currentState) render(currentState)
    })
  }
  for (const card of contentEl.querySelectorAll('[data-drill-host]')) {
    card.addEventListener('click', () => {
      const targetId = card.dataset.drillHost
      if (targetId) void setTarget('single', targetId)
    })
  }
}

async function setTarget(mode, hostId) {
  try {
    const payload = hostId ? { mode, hostId } : { mode }
    const next = await window.orca.plugin.request('monitor.setTarget', payload)
    render(next)
  } catch (err) {
    contentEl.innerHTML = `<div class="alert-banner danger">切换目标失败：${escapeHtml(err?.message || String(err))}</div>`
  }
}

async function doRefresh() {
  if (refreshing) return
  refreshing = true
  refreshBtn.disabled = true
  refreshBtn.textContent = '刷新中…'
  try {
    const next = await window.orca.plugin.request('monitor.refresh', { rediscover: true })
    render(next)
  } catch (err) {
    contentEl.innerHTML = `<div class="alert-banner danger">刷新失败：${escapeHtml(err?.message || String(err))}</div>`
  } finally {
    refreshing = false
    refreshBtn.disabled = false
    refreshBtn.textContent = '刷新'
  }
}

// Static control listeners
for (const btn of modeButtons) {
  btn.addEventListener('click', () => {
    const nextMode = btn.dataset.mode
    if (!nextMode) return
    const hostId = nextMode === 'single' ? hostSelect.value || currentState?.effectiveHostId : undefined
    void setTarget(nextMode, hostId)
  })
}

hostSelect.addEventListener('change', () => {
  const hostId = hostSelect.value
  if (hostId) void setTarget('single', hostId)
})

refreshBtn.addEventListener('click', () => {
  void doRefresh()
})

pauseBtn.addEventListener('click', async () => {
  if (!currentState) return
  const next = await window.orca.plugin.request('monitor.setPaused', {
    paused: !currentState.paused
  })
  render(next)
})

// Listen to live worker pushes & theme updates
window.orca.plugin.on('monitor.update', (state) => {
  render(state)
})

window.orca.on('theme', () => {
  // CSS variables update automatically; re-render ensures SVG strokes pick up any scheme changes
  if (currentState) render(currentState)
})

// Initial load
window.orca.plugin
  .request('monitor.getState')
  .then((state) => render(state))
  .catch((err) => {
    contentEl.innerHTML = `<div class="alert-banner danger">初始化监控面板失败：${escapeHtml(err?.message || String(err))}</div>`
  })
