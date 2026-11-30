// User preferences, remembered in localStorage. Every read is validated against
// the defaults, so a corrupt or outdated entry can never stop the app loading.
(function (AVR) {
  'use strict';

  var KEY = 'avr.settings.v1';

  var DEFAULTS = {
    dspVersion: 3,
    mode: 'camera', // camera | screen | screencam | audio
    videoDeviceId: '',
    audioDeviceId: '', // '' = system default, 'none' = no microphone
    facingMode: 'user',
    mirror: true,
    resolution: '1080', // 720 | 1080 | 1440 | 2160, set by `preset`
    fps: 30,
    quality: 'high', // standard | high | max, set by `preset`
    preset: 'standard', // smooth | standard | sharp: the one video control
    videoFormat: 'auto',
    audioFormat: 'auto',
    aspect: 'auto', // camera only: auto | 16:9 | 9:16 | 1:1
    systemAudio: true,
    micGain: 1,
    systemGain: 1,
    // The browser's own microphone processing (native, off the page's threads).
    noiseSuppression: true,
    echoCancellation: true,
    autoGainControl: true,
    countdown: 3,
    countdownBeep: true,
    floatingControls: true,
    bubble: { size: 'm', shape: 'circle', x: 1, y: 1 },
    prompter: { visible: false, text: '', speed: 3, fontSize: 32, mirror: false, autoStart: true },
  };

  var ENUMS = {
    mode: ['camera', 'screen', 'screencam', 'audio'],
    facingMode: ['user', 'environment'],
    resolution: ['720', '1080', '1440', '2160'],
    fps: [24, 30, 60],
    quality: ['standard', 'high', 'max'],
    preset: ['smooth', 'standard', 'sharp'],
    aspect: ['auto', '16:9', '9:16', '1:1'],
    countdown: [0, 3, 5, 10],
  };

  // One choice sets size, frame rate and bitrate together. 30 fps in every
  // preset: it records smoothly on every device, and the heavier settings are
  // what made recordings stutter on slower machines.
  var PRESETS = {
    smooth: { resolution: '720', fps: 30, quality: 'standard' },
    standard: { resolution: '1080', fps: 30, quality: 'high' },
    sharp: { resolution: '1440', fps: 30, quality: 'high' },
  };

  function applyPreset(s) {
    var p = PRESETS[s.preset] || PRESETS.standard;
    s.resolution = p.resolution;
    s.fps = p.fps;
    s.quality = p.quality;
  }

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function merge(defaults, saved) {
    var out = clone(defaults);
    if (!saved || typeof saved !== 'object') return out;
    Object.keys(defaults).forEach(function (key) {
      var def = defaults[key];
      var val = saved[key];
      if (val === undefined || val === null) return;
      if (def && typeof def === 'object') {
        out[key] = merge(def, val);
      } else if (typeof val === typeof def) {
        if (ENUMS[key] && ENUMS[key].indexOf(val) === -1) return;
        out[key] = val;
      }
    });
    return out;
  }

  // Runs once on the top-level object, after merge().
  function migrate(out, saved) {
    saved = saved && typeof saved === 'object' ? saved : {};
    // 2.2.0 and 2.2.1 turned the browser's noise suppression and automatic
    // volume off and removed the controls. Turn them back on once, so quiet
    // microphones are audible again.
    if (saved.dspVersion !== 3) {
      out.dspVersion = 3;
      out.noiseSuppression = true;
      out.autoGainControl = true;
    }
    // Settings saved before the single preset existed: pick the nearest one.
    // A first visit on a computer with 4 or fewer cores starts on Smooth.
    if (!saved.preset) {
      var cores = window.navigator && window.navigator.hardwareConcurrency;
      out.preset = saved.resolution === '720' ? 'smooth'
        : (saved.resolution === '1440' || saved.resolution === '2160') ? 'sharp'
        : (!saved.resolution && cores && cores <= 4) ? 'smooth' : 'standard';
    }
    applyPreset(out);
    return out;
  }

  function load() {
    try {
      var raw = window.localStorage.getItem(KEY);
      var saved = raw ? JSON.parse(raw) : null;
      return migrate(merge(DEFAULTS, saved), saved);
    } catch (e) {
      return clone(DEFAULTS);
    }
  }

  var settings = load();
  settings.micGain = Math.min(3, Math.max(0, Number(settings.micGain)));
  if (isNaN(settings.micGain)) settings.micGain = 1;
  settings.systemGain = Math.min(3, Math.max(0, Number(settings.systemGain)));
  if (isNaN(settings.systemGain)) settings.systemGain = 1;
  settings.prompter.speed = Math.min(10, Math.max(1, Number(settings.prompter.speed) || 3));
  settings.prompter.fontSize = Math.min(72, Math.max(16, Number(settings.prompter.fontSize) || 32));
  settings.bubble.x = Math.min(1, Math.max(0, Number(settings.bubble.x)));
  settings.bubble.y = Math.min(1, Math.max(0, Number(settings.bubble.y)));

  var timer = null;
  function save() {
    clearTimeout(timer);
    timer = setTimeout(flush, 200);
  }
  function flush() {
    clearTimeout(timer);
    try { window.localStorage.setItem(KEY, JSON.stringify(settings)); } catch (e) { /* private mode or full */ }
  }
  window.addEventListener('pagehide', flush);

  AVR.settings = settings;
  AVR.saveSettings = save;
  AVR.applyPreset = applyPreset;
  AVR.settingsDefaults = DEFAULTS;
})(window.AVR = window.AVR || {});
