import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const APP_JS = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const SW_JS = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

// ---------------------------------------------------------------------------
// Lightweight Black-Box DOM + Browser Harness for app.js
// ---------------------------------------------------------------------------

class MockClassList {
  constructor(el, initial = '') {
    this.el = el;
    this.set = new Set(initial.split(/\s+/).filter(Boolean));
  }
  add(...tokens) {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token, force) {
    if (force === true) {
      this.set.add(token);
      return true;
    }
    if (force === false) {
      this.set.delete(token);
      return false;
    }
    if (this.set.has(token)) {
      this.set.delete(token);
      return false;
    }
    this.set.add(token);
    return true;
  }
  contains(token) {
    return this.set.has(token);
  }
  toString() {
    return Array.from(this.set).join(' ');
  }
}

class MockElement {
  constructor(tagName, attrs = {}, doc = null) {
    this.tagName = tagName.toUpperCase();
    this.doc = doc;
    this.parentElement = null;
    this.children = [];
    this.attributes = { ...attrs };
    this.id = attrs.id || '';
    this.type = attrs.type || '';
    this.href = attrs.href || '';
    this.disabled = Object.prototype.hasOwnProperty.call(attrs, 'disabled');
    this.tabIndex = attrs.tabindex !== undefined ? Number(attrs.tabindex) : 0;
    this.value = '';
    this.textContent = '';
    this.style = {};
    this.listeners = new Map();
    this.classList = new MockClassList(this, attrs.class || '');
  }

  get className() {
    return this.classList.toString();
  }
  set className(val) {
    this.classList = new MockClassList(this, String(val || ''));
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    }
  }

  getAttribute(name) {
    if (name === 'href') return this.href || this.attributes.href || null;
    if (name === 'class') return this.className;
    if (name === 'id') return this.id || null;
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  setAttribute(name, val) {
    const str = String(val);
    this.attributes[name] = str;
    if (name === 'id') this.id = str;
    if (name === 'href') this.href = str;
    if (name === 'class') this.className = str;
    if (name === 'disabled') this.disabled = true;
  }

  hasAttribute(name) {
    if (name === 'href') return Boolean(this.href || this.attributes.href);
    if (name === 'disabled') return this.disabled;
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  isVisible() {
    if (this.classList.contains('hidden')) return false;
    if (this.parentElement) return this.parentElement.isVisible();
    return true;
  }

  get offsetParent() {
    return this.isVisible() ? this.doc.body : null;
  }

  getClientRects() {
    return this.isVisible() ? [{ width: 120, height: 52, top: 0, left: 0 }] : [];
  }

  getBoundingClientRect() {
    return this.isVisible()
      ? { width: 120, height: 52, top: 0, left: 0, right: 120, bottom: 52 }
      : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector) {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => {
      let rest = part;
      let neg = null;
      const notMatch = rest.match(/:not\(([^)]+)\)/);
      if (notMatch) {
        neg = notMatch[1].trim();
        rest = rest.replace(notMatch[0], '');
      }
      if (neg && this.matches(neg)) return false;
      const attrMatch = rest.match(/\[([^\]]+)\]/);
      if (attrMatch) {
        const attrName = attrMatch[1].trim();
        if (!this.hasAttribute(attrName)) return false;
        rest = rest.replace(attrMatch[0], '');
      }
      if (rest.startsWith('#')) return this.id === rest.slice(1);
      if (rest.startsWith('.')) return this.classList.contains(rest.slice(1));
      if (rest === '') return true;
      return this.tagName === rest.toUpperCase();
    });
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  }

  dispatchEvent(event) {
    if (!event.target) event.target = this;
    const chain = [];
    let cur = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    if (this.doc) chain.push(this.doc);

    for (const node of chain) {
      if (event._stopped) break;
      const listeners = node.listeners.get(event.type);
      if (!listeners) continue;
      for (const fn of [...listeners]) {
        event.currentTarget = node;
        fn.call(node, event);
      }
    }
    return !event.defaultPrevented;
  }

  focus() {
    if (this.doc && this.isVisible() && !this.disabled) {
      this.doc.activeElement = this;
    }
  }

  select() {}
  setSelectionRange() {}

  click() {
    if (this.disabled) return;
    const ev = makeEvent('click', { target: this });
    this.dispatchEvent(ev);
  }
}

function makeEvent(type, props = {}) {
  return {
    type,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    ...props,
  };
}

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : '';
  }
  return attrs;
}

