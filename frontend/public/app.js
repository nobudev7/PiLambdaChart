/**
 * PiLambdaChart Dashboard — app.js v2
 *
 * Layout: Device selector + Year/Month navigator in sidebar.
 * Main content: month view — all days descending, each day shows
 * all available metric charts as a tile grid.
 *
 * On first load: auto-selects the first device with data and the
 * most recent month, so charts appear immediately.
 *
 * Configuration:
 *   DATA_BASE_URL — Base URL where output assets (file-list.json, metadata.json,
 *                   chart PNGs, and JSON sidecars) are fetched from.
 *
 *   Why it's needed:
 *     • Same-Origin (Default): When index.html lives alongside /output (local dev or
 *       standard S3 deployment), DATA_BASE_URL defaults to 'output'.
 *     • Decoupled/Cross-Origin: If index.html is hosted on a different domain/server
 *       than your S3/CloudFront chart assets, configure DATA_BASE_URL to point to
 *       the remote asset URL.
 *
 *   How to set:
 *     • Default:          Leave unset (defaults to relative 'output')
 *     • HTML Meta Tag:    <meta name="data-base-url" content="https://d123.cloudfront.net/output">
 *     • JS Window Var:    window.PILAMBDACHART_BASE_URL = 'https://d123.cloudfront.net/output';
 */

/* ── Configuration ──────────────────────────────────────────────── */
const DATA_BASE_URL = (() => {
  if (typeof window.PILAMBDACHART_BASE_URL === 'string') return window.PILAMBDACHART_BASE_URL;
  const meta = document.querySelector('meta[name="data-base-url"]');
  if (meta) return meta.content.replace(/\/$/, '');
  return 'output';
})();

const DEFAULT_TIMEZONE = (() => {
  if (typeof window.PILAMBDACHART_DEFAULT_TIMEZONE === 'string') return window.PILAMBDACHART_DEFAULT_TIMEZONE;
  const meta = document.querySelector('meta[name="default-timezone"]');
  if (meta && meta.content) return meta.content;
  return 'America/New_York';
})();

/** Returns the IANA timezone configured for a specific device. */
function getDeviceTimezone(devId) {
  return (DEVICE_META[devId] && DEVICE_META[devId].timezone) || DEFAULT_TIMEZONE;
}

/** Formats a Date into YYYY-MM-DD within a target IANA timezone using Intl. */
function getDateStrInTimezone(date, timeZone) {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || DEFAULT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const y = parts.find(p => p.type === 'year').value;
    const m = parts.find(p => p.type === 'month').value;
    const d = parts.find(p => p.type === 'day').value;
    return `${y}-${m}-${d}`;
  } catch (err) {
    return toLocalDateStr(date);
  }
}

/** Computes todayStr and yesterdayStr relative to the device's timezone. */
function getDeviceTodayYesterday(devId) {
  const tz = getDeviceTimezone(devId);
  const now = new Date();
  const todayStr = getDateStrInTimezone(now, tz);

  // Subtracting 1 UTC day from today's calendar date is immune to DST hour shifts
  const [y, m, d] = todayStr.split('-').map(Number);
  const prevDate = new Date(Date.UTC(y, m - 1, d - 1));
  const yesterdayStr = prevDate.toISOString().slice(0, 10);

  return { todayStr, yesterdayStr, timeZone: tz };
}

/* ── Auto-refresh cadence ───────────────────────────────────────── */
const AUTO_REFRESH_RESUME_GAP_MS = 30 * 1000;     // Min gap between resume-triggered refreshes
const AUTO_REFRESH_POLL_MS       = 5 * 60 * 1000; // Foreground refresh interval (matches 5-min Lambda)
const AUTO_REFRESH_TICK_MS       = 60 * 1000;     // Wall-clock check interval while tab is visible

/* ── Metric metadata (populated dynamically from DynamoDB metadata) ── */
const METRIC_META = {};

/* ── Device metadata (populated dynamically from DynamoDB metadata) ── */
const DEVICE_META = {};

/* ── State ──────────────────────────────────────────────────────── */
const state = {
  fileTree:       null,   // parsed file-list.json
  deviceId:       null,   // currently selected device ID string
  selectedYearMo: null,   // currently selected "YYYY/MM"
  lastRefreshMs:  0,      // timestamp of most recent successful load/refresh
  isRefreshing:   false,  // prevents overlapping refresh cycles
  activeModal:    null,   // active lightbox modal metadata while open
};

/* ── DOM refs ───────────────────────────────────────────────────── */
const $ = id => document.getElementById(id);
const els = {
  sidebar:        $('sidebar'),
  sidebarToggle:  $('sidebar-toggle'),
  mobileToggle:   $('mobile-toggle'),
  sidebarOverlay: $('sidebar-overlay'),
  deviceList:     $('device-list'),
  historyLabel:   $('history-label'),
  monthList:      $('month-list'),
  monthBadge:     $('month-badge'),
  refreshBtn:     $('refresh-btn'),
  mainLoading:    $('main-loading'),
  monthView:      $('month-view'),
  contentFooter:  $('content-footer'),
  badgeDot:       $('badge-dot'),
  sidebarFooterText: $('sidebar-footer-text'),
};

