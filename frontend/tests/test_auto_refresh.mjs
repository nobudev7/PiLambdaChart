import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, '../public/app.js');
const APP_JS_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');

function createMockElement(tagName = 'div') {
  const el = {
    tagName: tagName.toUpperCase(),
    id: '',
    className: '',
    dataset: {},
    style: { setProperty() {} },
    children: [],
    listeners: {},
    _innerHTML: '',
    _textContent: '',
    src: '',
    title: '',
    alt: '',
    loading: '',
    offsetWidth: 100,
    classList: {
      _set: new Set(),
      add(...cls) { cls.forEach(c => this._set.add(c)); },
      remove(...cls) { cls.forEach(c => this._set.delete(c)); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (this._set.has(c)) { this._set.delete(c); return false; }
          this._set.add(c); return true;
        }
        if (force) this._set.add(c);
        else this._set.delete(c);
        return force;
      },
    },
    setAttribute() {},
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child, ref) {
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    remove() {},
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of this.listeners[type] || []) fn(event);
    },
    set innerHTML(val) {
      this._innerHTML = val;
      if (val === '') this.children = [];
    },
    get innerHTML() { return this._innerHTML; },
    set textContent(val) { this._textContent = String(val); },
    get textContent() { return this._textContent; },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const visit = node => {
        for (const child of node.children || []) {
          if (matchesSelector(child, selector)) results.push(child);
          visit(child);
        }
      };
      if (this._innerHTML && this.children.length === 0) {
        // Provide synthetic tile sub-elements when tile.innerHTML is populated
        if (!this._syntheticChildren) this._syntheticChildren = buildSyntheticChildren(this._innerHTML);
        for (const child of this._syntheticChildren) {
          if (matchesSelector(child, selector)) results.push(child);
        }
      }
      visit(this);
      return results;
    },
  };
  return el;
}

function buildSyntheticChildren(html) {
  const nodes = [];
  if (html.includes('tile-img')) {
    const img = createMockElement('img');
    img.className = 'tile-img loading';
    img.classList.add('tile-img', 'loading');
    nodes.push(img);
  }
  if (html.includes('tile-placeholder')) {
    const ph = createMockElement('div');
    ph.className = 'tile-placeholder';
    ph.classList.add('tile-placeholder');
    nodes.push(ph);
  }
  if (html.includes('device-btn-dot')) {
    const dot = createMockElement('span');
    dot.classList.add('device-btn-dot');
    nodes.push(dot);
  }
  if (html.includes('device-btn-status')) {
    const st = createMockElement('span');
    st.classList.add('device-btn-status');
    nodes.push(st);
  }
  return nodes;
}

function matchesSelector(el, selector) {
  return selector.split(',').some(part => {
    const s = part.trim();
    if (s.startsWith('.')) {
      const cls = s.slice(1);
      return el.classList.contains(cls) || el.className.split(/\s+/).includes(cls);
    }
    return false;
  });
}

function loadAppHarness({ initialDateMs = Date.parse('2026-12-08T19:00:00Z'), fetchHandler } = {}) {
  let nowMs = initialDateMs;
  const RealDate = Date;
  class MockDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [nowMs] : args));
    }
    static now() { return nowMs; }
    static UTC(...args) { return RealDate.UTC(...args); }
  }

  const elementsById = {};
  const ensureEl = id => {
    if (!elementsById[id]) {
      const el = createMockElement(id === 'chart-modal-img' ? 'img' : 'div');
      el.id = id;
      elementsById[id] = el;
    }
    return elementsById[id];
  };

  [
    'sidebar', 'sidebar-toggle', 'mobile-toggle', 'sidebar-overlay',
    'device-list', 'history-label', 'month-list', 'month-badge',
    'refresh-btn', 'main-loading', 'month-view', 'content-footer',
    'badge-dot', 'sidebar-footer-text', 'chart-modal', 'chart-modal-close',
    'chart-modal-img', 'chart-modal-title', 'modal-img-wrapper', 'main-content',
  ].forEach(ensureEl);

  const docListeners = {};
  const winListeners = {};
  const intervals = [];
  const createdImages = [];

  class MockImage {
    constructor() {
      this._src = '';
      this.onload = null;
      this.onerror = null;
      createdImages.push(this);
    }
    set src(val) {
      this._src = val;
      queueMicrotask(() => {
        if (this.onload) this.onload();
      });
    }
    get src() { return this._src; }
  }

  const documentMock = {
    visibilityState: 'visible',
    body: createMockElement('body'),
    getElementById: id => ensureEl(id),
    createElement: tag => createMockElement(tag),
    querySelector: sel => {
      if (sel === 'meta[name="data-base-url"]' || sel === 'meta[name="default-timezone"]' || sel === 'meta[name="demo-banner"]') return null;
      if (sel === '.main-wrapper') return ensureEl('main-wrapper');
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '.device-btn') return ensureEl('device-list').children;
      if (sel === '.month-btn') return ensureEl('month-list').children;
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of docListeners[type] || []) fn(event);
    },
  };

  const windowMock = {
    innerWidth: 390,
    scrollY: 0,
    scrollToCalls: [],
    scrollTo(x, y) {
      this.scrollY = y;
      this.scrollToCalls.push([x, y]);
    },
    location: { pathname: '/', search: '' },
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of winListeners[type] || []) fn(event);
    },
  };

  const navigatorMock = { onLine: true };
  const fetchCalls = [];

  const context = {
    window: windowMock,
    document: documentMock,
    navigator: navigatorMock,
    history: { replaceState() {} },
    Image: MockImage,
    Date: MockDate,
    URLSearchParams,
    Intl,
    Map,
    Set,
    Math,
    Object,
    Array,
    Number,
    String,
    Boolean,
    console: { log() {}, warn() {}, error() {} },
    encodeURIComponent,
    requestAnimationFrame: fn => fn(),
    setTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return fetchHandler(url, init);
    },
  };

  vm.runInNewContext(APP_JS_SOURCE, context);

  return {
    context,
    documentMock,
    windowMock,
    navigatorMock,
    elementsById,
    fetchCalls,
    intervals,
    createdImages,
    setNowMs: ms => { nowMs = ms; },
    advanceMs: delta => { nowMs += delta; },
    flushMicrotasks: () => new Promise(resolve => setTimeout(resolve, 10)),
  };
}