function buildDomFromHtml(html) {
  const doc = {
    body: null,
    activeElement: null,
    visibilityState: 'visible',
    listeners: new Map(),
    execCommandCalls: [],
    execCommandResult: true,
    createdElements: [],
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(event) {
      const listeners = this.listeners.get(event.type) || [];
      for (const fn of [...listeners]) {
        event.currentTarget = this;
        fn.call(this, event);
      }
      return !event.defaultPrevented;
    },
    getElementById(id) {
      return this.body.querySelector(`#${id}`);
    },
    querySelectorAll(selector) {
      return this.body.querySelectorAll(selector);
    },
    querySelector(selector) {
      return this.body.querySelector(selector);
    },
    createElement(tag) {
      const el = new MockElement(tag, {}, this);
      this.createdElements.push(el);
      return el;
    },
    execCommand(cmd) {
      this.execCommandCalls.push(cmd);
      return this.execCommandResult;
    },
  };

  const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : html;
  const body = new MockElement('body', {}, doc);
  doc.body = body;
  doc.activeElement = body;

  const stack = [body];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9]+)>|<([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  const voidTags = new Set(['meta', 'link', 'img', 'br', 'hr', 'input']);

  let m;
  while ((m = tokenRe.exec(bodyHtml)) !== null) {
    if (m[1]) {
      // closing tag
      const tag = m[1].toLowerCase();
      if (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() === tag) {
        stack.pop();
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      if (tag === 'script') continue;
      const attrs = parseAttributes(m[3] || '');
      const el = new MockElement(tag, attrs, doc);
      stack[stack.length - 1].appendChild(el);
      if (!voidTags.has(tag) && !(m[3] || '').trim().endsWith('/')) {
        stack.push(el);
      }
    } else if (m[4]) {
      const text = m[4].replace(/\s+/g, ' ').trim();
      if (text && stack.length > 1) {
        stack[stack.length - 1].textContent +=
          (stack[stack.length - 1].textContent ? ' ' : '') + text;
      }
    }
  }
  return doc;
}

function createHarness(options = {}) {
  const storageMap = options.storageMap || new Map();
  let nowMs = options.initialNowMs ?? 1_700_000_000_000;
  let nextTimerId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  const watchCallbacks = new Map();
  let nextWatchId = 1;

  const doc = buildDomFromHtml(INDEX_HTML);

  const localStorage = {
    getItem(k) {
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) {
      if (options.throwOnSetItem) {
        throw options.throwOnSetItem;
      }
      storageMap.set(k, String(v));
    },
    removeItem(k) {
      storageMap.delete(k);
    },
  };

  const wakeLockState = {
    supported: options.wakeLockSupported ?? true,
    pendingRequests: [],
    sentinels: [],
    requestCount: 0,
  };

  const clipboardState = {
    supported: options.clipboardSupported ?? true,
    reject: options.clipboardReject ?? false,
    written: [],
  };

  const shareState = {
    supported: options.shareSupported ?? false,
    mode: options.shareMode ?? 'resolve', // 'resolve' | 'abort' | 'error'
    calls: [],
  };

  const navigatorMock = {
    onLine: options.onLine ?? true,
    geolocation: {
      watchPosition(success, error, opts) {
        const id = nextWatchId++;
        watchCallbacks.set(id, { success, error, opts });
        return id;
      },
      clearWatch(id) {
        watchCallbacks.delete(id);
      },
    },
    serviceWorker: {
      register: async () => ({}),
    },
  };

  if (wakeLockState.supported) {
    navigatorMock.wakeLock = {
      request(type) {
        wakeLockState.requestCount += 1;
        if (options.delayedWakeLock) {
          return new Promise((resolve, reject) => {
            wakeLockState.pendingRequests.push({ type, resolve, reject });
          });
        }
        const sentinel = createWakeLockSentinel();
        wakeLockState.sentinels.push(sentinel);
        return Promise.resolve(sentinel);
      },
    };
  }

  function createWakeLockSentinel() {
    const listeners = new Map();
    const sentinel = {
      released: false,
      releaseCalls: 0,
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      async release() {
        sentinel.releaseCalls += 1;
        if (!sentinel.released) {
          sentinel.released = true;
          for (const fn of listeners.get('release') || []) fn();
        }
      },
    };
    return sentinel;
  }

  if (clipboardState.supported) {
    navigatorMock.clipboard = {
      async writeText(text) {
        if (clipboardState.reject) {
          throw new Error('Clipboard denied');
        }
        clipboardState.written.push(text);
      },
    };
  }

  if (shareState.supported) {
    navigatorMock.share = async (payload) => {
      shareState.calls.push(payload);
      if (shareState.mode === 'abort') {
        const err = new Error('User cancelled');
        err.name = 'AbortError';
        throw err;
      }
      if (shareState.mode === 'error') {
        throw new Error('Share failed');
      }
    };
  }

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() {
      return nowMs;
    }
  }

  const context = {
    document: doc,
    navigator: navigatorMock,
    localStorage,
    Date: FakeDate,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Promise,
    Error,
    Set,
    Map,
    encodeURIComponent,
    decodeURIComponent,
    console,
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms, nextAt: nowMs + ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, at: nowMs + ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
  };
  context.window = context;
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(APP_JS, context, { filename: 'app.js' });

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  }

  function advanceTime(ms) {
    const target = nowMs + ms;
    while (true) {
      let nextTick = Infinity;
      for (const item of intervals.values()) {
        if (item.nextAt <= target && item.nextAt < nextTick) nextTick = item.nextAt;
      }
      for (const item of timeouts.values()) {
        if (item.at <= target && item.at < nextTick) nextTick = item.at;
      }
      if (nextTick === Infinity) break;
      nowMs = nextTick;
      for (const [id, item] of [...timeouts.entries()]) {
        if (item.at <= nowMs) {
          timeouts.delete(id);
          item.fn();
        }
      }
      for (const item of [...intervals.values()]) {
        if (item.nextAt <= nowMs) {
          item.nextAt += item.ms;
          item.fn();
        }
      }
    }
    nowMs = target;
  }

  function emitPosition(latitude, longitude, accuracy) {
    const active = [...watchCallbacks.values()];
    assert.ok(active.length > 0, 'Expected active geolocation watchPosition');
    for (const cb of active) {
      cb.success({ coords: { latitude, longitude, accuracy } });
    }
  }

  function emitPositionError(code) {
    const active = [...watchCallbacks.values()];
    assert.ok(active.length > 0, 'Expected active geolocation watchPosition');
    for (const cb of active) {
      cb.error({ code });
    }
  }

  function dispatchKey(key, opts = {}) {
    const target = doc.activeElement || doc.body;
    const ev = makeEvent('keydown', {
      key,
      code: key === ' ' ? 'Space' : key,
      shiftKey: Boolean(opts.shiftKey),
      target,
    });
    target.dispatchEvent(ev);
    return ev;
  }

  function el(id) {
    return doc.getElementById(id);
  }

  return {
    doc,
    el,
    storageMap,
    navigatorMock,
    wakeLockState,
    clipboardState,
    shareState,
    createWakeLockSentinel,
    watchCallbacks,
    advanceTime,
    flushMicrotasks,
    emitPosition,
    emitPositionError,
    dispatchKey,
    getNow: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
    getStoredState: () => {
      const raw = storageMap.get('smartrun_proto_v1');
      return raw ? JSON.parse(raw) : null;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. State & GPS Consistency (SR-01, SR-03, SR-04, SR-05, SR-06, SR-07, SR-13)
// ---------------------------------------------------------------------------

test('SR-01: Immediate GPS error (codes 1/2/3) + Stop < 10s shows GPS: ERR and error in summary & WhatsApp URL', async () => {
  for (const code of [1, 2, 3]) {
    const h = createHarness();
    h.el('startBtn').click();
    await h.flushMicrotasks();

    h.emitPositionError(code);
    h.advanceTime(4000);
    h.el('stopBtn').click();
    h.el('confirmStopBtn').click();

    assert.equal(h.el('stateBadge').textContent, 'STOP');
    assert.equal(h.el('gpsBadge').textContent, 'GPS: ERR');
    assert.match(h.el('gpsBadge').className, /badge-warn/);
    assert.doesNotMatch(h.el('sumGaps').textContent, /Nessun buco GPS rilevato/);
    assert.match(h.el('sumGaps').textContent, /Errore GPS:/);
    assert.match(h.el('sumGaps').className, /diag-warn/);

    const decodedHref = decodeURIComponent(h.el('whatsappBtn').href);
    assert.match(decodedHref, /Errore GPS:/);
  }
});

test('SR-01: 0 valid fixes without GPS error shows GPS: NO FIX and reports Nessun fix GPS ricevuto', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  h.advanceTime(6000);
  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();

  assert.equal(h.el('gpsBadge').textContent, 'GPS: NO FIX');
  assert.doesNotMatch(h.el('sumGaps').textContent, /Nessun buco GPS rilevato/);
  assert.match(h.el('sumGaps').textContent, /Nessun fix GPS ricevuto/);
  const decodedHref = decodeURIComponent(h.el('whatsappBtn').href);
  assert.match(decodedHref, /Nessun fix GPS/);
});

test('SR-01/SR-03: acceptedFixes > 0 + unresolved GPS: ERR -> pause -> stop still reports GPS: ERR + Errore GPS:', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  h.emitPosition(45.4642, 9.19, 8);
  h.advanceTime(3000);
  h.emitPosition(45.465, 9.19, 8);
  h.advanceTime(2000);
  h.emitPositionError(2);
  assert.equal(h.el('gpsBadge').textContent, 'GPS: ERR');

  // Pause preserves unresolved error for stop summary, while displaying GPS: PAUSA in paused state
  h.el('pauseBtn').click();
  assert.equal(h.el('gpsBadge').textContent, 'GPS: PAUSA');

  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();

  assert.equal(h.el('gpsBadge').textContent, 'GPS: ERR');
  assert.match(h.el('sumGaps').textContent, /Errore GPS:/);
  assert.doesNotMatch(h.el('sumGaps').textContent, /GPS recuperato/);
});

test('SR-03: Nuova corsa resets GPS: ERR -> GPS: — and clears persisted GPS error fields', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();
  h.emitPositionError(1);
  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();
  assert.equal(h.el('gpsBadge').textContent, 'GPS: ERR');

  h.el('newRunBtn').click();
  assert.equal(h.el('stateBadge').textContent, 'PRONTO');
  assert.equal(h.el('gpsBadge').textContent, 'GPS: —');

  const stored = h.getStoredState();
  assert.equal(stored.status, 'idle');
  assert.equal(stored.gpsError, null);
  assert.equal(stored.lastGpsError, null);
  assert.equal(stored.gpsErrorCount, 0);
});