function appendCacheBust(url, token) {
  if (!token && token !== 0) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_t=${encodeURIComponent(token)}`;
}

async function fetchMetadata(cacheBust = null) {
  try {
    const url = cacheBust
      ? appendCacheBust(`${DATA_BASE_URL}/metadata.json`, cacheBust)
      : `${DATA_BASE_URL}/metadata.json`;
    const metaResp = await fetch(url, cacheBust ? { cache: 'no-store' } : undefined);
    if (!metaResp.ok) return false;
    const metaData = await metaResp.json();
    if (metaData && metaData.metrics) {
      Object.entries(metaData.metrics).forEach(([id, m]) => {
        METRIC_META[id] = {
          name: m.name,
          unit: m.unit || '',
          icon: m.icon || '📊',
          minYRange: m.minYRange
        };
      });
    }
    if (metaData && metaData.devices) {
      Object.entries(metaData.devices).forEach(([id, d]) => {
        DEVICE_META[id] = {
          name: d.name || '',
          location: d.location || '',
          timezone: d.timezone || DEFAULT_TIMEZONE
        };
      });
    }
    return true;
  } catch (ignored) {
    return false;
  }
}

async function fetchFileList(cacheBust = null) {
  const url = cacheBust
    ? appendCacheBust(`${DATA_BASE_URL}/file-list.json`, cacheBust)
    : `${DATA_BASE_URL}/file-list.json`;
  const resp = await fetch(url, cacheBust ? { cache: 'no-store' } : undefined);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

/* ════════════════════════════════════════════════════════════════
   BOOTSTRAP
════════════════════════════════════════════════════════════════ */
async function init() {
  setupSidebar();
  setupChartModal();
  setupAutoRefresh();
  setupDemoBanner();

  // Fetch global metadata.json registry if present
  await fetchMetadata();

  try {
    state.fileTree = await fetchFileList();
    buildDeviceList();
    autoSelectFirst();
    state.lastRefreshMs = Date.now();
  } catch (err) {
    els.deviceList.innerHTML =
      `<div class="sidebar-loading" style="color:hsl(38,90%,58%)">
         <span>⚠️</span>
         <span style="white-space:normal;font-size:0.78rem">
           Could not load file-list.json<br>
           <span style="color:var(--text-muted)">${err.message}</span>
         </span>
       </div>`;
    showFooter();
    console.error('file-list.json error:', err);
  }
}

/* ════════════════════════════════════════════════════════════════
   DEVICE STATUS & CALCULATIONS
   - Green (<=10m):  Online
   - Amber (<=1h):   Recent
   - Red (>1h/None): Offline
════════════════════════════════════════════════════════════════ */
function calculateDeviceStatus(devId) {
  if (!state.fileTree || !state.fileTree[devId]) {
    return { stateClass: 'status-red', label: 'Offline', lastUpdatedStr: 'No Data' };
  }

  const metricsMap = state.fileTree[devId];
  let maxDateStr = null; // YYYYMMDD
  let maxFileKey = null;

  Object.values(metricsMap).forEach(yearsMap => {
    Object.values(yearsMap).forEach(monthsMap => {
      Object.values(monthsMap).forEach(files => {
        files.forEach(fileKey => {
          const match = fileKey.match(/(\d{8})\.png$/);
          if (match && (!maxDateStr || match[1] > maxDateStr)) {
            maxDateStr = match[1];
            maxFileKey = fileKey;
          }
        });
      });
    });
  });

  if (!maxDateStr) {
    return { stateClass: 'status-red', label: 'Offline', lastUpdatedStr: 'No Data' };
  }

  const year = parseInt(maxDateStr.substring(0, 4), 10);
  const month = parseInt(maxDateStr.substring(4, 6), 10) - 1;
  const day = parseInt(maxDateStr.substring(6, 8), 10);
  let latestMs = new Date(year, month, day).getTime();
  let timeStr = null;

  if (maxFileKey) {
    const jsonUrl = `${DATA_BASE_URL}/${maxFileKey.replace(/\.png$/, '.json')}`;
    const sidecar = jsonCache.get(jsonUrl);
    if (sidecar && sidecar.points && sidecar.points.length > 0) {
      const lastPt = sidecar.points[sidecar.points.length - 1];
      if (lastPt && lastPt.epochMs) {
        latestMs = lastPt.epochMs;
      }
      if (lastPt && lastPt.time) {
        timeStr = lastPt.time;
      }
    }
  }

  const pad = n => String(n).padStart(2, '0');
  const formattedDate = `${maxDateStr.substring(0, 4)}/${maxDateStr.substring(4, 6)}/${maxDateStr.substring(6, 8)}`;
  let formattedTime = timeStr;
  if (!formattedTime) {
    const dt = new Date(latestMs);
    formattedTime = (dt.getHours() === 0 && dt.getMinutes() === 0 ? '' : `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`);
  }
  const lastUpdatedStr = formattedTime ? `${formattedDate} ${formattedTime}` : formattedDate;

  const diffMinutes = (Date.now() - latestMs) / (1000 * 60);

  let stateClass = 'status-red';
  let label = 'Offline';

  if (diffMinutes <= 10) {
    stateClass = 'status-green';
    label = 'Online';
  } else if (diffMinutes <= 60) {
    stateClass = 'status-amber';
    label = 'Recent';
  }

  return { stateClass, label, lastUpdatedStr };
}

function getDeviceDisplayName(devId) {
  const meta = DEVICE_META[devId];
  return meta && meta.name ? `Device ${devId} - ${meta.name}` : `Device ${devId}`;
}

function updateSidebarFooter(devId) {
  if (!els.badgeDot || !els.sidebarFooterText) return;
  const status = calculateDeviceStatus(devId);
  const tz = getDeviceTimezone(devId);
  els.badgeDot.className = `badge-dot ${status.stateClass}`;
  const fullText = `${getDeviceDisplayName(devId)} — ${status.lastUpdatedStr} (${tz})`;
  els.sidebarFooterText.textContent = fullText;
  els.sidebarFooterText.title = fullText;
}

function updateDeviceListItem(devId) {
  const btn = document.getElementById(`dev-btn-${devId}`);
  if (!btn) return;
  const status = calculateDeviceStatus(devId);
  const dot = btn.querySelector('.device-btn-dot');
  const statusText = btn.querySelector('.device-btn-status');
  if (dot) dot.className = `device-btn-dot ${status.stateClass}`;
  if (statusText) statusText.textContent = status.label;
}

function updateDeviceStatusUI(devId) {
  updateDeviceListItem(devId);
  if (state.deviceId === devId || !state.deviceId) {
    updateSidebarFooter(devId || state.deviceId);
  }
}

function getLatestFileKeyForDevice(devId) {
  if (!state.fileTree || !state.fileTree[devId]) return null;
  const metricsMap = state.fileTree[devId];
  let maxDateStr = null;
  let maxFileKey = null;

  Object.values(metricsMap).forEach(yearsMap => {
    Object.values(yearsMap).forEach(monthsMap => {
      Object.values(monthsMap).forEach(files => {
        files.forEach(fileKey => {
          const match = fileKey.match(/(\d{8})\.png$/);
          if (match && (!maxDateStr || match[1] > maxDateStr)) {
            maxDateStr = match[1];
            maxFileKey = fileKey;
          }
        });
      });
    });
  });
  return maxFileKey;
}

/* ════════════════════════════════════════════════════════════════
   SIDEBAR — DEVICE LIST
════════════════════════════════════════════════════════════════ */
function buildDeviceList() {
  const deviceIds = Object.keys(state.fileTree).sort((a, b) => +a - +b);

  if (deviceIds.length === 0) {
    els.deviceList.innerHTML =
      '<div class="sidebar-loading"><span>No devices found.</span></div>';
    return;
  }

  els.deviceList.innerHTML = '';
  deviceIds.forEach(devId => {
    const status = calculateDeviceStatus(devId);
    const btn = document.createElement('button');
    btn.className = 'device-btn';
    btn.id = `dev-btn-${devId}`;
    btn.dataset.deviceId = devId;
    btn.innerHTML =
      `<span class="device-btn-dot ${status.stateClass}"></span>
       <span class="device-btn-label">${getDeviceDisplayName(devId)}</span>
       <span class="device-btn-status">${status.label}</span>`;
    btn.addEventListener('click', () => selectDevice(devId));
    els.deviceList.appendChild(btn);

    // Asynchronously pre-fetch latest sidecar JSON to ensure exact timestamp accuracy
    const maxKey = getLatestFileKeyForDevice(devId);
    if (maxKey) {
      const jsonUrl = `${DATA_BASE_URL}/${maxKey.replace(/\.png$/, '.json')}`;
      fetchChartJson(jsonUrl).then(() => {
        updateDeviceStatusUI(devId);
      });
    }
  });
}

/* ════════════════════════════════════════════════════════════════
   URL PARAMETER SUPPORT
   Supported params: ?device=2&year=2026&month=08&day=03
   All params are optional — falls back to auto-select-first.
════════════════════════════════════════════════════════════════ */
function parseUrlParams() {
  const params = new URLSearchParams(window.location.search);
  return {
    device: params.get('device'),
    year:   params.get('year'),
    month:  params.get('month'),
    day:    params.get('day'),
  };
}

/** Sync current device + year/month selection into the URL query string. */
function updateUrlState() {
  const params = new URLSearchParams();
  if (state.deviceId) params.set('device', state.deviceId);
  if (state.selectedYearMo) {
    const [yr, mo] = state.selectedYearMo.split('/');
    params.set('year', yr);
    params.set('month', mo);
  }
  const qs = params.toString();
  const newUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  history.replaceState(null, '', newUrl);
}

/* ════════════════════════════════════════════════════════════════
   AUTO-SELECT: from URL params or first device + most recent month
════════════════════════════════════════════════════════════════ */
function autoSelectFirst() {
  const deviceIds = Object.keys(state.fileTree).sort((a, b) => +a - +b);
  if (deviceIds.length === 0) { showFooter(); return; }

  const urlParams = parseUrlParams();

  // Pick device from URL or default to the first
  const targetDevice = urlParams.device && deviceIds.includes(urlParams.device)
    ? urlParams.device
    : deviceIds[0];

  // Store URL-requested year/month/day for use after rendering
  if (urlParams.year && urlParams.month) {
    state._urlYearMonth = `${urlParams.year}/${urlParams.month.padStart(2, '0')}`;
  }
  if (urlParams.day) {
    state._urlDay = urlParams.day.padStart(2, '0');
  }

  selectDevice(targetDevice, /* initial */ true);
}

/* ════════════════════════════════════════════════════════════════
   SELECT DEVICE
════════════════════════════════════════════════════════════════ */
function selectDevice(devId, initial = false) {
  state.deviceId = devId;

  // Sync selection into the URL
  updateUrlState();

  // Update active state
  document.querySelectorAll('.device-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`dev-btn-${devId}`)?.classList.add('active');

  updateSidebarFooter(devId);

  // Build year/month navigator for this device
  const months = getDeviceMonths(devId); // descending ["2026/07", "2026/06", ...]

  els.historyLabel.style.display = '';
  els.monthList.innerHTML = '';

  if (months.length === 0) {
    els.monthList.innerHTML =
      '<div class="sidebar-loading"><span style="font-size:0.78rem">No data for this device.</span></div>';
    showFooter();
    return;
  }

  months.forEach((ym, idx) => {
    const [yr, mo] = ym.split('/');
    const label = formatYearMonth(yr, mo);
    const btn = document.createElement('button');
    btn.className = 'month-btn';
    btn.id = `month-btn-${ym.replace('/', '-')}`;
    btn.dataset.yearmo = ym;
    btn.innerHTML =
      `<span class="month-btn-dot"></span>
       <span class="month-btn-label">${label}</span>`;
    btn.addEventListener('click', () => selectYearMonth(ym));
    els.monthList.appendChild(btn);
  });

  // Select month from URL params or default to most recent
  let targetMonth = months[0];
  if (state._urlYearMonth && months.includes(state._urlYearMonth)) {
    targetMonth = state._urlYearMonth;
  }
  delete state._urlYearMonth;
  selectYearMonth(targetMonth);

  if (window.innerWidth <= 860 && !initial) closeMobileSidebar();
}

/* ════════════════════════════════════════════════════════════════
   SELECT YEAR/MONTH
════════════════════════════════════════════════════════════════ */
function selectYearMonth(ym) {
  state.selectedYearMo = ym;
  const [yr, mo] = ym.split('/');

  // Sync selection into the URL
  updateUrlState();

  // Update active state in month list
  document.querySelectorAll('.month-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`month-btn-${ym.replace('/', '-')}`)?.classList.add('active');

  // Update topbar badge
  els.monthBadge.textContent = formatYearMonth(yr, mo);

  // Hide footer, show loading
  hideFooter();
  els.mainLoading.classList.remove('hidden');
  els.monthView.innerHTML = '';

  // Small delay so the spinner is visible before heavy DOM work
  requestAnimationFrame(() => renderMonthView(yr, mo));
}

/* ════════════════════════════════════════════════════════════════
   RENDER MONTH VIEW
════════════════════════════════════════════════════════════════ */
function getRecentDatesSet(deviceId, year, month) {
  const { todayStr, yesterdayStr } = getDeviceTodayYesterday(deviceId);
  const recent = new Set([todayStr, yesterdayStr]);
  const months = getDeviceMonths(deviceId);
  if (months.length > 0 && months[0] === `${year}/${month}`) {
    const dates = getDatesInMonth(deviceId, year, month);
    if (dates.length > 0) recent.add(dates[0]);
  }
  return recent;
}

function renderMonthView(year, month, options = {}) {
  const { deviceId } = state;
  const cacheBust = options.cacheBust ?? null;
  const dates = getDatesInMonth(deviceId, year, month); // descending

  els.mainLoading.classList.add('hidden');

  if (dates.length === 0) {
    els.monthView.innerHTML =
      `<div style="text-align:center;padding:60px 0;color:var(--text-muted);font-size:0.88rem">
         No charts for ${formatYearMonth(year, month)} yet.
       </div>`;
    return;
  }

  els.monthView.innerHTML = '';

  // Calculate Today / Yesterday strings relative to device timezone
  const { todayStr, yesterdayStr, timeZone } = getDeviceTodayYesterday(deviceId);
  const recentDates = cacheBust ? getRecentDatesSet(deviceId, year, month) : null;

  dates.forEach(dateStr => {
    const metricIds = getMetricsForDate(deviceId, dateStr, year, month);
    if (metricIds.length === 0) return;

    const dateCacheBust = (recentDates && recentDates.has(dateStr)) ? cacheBust : null;
    const card = buildDayCard(deviceId, dateStr, metricIds, todayStr, yesterdayStr, timeZone, dateCacheBust);
    els.monthView.appendChild(card);
  });

  // Scroll to a specific day card if requested via URL ?day= param
  if (state._urlDay) {
    const targetDate = `${year}-${month}-${state._urlDay}`;
    delete state._urlDay;
    requestAnimationFrame(() => {
      const target = els.monthView.querySelector(`.day-card[data-date="${targetDate}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

/* ════════════════════════════════════════════════════════════════
   JSON DATA SIDECAR FETCH & CACHE
════════════════════════════════════════════════════════════════ */
const jsonCache = new Map();

async function fetchChartJson(url, options = {}) {
  const force = Boolean(options.force);
  const cacheBust = options.cacheBust ?? null;

  if (!force && jsonCache.has(url)) return jsonCache.get(url);
  try {
    const fetchUrl = cacheBust ? appendCacheBust(url, cacheBust) : url;
    const resp = await fetch(fetchUrl, force ? { cache: 'no-store' } : undefined);
    if (!resp.ok) return null;
    const data = await resp.json();
    jsonCache.set(url, data);
    if (data && data.deviceId) {
      if (data.timezone && DEVICE_META[data.deviceId]) {
        DEVICE_META[data.deviceId].timezone = data.timezone;
      }
      updateDeviceStatusUI(data.deviceId);
    } else if (state.deviceId) {
      if (data.timezone && DEVICE_META[state.deviceId]) {
        DEVICE_META[state.deviceId].timezone = data.timezone;
      }
      updateDeviceStatusUI(state.deviceId);
    }

    if (data && data.metricId && data.metricName) {
      if (!METRIC_META[data.metricId] || !METRIC_META[data.metricId].icon || METRIC_META[data.metricId].icon === '📊') {
        METRIC_META[data.metricId] = {
          name: data.metricName,
          unit: data.unit || '',
          icon: data.icon || (METRIC_META[data.metricId]?.icon) || '📊'
        };
      }
    }

    return data;
  } catch (err) {
    return null;
  }
}

/* ── Build one day card ─────────────────────────────────────────── */
function buildDayCard(deviceId, dateStr, metricIds, todayStr, yesterdayStr, timeZone, cacheBust = null) {
  const card = document.createElement('div');
  card.className = 'day-card';
  card.dataset.date = dateStr;

  // Header row
  const header = document.createElement('div');
  header.className = 'day-header';

  const dateLabel = document.createElement('span');
  dateLabel.className = 'day-date';

  const [y, m, d] = dateStr.split('-').map(Number);
  const dateObj = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = dateObj.getUTCDay(); // 0=Sun, 6=Sat
  const dowText = dateObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const dowClass = dayOfWeek === 0 ? 'day-dow-sun' : dayOfWeek === 6 ? 'day-dow-sat' : 'day-dow-weekday';

  dateLabel.innerHTML =
    `${formatDate(dateStr)} <span class="day-dow-wrap">( <span class="${dowClass}">${dowText}</span> )</span>`;

  header.appendChild(dateLabel);

  // Today / Yesterday tag
  if (dateStr === todayStr) {
    const tag = document.createElement('span');
    tag.className = 'day-tag';
    tag.textContent = 'Today';
    tag.title = timeZone ? `Today (${timeZone})` : 'Today';
    header.appendChild(tag);
  } else if (dateStr === yesterdayStr) {
    const tag = document.createElement('span');
    tag.className = 'day-tag';
    tag.textContent = 'Yesterday';
    tag.title = timeZone ? `Yesterday (${timeZone})` : 'Yesterday';
    header.appendChild(tag);
  }

  const divider = document.createElement('div');
  divider.className = 'day-divider';
  header.appendChild(divider);

  card.appendChild(header);

  // Tile grid
  const cols = metricIds.length === 1 ? 1 : 2;
  const tilesGrid = document.createElement('div');
  tilesGrid.className = 'chart-tiles';
  tilesGrid.style.setProperty('--tile-cols', cols);

  const yStr = dateStr.slice(0, 4), mStr = dateStr.slice(5, 7), dStr = dateStr.slice(8, 10);
  const tilesList = [];

  metricIds.forEach(metId => {
    const meta = METRIC_META[metId] || { name: `Metric ${metId}`, unit: '', icon: '📊' };
    const imgUrl = `${DATA_BASE_URL}/${deviceId}/${metId}/${yStr}/${mStr}/${metId}-${yStr}${mStr}${dStr}.png`;
    const jsonUrl = `${DATA_BASE_URL}/${deviceId}/${metId}/${yStr}/${mStr}/${metId}-${yStr}${mStr}${dStr}.json`;

    const tile = document.createElement('div');
    tile.className = 'chart-tile';
    tile.dataset.metId = metId;
    tile.dataset.imgUrl = imgUrl;
    tile.dataset.jsonUrl = jsonUrl;
    tile.dataset.dateStr = dateStr;
    tile._meta = meta;

    tile.innerHTML =
      `<div class="tile-header">
         <span>${meta.icon}</span>
         <span class="tile-metric-name">${meta.name}</span>
       </div>
       <div class="tile-img-wrapper" id="tile-wrap-${deviceId}-${metId}-${yStr}${mStr}${dStr}">
         <div class="tile-placeholder">
           <div class="spinner spinner-sm"></div>
         </div>
         <img class="tile-img loading"
              alt="${meta.name} chart for ${dateStr}"
              loading="lazy" />
         <div class="crosshair-line"></div>
         <div class="crosshair-dot"></div>
         <div class="chart-tooltip"></div>
       </div>`;

    tilesGrid.appendChild(tile);
    tilesList.push({ tile, metId, meta, imgUrl, jsonUrl });

    // Click tile to enlarge/expand chart to browser window size
    tile.addEventListener('click', () => {
      const imgEl = tile.querySelector('.tile-img');
      if (imgEl.src && !imgEl.classList.contains('loading')) {
        const titleText = `${getDeviceDisplayName(deviceId)} · ${meta.name} — ${formatDate(dateStr)} <span class="day-dow-wrap">( <span class="${dowClass}">${dowText}</span> )</span>`;
        openChartModal(imgEl.src, jsonUrl, titleText, meta, imgUrl, dateStr);
      }
    });

    // Load the image using a detached Image() to avoid caching issues
    const imgEl = tile.querySelector('.tile-img');
    const placeholder = tile.querySelector('.tile-placeholder');
    const initialImgUrl = cacheBust ? appendCacheBust(imgUrl, cacheBust) : imgUrl;
    const loader = new Image();
    loader.onload = () => {
      imgEl.src = initialImgUrl;
      imgEl.classList.remove('loading');
      placeholder.style.display = 'none';
    };
    loader.onerror = () => {
      placeholder.innerHTML =
        `<span class="tile-error">Chart not available</span>`;
    };
    loader.src = initialImgUrl;

    // Fetch JSON sidecar
    fetchChartJson(jsonUrl, cacheBust ? { force: true, cacheBust } : {}).then(data => {
      if (data) tile.chartData = data;
    });
  });

  // Attach synchronized mouse tracking across tiles in day card
  const handlePointerMove = e => {
    const hoveredTile = e.target.closest('.chart-tile');
    if (!hoveredTile || !hoveredTile.chartData) return;

    const data = hoveredTile.chartData;
    const points = data.points;
    const plotArea = data.plotArea;
    if (!points || points.length === 0 || !plotArea) return;

    const imgEl = hoveredTile.querySelector('.tile-img');
    if (!imgEl || imgEl.classList.contains('loading')) return;

    const imgRect = imgEl.getBoundingClientRect();
    const plotLeftPx = imgRect.left + imgRect.width * (plotArea.x / plotArea.imageWidth);
    const plotWidthPx = imgRect.width * (plotArea.width / plotArea.imageWidth);

    if (plotWidthPx <= 0) return;

    let relX = (e.clientX - plotLeftPx) / plotWidthPx;
    relX = Math.max(0, Math.min(1, relX));

    const minTimeMs = points[0].epochMs;
    const maxTimeMs = points[points.length - 1].epochMs;
    const targetTimeMs = minTimeMs + relX * (maxTimeMs - minTimeMs);

    tilesList.forEach(({ tile, meta }) => {
      updateTileCrosshair(tile, targetTimeMs, meta);
    });
  };

  const handlePointerLeave = () => {
    tilesList.forEach(({ tile }) => {
      hideTileCrosshair(tile);
    });
  };

  card.addEventListener('mousemove', handlePointerMove);
  card.addEventListener('mouseleave', handlePointerLeave);

  card.appendChild(tilesGrid);
  return card;
}

function updateTileCrosshair(tile, targetTimeMs, meta) {
  const data = tile.chartData;
  if (!data || !data.points || data.points.length === 0 || !data.plotArea) {
    hideTileCrosshair(tile);
    return;
  }

  const wrapper = tile.querySelector('.tile-img-wrapper');
  const imgEl = tile.querySelector('.tile-img');
  const lineEl = tile.querySelector('.crosshair-line');
  const dotEl = tile.querySelector('.crosshair-dot');
  const ttEl = tile.querySelector('.chart-tooltip');

  if (!wrapper || !imgEl || imgEl.classList.contains('loading')) {
    hideTileCrosshair(tile);
    return;
  }

  const points = data.points;
  const plotArea = data.plotArea;
  const N = points.length;

  let bestPt = points[0];
  let bestIdx = 0;
  let minDiff = Math.abs(bestPt.epochMs - targetTimeMs);
  for (let i = 1; i < points.length; i++) {
    const diff = Math.abs(points[i].epochMs - targetTimeMs);
    if (diff < minDiff) {
      minDiff = diff;
      bestPt = points[i];
      bestIdx = i;
    }
  }

  const ptIndex = (bestPt.index !== undefined && bestPt.index !== null) ? bestPt.index : bestIdx;
  const ptFractionX = N > 1 ? (ptIndex / (N - 1)) : 0.5;

  const wrapperRect = wrapper.getBoundingClientRect();
  const imgRect = imgEl.getBoundingClientRect();

  const plotLeftPx = imgRect.left + imgRect.width * (plotArea.x / plotArea.imageWidth);
  const plotWidthPx = imgRect.width * (plotArea.width / plotArea.imageWidth);
  const plotTopPx = imgRect.top + imgRect.height * (plotArea.y / plotArea.imageHeight);
  const plotHeightPx = imgRect.height * (plotArea.height / plotArea.imageHeight);

  const lineX = (plotLeftPx - wrapperRect.left) + ptFractionX * plotWidthPx;

  let valRatio = 0.5;
  if (plotArea.yLowerBound !== undefined && plotArea.yUpperBound !== undefined && plotArea.yUpperBound > plotArea.yLowerBound) {
    valRatio = (bestPt.value - plotArea.yLowerBound) / (plotArea.yUpperBound - plotArea.yLowerBound);
  } else {
    let minVal = points[0].value;
    let maxVal = points[0].value;
    points.forEach(p => {
      if (p.value < minVal) minVal = p.value;
      if (p.value > maxVal) maxVal = p.value;
    });
    const valSpan = maxVal - minVal;
    valRatio = valSpan > 0 ? (bestPt.value - minVal) / valSpan : 0.5;
  }
  valRatio = Math.max(0, Math.min(1, valRatio));
  const dotY = (plotTopPx - wrapperRect.top) + (1 - valRatio) * plotHeightPx;

  if (lineEl) {
    lineEl.style.left = `${lineX}px`;
    lineEl.classList.add('active');
  }

  if (dotEl) {
    dotEl.style.left = `${lineX}px`;
    dotEl.style.top = `${dotY}px`;
    dotEl.classList.add('active');
  }

  if (ttEl) {
    const icon = meta.icon || '📊';
    const unit = data.unit || meta.unit || '';
    ttEl.innerHTML = `<div class="tt-time">${bestPt.time}</div><div class="tt-val"><span>${icon}</span><span>${bestPt.value} ${unit}</span></div>`;
    ttEl.style.left = `${lineX}px`;
    ttEl.style.top = `${dotY}px`;

    const wrapperWidth = wrapperRect.width;
    let transformX = '-50%';
    if (lineX > wrapperWidth - 95) {
      transformX = '-100%';
    } else if (lineX < 95) {
      transformX = '0%';
    }
    ttEl.style.transform = `translate(${transformX}, -125%)`;
    ttEl.classList.add('active');
  }
}

function hideTileCrosshair(tile) {
  tile.querySelector('.crosshair-line')?.classList.remove('active');
  tile.querySelector('.crosshair-dot')?.classList.remove('active');
  tile.querySelector('.chart-tooltip')?.classList.remove('active');
}

/* ════════════════════════════════════════════════════════════════
   CHART ENLARGE LIGHTBOX MODAL
════════════════════════════════════════════════════════════════ */
function setupChartModal() {
  const modal = $('chart-modal');
  const closeBtn = $('chart-modal-close');
  const wrapper = $('modal-img-wrapper');

  if (!modal) return;

  // Click on the modal backdrop (outside chart) to collapse back to normal size
  modal.addEventListener('click', closeChartModal);
  if (wrapper) {
    // Prevent tapping the chart image from closing the modal (allow crosshair interaction)
    wrapper.addEventListener('click', e => e.stopPropagation());
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', e => {
      e.stopPropagation();
      closeChartModal();
    });
  }

  // Keyboard Esc key to collapse
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modal.classList.contains('active')) {
      closeChartModal();
    }
  });
}