function jsonResponse(obj, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => JSON.parse(JSON.stringify(obj)),
  };
}

test('appendCacheBust adds _t parameter cleanly', () => {
  const h = loadAppHarness({ fetchHandler: async () => jsonResponse({}, false, 404) });
  assert.equal(h.context.appendCacheBust('output/file-list.json', 123), 'output/file-list.json?_t=123');
  assert.equal(h.context.appendCacheBust('output/file-list.json?x=1', 456), 'output/file-list.json?x=1&_t=456');
  assert.equal(h.context.appendCacheBust('output/file-list.json', null), 'output/file-list.json');
});

test('visibilitychange refreshes recent tiles in-place after 30s gap and skips brief switches', async () => {
  let version = 1;
  const fileTree = {
    '2': {
      '1': {
        '2026': {
          '12': [
            '2/1/2026/12/1-20261201.png',
            '2/1/2026/12/1-20261208.png',
          ],
        },
      },
    },
  };

  const h = loadAppHarness({
    fetchHandler: async url => {
      if (url.includes('metadata.json')) {
        return jsonResponse({
          devices: { '2': { name: 'Ambient Monitor', timezone: 'America/New_York' } },
          metrics: { '1': { name: 'Temperature', unit: '°C', icon: '🌡️' } },
        });
      }
      if (url.includes('file-list.json')) return jsonResponse(fileTree);
      if (url.includes('1-20261208.json')) {
        return jsonResponse({
          deviceId: 2,
          metricId: 1,
          metricName: 'Temperature',
          unit: '°C',
          plotArea: { x: 10, y: 10, width: 100, height: 50, imageWidth: 120, imageHeight: 70 },
          points: [{ index: 0, epochMs: 1000, time: '14:00:00', value: 20 + version }],
        });
      }
      if (url.includes('1-20261201.json')) {
        return jsonResponse({
          deviceId: 2,
          metricId: 1,
          metricName: 'Temperature',
          unit: '°C',
          plotArea: { x: 10, y: 10, width: 100, height: 50, imageWidth: 120, imageHeight: 70 },
          points: [{ index: 0, epochMs: 500, time: '12:00:00', value: 18.0 }],
        });
      }
      return jsonResponse({}, false, 404);
    },
  });

  await h.context.init();
  await h.flushMicrotasks();

  const initialCount = h.fetchCalls.length;
  const cards = h.elementsById['month-view'].children;
  assert.equal(cards.length, 2);
  const todayCard = cards[0];
  const oldCard = cards[1];
  const todayTile = todayCard.querySelector('.chart-tile');
  const oldTile = oldCard.querySelector('.chart-tile');
  assert.equal(todayTile.chartData.points[0].value, 21);
  assert.equal(oldTile.querySelector('.tile-img').src, 'output/2/1/2026/12/1-20261201.png');

  // Brief switch (< 30s): debounced, no fetch
  h.advanceMs(10 * 1000);
  h.documentMock.visibilityState = 'visible';
  h.documentMock.dispatchEvent('visibilitychange');
  await h.flushMicrotasks();
  assert.equal(h.fetchCalls.length, initialCount);

  // Resume after >= 30s (e.g., unlocking iPhone 5 minutes later)
  version = 2;
  h.advanceMs(5 * 60 * 1000);
  h.documentMock.dispatchEvent('visibilitychange');
  await h.flushMicrotasks();

  assert.ok(h.fetchCalls.length > initialCount);
  const fileListRefreshCall = h.fetchCalls.slice(initialCount).find(c => c.url.includes('file-list.json'));
  assert.ok(fileListRefreshCall);
  assert.match(fileListRefreshCall.url, /_t=\d+/);
  assert.equal(fileListRefreshCall.init?.cache, 'no-store');

  // Recent day refreshed in-place; older historical tile untouched
  assert.match(todayTile.querySelector('.tile-img').src, /^output\/2\/1\/2026\/12\/1-20261208\.png\?_t=/);
  assert.equal(todayTile.chartData.points[0].value, 22);
  assert.equal(oldTile.querySelector('.tile-img').src, 'output/2/1/2026/12/1-20261201.png');
});

