// Core coordinator for app state, modes, countdown, and capture sessions.
//
// States: idle -> starting -> preview -> countdown -> recording <-> paused -> saving -> review
//
// Rules:
// - Record the simplest stream that satisfies the active mode.
// - Tag each async start so stale results clean up safely.
// - Keep optional feature errors isolated from active capture.
(function (AVR) {
  'use strict';

  var $ = AVR.$;
  var $$ = AVR.$$;
  var S = AVR.settings;
  var P = AVR.platform;

  var MODES = {
    camera: {
      label: 'Camera', icon: 'video-camera', cam: true, screen: false,
      text: 'Preview your camera, check your framing, then hit record.', button: 'Start camera',
    },
    screen: {
      label: 'Screen', icon: 'monitor', cam: false, screen: true,
      text: 'Choose a screen, window or browser tab to record.', button: 'Choose what to share',
    },
    screencam: {
      label: 'Screen + Cam', icon: 'user-focus', cam: true, screen: true,
      text: 'Record your screen with your camera in a bubble you can drag anywhere.', button: 'Choose what to share',
    },
    audio: {
      label: 'Audio', icon: 'waveform', cam: false, screen: false,
      text: 'Record your voice: a voice-over, podcast or note.', button: 'Start microphone',
    },
  };

  var BASE_TITLE = document.title;
  var LIVE_STATES = { countdown: 1, recording: 1, paused: 1, saving: 1 };

  function aspectValue(aspect) {
    var parts = String(aspect).split(':');
    return parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : 0;
  }

  function App() {
    var self = this;
    this.state = 'idle';
    this.engine = new AVR.AudioEngine();
    this.srcVideos = { screen: null, cam: null };
    this.compositor = null;
    this.mixer = null;
    this.session = null;
    this.muted = false;
    this.cameraHidden = false;
    this.autoPaused = false;
    this.wakeLock = null;
    this.startToken = 0;
    this.countdownTimer = null;
    this.tickTimer = null;
    this.cameraCount = null;
    this.installPrompt = null;
    this.warnedNoSystemAudio = false;
    this.warnedFullScreen = false;
    this.samplingNoise = false;
    this.take = null; // {baseName, part, startedAt}: parts of one take share a name
    this.space = { checkedAt: 0, free: 0, minutesLeft: null, warned: false };
    this.els = this.collectElements();

    this.sources = new AVR.Sources({
      onEnded: function (kind) { self.onSourceEnded(kind); },
      onMute: function (kind, track, muted) { self.onTrackMute(kind, track, muted); },
    });
    this.prompter = new AVR.Teleprompter($('#prompter'), S.prompter, AVR.saveSettings);
    this.floating = new AVR.FloatingControls($('#floatPanel'));
    this.meterView = new AVR.MeterView({
      meter: this.els.meter,
      fill: this.els.meterFill,
      peak: this.els.meterPeak,
      db: this.els.meterDb,
      floatFill: this.els.floatMeterFill,
      viz: this.els.audioViz,
    }, {
      gain: function () {
        if (self.mixer) return 1;
        return self.sources.get('mic') ? S.micGain : S.systemGain;
      },
      muted: function () {
        if (self.mixer) return self.muted && !self.sources.track('screen', 'audio');
        return self.muted && !!self.sources.get('mic');
      },
      recording: function () { return self.state === 'recording'; },
      floatingWindow: function () { return self.floating.isOpen() ? self.floating.win : null; },
    });
    this.review = new AVR.Review({
      deleted: function () {
        self.library.refresh();
        self.newRecording(false);
      },
      newRecording: function () { self.newRecording(); },
      loaded: function () { self.updateStageAspect(); },
      flash: function () { self.flash(); },
      noiseSampled: function () { self.panel.updateNoiseProfileStatus(); },
      cleaned: function (info, blob) {
        self.library.refresh();
        self.showReview(info, blob);
        self.review.play();
      },
    });
    this.library = new AVR.Library($('#library'), {
      onPlay: this.openFromLibrary.bind(this),
      onDeleted: function (id) { if (self.review.item && self.review.item.id === id) self.newRecording(false); },
      onRenamed: function (id, name) { self.review.rename(id, name); },
      onCleaned: function (rec, blob, saved) {
        if (LIVE_STATES[self.state] || self.state === 'starting') return;
        self.startToken++;
        self.releaseAll();
        self.showReview({
          id: rec.id,
          name: rec.name,
          ext: rec.ext,
          kind: rec.kind,
          mode: rec.mode,
          durationMs: rec.durationMs,
          saved: saved !== false,
        }, blob);
        self.els.stage.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        self.review.play();
      },
    });
    this.panel = new AVR.SettingsPanel(this.prompter, {
      videoChanged: function () { self.onVideoSettingChanged(); },
      qualityChanged: function () {},
      deviceChanged: function (kind) { self.restartSource(kind); },
      micProcessingChanged: function () { self.restartSource('mic'); },
      mirrorChanged: function () { self.applyMirror(); },
      systemAudioChanged: function () {
        if (self.sources.get('screen') && self.state === 'preview') {
          AVR.toast('This applies the next time you choose what to share.', 'info');
        }
      },
      micGainChanged: function (gain) { if (self.mixer) self.mixer.setMicGain(gain); },
      systemGainChanged: function (gain) { if (self.mixer) self.mixer.setSystemGain(gain); },
      voicePolishChanged: function (on) { if (self.mixer) self.mixer.setVoicePolish(on); },
      denoiseChanged: function (enabled, strength) {
        if (enabled && AVR.dsp && !AVR.dsp.hasProfile()) {
          AVR.toast('Click "Sample noise (2.5s)" while quiet so the recorder learns your fan or hum pattern.', 'info', { timeout: 6000 });
        }
        if (self.mixer) self.mixer.setDenoise(enabled, strength);
      },
      sampleNoiseRequested: function () { self.sampleLiveNoise(); },
      clearNoiseRequested: function () { self.clearNoiseProfile(); },
      bubbleChanged: function () { if (self.compositor) self.compositor.draw(); },
      prompterVisibilityChanged: function (visible) { self.setPrompterVisible(visible); },
      outputSize: function () { return self.outputSize(); },
    });
    this.init();
  }

  App.prototype.collectElements = function () {
    var ids = [
      'envBanner', 'stage', 'previewVideo', 'canvasHost', 'audioViz', 'stagePlaceholder', 'placeholderIcon',
      'placeholderText', 'previewBtn', 'placeholderNote', 'stageBusy', 'busyText', 'countdownOverlay', 'stageFlash',
      'recBadge', 'recBadgeLabel', 'recBadgeTime', 'stageChip', 'stageHint', 'meterRow', 'meterFill', 'meterPeak',
      'meterDb', 'meter', 'meterIcon', 'recSize', 'muteBtn', 'flipBtn', 'reshareBtn', 'camToggleBtn', 'recordBtn', 'pauseBtn',
      'snapshotBtn', 'prompterBtn', 'prompterFloatBtn', 'popoutBtn', 'controlBar', 'reviewBar', 'helpBtn', 'helpDialog', 'installBtn',
      'offlinePill', 'floatPanel', 'floatTime', 'floatStatus', 'floatMeterFill', 'floatPrompterSlot', 'sourceHost',
    ];
    var els = {};
    ids.forEach(function (id) { els[id] = document.getElementById(id); });
    return els;
  };

  // ---------------------------------------------------------------- startup

  App.prototype.init = function () {
    var self = this;
    this.checkEnvironment();
    this.bindModeTabs();
    this.bindControls();
    this.bindGlobalEvents();

    var requested = new URLSearchParams(location.search).get('mode');
    if (requested && MODES[requested]) S.mode = requested;
    if (!P.canCaptureScreen && MODES[S.mode].screen) S.mode = 'camera';
    this.applyMode();
    this.prompter.show(!!S.prompter.visible);
    this.render();

    this.refreshDevices().then(function () { return self.maybeAutoPreview(); });

    AVR.RecordingSession.recoverAll().then(function (recovered) {
      if (recovered.length) {
        AVR.toast(
          (recovered.length === 1 ? 'An unfinished recording was' : recovered.length + ' unfinished recordings were') +
          ' recovered after the page closed unexpectedly. See Your recordings.',
          'warning',
          { timeout: 12000 }
        );
      }
    }).then(function () { return self.library.refresh(); });

    this.registerServiceWorker();
  };

  App.prototype.checkEnvironment = function () {
    var msg = '';
    if (!P.secure) msg = 'This page must be opened over https:// to use your camera, microphone or screen.';
    else if (!P.hasMedia) msg = 'This browser cannot use cameras or microphones. Please use a current version of Chrome, Edge, Firefox or Safari.';
    else if (!P.hasRecorder) msg = 'This browser cannot record. Please update it (on iPhone or iPad, iOS 14.3 or newer is needed).';
    this.blocked = !!msg;
    if (msg) {
      this.els.envBanner.innerHTML = AVR.icon('warning-circle-fill') + '<span></span>';
      this.els.envBanner.querySelector('span').textContent = msg;
      this.els.envBanner.hidden = false;
    }
  };

  App.prototype.registerServiceWorker = function () {
    if (!('serviceWorker' in navigator)) return;
    var local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (location.protocol !== 'https:' && !local) return;
    navigator.serviceWorker.register('sw.js').catch(function (err) {
      // Offline support is optional; the recorder works without it.
      AVR.log('warn', 'service-worker-failed', err);
    });
  };

  // Starts the preview without a click when that won't surprise anyone: the
  // mode needs no screen picker and the permissions were granted before.
  App.prototype.maybeAutoPreview = function () {
    var self = this;
    var mode = MODES[S.mode];
    if (this.blocked || mode.screen || this.state !== 'idle') return Promise.resolve();
    if (!navigator.permissions || !navigator.permissions.query) return Promise.resolve();
    var names = mode.cam ? ['camera'] : [];
    if (this.sources.wantsMic()) names.push('microphone');
    return Promise.all(names.map(function (name) {
      return navigator.permissions.query({ name: name }).then(function (r) { return r.state; }, function () { return 'unknown'; });
    })).then(function (states) {
      var granted = states.every(function (s) { return s === 'granted'; });
      if (granted && self.state === 'idle' && !MODES[S.mode].screen) self.startPreview();
    });
  };

  // ---------------------------------------------------------------- modes

  App.prototype.selectMode = function (mode) {
    if (!MODES[mode]) return;
    if (MODES[mode].screen && !P.canCaptureScreen) {
      AVR.toast(P.isMobile
        ? 'Phones and tablets do not allow screen recording in a browser. Use the built-in screen recorder (Control Center on iPhone, Quick Settings on Android).'
        : 'This browser cannot record the screen. Try Chrome, Edge or Firefox.', 'info', { timeout: 8000 });
      return;
    }
    if (mode === S.mode) return;
    if (LIVE_STATES[this.state]) {
      AVR.toast('Stop the current recording before switching.', 'info');
      return;
    }
    var prev = S.mode;
    S.mode = mode;
    AVR.saveSettings();
    if (this.state === 'review') this.review.clear();
    this.applyMode();

    var needs = MODES[mode];
    // A start still in progress (e.g. a permission prompt) counts as a preview;
    // startPreview() below supersedes it.
    var hadPreview = this.state === 'preview' || this.state === 'starting';
    if (this.state === 'starting') this.startToken++;
    // Keep what is still useful (switching Screen ⇄ Screen + Cam keeps the
    // shared screen) and release the rest, so the camera light goes off.
    if (!needs.screen) this.releaseSource('screen');
    if (!needs.cam) this.releaseSource('cam');
    if (hadPreview && (!needs.screen || this.sources.get('screen'))) {
      this.startPreview();
    } else {
      if (!this.sources.get('screen')) this.releaseAll();
      this.setState('idle');
      if (!(MODES[prev].screen && needs.screen)) this.maybeAutoPreview();
    }
  };

  App.prototype.applyMode = function () {
    var mode = S.mode;
    var m = MODES[mode];
    $$('.mode-tab').forEach(function (tab) {
      var on = tab.getAttribute('data-mode') === mode;
      tab.setAttribute('aria-selected', String(on));
      tab.classList.toggle('active', on);
    });
    $$('[data-modes]').forEach(function (el) {
      el.hidden = el.getAttribute('data-modes').split(' ').indexOf(mode) === -1;
    });
    this.els.placeholderIcon.setAttribute('href', '#i-' + m.icon);
    this.els.placeholderText.textContent = m.text;
    this.els.previewBtn.textContent = m.button;
    this.setPlaceholderNote('');
  };

  App.prototype.setPlaceholderNote = function (text, isError) {
    var el = this.els.placeholderNote;
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.toggle('error', !!isError);
  };

  // ---------------------------------------------------------------- record

  App.prototype.onRecordPressed = function (fromFloating) {
    if (this.blocked) return;
    this.engine.resume();
    var self = this;
    switch (this.state) {
      case 'idle':
        this.startPreview().then(function (ok) { if (ok) self.beginCountdown(); });
        break;
      case 'preview':
        if (!fromFloating) this.maybeOpenFloating();
        this.beginCountdown();
        break;
      case 'countdown':
        this.cancelCountdown();
        break;
      case 'recording':
      case 'paused':
        this.stopRecording();
        break;
      case 'review':
        this.newRecording();
        break;
    }
  };

  App.prototype.beep = function (freq, ms) {
    if (!S.countdownBeep) return;
    var ctx = this.engine.resume();
    if (!ctx) return;
    try {
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + ms / 1000);
      o.connect(g);
      g.connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + ms / 1000 + 0.02);
    } catch (e) { /* a beep is not worth an error */ }
  };

  App.prototype.beginCountdown = function () {
    var self = this;
    if (!this.hasLiveSources()) {
      AVR.toast('The source is no longer available. Start the preview again.', 'error');
      this.releaseAll();
      this.setState('idle');
      return;
    }
    var n = Number(S.countdown) || 0;
    if (!n) {
      this.startRecording();
      return;
    }
    this.setState('countdown');
    var el = this.els.countdownOverlay;
    var tick = function () {
      if (self.state !== 'countdown') return;
      if (n <= 0) {
        el.hidden = true;
        self.startRecording();
        return;
      }
      el.textContent = String(n);
      el.hidden = false;
      el.classList.remove('pop');
      void el.offsetWidth;
      el.classList.add('pop');
      document.title = n + '… ' + BASE_TITLE;
      if (self.floating.isOpen()) self.els.floatTime.textContent = 'Starting in ' + n;
      self.beep(n === 1 ? 880 : 660, 90);
      n -= 1;
      self.countdownTimer = setTimeout(tick, 1000);
    };
    tick();
  };

  App.prototype.cancelCountdown = function () {
    clearTimeout(this.countdownTimer);
    this.els.countdownOverlay.hidden = true;
    document.title = BASE_TITLE;
    if (this.state === 'countdown') this.setState('preview');
  };

  App.prototype.buildOutputStream = function () {
    var tracks = [];
    var mode = S.mode;
    var src = this.sources;
    if (mode !== 'audio') {
      var video = null;
      if (this.compositor) video = AVR.Sources.firstTrack(this.compositor.captureStream(), 'video');
      else if (mode === 'camera') video = src.track('cam');
      else video = src.track('screen');
      if (video) tracks.push(video);
    }
    var mic = src.track('mic');
    var sys = src.track('screen', 'audio');
    var audio = null;
    // Always wire the Web Audio mixer when mic or system sound is present so
    // mic volume, system volume, and pattern noise cancellation work live
    // mid-recording without restarting the stream.
    if (mic || sys) {
      this.disposeMixer();
      this.mixer = this.engine.mixer({
        mic: mic,
        system: sys,
        micGain: S.micGain,
        systemGain: S.systemGain,
        muted: this.muted,
        voicePolish: true,
        denoiseEnabled: !!(AVR.dsp && AVR.dsp.hasProfile()),
        denoiseStrength: 0.75,
        noiseProfile: AVR.dsp && AVR.dsp.getProfile(),
      });
      if (this.mixer) {
        audio = this.mixer.track;
        this.meterView.attach(this.engine.meter(this.mixer.bus));
      } else if (sys && mic) {
        AVR.toast('Could not mix computer sound with your microphone; recording the microphone only.', 'warning');
      }
    }
    if (!audio) audio = mic || sys;
    if (audio) tracks.push(audio);
    return new MediaStream(tracks);
  };

  // opts.nextPart: continue the current take as its next part (after a
  // recorder failure), without a countdown and without resetting the prompter.
  App.prototype.startRecording = function (opts) {
    var self = this;
    var mode = S.mode;
    var kind = mode === 'audio' ? 'audio' : 'video';
    var nextPart = !!(opts && opts.nextPart && this.take);
    var stream;
    try {
      stream = this.buildOutputStream();
    } catch (err) {
      AVR.toast('Could not prepare the recording: ' + err.message, 'error');
      this.setState('preview');
      return;
    }
    if (!stream.getTracks().length) {
      AVR.toast('There is nothing to record. Check your devices and try again.', 'error');
      this.setState('preview');
      return;
    }
    var size = this.outputSize() || { width: 0, height: 0 };
    var format = AVR.formats.pick(kind, kind === 'audio' ? S.audioFormat : S.videoFormat);
    var videoBits = kind === 'video' ? AVR.formats.videoBitrate(size.width, size.height, S.fps, S.quality) : 0;
    var audioBits = stream.getAudioTracks().length ? AVR.formats.audioBitrate(S.quality) : 0;

    if (nextPart) {
      this.take.part += 1;
    } else {
      this.take = { baseName: MODES[mode].label + ' ' + AVR.stamp(), part: 1 };
    }
    this.take.startedAt = Date.now();
    var name = this.take.baseName + (this.take.part > 1 ? ' (part ' + this.take.part + ')' : '');

    var session = new AVR.RecordingSession({
      stream: stream,
      kind: kind,
      mode: mode,
      format: format,
      videoBitsPerSecond: videoBits,
      audioBitsPerSecond: audioBits,
      width: size.width,
      height: size.height,
      name: name,
    });
    session.onerror = function (err) {
      if (self.session !== session) return;
      self.onRecorderError(session, err);
    };
    session.onwarning = function (msg) { AVR.toast(msg, 'warning', { timeout: 12000 }); };
    session.onlimit = function () {
      if (self.session !== session) return;
      AVR.toast('Out of space, so the recording was stopped and saved before anything could be lost. Download it now, then free up space.', 'error', { timeout: 20000 });
      self.stopRecording();
    };
    this.session = session;
    this.autoPaused = false;
    this.space.checkedAt = 0;
    this.space.minutesLeft = null;
    this.setState('recording');
    if (!nextPart) this.checkSpace((videoBits + audioBits) / 8, true);

    session.start().then(function () {
      if (self.session !== session) return;
      self.acquireWakeLock();
      self.startTicker();
      if (S.prompter.visible && S.prompter.autoStart) {
        if (!nextPart) self.prompter.reset();
        self.prompter.play();
      }
      setTimeout(function () { self.captureThumbnail(session); }, 1200);
      if (!nextPart) AVR.announce('Recording started');
      self.render();
    }).catch(function (err) {
      if (self.session !== session) return;
      AVR.log('error', 'record-start-failed', err);
      self.session = null;
      self.disposeMixer();
      self.setState('preview');
      AVR.toast('Could not start recording: ' + ((err && err.message) || 'this browser refused'), 'error', { timeout: 10000 });
    });
  };

  // The browser's encoder failed mid-recording (rare: a driver fault, or the
  // shared window changing in a way the encoder can't follow). Save what we
  // have and, if the sources are still live, carry on as the next part of
  // the same take. Capped, so a fault that repeats can't loop.
  App.prototype.onRecorderError = function (session, err) {
    AVR.log('error', 'recorder-error', err);
    var take = this.take;
    var canContinue = this.hasLiveSources() && take && take.part < 5 && Date.now() - take.startedAt > 3000;
    if (!canContinue) {
      AVR.toast('The recorder hit a problem (' + ((err && (err.name || err.message)) || 'unknown') + '). What was recorded so far has been saved.', 'error', { timeout: 10000 });
      this.stopRecording();
      return;
    }
    this.stopRecording({ continueTake: true });
  };

  // Estimates how many minutes of recording the device has room for, from
  // the browser's storage quota and the recording's measured (or nominal) rate.
  App.prototype.checkSpace = function (nominalBytesPerSec, beforeStart) {
    var self = this;
    this.space.checkedAt = Date.now();
    return AVR.store.status().then(function (st) {
      if (!st.available || !st.quota) return;
      var rate = (self.session && self.session.byteRate()) || nominalBytesPerSec;
      if (!rate) return;
      var free = Math.max(0, st.quota - st.usage);
      var minutes = free / rate / 60;
      self.space.free = free;
      self.space.minutesLeft = minutes;
      if (beforeStart && minutes < 10) {
        AVR.toast('This device has room for only about ' + Math.max(1, Math.floor(minutes)) +
          ' more minute' + (minutes >= 2 ? 's' : '') + ' of recording at this quality. Free up space or lower the quality.', 'warning', { timeout: 12000 });
        self.space.warned = true;
      } else if (!beforeStart && minutes < 3 && !self.space.warned) {
        self.space.warned = true;
        AVR.toast('Storage is almost full: about ' + Math.max(1, Math.round(minutes)) +
          ' minute' + (minutes >= 1.5 ? 's' : '') + ' left. If it runs out, the recording is saved automatically.', 'warning', { timeout: 12000 });
      }
      AVR.log(minutes < 10 ? 'warn' : 'info', 'space', Math.round(minutes) + ' min left, ' + AVR.formatBytes(free) + ' free');
    }).catch(function () { /* an estimate is a nicety */ });
  };

  App.prototype.pause = function (auto) {
    if (this.state !== 'recording' || !this.session) return false;
    // Pressed in the few milliseconds before the recorder has started.
    if (this.session.state !== 'recording') return false;
    if (!this.session.pause()) {
      if (!auto) AVR.toast('This browser cannot pause recordings.', 'warning');
      return false;
    }
    this.autoPaused = !!auto;
    this.prompter.pause();
    this.setState('paused');
    AVR.announce('Recording paused');
    if (auto) AVR.log('info', 'auto-paused');
    return true;
  };

  App.prototype.resume = function () {
    if (this.state !== 'paused' || !this.session) return false;
    if (!this.session.resume()) return false;
    this.autoPaused = false;
    if (S.prompter.visible && S.prompter.autoStart) this.prompter.play();
    this.setState('recording');
    AVR.announce('Recording resumed');
    return true;
  };

  App.prototype.togglePause = function () {
    if (this.state === 'recording') this.pause(false);
    else if (this.state === 'paused') this.resume();
  };

  App.prototype.toggleMute = function () {
    var mic = this.sources.track('mic');
    if (!mic) {
      if (!MODES[S.mode].screen) AVR.toast('No microphone is active.', 'info');
      return;
    }
    this.muted = !this.muted;
    mic.enabled = !this.muted;
    if (this.mixer) this.mixer.setMicMuted(this.muted);
    this.render();
    AVR.toast(this.muted ? 'Microphone muted' : 'Microphone on', this.muted ? 'warning' : 'success', { timeout: 1800 });
  };

  App.prototype.toggleCamera = function () {
    if (!this.compositor || this.compositor.layout !== 'bubble') return;
    this.cameraHidden = !this.cameraHidden;
    this.compositor.showCamera = !this.cameraHidden;
    this.compositor.draw();
    this.render();
  };

  // opts.continueTake: save this part and immediately record the next one,
  // keeping the sources, preview and floating controls as they are.
  App.prototype.stopRecording = function (opts) {
    var self = this;
    var session = this.session;
    var continuing = !!(opts && opts.continueTake);
    if (!session || this.state === 'saving') return;
    if (!continuing) this.prompter.pause();
    this.stopTicker();
    this.setState('saving');
    function cleanUp() {
      self.session = null;
      self.disposeMixer();
      self.releaseAll();
      self.releaseWakeLock();
      self.floating.close();
    }
    session.stop().then(function (result) {
      if (continuing) {
        self.session = null;
        self.disposeMixer();
        var take = self.take;
        if (take.part === 1 && result.saved) {
          AVR.store.updateRecording(result.id, { name: take.baseName + ' (part 1)' }).catch(function () {});
        }
        self.library.refresh();
        AVR.toast('The recorder hit a problem, so part ' + take.part + ' was saved and recording carries on as part ' +
          (take.part + 1) + '. Both are in Your recordings.', 'warning', { timeout: 12000 });
        self.startRecording({ nextPart: true });
        return;
      }
      cleanUp();
      self.showReview(result, result.blob);
      self.library.refresh();
      AVR.announce('Recording saved, ' + AVR.formatDuration(result.durationMs));
      if (result.saved) {
        AVR.toast('Saved (' + AVR.formatDuration(result.durationMs) + '). It is also in Your recordings below.', 'success');
        // Now that there is something worth keeping, ask the browser not to
        // clear it under storage pressure.
        AVR.store.persist().then(function (granted) {
          AVR.log('info', 'storage-persist', granted ? 'granted' : 'not granted');
          self.library.updateStorage();
        });
      } else {
        AVR.toast('Recording ready, but it could not be saved in this browser. Download it now so you don\'t lose it.', 'warning', { timeout: 15000 });
      }
    }).catch(function (err) {
      if (err && err.code === 'empty' && self.hasLiveSources()) {
        // A tap of record-then-stop: nothing to save, and no reason to turn
        // the camera off. Back to the preview, ready to try again.
        self.session = null;
        self.disposeMixer();
        self.setState('preview');
        AVR.toast('That was too short to record anything. Try again.', 'info');
        return;
      }
      AVR.log('error', 'record-failed', err);
      cleanUp();
      self.setState('idle');
      self.library.refresh();
      AVR.toast('Recording failed: ' + ((err && err.message) || 'unknown error'), 'error', { timeout: 12000 });
    });
  };

  App.prototype.disposeMixer = function () {
    if (this.mixer) {
      this.mixer.dispose();
      this.mixer = null;
    }
  };

  App.prototype.startTicker = function () {
    var self = this;
    this.stopTicker();
    this.tickTimer = setInterval(function () { self.updateTimer(); }, 250);
    this.updateTimer();
  };

  App.prototype.stopTicker = function () {
    clearInterval(this.tickTimer);
    this.tickTimer = null;
  };

  App.prototype.updateTimer = function () {
    var s = this.session;
    if (!s) return;
    var t = AVR.formatDuration(s.elapsed());
    var paused = this.state === 'paused';
    this.els.recBadgeTime.textContent = t;
    this.els.floatTime.textContent = t;
    if (Date.now() - this.space.checkedAt > 15000) this.checkSpace(0, false);
    // Time left appears only when it is worth knowing (under an hour).
    var left = this.space.minutesLeft;
    var size = AVR.formatBytes(s.bytes);
    if (left !== null && left < 60) size += ' · ' + (left < 1 ? '<1' : Math.floor(left)) + ' min left';
    this.els.recSize.textContent = size;
    this.els.recSize.classList.toggle('low', left !== null && left < 5);
    document.title = (paused ? '❚❚ ' : '● ') + t + ' · ' + (paused ? 'Paused' : 'Recording') + ' | ' + BASE_TITLE;
  };

  AVR.App = App;
  AVR.MODES = MODES;
  AVR.LIVE_STATES = LIVE_STATES;
  AVR.BASE_TITLE = BASE_TITLE;
  AVR.aspectValue = aspectValue;
})(window.AVR = window.AVR || {});