test('SR-05: Late onPositionError callback is ignored when status !== running', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  // Capture watch callback before pause/stop clears watchCallbacks
  const [{ error }] = [...h.watchCallbacks.values()];

  h.el('pauseBtn').click();
  error({ code: 1 });
  assert.notEqual(h.el('gpsBadge').textContent, 'GPS: ERR');
  assert.equal(h.getStoredState().gpsErrorCount, 0);

  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();
  error({ code: 2 });
  assert.equal(h.el('gpsBadge').textContent, 'GPS: NO FIX');
  assert.equal(h.getStoredState().gpsErrorCount, 0);
});

test('SR-04: Pause -> wait -> Resume does NOT leak pause duration into maxGapSec or gapCount (in-session & across reload)', async () => {
  const storageMap = new Map();
  const h1 = createHarness({ storageMap });
  h1.el('startBtn').click();
  await h1.flushMicrotasks();

  h1.emitPosition(45.4642, 9.19, 8);
  h1.advanceTime(4000);
  h1.el('pauseBtn').click();

  // Pause for 90 seconds (far > SIGNAL_GAP_WARN_SEC=10s and > active elapsed 4s)
  h1.advanceTime(90_000);
  h1.el('pauseBtn').click(); // Resume

  // Immediately after resume, gap should be 0s, banner hidden
  assert.equal(h1.getStoredState().gapCount, 0);
  assert.equal(h1.getStoredState().maxGapSec, 0);
  assert.ok(h1.el('signalBanner').classList.contains('hidden'));

  h1.advanceTime(3000);
  h1.emitPosition(45.4643, 9.19, 8);
  assert.equal(h1.getStoredState().gapCount, 0);
  assert.equal(h1.getStoredState().maxGapSec, 0);

  // Cross-reload in running state: tab closed for 120s must not leak into gapCount/maxGapSec
  // and must clear lastValidFix and gpsError
  h1.emitPositionError(2);
  assert.equal(h1.getStoredState().gpsError, 'Segnale GPS assente');
  const reloadNow = h1.getNow() + 120_000;
  const h2 = createHarness({ storageMap, initialNowMs: reloadNow });
  await h2.flushMicrotasks();

  const reloadedState = h2.getStoredState();
  assert.equal(reloadedState.status, 'running');
  assert.equal(reloadedState.lastValidFix, null);
  assert.equal(reloadedState.gpsError, null);
  assert.equal(reloadedState.gapCount, 0);
  assert.equal(reloadedState.maxGapSec, 0);
});

test('SR-06: onPosition with accuracy null, undefined, NaN, or < 0 discards fix without showing GPS: ±0m', async () => {
  for (const badAcc of [null, undefined, Number.NaN, -5]) {
    const h = createHarness();
    h.el('startBtn').click();
    await h.flushMicrotasks();

    h.emitPosition(45.4642, 9.19, badAcc);
    assert.notEqual(h.el('gpsBadge').textContent, 'GPS: ±0m');
    assert.equal(h.getStoredState().acceptedFixes, 0);
    assert.equal(h.getStoredState().discardedAcc, 1);
    assert.equal(h.getStoredState().lastFixAccuracyM, null);
  }
});