test('pageshow persisted (iOS BFCache) and manual refresh button trigger refresh; offline skips', async () => {
  const fileTree = {
    '2': { '1': { '2026': { '12': ['2/1/2026/12/1-20261208.png'] } } },
  };
  const h = loadAppHarness({
    fetchHandler: async url => {
      if (url.includes('metadata.json')) return jsonResponse({ devices: {}, metrics: {} });
      if (url.includes('file-list.json')) return jsonResponse(fileTree);
      if (url.includes('1-20261208.json')) return jsonResponse({ deviceId: 2, metricId: 1, points: [] });
      return jsonResponse({}, false, 404);
    },
  });

  await h.context.init();
  await h.flushMicrotasks();
  const afterInit = h.fetchCalls.length;

  // Offline: pageshow should be skipped
  h.advanceMs(60 * 1000);
  h.navigatorMock.onLine = false;
  h.windowMock.dispatchEvent('pageshow', { persisted: true });
  await h.flushMicrotasks();
  assert.equal(h.fetchCalls.length, afterInit);

  // Back online: pageshow with persisted=true refreshes
  h.navigatorMock.onLine = true;
  h.windowMock.dispatchEvent('pageshow', { persisted: true });
  await h.flushMicrotasks();
  const afterPageshow = h.fetchCalls.length;
  assert.ok(afterPageshow > afterInit);

  // Manual refresh button forces refresh even 1 second later (< 30s gap)
  h.advanceMs(1000);
  h.elementsById['refresh-btn'].dispatchEvent('click');
  await h.flushMicrotasks();
  assert.ok(h.fetchCalls.length > afterPageshow);
});

test('new day rollover re-renders month view and open modal refreshes in-place', async () => {
  let includeDec09 = false;
  let dec08Val = 20.0;

  const h = loadAppHarness({
    initialDateMs: Date.parse('2026-12-09T05:10:00Z'), // 00:10 AM EST Dec 9
    fetchHandler: async url => {
      if (url.includes('metadata.json')) {
        return jsonResponse({
          devices: { '2': { name: 'Ambient Monitor', timezone: 'America/New_York' } },
          metrics: { '1': { name: 'Temperature', unit: '°C', icon: '🌡️' } },
        });
      }
      if (url.includes('file-list.json')) {
        const files = ['2/1/2026/12/1-20261208.png'];
        if (includeDec09) files.push('2/1/2026/12/1-20261209.png');
        return jsonResponse({ '2': { '1': { '2026': { '12': files } } } });
      }
      if (url.includes('1-20261208.json')) {
        return jsonResponse({
          deviceId: 2,
          metricId: 1,
          plotArea: { x: 10, y: 10, width: 100, height: 50, imageWidth: 120, imageHeight: 70 },
          points: [{ index: 0, epochMs: 1000, time: '23:55:00', value: dec08Val }],
        });
      }
      if (url.includes('1-20261209.json')) {
        return jsonResponse({
          deviceId: 2,
          metricId: 1,
          plotArea: { x: 10, y: 10, width: 100, height: 50, imageWidth: 120, imageHeight: 70 },
          points: [{ index: 0, epochMs: 2000, time: '00:05:00', value: 19.5 }],
        });
      }
      return jsonResponse({}, false, 404);
    },
  });

  await h.context.init();
  await h.flushMicrotasks();
  assert.equal(h.elementsById['month-view'].children.length, 1);

  // Open lightbox modal for Dec 8 (which is yesterday relative to Dec 9 00:10 AM)
  h.context.openChartModal(
    'output/2/1/2026/12/1-20261208.png',
    'output/2/1/2026/12/1-20261208.json',
    'Title',
    { icon: '🌡️', unit: '°C' },
    'output/2/1/2026/12/1-20261208.png',
    '2026-12-08'
  );
  await h.flushMicrotasks();
  assert.equal(h.elementsById['chart-modal'].classList.contains('active'), true);

  // Now Dec 9 chart arrives and Dec 8 final reading updates while user was away
  includeDec09 = true;
  dec08Val = 20.4;
  h.advanceMs(60 * 1000);
  h.documentMock.dispatchEvent('visibilitychange');
  await h.flushMicrotasks();

  // Month view re-rendered with Dec 9 card at top + Dec 8 card below
  assert.equal(h.elementsById['month-view'].children.length, 2);
  assert.equal(h.elementsById['month-view'].children[0].dataset.date, '2026-12-09');
  // Modal stayed open and refreshed its image URL
  assert.equal(h.elementsById['chart-modal'].classList.contains('active'), true);
  assert.match(h.elementsById['chart-modal-img'].src, /^output\/2\/1\/2026\/12\/1-20261208\.png\?_t=/);
});