function openChartModal(imgSrc, jsonUrl, titleText, meta, canonicalImgUrl = null, dateStr = null) {
  const modal = $('chart-modal');
  const modalImg = $('chart-modal-img');
  const modalTitle = $('chart-modal-title');
  const wrapper = $('modal-img-wrapper');

  if (!modal || !modalImg || !wrapper) return;

  modalImg.src = imgSrc;
  if (modalTitle) modalTitle.innerHTML = titleText || '';

  // Clean previous crosshair elements
  wrapper.querySelectorAll('.crosshair-line, .crosshair-dot, .chart-tooltip').forEach(el => el.remove());

  const lineEl = document.createElement('div');
  lineEl.className = 'crosshair-line';
  const dotEl = document.createElement('div');
  dotEl.className = 'crosshair-dot';
  const ttEl = document.createElement('div');
  ttEl.className = 'chart-tooltip';

  wrapper.appendChild(lineEl);
  wrapper.appendChild(dotEl);
  wrapper.appendChild(ttEl);

  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';

  // Force reflow for smooth CSS opacity transition
  void modal.offsetWidth;
  modal.classList.add('active');
  modal.setAttribute('aria-hidden', 'false');

  const modalState = { data: null };
  state.activeModal = {
    imgUrl: canonicalImgUrl || imgSrc.split('?')[0],
    jsonUrl,
    dateStr,
    updateData: newData => {
      if (newData) modalState.data = newData;
    },
  };

  if (jsonUrl) {
    fetchChartJson(jsonUrl).then(data => {
      if (!data || !data.points || data.points.length === 0 || !data.plotArea) return;
      modalState.data = data;

      const handleModalMove = e => {
        e.stopPropagation();
        const activeData = modalState.data;
        if (!activeData || !activeData.points || activeData.points.length === 0 || !activeData.plotArea) return;

        const imgRect = modalImg.getBoundingClientRect();
        const wrapperRect = wrapper.getBoundingClientRect();
        const plotArea = activeData.plotArea;
        const points = activeData.points;
        const N = points.length;

        const plotLeftPx = imgRect.left + imgRect.width * (plotArea.x / plotArea.imageWidth);
        const plotWidthPx = imgRect.width * (plotArea.width / plotArea.imageWidth);
        const plotTopPx = imgRect.top + imgRect.height * (plotArea.y / plotArea.imageHeight);
        const plotHeightPx = imgRect.height * (plotArea.height / plotArea.imageHeight);

        if (plotWidthPx <= 0) return;

        let relX = (e.clientX - plotLeftPx) / plotWidthPx;
        relX = Math.max(0, Math.min(1, relX));

        const minTimeMs = points[0].epochMs;
        const maxTimeMs = points[points.length - 1].epochMs;
        const targetTimeMs = minTimeMs + relX * (maxTimeMs - minTimeMs);

        let bestPt = points[0];
        let bestIdx = 0;
        let minDiff = Math.abs(bestPt.epochMs - targetTimeMs);
        for (let i = 1; i < points.length; i++) {
          const diff = Math.abs(points[i].epochMs - targetTimeMs);
          if (diff < minDiff) {
            minDiff = diff;
            bestPt = points[i];
            bestIdx = i;
          }
        }

        const ptIndex = (bestPt.index !== undefined && bestPt.index !== null) ? bestPt.index : bestIdx;
        const ptFractionX = N > 1 ? (ptIndex / (N - 1)) : 0.5;
        const lineX = (plotLeftPx - wrapperRect.left) + ptFractionX * plotWidthPx;

        let valRatio = 0.5;
        if (plotArea.yLowerBound !== undefined && plotArea.yUpperBound !== undefined && plotArea.yUpperBound > plotArea.yLowerBound) {
          valRatio = (bestPt.value - plotArea.yLowerBound) / (plotArea.yUpperBound - plotArea.yLowerBound);
        } else {
          let minVal = points[0].value;
          let maxVal = points[0].value;
          points.forEach(p => {
            if (p.value < minVal) minVal = p.value;
            if (p.value > maxVal) maxVal = p.value;
          });
          const valSpan = maxVal - minVal;
          valRatio = valSpan > 0 ? (bestPt.value - minVal) / valSpan : 0.5;
        }
        valRatio = Math.max(0, Math.min(1, valRatio));
        const dotY = (plotTopPx - wrapperRect.top) + (1 - valRatio) * plotHeightPx;

        lineEl.style.left = `${lineX}px`;
        lineEl.classList.add('active');

        dotEl.style.left = `${lineX}px`;
        dotEl.style.top = `${dotY}px`;
        dotEl.classList.add('active');

        const icon = (meta && meta.icon) ? meta.icon : '📊';
        const unit = activeData.unit || (meta && meta.unit) || '';
        ttEl.innerHTML = `<div class="tt-time">${bestPt.time}</div><div class="tt-val"><span>${icon}</span><span>${bestPt.value} ${unit}</span></div>`;
        ttEl.style.left = `${lineX}px`;
        ttEl.style.top = `${dotY}px`;

        const wrapperWidth = wrapperRect.width;
        let transformX = '-50%';
        if (lineX > wrapperWidth - 110) {
          transformX = '-100%';
        } else if (lineX < 110) {
          transformX = '0%';
        }
        ttEl.style.transform = `translate(${transformX}, -125%)`;
        ttEl.classList.add('active');
      };

      const handleModalLeave = () => {
        lineEl.classList.remove('active');
        dotEl.classList.remove('active');
        ttEl.classList.remove('active');
      };

      wrapper.onmousemove = handleModalMove;
      wrapper.onmouseleave = handleModalLeave;

      // Touch support for mobile crosshairs (touch-and-drag to explore)
      const handleModalTouch = e => {
        e.preventDefault(); // prevent scroll & click-through
        const touch = e.touches[0];
        if (!touch) return;
        handleModalMove({ clientX: touch.clientX, clientY: touch.clientY, stopPropagation: () => {} });
      };
      wrapper.ontouchstart = handleModalTouch;
      wrapper.ontouchmove = handleModalTouch;
      // No touchend handler — crosshair stays visible at last position (sticky)
    });
  }
}