test('SR-07: formatPace renders 299.6 sec/km as 5:00 (not 4:00)', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  // Move ~1001.33m in 300s (300_000ms -> ~299.60 sec/km)
  // Old buggy rounding returned '4:00'; fixed rounding returns '5:00'
  h.emitPosition(45.0, 9.0, 5);
  h.advanceTime(300_000);
  h.emitPosition(45.0090052, 9.0, 5);

  assert.equal(h.el('paceValue').textContent, '5:00');
});

test('SR-13: loadState rejects invalid status, sanitizes negative numbers, and rejects malformed lastValidFix', () => {
  // Invalid status -> falls back to idle
  const badStatusMap = new Map([
    ['smartrun_proto_v1', JSON.stringify({ status: 'corrupted', distanceM: 500 })],
  ]);
  const h1 = createHarness({ storageMap: badStatusMap });
  assert.equal(h1.el('stateBadge').textContent, 'PRONTO');

  // Negative numbers & malformed lastValidFix -> sanitized safely
  const dirtyMap = new Map([
    [
      'smartrun_proto_v1',
      JSON.stringify({
        status: 'paused',
        distanceM: -100,
        elapsedMs: -500,
        acceptedFixes: -2,
        discardedAcc: -1,
        discardedJump: -3,
        gapCount: -4,
        maxGapSec: -10,
        standbyEvents: -2,
        gpsErrorCount: -1,
        lastGapRefElapsedMs: 999999,
        lastValidFix: { lat: 'bad', lng: 9.1, ts: 123 },
      }),
    ],
  ]);
  const h2 = createHarness({ storageMap: dirtyMap });
  assert.equal(h2.el('stateBadge').textContent, 'IN PAUSA');
  assert.equal(h2.el('distanceValue').textContent, '0.00');
  assert.equal(h2.el('timeValue').textContent, '00:00');
  h2.el('pauseBtn').click(); // triggers saveState via resume
  const saved = h2.getStoredState();
  assert.equal(saved.distanceM, 0);
  assert.equal(saved.elapsedMs, 0);
  assert.equal(saved.acceptedFixes, 0);
  assert.equal(saved.lastValidFix, null);
  assert.ok(saved.lastGapRefElapsedMs <= saved.elapsedMs);
});

// ---------------------------------------------------------------------------
// 2. Wake Lock & D-pad / Focus (SR-08, SR-09)
// ---------------------------------------------------------------------------

test('SR-08: Delayed wakeLock.request resolving after pause or confirmStop immediately releases sentinel and shows WL: OFF', async () => {
  // Case A: resolves after pause
  const h1 = createHarness({ delayedWakeLock: true });
  h1.el('startBtn').click();
  assert.equal(h1.wakeLockState.pendingRequests.length, 1);

  h1.el('pauseBtn').click();
  const sentinelA = h1.createWakeLockSentinel();
  h1.wakeLockState.pendingRequests[0].resolve(sentinelA);
  await h1.flushMicrotasks();

  assert.equal(sentinelA.releaseCalls, 1);
  assert.equal(sentinelA.released, true);
  assert.equal(h1.el('wakeBadge').textContent, 'WL: OFF');

  // Case B: resolves after confirmStop
  const h2 = createHarness({ delayedWakeLock: true });
  h2.el('startBtn').click();
  h2.el('stopBtn').click();
  h2.el('confirmStopBtn').click();
  const sentinelB = h2.createWakeLockSentinel();
  h2.wakeLockState.pendingRequests[0].resolve(sentinelB);
  await h2.flushMicrotasks();

  assert.equal(sentinelB.releaseCalls, 1);
  assert.equal(h2.el('wakeBadge').textContent, 'WL: OFF');
});

test('SR-09: Boot focuses primary control; confirmView traps Tab, handles Escape, updates confirmStats live, and hides signalBanner', async () => {
  const h = createHarness();
  assert.equal(h.doc.activeElement, h.el('startBtn'));

  h.el('startBtn').click();
  await h.flushMicrotasks();
  assert.equal(h.doc.activeElement, h.el('pauseBtn'));

  // Trigger a signal gap before opening confirmView
  h.advanceTime(12_000);
  assert.ok(!h.el('signalBanner').classList.contains('hidden'));

  h.el('stopBtn').click();
  assert.ok(!h.el('confirmView').classList.contains('hidden'));
  assert.equal(h.doc.activeElement, h.el('cancelStopBtn'));

  // Signal banner must stay hidden while confirmView is open
  assert.ok(h.el('signalBanner').classList.contains('hidden'));

  // Advance time while confirmView is open -> confirmStats updates live and signalBanner stays hidden
  h.advanceTime(3000);
  assert.match(h.el('confirmStats').textContent, /00:15/);
  assert.ok(h.el('signalBanner').classList.contains('hidden'));

  // Tab wraps strictly between cancelStopBtn and confirmStopBtn
  const tab1 = h.dispatchKey('Tab');
  assert.equal(tab1.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.el('confirmStopBtn'));

  const tab2 = h.dispatchKey('Tab');
  assert.equal(tab2.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.el('cancelStopBtn'));

  const shiftTab = h.dispatchKey('Tab', { shiftKey: true });
  assert.equal(shiftTab.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.el('confirmStopBtn'));

  // Escape closes confirmView, restores focus to stopBtn, and re-evaluates signalBanner
  const esc = h.dispatchKey('Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.ok(h.el('confirmView').classList.contains('hidden'));
  assert.equal(h.doc.activeElement, h.el('stopBtn'));
  assert.ok(!h.el('signalBanner').classList.contains('hidden'));
});

test('SR-09: Arrow keys move focus across visible controls and Space activates whatsappBtn', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  // In runView (running): visible controls are pauseBtn, stopBtn
  assert.equal(h.doc.activeElement, h.el('pauseBtn'));
  h.dispatchKey('ArrowRight');
  assert.equal(h.doc.activeElement, h.el('stopBtn'));
  h.dispatchKey('ArrowDown');
  assert.equal(h.doc.activeElement, h.el('pauseBtn'));
  h.dispatchKey('ArrowUp');
  assert.equal(h.doc.activeElement, h.el('stopBtn'));
  h.dispatchKey('ArrowLeft');
  assert.equal(h.doc.activeElement, h.el('pauseBtn'));

  // Go to summaryView
  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();
  assert.equal(h.doc.activeElement, h.el('whatsappBtn'));

  // Cycle through summary buttons: whatsappBtn -> webShareBtn -> copyBtn -> newRunBtn -> whatsappBtn
  h.dispatchKey('ArrowDown');
  assert.equal(h.doc.activeElement, h.el('webShareBtn'));
  h.dispatchKey('ArrowRight');
  assert.equal(h.doc.activeElement, h.el('copyBtn'));
  h.dispatchKey('ArrowDown');
  assert.equal(h.doc.activeElement, h.el('newRunBtn'));
  h.dispatchKey('ArrowDown');
  assert.equal(h.doc.activeElement, h.el('whatsappBtn'));

  // Space activates whatsappBtn
  const spaceEv = h.dispatchKey(' ');
  assert.equal(spaceEv.defaultPrevented, true);
  assert.match(h.el('shareFeedback').textContent, /WhatsApp/i);
});

