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
      acceptedFixes: 0,
      discardedAcc: 0,
      discardedJump: 0,
      gapCount: 0,
      maxGapSec: 0,
      inGap: false,
      standbyEvents: 0,
      startedAt: null,
      stoppedAt: null,
    };
  }

  let state = loadState() || createInitialState();
  let watchId = null;
  let tickInterval = null;
  let wakeLock = null;
  let gpsErrorText = null;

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
      if (!parsed || typeof parsed.status !== 'string') return null;
      return { ...createInitialState(), ...parsed };
    } catch (_) {
      return null;
    }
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
    const m = Math.floor(secPerKm / 60);
    const s = Math.round(secPerKm % 60);
    return `${m}:${String(s === 60 ? 0 : s).padStart(2, '0')}`;
  }

  function buildShareText() {
    const km = formatDistanceKm(state.distanceM);
    const time = formatDuration(state.elapsedMs);
    const pace = formatPace(state.distanceM, state.elapsedMs);
    const gapInfo =
      state.gapCount > 0
        ? ` (Segnale assente: ${state.gapCount} gap, max ${state.maxGapSec}s)`
        : '';
    return `Corsa SmartRun: ${km} km in ${time} · Passo medio ${pace} /km${gapInfo}`;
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
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      updateWakeBadge('ON', 'badge-ok');
      wakeLock.addEventListener('release', () => {
        if (state.status === 'running') {
          updateWakeBadge('OFF', 'badge-warn');
        } else {
          updateWakeBadge('OFF', 'badge-muted');
        }
      });
    } catch (_) {
      updateWakeBadge('ERR', 'badge-warn');
    }
  }

  async function releaseWakeLock() {
    if (wakeLock) {
      try {
        await wakeLock.release();
      } catch (_) {}
      wakeLock = null;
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
      gpsErrorText = 'GPS non supportato';
      render();
      return;
    }
    if (watchId !== null) return;
    gpsErrorText = null;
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
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;
    gpsErrorText = null;
    state.lastFixAccuracyM = Math.round(accuracy);
    state.lastAnyFixTs = now;

    if (!Number.isFinite(accuracy) || accuracy > MAX_ACCURACY_M) {
      state.discardedAcc += 1;
      saveState();
      render();
      return;
    }

    if (state.lastValidFix) {
      const dtSec = (now - state.lastValidFix.ts) / 1000;
      if (dtSec > SIGNAL_GAP_WARN_SEC) {
        state.maxGapSec = Math.max(state.maxGapSec, Math.round(dtSec));
        if (!state.inGap) {
          state.gapCount += 1;
        }
      }
      const dist = haversineM(
        state.lastValidFix.lat,
        state.lastValidFix.lng,
        lat,
        lng
      );
      const speed = dtSec > 0 ? dist / dtSec : Infinity;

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
    state.lastValidFix = { lat, lng, ts: now, acc: Math.round(accuracy) };
    state.acceptedFixes += 1;
    saveState();
    render();
  }

  function onPositionError(err) {
    if (err.code === 1) {
      gpsErrorText = 'Permesso GPS negato';
    } else if (err.code === 2) {
      gpsErrorText = 'Segnale GPS assente';
    } else {
      gpsErrorText = 'Timeout GPS';
    }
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

      const refTs = state.lastValidFix ? state.lastValidFix.ts : state.startedAt;
      if (refTs) {
        const gapSec = Math.floor((now - refTs) / 1000);
        if (gapSec > SIGNAL_GAP_WARN_SEC) {
          if (!state.inGap) {
            state.gapCount += 1;
            state.inGap = true;
          }
          state.maxGapSec = Math.max(state.maxGapSec, gapSec);
        }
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
      state.lastValidFix = null;
      state.inGap = false;
      saveState();
      startGpsWatch();
      startTick();
      requestWakeLock();
      render();
    }
  }

  function openStopConfirm() {
    confirmStats.textContent = `${formatDistanceKm(state.distanceM)} km · ${formatDuration(state.elapsedMs)}`;
    showView('confirm');
    cancelStopBtn.focus();
  }

  function cancelStopConfirm() {
    showView('run');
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

  function showView(view) {
    runView.classList.toggle('hidden', view !== 'run');
    confirmView.classList.toggle('hidden', view !== 'confirm');
    summaryView.classList.toggle('hidden', view !== 'summary');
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
    pauseText: '',
    sumGaps: '',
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
    if (gpsErrorText) {
      gText = 'GPS: ERR';
      gCls = 'badge badge-warn';
    } else if (state.lastFixAccuracyM !== null && state.status === 'running') {
      const ok = state.lastFixAccuracyM <= MAX_ACCURACY_M;
      gText = `GPS: ±${state.lastFixAccuracyM}m`;
      gCls = ok ? 'badge badge-ok' : 'badge badge-warn';
    }
    setText(gpsBadge, 'gpsText', gText);
    setClass(gpsBadge, 'gpsCls', gCls);

    // Signal gap banner
    let bannerMsg = '';
    if (state.status === 'running') {
      if (gpsErrorText) {
        bannerMsg = gpsErrorText;
      } else {
        const refTs = state.lastValidFix ? state.lastValidFix.ts : state.startedAt;
        if (refTs) {
          const gapSec = Math.floor((Date.now() - refTs) / 1000);
          if (gapSec > SIGNAL_GAP_WARN_SEC) {
            bannerMsg = `Segnale assente (${gapSec}s) — km non inventati`;
          }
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
      sumDistance.textContent = km;
      sumTime.textContent = time;
      sumPace.textContent = pace;
      const gapMsg =
        state.gapCount > 0
          ? `Attenzione: ${state.gapCount} buchi GPS (max ${state.maxGapSec}s) · Standby: ${state.standbyEvents}`
          : `Nessun buco GPS rilevato · Standby: ${state.standbyEvents}`;
      setText(sumGaps, 'sumGaps', gapMsg);

      const href = `https://wa.me/?text=${encodeURIComponent(buildShareText())}`;
      if (lastRendered.waHref !== href) {
        lastRendered.waHref = href;
        whatsappBtn.href = href;
      }
    }
  }

  // --- Events ---
  startBtn.addEventListener('click', startRun);
  pauseBtn.addEventListener('click', togglePause);
  stopBtn.addEventListener('click', openStopConfirm);
  cancelStopBtn.addEventListener('click', cancelStopConfirm);
  confirmStopBtn.addEventListener('click', confirmStop);
  newRunBtn.addEventListener('click', resetToIdle);

  whatsappBtn.addEventListener('click', () => {
    shareFeedback.textContent = 'Apertura WhatsApp (wa.me)…';
  });

  webShareBtn.addEventListener('click', async () => {
    if (!navigator.share) {
      shareFeedback.textContent = 'Web Share non supportata su questo browser.';
      return;
    }
    try {
      await navigator.share({ text: buildShareText() });
      shareFeedback.textContent = 'Condivisione avviata.';
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        shareFeedback.textContent = 'Errore Web Share.';
      }
    }
  });

  copyBtn.addEventListener('click', async () => {
    const text = buildShareText();
    try {
      await navigator.clipboard.writeText(text);
      shareFeedback.textContent = 'Riepilogo copiato negli appunti.';
    } catch (_) {
      shareFeedback.textContent = 'Copia non riuscita.';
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

  // --- Boot / Recovery ---
  if ('wakeLock' in navigator) {
    updateWakeBadge('OFF', 'badge-muted');
  } else {
    updateWakeBadge('N/A', 'badge-muted');
  }

  if (state.status === 'running') {
    state.lastTickAt = Date.now();
    showView('run');
    startGpsWatch();
    startTick();
    requestWakeLock();
  } else if (state.status === 'paused') {
    showView('run');
  } else if (state.status === 'stopped') {
    showView('summary');
  } else {
    showView('run');
  }

  render();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