function closeChartModal() {
  const modal = $('chart-modal');
  if (!modal || !modal.classList.contains('active')) return;

  state.activeModal = null;
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';

  setTimeout(() => {
    if (!modal.classList.contains('active')) {
      modal.classList.add('hidden');
    }
  }, 260);
}

/* ════════════════════════════════════════════════════════════════
   DATA HELPERS
════════════════════════════════════════════════════════════════ */

/** All year/months with data for a device, sorted descending. */
function getDeviceMonths(deviceId) {
  const metricsMap = state.fileTree[deviceId] || {};
  const monthSet = new Set();
  Object.values(metricsMap).forEach(yearsMap => {
    Object.keys(yearsMap).forEach(yr => {
      Object.keys(yearsMap[yr]).forEach(mo => {
        if ((yearsMap[yr][mo] || []).length > 0) monthSet.add(`${yr}/${mo}`);
      });
    });
  });
  return Array.from(monthSet).sort().reverse(); // e.g. ["2026/07", "2026/06"]
}

/** All dates in a given month for a device (across all metrics), sorted descending. */
function getDatesInMonth(deviceId, year, month) {
  const metricsMap = state.fileTree[deviceId] || {};
  const dateSet = new Set();
  Object.values(metricsMap).forEach(yearsMap => {
    const keys = (yearsMap[year] || {})[month] || [];
    keys.forEach(key => {
      const m = key.match(/(\d{8})\.png$/);
      if (m) {
        const raw = m[1];
        dateSet.add(`${raw.slice(0,4)}-${raw.slice(4,6)}-${raw.slice(6,8)}`);
      }
    });
  });
  return Array.from(dateSet).sort().reverse(); // descending
}