// ---------------------------------------------------------------------------
// 3. Share & Clipboard Fallbacks (SR-10)
// ---------------------------------------------------------------------------

test('SR-10: webShareBtn stays visible and updates shareFeedback across unsupported, AbortError, error, and success', async () => {
  const cases = [
    { shareSupported: false, shareMode: 'resolve', expected: /non supportata/i },
    { shareSupported: true, shareMode: 'abort', expected: /annullata/i },
    { shareSupported: true, shareMode: 'error', expected: /Errore Web Share/i },
    { shareSupported: true, shareMode: 'resolve', expected: /completata/i },
  ];

  for (const c of cases) {
    const h = createHarness({
      shareSupported: c.shareSupported,
      shareMode: c.shareMode,
    });
    h.el('startBtn').click();
    h.el('stopBtn').click();
    h.el('confirmStopBtn').click();

    assert.ok(!h.el('webShareBtn').classList.contains('hidden'));
    h.el('webShareBtn').click();
    await h.flushMicrotasks();
    assert.match(h.el('shareFeedback').textContent, c.expected);
  }
});

test('SR-10: copyBtn falls back to document.execCommand("copy") and restores focus to copyBtn', async () => {
  // Missing navigator.clipboard, execCommand succeeds
  const h1 = createHarness({ clipboardSupported: false });
  h1.el('startBtn').click();
  h1.el('stopBtn').click();
  h1.el('confirmStopBtn').click();

  h1.el('copyBtn').focus();
  h1.el('copyBtn').click();
  await h1.flushMicrotasks();

  assert.deepEqual(h1.doc.execCommandCalls, ['copy']);
  assert.match(h1.el('shareFeedback').textContent, /copiato/i);
  assert.equal(h1.doc.activeElement, h1.el('copyBtn'));

  // Rejecting navigator.clipboard and failing execCommand reports failure and still restores focus
  const h2 = createHarness({ clipboardSupported: true, clipboardReject: true });
  h2.doc.execCommandResult = false;
  h2.el('startBtn').click();
  h2.el('stopBtn').click();
  h2.el('confirmStopBtn').click();

  h2.el('copyBtn').focus();
  h2.el('copyBtn').click();
  await h2.flushMicrotasks();

  assert.deepEqual(h2.doc.execCommandCalls, ['copy']);
  assert.match(h2.el('shareFeedback').textContent, /non riuscita/i);
  assert.equal(h2.doc.activeElement, h2.el('copyBtn'));
});

test('SR-10: whatsappBtn shows offline feedback when navigator.onLine === false', async () => {
  const h = createHarness({ onLine: false });
  h.el('startBtn').click();
  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();

  h.el('whatsappBtn').click();
  assert.match(h.el('shareFeedback').textContent, /Offline/i);
});

// ---------------------------------------------------------------------------
// 4. HTML/CSS & Service Worker Contracts (SR-02, SR-10, SR-11, SR-12, SR-14)
// ---------------------------------------------------------------------------

