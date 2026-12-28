(() => {
  'use strict';

  const STORAGE_KEY = 'smartrun_proto_v1';
  const MAX_ACCURACY_M = 35;
  const MAX_SPEED_MPS = 10; // ~36 km/h impossible jump filter
  const MIN_STEP_M = 2;
  const SIGNAL_GAP_WARN_SEC = 10;

  // DOM references
  const stateBadge = document.getElementById('stateBadge');
  const gpsBadge = document.getElementById('gpsBadge');
  const wakeBadge = document.getElementById('wakeBadge');
  const signalBanner = document.getElementById('signalBanner');

  const runView = document.getElementById('runView');
  const confirmView = document.getElementById('confirmView');
  const summaryView = document.getElementById('summaryView');

  const distanceValue = document.getElementById('distanceValue');
  const timeValue = document.getElementById('timeValue');
  const paceValue = document.getElementById('paceValue');
  const diagLine = document.getElementById('diagLine');

  const startBtn = document.getElementById('startBtn');
  const pauseBtn = document.getElementById('pauseBtn');
  const stopBtn = document.getElementById('stopBtn');

  const confirmStats = document.getElementById('confirmStats');
  const cancelStopBtn = document.getElementById('cancelStopBtn');
  const confirmStopBtn = document.getElementById('confirmStopBtn');

  const sumDistance = document.getElementById('sumDistance');
  const sumTime = document.getElementById('sumTime');
  const sumPace = document.getElementById('sumPace');
  const sumGaps = document.getElementById('sumGaps');
  const whatsappBtn = document.getElementById('whatsappBtn');
  const webShareBtn = document.getElementById('webShareBtn');
  const copyBtn = document.getElementById('copyBtn');
  const newRunBtn = document.getElementById('newRunBtn');
  const shareFeedback = document.getElementById('shareFeedback');

  function createInitialState() {
    return {
      status: 'idle', // 'idle' | 'running' | 'paused' | 'stopped'
      distanceM: 0,
      elapsedMs: 0,
      lastTickAt: null,
      lastValidFix: null, // { lat, lng, ts, acc }
      lastAnyFixTs: null,
      lastFixAccuracyM: null,
      lastGapRefElapsedMs: 0,
      acceptedFixes: 0,
      discardedAcc: 0,
      discardedJump: 0,
      gapCount: 0,
      maxGapSec: 0,
      inGap: false,
      standbyEvents: 0,
      gpsError: null,
      lastGpsError: null,
      gpsErrorCount: 0,
      startedAt: null,
      stoppedAt: null,
    };
  }

  let state = loadState() || createInitialState();
  let watchId = null;
  let tickInterval = null;
  let wakeLock = null;

  function toNonNegNum(val, fallback = 0) {
    return typeof val === 'number' && Number.isFinite(val) && val >= 0
      ? val
      : fallback;
  }

  function toNonNegInt(val, fallback = 0) {
    return typeof val === 'number' && Number.isFinite(val) && val >= 0
      ? Math.floor(val)
      : fallback;
  }

  function toOptionalNonNegInt(val) {
    return typeof val === 'number' && Number.isFinite(val) && val >= 0
      ? Math.floor(val)
      : null;
  }

  function toOptionalString(val) {
    return typeof val === 'string' && val.length > 0 ? val : null;
  }

  function sanitizeLastValidFix(fix) {
    if (!fix || typeof fix !== 'object') return null;
    if (
      typeof fix.lat === 'number' &&
      Number.isFinite(fix.lat) &&
      typeof fix.lng === 'number' &&
      Number.isFinite(fix.lng) &&
      typeof fix.ts === 'number' &&
      Number.isFinite(fix.ts) &&
      fix.ts >= 0 &&
      typeof fix.acc === 'number' &&
      Number.isFinite(fix.acc) &&
      fix.acc >= 0
    ) {
      return {
        lat: fix.lat,
        lng: fix.lng,
        ts: fix.ts,
        acc: Math.round(fix.acc),
      };
    }
    return null;
  }

  // --- Persistence ---
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // Ignore storage quota / privacy mode errors
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const validStatuses = ['idle', 'running', 'paused', 'stopped'];
      if (!validStatuses.includes(parsed.status)) return null;

      const base = createInitialState();
      const elapsedMs = toNonNegNum(parsed.elapsedMs, 0);
      const lastGapRefElapsedMs = Math.min(
        elapsedMs,
        toNonNegNum(parsed.lastGapRefElapsedMs, 0)
      );

      return {
        ...base,
        status: parsed.status,
        distanceM: toNonNegNum(parsed.distanceM, 0),
        elapsedMs,
        lastTickAt: toOptionalNonNegInt(parsed.lastTickAt),
        lastValidFix: sanitizeLastValidFix(parsed.lastValidFix),
        lastAnyFixTs: toOptionalNonNegInt(parsed.lastAnyFixTs),
        lastFixAccuracyM: toOptionalNonNegInt(parsed.lastFixAccuracyM),
        lastGapRefElapsedMs,
        acceptedFixes: toNonNegInt(parsed.acceptedFixes, 0),
        discardedAcc: toNonNegInt(parsed.discardedAcc, 0),
        discardedJump: toNonNegInt(parsed.discardedJump, 0),
        gapCount: toNonNegInt(parsed.gapCount, 0),
        maxGapSec: toNonNegInt(parsed.maxGapSec, 0),
        inGap: Boolean(parsed.inGap),
        standbyEvents: toNonNegInt(parsed.standbyEvents, 0),
        gpsError: toOptionalString(parsed.gpsError),
        lastGpsError: toOptionalString(parsed.lastGpsError),
        gpsErrorCount: toNonNegInt(parsed.gpsErrorCount, 0),
        startedAt: toOptionalNonNegInt(parsed.startedAt),
        stoppedAt: toOptionalNonNegInt(parsed.stoppedAt),
      };
    } catch (_) {
      return null;
    }
  }

  function getActiveElapsedMs(now = Date.now()) {
    if (state.status === 'running' && state.lastTickAt !== null) {
      return state.elapsedMs + Math.max(0, now - state.lastTickAt);
    }
    return state.elapsedMs;
  }

  function getCurrentGapSec(now = Date.now()) {
    return Math.max(
      0,
      Math.floor((getActiveElapsedMs(now) - state.lastGapRefElapsedMs) / 1000)
    );
  }

  // --- Math / Formatting ---
  function haversineM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistanceKm(meters) {
    return (meters / 1000).toFixed(2);
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatPace(meters, ms) {
    if (meters < 50 || ms < 5000) return '—:—';
    const km = meters / 1000;
    const secPerKm = ms / 1000 / km;
    if (!Number.isFinite(secPerKm) || secPerKm > 3600) return '—:—';
    const totalSec = Math.round(secPerKm);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function getGpsSummaryInfo() {
    const activeErr = state.gpsError || state.lastGpsError;
    if (state.gpsError || (state.gpsErrorCount > 0 && state.acceptedFixes === 0)) {
      return {
        caseId: 1,
        badgeText: 'GPS: ERR',
        badgeCls: 'badge badge-warn',
        sumGapsText: `Errore GPS: ${activeErr || 'Sconosciuto'} · Standby: ${state.standbyEvents}`,
        sumGapsCls: 'diag-line diag-warn',
        shareSuffix: ` (Errore GPS: ${activeErr || 'Sconosciuto'})`,
      };
    }
    if (state.acceptedFixes === 0) {
      return {
        caseId: 2,
        badgeText: 'GPS: NO FIX',
        badgeCls: 'badge badge-warn',
        sumGapsText: `Nessun fix GPS ricevuto · Standby: ${state.standbyEvents}`,
        sumGapsCls: 'diag-line diag-warn',
        shareSuffix: ' (Nessun fix GPS)',
      };
    }
    if (state.gapCount > 0 || state.gpsErrorCount > 0) {
      const sumGapsText =
        state.gapCount > 0
          ? `Attenzione: ${state.gapCount} buchi GPS (max ${state.maxGapSec}s)${state.gpsErrorCount > 0 ? ` · ${state.gpsErrorCount} err` : ''} · Standby: ${state.standbyEvents}`
          : `GPS recuperato (${state.gpsErrorCount} err) · Standby: ${state.standbyEvents}`;
      const shareSuffix =
        state.gapCount > 0
          ? ` (Segnale assente: ${state.gapCount} gap, max ${state.maxGapSec}s${state.gpsErrorCount > 0 ? `, ${state.gpsErrorCount} err GPS` : ''})`
          : ` (GPS recuperato: ${state.gpsErrorCount} err)`;
      return {
        caseId: 3,
        badgeText: 'GPS: OK',
        badgeCls: 'badge badge-ok',
        sumGapsText,
        sumGapsCls: 'diag-line diag-warn',
        shareSuffix,
      };
    }
    return {
      caseId: 4,
      badgeText: 'GPS: OK',
      badgeCls: 'badge badge-ok',
      sumGapsText: `Nessun buco GPS rilevato · Standby: ${state.standbyEvents}`,
      sumGapsCls: 'diag-line',
      shareSuffix: '',
    };
  }

  function buildShareText() {
    const km = formatDistanceKm(state.distanceM);
    const time = formatDuration(state.elapsedMs);
    const pace = formatPace(state.distanceM, state.elapsedMs);
    const { shareSuffix } = getGpsSummaryInfo();
    return `Corsa SmartRun: ${km} km in ${time} · Passo medio ${pace} /km${shareSuffix}`;
  }

  // --- Wake Lock API ---
  function updateWakeBadge(label, cls) {
    wakeBadge.textContent = `WL: ${label}`;
    wakeBadge.className = `badge ${cls}`;
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      updateWakeBadge('N/A', 'badge-muted');
      return;
    }
    if (wakeLock && !wakeLock.released) return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (state.status !== 'running') {
        try {
          await sentinel.release();
        } catch (_) {}
        return;
      }
      wakeLock = sentinel;
      updateWakeBadge('ON', 'badge-ok');
      sentinel.addEventListener('release', () => {
        if (wakeLock !== sentinel) return;
        wakeLock = null;
        if (state.status === 'running') {
          updateWakeBadge('OFF', 'badge-warn');
        } else {
          updateWakeBadge('OFF', 'badge-muted');
        }
      });
    } catch (_) {
      if (state.status === 'running') {
        updateWakeBadge('ERR', 'badge-warn');
      }
    }
  }

  async function releaseWakeLock() {
    const sentinel = wakeLock;
    wakeLock = null;
    if (sentinel) {
      try {
        await sentinel.release();
      } catch (_) {}
    }
    if ('wakeLock' in navigator) {
      updateWakeBadge('OFF', 'badge-muted');
    } else {
      updateWakeBadge('N/A', 'badge-muted');
    }
  }

  // --- GPS watchPosition ---
  function startGpsWatch() {
    if (!('geolocation' in navigator)) {
      const msg = 'GPS non supportato';
      state.gpsError = msg;
      state.lastGpsError = msg;
      state.gpsErrorCount += 1;
      saveState();
      render();
      return;
    }
    if (watchId !== null) return;
    watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 15000,
    });
  }

  function stopGpsWatch() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
  }

  function onPosition(pos) {
    if (state.status !== 'running') return;
    const now = Date.now();
    const coords = pos && pos.coords ? pos.coords : {};
    const { latitude: lat, longitude: lng, accuracy } = coords;
    const hasValidAccuracy =
      typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0;
    const hasValidCoords =
      typeof lat === 'number' &&
      Number.isFinite(lat) &&
      typeof lng === 'number' &&
      Number.isFinite(lng);

    state.gpsError = null;
    state.lastAnyFixTs = now;
    state.lastFixAccuracyM = hasValidAccuracy ? Math.round(accuracy) : null;

    if (!hasValidCoords || !hasValidAccuracy || accuracy > MAX_ACCURACY_M) {
      state.discardedAcc += 1;
      saveState();
      render();
      return;
    }

    const gapSec = getCurrentGapSec(now);
    if (gapSec > SIGNAL_GAP_WARN_SEC) {
      state.maxGapSec = Math.max(state.maxGapSec, gapSec);
      if (!state.inGap) {
        state.gapCount += 1;
      }
    }

    if (state.lastValidFix) {
      const dtSec = (now - state.lastValidFix.ts) / 1000;
      const dist = haversineM(
        state.lastValidFix.lat,
        state.lastValidFix.lng,
        lat,
        lng
      );
      const speed =
        dist < MIN_STEP_M ? 0 : dtSec > 0 ? dist / dtSec : Infinity;

      if (speed > MAX_SPEED_MPS) {
        state.discardedJump += 1;
        saveState();
        render();
        return;
      }

      if (dist >= MIN_STEP_M) {
        state.distanceM += dist;
      }
    }

    state.inGap = false;
    state.lastGapRefElapsedMs = getActiveElapsedMs(now);
    state.lastValidFix = { lat, lng, ts: now, acc: Math.round(accuracy) };
    state.acceptedFixes += 1;
    saveState();
    render();
  }

  function onPositionError(err) {
    if (state.status !== 'running') return;
    let msg = 'Timeout GPS';
    if (err && err.code === 1) {
      msg = 'Permesso GPS negato';
    } else if (err && err.code === 2) {
      msg = 'Segnale GPS assente';
    }
    state.gpsError = msg;
    state.lastGpsError = msg;
    state.gpsErrorCount += 1;
    saveState();
    render();
  }

  // --- Timer ---
  function startTick() {
    if (tickInterval !== null) return;
    tickInterval = setInterval(() => {
      if (state.status !== 'running') return;
      const now = Date.now();
      if (state.lastTickAt !== null) {
        state.elapsedMs += Math.max(0, now - state.lastTickAt);
      }
      state.lastTickAt = now;

      const gapSec = getCurrentGapSec(now);
      if (gapSec > SIGNAL_GAP_WARN_SEC) {
        if (!state.inGap) {
          state.gapCount += 1;
          state.inGap = true;
        }
        state.maxGapSec = Math.max(state.maxGapSec, gapSec);
      }

      saveState();
      render();
    }, 1000);
  }

  function stopTick() {
    if (tickInterval !== null) {
      clearInterval(tickInterval);
      tickInterval = null;
    }
  }

  // --- Actions ---
  function startRun() {
    state = createInitialState();
    const now = Date.now();
    state.status = 'running';
    state.startedAt = now;
    state.lastTickAt = now;
    saveState();
    startGpsWatch();
    startTick();
    requestWakeLock();
    showView('run');
    render();
    pauseBtn.focus();
  }

  function togglePause() {
    if (state.status === 'running') {
      const now = Date.now();
      if (state.lastTickAt !== null) {
        state.elapsedMs += Math.max(0, now - state.lastTickAt);
      }
      state.lastTickAt = null;
      // Clear lastValidFix so movement during pause is NOT added on resume
      // Do NOT clear state.gpsError on pause (cleared only on valid fix, resume, or resetToIdle)
      state.lastValidFix = null;
      state.inGap = false;
      state.status = 'paused';
      stopGpsWatch();
      stopTick();
      releaseWakeLock();
      saveState();
      render();
    } else if (state.status === 'paused') {
      const now = Date.now();
      state.status = 'running';
      state.lastTickAt = now;
      state.lastGapRefElapsedMs = state.elapsedMs;
      state.lastValidFix = null;
      state.inGap = false;
      state.gpsError = null;
      saveState();
      startGpsWatch();
      startTick();
      requestWakeLock();
      render();
    }
  }

  function openStopConfirm() {
    showView('confirm');
    render();
    cancelStopBtn.focus();
  }

  function cancelStopConfirm() {
    showView('run');
    render();
    stopBtn.focus();
  }

  function confirmStop() {
    if (state.status === 'running' && state.lastTickAt !== null) {
      state.elapsedMs += Math.max(0, Date.now() - state.lastTickAt);
    }
    state.lastTickAt = null;
    state.status = 'stopped';
    state.stoppedAt = Date.now();
    stopGpsWatch();
    stopTick();
    releaseWakeLock();
    saveState();
    shareFeedback.textContent = '';
    showView('summary');
    render();
    whatsappBtn.focus();
  }

  function resetToIdle() {
    stopGpsWatch();
    stopTick();
    releaseWakeLock();
    state = createInitialState();
    saveState();
    shareFeedback.textContent = '';
    showView('run');
    render();
    startBtn.focus();
  }

  function viewFromHash() {
    const h = (window.location.hash || '').replace(/^#/, '');
    if (h === 'run' || h === 'confirm' || h === 'summary') return h;
    return null;
  }

  function defaultViewForStatus() {
    return state.status === 'stopped' ? 'summary' : 'run';
  }

  function showView(view, options = {}) {
    const { push = true, replace = false } = options;
    runView.classList.toggle('hidden', view !== 'run');
    confirmView.classList.toggle('hidden', view !== 'confirm');
    summaryView.classList.toggle('hidden', view !== 'summary');

    if (typeof window.history !== 'undefined' && window.history.pushState) {
      const targetHash = `#${view}`;
      const currentView =
        (window.history.state && window.history.state.view) || viewFromHash();
      try {
        if (replace) {
          window.history.replaceState({ view }, '', targetHash);
        } else if (push && (currentView !== view || window.location.hash !== targetHash)) {
          window.history.pushState({ view }, '', targetHash);
        }
      } catch (_) {
        // Ignore history errors in restricted contexts
      }
    }
  }

  const lastRendered = {
    stateText: '',
    stateCls: '',
    gpsText: '',
    gpsCls: '',
    bannerMsg: '',
    km: '',
    time: '',
    pace: '',
    diag: '',
    confirmStats: '',
    pauseText: '',
    sumDistance: '',
    sumTime: '',
    sumPace: '',
    sumGaps: '',
    sumGapsCls: '',
    waHref: '',
  };

  function setText(el, key, value) {
    if (lastRendered[key] !== value) {
      lastRendered[key] = value;
      el.textContent = value;
    }
  }

  function setClass(el, key, value) {
    if (lastRendered[key] !== value) {
      lastRendered[key] = value;
      el.className = value;
    }
  }

  // --- Rendering ---
  function render() {
    // State badge
    let sText = 'STOP';
    let sCls = 'badge badge-stopped';
    if (state.status === 'idle') {
      sText = 'PRONTO';
      sCls = 'badge badge-idle';
    } else if (state.status === 'running') {
      sText = 'IN CORSA';
      sCls = 'badge badge-running';
    } else if (state.status === 'paused') {
      sText = 'IN PAUSA';
      sCls = 'badge badge-paused';
    }
    setText(stateBadge, 'stateText', sText);
    setClass(stateBadge, 'stateCls', sCls);

    // GPS badge
    let gText = 'GPS: —';
    let gCls = 'badge badge-muted';
    if (state.status === 'idle') {
      gText = 'GPS: —';
      gCls = 'badge badge-muted';
    } else if (state.status === 'paused') {
      gText = 'GPS: PAUSA';
      gCls = 'badge badge-muted';
    } else if (state.status === 'stopped') {
      const gpsInfo = getGpsSummaryInfo();
      gText = gpsInfo.badgeText;
      gCls = gpsInfo.badgeCls;
    } else if (state.gpsError) {
      gText = 'GPS: ERR';
      gCls = 'badge badge-warn';
    } else if (state.lastFixAccuracyM !== null) {
      const ok = state.lastFixAccuracyM <= MAX_ACCURACY_M;
      gText = `GPS: ±${state.lastFixAccuracyM}m`;
      gCls = ok ? 'badge badge-ok' : 'badge badge-warn';
    }
    setText(gpsBadge, 'gpsText', gText);
    setClass(gpsBadge, 'gpsCls', gCls);

    // Signal gap banner (suppressed while confirmView modal is open)
    const isConfirmOpen = !confirmView.classList.contains('hidden');
    let bannerMsg = '';
    if (!isConfirmOpen && state.status === 'running') {
      if (state.gpsError) {
        bannerMsg = state.gpsError;
      } else {
        const gapSec = getCurrentGapSec(Date.now());
        if (gapSec > SIGNAL_GAP_WARN_SEC) {
          bannerMsg = `Segnale assente (${gapSec}s) — km non inventati`;
        }
      }
    }
    if (lastRendered.bannerMsg !== bannerMsg) {
      lastRendered.bannerMsg = bannerMsg;
      if (bannerMsg) {
        signalBanner.textContent = bannerMsg;
        signalBanner.classList.remove('hidden');
      } else {
        signalBanner.classList.add('hidden');
      }
    }

    // Metrics
    const km = formatDistanceKm(state.distanceM);
    const time = formatDuration(state.elapsedMs);
    const pace = formatPace(state.distanceM, state.elapsedMs);
    const diag = `Fix: ${state.acceptedFixes} · Scart: ${state.discardedAcc + state.discardedJump} · Gap max: ${state.maxGapSec}s · Standby: ${state.standbyEvents}`;

    setText(distanceValue, 'km', km);
    setText(timeValue, 'time', time);
    setText(paceValue, 'pace', pace);
    setText(diagLine, 'diag', diag);

    if (isConfirmOpen) {
      setText(confirmStats, 'confirmStats', `${km} km · ${time}`);
    }

    // Controls
    startBtn.classList.toggle('hidden', state.status !== 'idle');
    pauseBtn.classList.toggle(
      'hidden',
      state.status !== 'running' && state.status !== 'paused'
    );
    stopBtn.classList.toggle(
      'hidden',
      state.status !== 'running' && state.status !== 'paused'
    );
    setText(
      pauseBtn,
      'pauseText',
      state.status === 'paused' ? 'Riprendi' : 'Pausa'
    );

    // Update summary DOM only when stopped (avoids hidden DOM work while running)
    if (state.status === 'stopped') {
      const gpsInfo = getGpsSummaryInfo();
      setText(sumDistance, 'sumDistance', km);
      setText(sumTime, 'sumTime', time);
      setText(sumPace, 'sumPace', pace);
      setText(sumGaps, 'sumGaps', gpsInfo.sumGapsText);
      setClass(sumGaps, 'sumGapsCls', gpsInfo.sumGapsCls);

      const href = `https://wa.me/?text=${encodeURIComponent(buildShareText())}`;
      if (lastRendered.waHref !== href) {
        lastRendered.waHref = href;
        whatsappBtn.href = href;
      }
    }
  }

  // --- Keyboard / D-Pad & Modal Focus Trap ---
  function isVisibleFocusable(el) {
    return Boolean(
      el &&
        !el.disabled &&
        !el.classList.contains('hidden') &&
        !el.closest('.hidden')
    );
  }

  function getActiveControls() {
    if (!confirmView.classList.contains('hidden')) {
      return [cancelStopBtn, confirmStopBtn].filter(isVisibleFocusable);
    }
    if (!summaryView.classList.contains('hidden')) {
      return [whatsappBtn, webShareBtn, copyBtn, newRunBtn].filter(
        isVisibleFocusable
      );
    }
    return [startBtn, pauseBtn, stopBtn].filter(isVisibleFocusable);
  }

  document.addEventListener('keydown', (e) => {
    const isConfirmOpen = !confirmView.classList.contains('hidden');

    if (isConfirmOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelStopConfirm();
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const controls = getActiveControls();
        if (controls.length === 0) return;
        const idx = controls.indexOf(document.activeElement);
        const nextIdx =
          idx === -1
            ? 0
            : (idx + (e.shiftKey ? -1 : 1) + controls.length) %
              controls.length;
        controls[nextIdx].focus();
        return;
      }
    }

    if (
      e.key === 'ArrowDown' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowLeft'
    ) {
      e.preventDefault();
      const controls = getActiveControls();
      if (controls.length === 0) return;
      const idx = controls.indexOf(document.activeElement);
      if (idx === -1) {
        controls[0].focus();
        return;
      }
      const delta =
        e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
      const nextIdx = (idx + delta + controls.length) % controls.length;
      controls[nextIdx].focus();
      return;
    }

    if (
      (e.key === ' ' || e.key === 'Spacebar') &&
      document.activeElement === whatsappBtn
    ) {
      e.preventDefault();
      whatsappBtn.click();
    }
  });

  // --- Events ---
  startBtn.addEventListener('click', startRun);
  pauseBtn.addEventListener('click', togglePause);
  stopBtn.addEventListener('click', openStopConfirm);
  cancelStopBtn.addEventListener('click', cancelStopConfirm);
  confirmStopBtn.addEventListener('click', confirmStop);
  newRunBtn.addEventListener('click', resetToIdle);

  whatsappBtn.addEventListener('click', () => {
    if (navigator.onLine === false) {
      shareFeedback.textContent =
        'Offline: WhatsApp richiede rete (usa Copia testo).';
    } else {
      shareFeedback.textContent = 'Apertura WhatsApp (wa.me)…';
    }
  });

  webShareBtn.addEventListener('click', async () => {
    if (typeof navigator.share !== 'function') {
      shareFeedback.textContent =
        'Web Share non supportata su questo browser.';
      return;
    }
    try {
      await navigator.share({ title: 'SmartRun', text: buildShareText() });
      shareFeedback.textContent = 'Condivisione completata.';
    } catch (err) {
      if (err && err.name === 'AbortError') {
        shareFeedback.textContent = 'Condivisione annullata.';
      } else {
        shareFeedback.textContent = 'Errore Web Share.';
      }
    }
  });

  copyBtn.addEventListener('click', async () => {
    const text = buildShareText();
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(text);
        shareFeedback.textContent = 'Riepilogo copiato negli appunti.';
        return;
      } catch (_) {
        // Fall through to execCommand fallback
      }
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    try {
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const copied = document.execCommand('copy');
      shareFeedback.textContent = copied
        ? 'Riepilogo copiato negli appunti.'
        : 'Copia non riuscita.';
    } catch (_) {
      shareFeedback.textContent = 'Copia non riuscita.';
    } finally {
      if (ta.parentNode) {
        ta.parentNode.removeChild(ta);
      }
      copyBtn.focus();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.status === 'running') {
      state.standbyEvents += 1;
      saveState();
    } else if (
      document.visibilityState === 'visible' &&
      state.status === 'running'
    ) {
      requestWakeLock();
      render();
    }
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', (event) => {
      let target =
        (event.state && event.state.view) ||
        viewFromHash() ||
        defaultViewForStatus();
      if (target === 'confirm' && state.status !== 'running' && state.status !== 'paused') {
        target = defaultViewForStatus();
      }
      if (target === 'summary' && state.status !== 'stopped') {
        target = defaultViewForStatus();
      }
      showView(target, { push: false });
      render();
      if (target === 'confirm') {
        cancelStopBtn.focus();
      } else if (target === 'summary') {
        whatsappBtn.focus();
      } else if (state.status === 'running' || state.status === 'paused') {
        pauseBtn.focus();
      } else {
        startBtn.focus();
      }
    });
  }

  // --- Boot / Recovery ---
  if ('wakeLock' in navigator) {
    updateWakeBadge('OFF', 'badge-muted');
  } else {
    updateWakeBadge('N/A', 'badge-muted');
  }

  if (state.status === 'running') {
    state.gpsError = null;
    state.lastValidFix = null;
    state.lastTickAt = Date.now();
    saveState();
    showView('run', { replace: true });
    startGpsWatch();
    startTick();
    requestWakeLock();
  } else if (state.status === 'paused') {
    showView('run', { replace: true });
  } else if (state.status === 'stopped') {
    showView('summary', { replace: true });
  } else {
    showView('run', { replace: true });
  }

  render();

  if (state.status === 'running' || state.status === 'paused') {
    pauseBtn.focus();
  } else if (state.status === 'stopped') {
    whatsappBtn.focus();
  } else {
    startBtn.focus();
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