/** Metric IDs available for a specific device + date combination. */
function getMetricsForDate(deviceId, dateStr, year, month) {
  const metricsMap = state.fileTree[deviceId] || {};
  const dateCode = dateStr.replace(/-/g, '');
  return Object.keys(metricsMap)
    .filter(metId => {
      const keys = (metricsMap[metId][year] || {})[month] || [];
      return keys.some(k => k.includes(dateCode));
    })
    .sort((a, b) => +a - +b);
}

/* ════════════════════════════════════════════════════════════════
   FOOTER VISIBILITY
════════════════════════════════════════════════════════════════ */
function showFooter() { els.contentFooter.classList.remove('hidden'); }
function hideFooter() { els.contentFooter.classList.add('hidden'); }

/* ════════════════════════════════════════════════════════════════
   SIDEBAR COLLAPSE / MOBILE
════════════════════════════════════════════════════════════════ */
function setupSidebar() {
  els.sidebarToggle.addEventListener('click', () => {
    const c = els.sidebar.classList.toggle('collapsed');
    document.body.classList.toggle('sidebar-collapsed', c);
    els.sidebarToggle.setAttribute('aria-label', c ? 'Expand sidebar' : 'Collapse sidebar');
  });
  els.mobileToggle.addEventListener('click', () => {
    els.sidebar.classList.add('mobile-open');
    els.sidebarOverlay.classList.add('visible');
  });
  els.sidebarOverlay.addEventListener('click', closeMobileSidebar);
  setupSidebarResize();
}