test('SR-02/SR-11: index.html preserves all DOM IDs, strict CSP, and aligned diagLine text', () => {
  const requiredIds = [
    'stateBadge', 'gpsBadge', 'wakeBadge', 'signalBanner',
    'runView', 'confirmView', 'summaryView',
    'distanceValue', 'timeValue', 'paceValue', 'diagLine',
    'startBtn', 'pauseBtn', 'stopBtn',
    'confirmStats', 'cancelStopBtn', 'confirmStopBtn',
    'sumDistance', 'sumTime', 'sumPace', 'sumGaps',
    'whatsappBtn', 'webShareBtn', 'copyBtn', 'newRunBtn', 'shareFeedback',
  ];
  for (const id of requiredIds) {
    assert.match(INDEX_HTML, new RegExp(`id="${id}"`), `Missing DOM ID #${id}`);
  }

  // Strict CSP & no inline JS/style
  assert.match(
    INDEX_HTML,
    /<meta http-equiv="Content-Security-Policy" content="[^"]*default-src 'self';[^"]*style-src 'self';[^"]*script-src 'self';/
  );
  assert.doesNotMatch(INDEX_HTML, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(INDEX_HTML, /\sstyle="/i);

  // Aligned initial diagLine text
  const doc = buildDomFromHtml(INDEX_HTML);
  assert.equal(
    doc.getElementById('diagLine').textContent.trim(),
    'Fix: 0 · Scart: 0 · Gap max: 0s · Standby: 0'
  );
});

test('SR-02/SR-11/SR-14: styles.css enforces additive #000000, focus-visible, diag-warn, overflow, CTA differentiation, and min sizes', () => {
  assert.match(STYLES_CSS, /--bg:\s*#000000;/);
  assert.match(STYLES_CSS, /--focus:\s*#facc15;/);
  assert.match(STYLES_CSS, /:focus-visible\s*\{[^}]*outline:\s*4px\s+solid\s+(var\(--focus\)|#facc15)/s);
  assert.match(STYLES_CSS, /\.diag-warn\s*\{/);
  assert.match(STYLES_CSS, /\.hud\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);

  // Differentiated newRunBtn vs whatsappBtn colors
  const newRunTag = INDEX_HTML.match(/<button[^>]*id="newRunBtn"[^>]*>/i)?.[0] || '';
  assert.ok(newRunTag, 'Missing #newRunBtn');
  assert.ok(
    /\bbtn-restart\b/.test(newRunTag) || /\.summary-view\s+\.btn-primary\s*\{/.test(STYLES_CSS),
    'Expected #newRunBtn to have differentiated styling (.btn-restart or .summary-view .btn-primary)'
  );
  if (/\bbtn-restart\b/.test(newRunTag)) {
    assert.match(STYLES_CSS, /\.btn-restart\s*\{/);
  }

  // Summary view uses flex-start (not space-between)
  assert.match(STYLES_CSS, /\.summary-view\s*\{[^}]*justify-content:\s*flex-start;/s);

  // All font-size declarations >= 18px
  const fontSizes = [...STYLES_CSS.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(fontSizes.length > 0);
  for (const sz of fontSizes) {
    assert.ok(sz >= 18, `Expected font-size >= 18px, found ${sz}px`);
  }

  // All button (.btn / .summary-view .btn) min-height declarations >= 52px
  const btnBlocks = [...STYLES_CSS.matchAll(/(?:^|\n)[^{]*\.btn[^{]*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(btnBlocks.length > 0, 'Expected .btn CSS rules');
  const btnMinHeights = btnBlocks.flatMap((block) =>
    [...block.matchAll(/min-height:\s*(\d+)px/g)].map((m) => Number(m[1]))
  );
  assert.ok(btnMinHeights.length > 0, 'Expected min-height on .btn rules');
  for (const mh of btnMinHeights) {
    assert.ok(mh >= 52, `Expected button min-height >= 52px, found ${mh}px`);
  }
});

test('SR-12: sw.js caches only same-origin GET responses with ok && basic, skips 404/500, and falls back to ./index.html on offline navigation', async () => {
  const listeners = new Map();
  const cacheStore = new Map();
  let nextFetchImpl = async () => {
    throw new Error('offline');
  };

  const cacheObj = {
    async addAll(urls) {
      for (const u of urls) cacheStore.set(u, { url: u, ok: true, type: 'basic' });
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      cacheStore.set(key, res);
    },
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      if (cacheStore.has(key)) return cacheStore.get(key);
      // ignoreSearch fallback check
      const noQuery = key.split('?')[0];
      return cacheStore.get(noQuery) || undefined;
    },
  };

  const swContext = {
    URL,
    Promise,
    caches: {
      async open() {
        return cacheObj;
      },
      async keys() {
        return ['smartrun-proto-v3', 'smartrun-proto-v4'];
      },
      async delete(k) {
        return k !== 'smartrun-proto-v4';
      },
      async match(req) {
        return cacheObj.match(req);
      },
    },
    fetch(req) {
      return nextFetchImpl(req);
    },
    self: null,
  };
  swContext.self = {
    location: { origin: 'https://example.test' },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  vm.createContext(swContext);
  vm.runInContext(SW_JS, swContext, { filename: 'sw.js' });

  const fetchListener = listeners.get('fetch');
  assert.ok(fetchListener, 'sw.js must register fetch listener');

  async function dispatchFetch(req) {
    let respondedWith = null;
    fetchListener({
      request: req,
      respondWith(p) {
        respondedWith = p;
      },
    });
    return respondedWith ? await respondedWith : undefined;
  }

  // 1. Ignores cross-origin & non-GET
  assert.equal(
    await dispatchFetch({ url: 'https://other.test/app.js', method: 'GET' }),
    undefined
  );
  assert.equal(
    await dispatchFetch({ url: 'https://example.test/api', method: 'POST' }),
    undefined
  );

  // 2. Does not cache 404 or 500 or non-basic
  for (const badRes of [
    { ok: false, status: 404, type: 'basic', clone() { return this; } },
    { ok: false, status: 500, type: 'basic', clone() { return this; } },
    { ok: true, status: 200, type: 'cors', clone() { return this; } },
  ]) {
    const reqUrl = `https://example.test/bad-${badRes.status}-${badRes.type}`;
    nextFetchImpl = async () => badRes;
    const res = await dispatchFetch({ url: reqUrl, method: 'GET' });
    assert.equal(res.status, badRes.status);
    assert.equal(cacheStore.has(reqUrl), false);
  }

  // 3. Caches ok && basic GET
  const goodUrl = 'https://example.test/app.js';
  nextFetchImpl = async () => ({ ok: true, status: 200, type: 'basic', clone() { return this; } });
  await dispatchFetch({ url: goodUrl, method: 'GET' });
  assert.equal(cacheStore.has(goodUrl), true);

  // 4. Offline navigation falls back to ./index.html
  const indexFallback = { ok: true, status: 200, type: 'basic', body: 'index-html' };
  cacheStore.set('./index.html', indexFallback);
  nextFetchImpl = async () => {
    throw new Error('Network down');
  };
  const navRes = await dispatchFetch({
    url: 'https://example.test/some/route?foo=1',
    method: 'GET',
    mode: 'navigate',
  });
  assert.equal(navRes, indexFallback);
});

// ---------------------------------------------------------------------------
// 5. Gate 2 Empirical Edge-Case & Boundary Probes
// ---------------------------------------------------------------------------

test('Gate2 Probe (GPS boundary): accuracy === 0 is accepted; Infinity, -Infinity, NaN coords/accuracy are discarded', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  // accuracy === 0 is valid
  h.emitPosition(45.4642, 9.19, 0);
  assert.equal(h.el('gpsBadge').textContent, 'GPS: ±0m');
  assert.match(h.el('gpsBadge').className, /badge-ok/);
  assert.equal(h.getStoredState().acceptedFixes, 1);

  // accuracy === Infinity / -Infinity are discarded with lastFixAccuracyM = null
  h.advanceTime(2000);
  h.emitPosition(45.465, 9.19, Infinity);
  assert.equal(h.getStoredState().lastFixAccuracyM, null);
  h.emitPosition(45.465, 9.19, -Infinity);
  assert.equal(h.getStoredState().lastFixAccuracyM, null);

  // NaN coordinates are discarded without incrementing acceptedFixes or distanceM
  h.emitPosition(Number.NaN, 9.19, 5);
  h.emitPosition(45.465, Number.NaN, 5);

  assert.equal(h.getStoredState().acceptedFixes, 1);
  assert.equal(h.getStoredState().discardedAcc, 4);
  assert.equal(h.getStoredState().distanceM, 0);
});

test('Gate2 Probe (Clock skew & negative elapsedMs): backward clock jump never reduces elapsedMs or causes NaN/Infinity jump', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  h.emitPosition(45.0, 9.0, 5);
  h.advanceTime(10_000);
  assert.equal(h.el('timeValue').textContent, '00:10');

  // Simulate OS clock skew backward by 30 seconds
  h.setNow(h.getNow() - 30_000);
  h.emitPosition(45.0005, 9.0, 5); // ~55m away with dtSec < 0 -> rejected as impossible jump, no NaN
  assert.equal(h.getStoredState().discardedJump, 1);
  assert.equal(h.getStoredState().distanceM, 0);
  assert.equal(h.el('timeValue').textContent, '00:10');

  // Pause under backward clock skew preserves non-negative elapsedMs >= 10s
  h.el('pauseBtn').click();
  assert.ok(h.getStoredState().elapsedMs >= 10_000);
  assert.equal(h.el('timeValue').textContent, '00:10');
});

test('Gate2 Probe (Rapid transitions & recovery): Pausa -> Riprendi -> Stop -> Annulla -> Conferma Stop + consecutive GPS errors then recovery', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();
  assert.equal(h.watchCallbacks.size, 1);

  // 3 consecutive GPS errors
  h.emitPositionError(1);
  h.emitPositionError(2);
  h.emitPositionError(3);
  assert.equal(h.getStoredState().gpsErrorCount, 3);
  assert.equal(h.el('gpsBadge').textContent, 'GPS: ERR');

  // Recovery via 2 valid fixes
  h.emitPosition(45.0, 9.0, 6);
  assert.equal(h.el('gpsBadge').textContent, 'GPS: ±6m');
  h.advanceTime(10_000);
  h.emitPosition(45.0005, 9.0, 6); // ~55.6m in 10s (~5.56 m/s < 10 m/s)

  // Rapid Pausa -> Riprendi -> Stop -> Annulla -> Conferma Stop
  h.el('pauseBtn').click();
  assert.equal(h.watchCallbacks.size, 0);
  h.el('pauseBtn').click();
  assert.equal(h.watchCallbacks.size, 1);
  h.advanceTime(5000);

  h.el('stopBtn').click();
  assert.ok(!h.el('confirmView').classList.contains('hidden'));
  h.el('cancelStopBtn').click();
  assert.ok(h.el('confirmView').classList.contains('hidden'));
  assert.equal(h.doc.activeElement, h.el('stopBtn'));

  h.el('stopBtn').click();
  h.el('confirmStopBtn').click();
  assert.equal(h.watchCallbacks.size, 0);
  assert.equal(h.el('stateBadge').textContent, 'STOP');
  assert.equal(h.el('gpsBadge').textContent, 'GPS: OK');
  assert.match(h.el('sumGaps').textContent, /^GPS recuperato \(3 err\) · Standby: 0$/);
  assert.match(h.el('sumGaps').className, /diag-warn/);
  assert.match(decodeURIComponent(h.el('whatsappBtn').href), /GPS recuperato: 3 err/);
});

test('Gate2 Probe (GPS: ERR + Pausa + reload + Stop): preserves error across paused reload into summary', async () => {
  const storageMap = new Map();
  const h1 = createHarness({ storageMap });
  h1.el('startBtn').click();
  await h1.flushMicrotasks();
  h1.advanceTime(3000);
  h1.emitPositionError(1);
  h1.el('pauseBtn').click();
  assert.equal(h1.el('gpsBadge').textContent, 'GPS: PAUSA');

  // Reload while paused
  const h2 = createHarness({ storageMap, initialNowMs: h1.getNow() + 20_000 });
  await h2.flushMicrotasks();
  assert.equal(h2.el('stateBadge').textContent, 'IN PAUSA');
  assert.equal(h2.el('gpsBadge').textContent, 'GPS: PAUSA');
  assert.equal(h2.doc.activeElement, h2.el('pauseBtn'));

  h2.el('stopBtn').click();
  h2.el('confirmStopBtn').click();
  assert.equal(h2.el('gpsBadge').textContent, 'GPS: ERR');
  assert.match(h2.el('sumGaps').textContent, /Errore GPS: Permesso GPS negato/);
  assert.doesNotMatch(h2.el('sumGaps').textContent, /Nessun buco GPS rilevato/);
});

test('Gate2 Probe (0.00 km pace & >1h duration): pace stays —:— below 50m or 5s and formats >1h duration', async () => {
  const h = createHarness();
  h.el('startBtn').click();
  await h.flushMicrotasks();

  h.advanceTime(60_000);
  assert.equal(h.el('distanceValue').textContent, '0.00');
  assert.equal(h.el('paceValue').textContent, '—:—');

  h.advanceTime(3_601_000); // 1h 01m 01s total
  assert.equal(h.el('timeValue').textContent, '1:01:01');
  assert.equal(h.el('paceValue').textContent, '—:—');
});

test('Gate2 Probe (D-pad & modal isolation): Arrow keys inside confirmView stay inside confirmView; Space/Escape/Tab behave cleanly', async () => {
  const h = createHarness();

  // Escape when confirmView is closed (idle) does not preventDefault or change state
  const escIdle = h.dispatchKey('Escape');
  assert.equal(escIdle.defaultPrevented, false);
  assert.equal(h.el('stateBadge').textContent, 'PRONTO');

  // Start run -> Space on <button> is NOT intercepted by document keydown handler
  h.el('startBtn').click();
  await h.flushMicrotasks();
  assert.equal(h.doc.activeElement, h.el('pauseBtn'));
  const spaceOnBtn = h.dispatchKey(' ');
  assert.equal(spaceOnBtn.defaultPrevented, false);

  // Open confirmView -> Arrow keys must stay strictly within [cancelStopBtn, confirmStopBtn]
  h.el('stopBtn').click();
  assert.ok(!h.el('confirmView').classList.contains('hidden'));
  assert.ok(h.el('runView').classList.contains('hidden'));
  assert.equal(h.doc.activeElement, h.el('cancelStopBtn'));

  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']) {
    const ev = h.dispatchKey(key);
    assert.equal(ev.defaultPrevented, true);
    assert.ok(
      h.doc.activeElement === h.el('cancelStopBtn') ||
        h.doc.activeElement === h.el('confirmStopBtn'),
      `Arrow key ${key} escaped confirmView to ${h.doc.activeElement?.id}`
    );
  }

  // Confirm stop -> in summaryView, Tab is NOT intercepted and Escape does nothing
  h.el('confirmStopBtn').click();
  assert.ok(!h.el('summaryView').classList.contains('hidden'));
  h.el('webShareBtn').focus();
  const tabSummary = h.dispatchKey('Tab');
  assert.equal(tabSummary.defaultPrevented, false);
  const escSummary = h.dispatchKey('Escape');
  assert.equal(escSummary.defaultPrevented, false);
  assert.ok(!h.el('summaryView').classList.contains('hidden'));
});

test('Gate2 Probe (Storage resilience): corrupted JSON variants & QuotaExceededError on setItem never crash app', async () => {
  for (const raw of ['{bad json', 'null', '[]', '123', '"running"']) {
    const storageMap = new Map([['smartrun_proto_v1', raw]]);
    const h = createHarness({ storageMap });
    assert.equal(h.el('stateBadge').textContent, 'PRONTO');
  }

  const quotaErr = new Error('QuotaExceededError');
  quotaErr.name = 'QuotaExceededError';
  const hQuota = createHarness({ throwOnSetItem: quotaErr });
  hQuota.el('startBtn').click();
  await hQuota.flushMicrotasks();
  hQuota.emitPosition(45.0, 9.0, 5);
  hQuota.advanceTime(2000);
  hQuota.el('pauseBtn').click();
  hQuota.el('pauseBtn').click();
  hQuota.el('stopBtn').click();
  hQuota.el('confirmStopBtn').click();
  assert.equal(hQuota.el('stateBadge').textContent, 'STOP');
  hQuota.el('newRunBtn').click();
  assert.equal(hQuota.el('stateBadge').textContent, 'PRONTO');
});

test('Gate2 Probe (sw.js edge cases): passes ignoreSearch:true for ?source=pwa, skips POST/PUT/cross-origin, survives cache.put rejection', async () => {
  const listeners = new Map();
  const matchCalls = [];
  const cacheStore = new Map([
    ['./index.html', { ok: true, status: 200, type: 'basic', body: 'index' }],
    ['./app.js', { ok: true, status: 200, type: 'basic', body: 'app' }],
  ]);

  let rejectCachePut = false;
  let nextFetchImpl = async () => {
    throw new Error('offline');
  };

  const cacheObj = {
    async addAll() {},
    async put() {
      if (rejectCachePut) throw new Error('QuotaExceededError');
    },
    async match(req, opts) {
      matchCalls.push({ url: typeof req === 'string' ? req : req.url, opts });
      const key = typeof req === 'string' ? req : req.url;
      if (opts && opts.ignoreSearch) {
        const clean = key.replace(/^https:\/\/example\.test\//, './').split('?')[0];
        if (cacheStore.has(clean)) return cacheStore.get(clean);
      }
      return cacheStore.get(key) || undefined;
    },
  };

  const swContext = {
    URL,
    Promise,
    caches: {
      async open() { return cacheObj; },
      async keys() { return []; },
      async delete() { return true; },
      async match(req, opts) { return cacheObj.match(req, opts); },
    },
    fetch(req) { return nextFetchImpl(req); },
    self: {
      location: { origin: 'https://example.test' },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
      addEventListener(type, fn) { listeners.set(type, fn); },
    },
  };

  vm.createContext(swContext);
  vm.runInContext(SW_JS, swContext, { filename: 'sw.js' });
  const fetchListener = listeners.get('fetch');

  async function dispatchFetch(req) {
    let respondedWith = null;
    fetchListener({
      request: req,
      respondWith(p) { respondedWith = p; },
    });
    return respondedWith ? await respondedWith : undefined;
  }

  // POST, PUT, and cross-origin are ignored
  assert.equal(await dispatchFetch({ url: 'https://example.test/index.html', method: 'POST' }), undefined);
  assert.equal(await dispatchFetch({ url: 'https://example.test/index.html', method: 'PUT' }), undefined);
  assert.equal(await dispatchFetch({ url: 'https://wa.me/?text=hi', method: 'GET' }), undefined);

  // Offline ./index.html?source=pwa matches cached ./index.html using { ignoreSearch: true }
  const pwaRes = await dispatchFetch({
    url: 'https://example.test/index.html?source=pwa',
    method: 'GET',
    mode: 'navigate',
  });
  assert.equal(pwaRes.body, 'index');
  assert.equal(matchCalls[0].opts?.ignoreSearch, true);

  // cache.put rejection does not break live fetch response
  rejectCachePut = true;
  const liveRes = { ok: true, status: 200, type: 'basic', clone() { return this; }, body: 'fresh' };
  nextFetchImpl = async () => liveRes;
  const fetched = await dispatchFetch({ url: 'https://example.test/app.js', method: 'GET' });
  assert.equal(fetched, liveRes);
});