function setupSidebarResize() {
  const handle = document.getElementById('sidebar-resize-handle');
  if (!handle) return;

  const MIN_WIDTH = 180;
  const MAX_WIDTH = 500;
  let dragging = false;

  function onMouseDown(e) {
    // Don't resize on mobile or when collapsed
    if (window.innerWidth <= 860 || els.sidebar.classList.contains('collapsed')) return;
    e.preventDefault();
    dragging = true;
    handle.classList.add('active');
    els.sidebar.classList.add('resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }

  function onMouseMove(e) {
    if (!dragging) return;
    let newWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, e.clientX));
    els.sidebar.style.width = newWidth + 'px';
    document.querySelector('.main-wrapper').style.marginLeft = newWidth + 'px';
  }

  function onMouseUp() {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('active');
    els.sidebar.classList.remove('resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  }

  handle.addEventListener('mousedown', onMouseDown);
}

function closeMobileSidebar() {
  els.sidebar.classList.remove('mobile-open');
  els.sidebarOverlay.classList.remove('visible');
}

/* ════════════════════════════════════════════════════════════════
   FORMATTING HELPERS
════════════════════════════════════════════════════════════════ */
function formatDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US',
    { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function formatYearMonth(year, month) {
  return new Date(+year, +month - 1, 1).toLocaleDateString('en-US',
    { year: 'numeric', month: 'long' });
}

/** Returns YYYY-MM-DD for a local Date object (no UTC shift). */
function toLocalDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/* ════════════════════════════════════════════════════════════════
   OPTIONAL DEMO NOTICE BANNER
════════════════════════════════════════════════════════════════ */
async function setupDemoBanner() {
  let message = null;

  // 1. Check meta tag fallback: <meta name="demo-banner" content="...">
  const meta = document.querySelector('meta[name="demo-banner"]');
  if (meta && meta.content) {
    message = meta.content;
  } else {
    // 2. Check untracked demo-config.json
    try {
      const resp = await fetch(`${DATA_BASE_URL}/demo-config.json`);
      if (resp.ok) {
        const config = await resp.json();
        if (config && config.enabled !== false && config.message) {
          message = config.message;
        }
      }
    } catch (ignored) {}
  }

  if (message) {
    renderDemoBanner(message);
  }
}

function renderDemoBanner(text) {
  const existing = document.getElementById('demo-notice-banner');
  if (existing) return;

  const banner = document.createElement('div');
  banner.id = 'demo-notice-banner';
  banner.className = 'demo-notice-banner';
  banner.innerHTML = `
    <span class="demo-banner-icon">ℹ️</span>
    <span class="demo-banner-text">${text}</span>
  `;

  const mainContent = document.getElementById('main-content');
  if (mainContent) {
    mainContent.insertBefore(banner, mainContent.firstChild);
  }
}

/* ════════════════════════════════════════════════════════════════
   AUTO-REFRESH (iOS SAFARI RESUME + FOREGROUND POLLING)
════════════════════════════════════════════════════════════════ */
function refreshTileInPlace(tile, cacheBust) {
  const imgUrl = tile.dataset.imgUrl;
  const jsonUrl = tile.dataset.jsonUrl;
  const imgEl = tile.querySelector('.tile-img');
  const placeholder = tile.querySelector('.tile-placeholder');

  if (imgUrl && imgEl) {
    const freshImgUrl = appendCacheBust(imgUrl, cacheBust);
    const loader = new Image();
    loader.onload = () => {
      imgEl.src = freshImgUrl;
      imgEl.classList.remove('loading');
      if (placeholder) placeholder.style.display = 'none';
    };
    loader.src = freshImgUrl;
  }

  if (jsonUrl) {
    fetchChartJson(jsonUrl, { force: true, cacheBust }).then(data => {
      if (data) tile.chartData = data;
    });
  }
}

function refreshActiveModalInPlace(cacheBust) {
  const active = state.activeModal;
  const modal = $('chart-modal');
  const modalImg = $('chart-modal-img');
  if (!active || !modal || !modal.classList.contains('active') || !modalImg) return;

  if (active.imgUrl) {
    const freshImgUrl = appendCacheBust(active.imgUrl, cacheBust);
    const loader = new Image();
    loader.onload = () => {
      if (state.activeModal === active) {
        modalImg.src = freshImgUrl;
      }
    };
    loader.src = freshImgUrl;
  }

  if (active.jsonUrl) {
    fetchChartJson(active.jsonUrl, { force: true, cacheBust }).then(data => {
      if (data && state.activeModal === active) {
        active.updateData(data);
      }
    });
  }
}

function getRenderedStructureKey() {
  const cards = Array.from(els.monthView.querySelectorAll('.day-card'));
  if (cards.length === 0) return '';
  return cards.map(card => {
    const mets = Array.from(card.querySelectorAll('.chart-tile')).map(t => t.dataset.metId);
    return `${card.dataset.date}:${mets.join(',')}`;
  }).join('|');
}

function getExpectedStructureKey(deviceId, year, month) {
  const dates = getDatesInMonth(deviceId, year, month);
  if (dates.length === 0) return '';
  return dates.map(dateStr => {
    const mets = getMetricsForDate(deviceId, dateStr, year, month);
    return mets.length > 0 ? `${dateStr}:${mets.join(',')}` : null;
  }).filter(Boolean).join('|');
}

function updateDayCardTags(todayStr, yesterdayStr, timeZone) {
  els.monthView.querySelectorAll('.day-card').forEach(card => {
    const header = card.querySelector('.day-header');
    if (!header) return;
    const existingTag = header.querySelector('.day-tag');
    const dateStr = card.dataset.date;
    let label = null;
    if (dateStr === todayStr) label = 'Today';
    else if (dateStr === yesterdayStr) label = 'Yesterday';

    if (label) {
      if (existingTag) {
        existingTag.textContent = label;
        existingTag.title = timeZone ? `${label} (${timeZone})` : label;
      } else {
        const tag = document.createElement('span');
        tag.className = 'day-tag';
        tag.textContent = label;
        tag.title = timeZone ? `${label} (${timeZone})` : label;
        const divider = header.querySelector('.day-divider');
        if (divider) header.insertBefore(tag, divider);
        else header.appendChild(tag);
      }
    } else if (existingTag) {
      existingTag.remove();
    }
  });
}

function syncSidebarAfterRefresh(newFileTree, cacheBust) {
  const prevDevices = Array.from(els.deviceList.querySelectorAll('.device-btn')).map(b => b.dataset.deviceId);
  const nextDevices = Object.keys(newFileTree).sort((a, b) => +a - +b);

  if (prevDevices.join(',') !== nextDevices.join(',')) {
    buildDeviceList();
    if (state.deviceId) {
      document.getElementById(`dev-btn-${state.deviceId}`)?.classList.add('active');
    }
  } else {
    nextDevices.forEach(devId => {
      const maxKey = getLatestFileKeyForDevice(devId);
      if (maxKey) {
        const jsonUrl = `${DATA_BASE_URL}/${maxKey.replace(/\.png$/, '.json')}`;
        fetchChartJson(jsonUrl, { force: true, cacheBust }).then(() => {
          updateDeviceStatusUI(devId);
        });
      }
    });
  }

  if (!state.deviceId) return;

  const prevMonths = Array.from(els.monthList.querySelectorAll('.month-btn')).map(b => b.dataset.yearmo);
  const nextMonths = getDeviceMonths(state.deviceId);
  if (prevMonths.join(',') !== nextMonths.join(',')) {
    const wasViewingLatest = prevMonths.length > 0 && state.selectedYearMo === prevMonths[0];
    els.monthList.innerHTML = '';
    nextMonths.forEach(ym => {
      const [yr, mo] = ym.split('/');
      const btn = document.createElement('button');
      btn.className = 'month-btn';
      btn.id = `month-btn-${ym.replace('/', '-')}`;
      btn.dataset.yearmo = ym;
      btn.innerHTML =
        `<span class="month-btn-dot"></span>
         <span class="month-btn-label">${formatYearMonth(yr, mo)}</span>`;
      btn.addEventListener('click', () => selectYearMonth(ym));
      els.monthList.appendChild(btn);
    });

    if (nextMonths.length > 0 && (wasViewingLatest || !nextMonths.includes(state.selectedYearMo))) {
      state.selectedYearMo = nextMonths[0];
      updateUrlState();
      const [newYr, newMo] = state.selectedYearMo.split('/');
      els.monthBadge.textContent = formatYearMonth(newYr, newMo);
    }
    if (state.selectedYearMo) {
      document.getElementById(`month-btn-${state.selectedYearMo.replace('/', '-')}`)?.classList.add('active');
    }
  }
}

async function refreshDashboardData({ force = false, reason = 'manual' } = {}) {
  if (state.isRefreshing || !state.fileTree) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (!force && (Date.now() - state.lastRefreshMs) < AUTO_REFRESH_RESUME_GAP_MS) return;

  state.isRefreshing = true;
  els.refreshBtn?.classList.add('spinning');

  try {
    const ts = Date.now();
    await fetchMetadata(ts);
    const newFileTree = await fetchFileList(ts);
    state.fileTree = newFileTree;

    syncSidebarAfterRefresh(newFileTree, ts);

    if (state.deviceId && state.selectedYearMo) {
      const [yr, mo] = state.selectedYearMo.split('/');
      const recentDates = getRecentDatesSet(state.deviceId, yr, mo);
      const renderedKey = getRenderedStructureKey();
      const expectedKey = getExpectedStructureKey(state.deviceId, yr, mo);

      if (renderedKey !== expectedKey) {
        const prevScrollY = typeof window.scrollY === 'number' ? window.scrollY : 0;
        const firstDateBefore = els.monthView.querySelector('.day-card')?.dataset.date;
        renderMonthView(yr, mo, { cacheBust: ts });
        const firstDateAfter = els.monthView.querySelector('.day-card')?.dataset.date;
        if (typeof window.scrollTo === 'function') {
          const stayAtTop = prevScrollY < 80 && firstDateAfter && firstDateAfter !== firstDateBefore;
          window.scrollTo(0, stayAtTop ? 0 : prevScrollY);
        }
      } else {
        const { todayStr, yesterdayStr, timeZone } = getDeviceTodayYesterday(state.deviceId);
        updateDayCardTags(todayStr, yesterdayStr, timeZone);

        els.monthView.querySelectorAll('.day-card').forEach(card => {
          if (recentDates.has(card.dataset.date)) {
            card.querySelectorAll('.chart-tile').forEach(tile => refreshTileInPlace(tile, ts));
          }
        });
      }

      if (state.activeModal && (!state.activeModal.dateStr || recentDates.has(state.activeModal.dateStr))) {
        refreshActiveModalInPlace(ts);
      }
    }

    state.lastRefreshMs = Date.now();
  } catch (err) {
    console.warn(`Auto-refresh (${reason}) failed:`, err);
  } finally {
    state.isRefreshing = false;
    els.refreshBtn?.classList.remove('spinning');
  }
}

function setupAutoRefresh() {
  if (els.refreshBtn) {
    els.refreshBtn.addEventListener('click', () => {
      refreshDashboardData({ force: true, reason: 'manual' });
    });
  }

  // Primary iOS Safari trigger when switching back from another app or waking from sleep
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshDashboardData({ reason: 'visibilitychange' });
    }
  });

  // Handles iOS Safari BFCache restoration when navigating back to the page
  window.addEventListener('pageshow', e => {
    if (e.persisted) {
      refreshDashboardData({ reason: 'pageshow' });
    }
  });

  // Fallback for desktop / iPad Split View window refocus
  window.addEventListener('focus', () => {
    if (document.visibilityState === 'visible') {
      refreshDashboardData({ reason: 'focus' });
    }
  });

  // Refresh if device regains network connectivity while page is open
  window.addEventListener('online', () => {
    if (document.visibilityState === 'visible') {
      refreshDashboardData({ reason: 'online' });
    }
  });

  // Foreground polling using wall-clock comparison (resilient to paused iOS timers)
  setInterval(() => {
    if (document.visibilityState === 'visible' && (Date.now() - state.lastRefreshMs) >= AUTO_REFRESH_POLL_MS) {
      refreshDashboardData({ reason: 'interval' });
    }
  }, AUTO_REFRESH_TICK_MS);
}

/* ════════════════════════════════════════════════════════════════
   START
════════════════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', init);
