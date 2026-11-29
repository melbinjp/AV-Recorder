// User interface bindings, keyboard shortcuts, dialogs, and render methods for AVR.App.
// This file attaches UI methods to AVR.App.prototype and boots AVR.app.
(function (AVR) {
  'use strict';

  var App = AVR.App;
  var $ = AVR.$;
  var $$ = AVR.$$;
  var S = AVR.settings;
  var P = AVR.platform;
  var MODES = AVR.MODES;
  var LIVE_STATES = AVR.LIVE_STATES;
  var BASE_TITLE = AVR.BASE_TITLE;

  // ---------------------------------------------------------------- bindings

  App.prototype.bindModeTabs = function () {
    var self = this;
    $$('.mode-tab').forEach(function (tab) {
      var mode = tab.getAttribute('data-mode');
      if (MODES[mode].screen && !P.canCaptureScreen) {
        // Phones can never do it, so don't offer it; the help explains why.
        // A desktop browser that can't gets a disabled tab that explains itself.
        if (P.isMobile) tab.hidden = true;
        tab.classList.add('unsupported');
        tab.setAttribute('aria-disabled', 'true');
        tab.title = 'This browser cannot record the screen';
      }
      tab.addEventListener('click', function () { self.selectMode(mode); });
    });
  };

  App.prototype.bindControls = function () {
    var self = this;
    var e = this.els;
    e.recordBtn.addEventListener('click', function () { self.onRecordPressed(); });
    e.previewBtn.addEventListener('click', function () {
      self.engine.resume();
      self.startPreview();
    });
    e.pauseBtn.addEventListener('click', function () { self.togglePause(); });
    e.muteBtn.addEventListener('click', function () { self.toggleMute(); });
    e.reshareBtn.addEventListener('click', function () { self.reshareScreen(); });
    e.camToggleBtn.addEventListener('click', function () { self.toggleCamera(); });
    e.flipBtn.addEventListener('click', function () { self.flipCamera(); });
    e.snapshotBtn.addEventListener('click', function () { self.snapshot(); });
    e.prompterBtn.addEventListener('click', function () { self.setPrompterVisible(!S.prompter.visible); });
    e.popoutBtn.addEventListener('click', function () { self.toggleFloating(); });

    this.prompter.onEdit = function () { self.panel.openPrompterEditor(); };
    this.prompter.onFloat = function () { self.toggleFloating(); };
    this.prompter.onClose = function () { self.setPrompterVisible(false); };

    e.floatPanel.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-float]') : null;
      if (!btn) return;
      var action = btn.getAttribute('data-float');
      if (action === 'mute') self.toggleMute();
      else if (action === 'camera') self.toggleCamera();
      else if (action === 'prompter') self.setPrompterVisible(!S.prompter.visible);
      else if (action === 'pause') self.togglePause();
      else if (action === 'record') self.onRecordPressed(true);
    });
    this.floating.onOpen = function (win) {
      win.document.addEventListener('keydown', function (ev) { self.onKey(ev); });
      self.syncPrompterHost();
      self.meterView.start();
      self.render();
    };
    this.floating.onClose = function () {
      self.syncPrompterHost();
      self.render();
    };

    e.helpBtn.addEventListener('click', function () { self.openHelp(); });
    this.bindDiagnostics();
    e.helpDialog.addEventListener('click', function (ev) {
      if (ev.target === e.helpDialog || (ev.target.closest && ev.target.closest('[data-close]'))) self.closeHelp();
    });

    e.installBtn.addEventListener('click', function () {
      if (!self.installPrompt) return;
      self.installPrompt.prompt();
      var choice = self.installPrompt.userChoice;
      self.installPrompt = null;
      e.installBtn.hidden = true;
      if (choice && choice.catch) choice.catch(function () {});
    });
  };

  App.prototype.bindGlobalEvents = function () {
    var self = this;
    document.addEventListener('keydown', function (ev) { self.onKey(ev); });

    // First interaction unlocks audio and pre-loads the AudioWorklet module.
    var unlock = function () {
      self.engine.resume();
      self.engine.ensureWorklet();
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('keydown', unlock, true);
    };
    document.addEventListener('pointerdown', unlock, true);
    document.addEventListener('keydown', unlock, true);

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', function () { self.refreshDevices(); });
    }

    document.addEventListener('visibilitychange', function () { self.onVisibilityChange(); });

    window.addEventListener('beforeunload', function (ev) {
      if (LIVE_STATES[self.state]) {
        ev.preventDefault();
        ev.returnValue = '';
        return '';
      }
    });

    window.addEventListener('beforeinstallprompt', function (ev) {
      ev.preventDefault();
      self.installPrompt = ev;
      self.els.installBtn.hidden = false;
    });
    window.addEventListener('appinstalled', function () {
      self.els.installBtn.hidden = true;
      self.installPrompt = null;
    });

    function updateOnline() { self.els.offlinePill.hidden = navigator.onLine !== false; }
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
    updateOnline();

    window.addEventListener('resize', function () { self.meterView.sizeViz(); });
  };

  App.prototype.onKey = function (ev) {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var t = ev.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    var helpOpen = this.els.helpDialog.open || this.els.helpDialog.classList.contains('fallback-open');
    if (helpOpen) {
      if (ev.key === 'Escape' && !this.els.helpDialog.showModal) this.closeHelp();
      return;
    }
    var key = ev.key;
    var lower = key.length === 1 ? key.toLowerCase() : key;
    var live = this.state === 'recording' || this.state === 'paused';

    if (lower === 'r') { this.onRecordPressed(); }
    else if (lower === 'p' || (key === ' ' && live && !(t && t.tagName === 'BUTTON'))) {
      if (live) { ev.preventDefault(); this.togglePause(); } else return;
    }
    else if (lower === 'm') { this.toggleMute(); }
    else if (lower === 'c') { this.toggleCamera(); }
    else if (lower === 's') { this.snapshot(); }
    else if (lower === 't') {
      if (!S.prompter.visible) this.setPrompterVisible(true);
      else this.prompter.toggle();
    }
    else if (key === '?') { this.openHelp(); }
    else if (key === 'Escape' && this.state === 'countdown') { this.cancelCountdown(); }
    else return;
    ev.preventDefault();
  };

  App.prototype.bindDiagnostics = function () {
    var details = document.getElementById('diagnostics');
    var pre = document.getElementById('diagText');
    var copyBtn = document.getElementById('copyDiagBtn');
    document.getElementById('appVersion').textContent = AVR.VERSION;
    function refresh() {
      return AVR.diagnosticsReport().then(function (text) {
        pre.textContent = text;
        return text;
      });
    }
    details.addEventListener('toggle', function () { if (details.open) refresh(); });
    copyBtn.addEventListener('click', function () {
      refresh().then(function (text) {
        var copied = navigator.clipboard && navigator.clipboard.writeText
          ? navigator.clipboard.writeText(text)
          : Promise.reject(new Error('no clipboard'));
        return copied.catch(function () {
          // Older browsers: select the text and use the legacy copy command.
          var range = document.createRange();
          range.selectNodeContents(pre);
          var sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          if (!document.execCommand('copy')) throw new Error('copy refused');
        });
      }).then(function () {
        AVR.toast('Diagnostics copied.', 'success', { timeout: 2000 });
      }, function () {
        AVR.toast('Could not copy. Select the text and copy it by hand.', 'warning');
      });
    });
  };

  App.prototype.openHelp = function () {
    var d = this.els.helpDialog;
    if (d.open || d.classList.contains('fallback-open')) return;
    if (d.showModal) {
      d.showModal();
    } else {
      // Browsers without <dialog> (Safari before 15.4)
      d.classList.add('fallback-open');
      d.setAttribute('open', '');
    }
  };

  App.prototype.closeHelp = function () {
    var d = this.els.helpDialog;
    if (d.close) d.close();
    d.classList.remove('fallback-open');
    d.removeAttribute('open');
  };

  // ---------------------------------------------------------------- floating

  App.prototype.maybeOpenFloating = function () {
    if (!MODES[S.mode].screen || !AVR.FloatingControls.supported() || this.floating.isOpen()) return;
    if (this.capturesFullSingleScreen()) return;
    this.floating.open({ tall: S.prompter.visible }).catch(function () { /* optional */ });
  };

  App.prototype.toggleFloating = function () {
    if (this.floating.isOpen()) {
      this.floating.close();
      return;
    }
    if (this.capturesFullSingleScreen()) {
      AVR.toast('Floating window would appear in an Entire screen recording. Use Change window to pick a window or tab instead.', 'warning', { timeout: 9000 });
      return;
    }
    this.floating.open({ tall: S.prompter.visible }).catch(function (err) {
      AVR.toast('Could not open floating window: ' + (err && err.message ? err.message : 'blocked by the browser'), 'warning');
    });
  };

  // ---------------------------------------------------------------- snapshots

  App.prototype.captureThumbnail = function (session) {
    if (this.session !== session || S.mode === 'audio') return;
    var source = this.compositor ? this.compositor.canvas : this.els.previewVideo;
    var w = source.videoWidth || source.width;
    var h = source.videoHeight || source.height;
    if (!w || !h) return;
    try {
      var c = document.createElement('canvas');
      c.width = 320;
      c.height = Math.max(1, Math.round((320 * h) / w));
      c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
      c.toBlob(function (blob) { session.setThumbnail(blob); }, 'image/jpeg', 0.75);
    } catch (e) { /* thumbnails are cosmetic */ }
  };

  App.prototype.snapshot = function () {
    var self = this;
    if (this.state === 'review') { this.review.saveFrame(); return; }
    if (S.mode === 'audio') return;
    if (!(this.state === 'preview' || this.state === 'recording' || this.state === 'paused' || this.state === 'countdown')) return;
    var blobPromise = this.compositor ? this.compositor.snapshot('image/png') : AVR.frameToPng(this.els.previewVideo);
    blobPromise.then(function (blob) {
      if (!blob) throw new Error('empty');
      AVR.downloadBlob(blob, 'Snapshot ' + AVR.stamp() + '.png');
      self.flash();
    }).catch(function () {
      AVR.toast('Could not capture an image.', 'error');
    });
  };

  App.prototype.flash = function () {
    var f = this.els.stageFlash;
    f.classList.remove('go');
    void f.offsetWidth;
    f.classList.add('go');
  };

  // ---------------------------------------------------------------- review

  App.prototype.showReview = function (info, blob) {
    this.teardownPipeline();
    this.review.show(info, blob);
    this.setState('review');
  };

  App.prototype.newRecording = function (autoPreview) {
    this.review.clear();
    this.setState('idle');
    if (autoPreview !== false && !MODES[S.mode].screen) this.startPreview();
  };

  App.prototype.openFromLibrary = function (rec) {
    var self = this;
    if (LIVE_STATES[this.state] || this.state === 'starting') {
      AVR.toast('Stop the current recording first.', 'info');
      return;
    }
    this.library.loadBlob(rec).then(function (blob) {
      self.startToken++;
      self.releaseAll();
      self.showReview({
        id: rec.id,
        name: rec.name,
        ext: rec.ext,
        kind: rec.kind,
        mode: rec.mode,
        durationMs: rec.durationMs,
        saved: true,
      }, blob);
      self.els.stage.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      self.review.play();
    }).catch(function (err) {
      AVR.toast(err.message || 'Could not open the recording.', 'error');
      self.library.refresh();
    });
  };

  // ---------------------------------------------------------------- misc

  App.prototype.syncPrompterHost = function () {
    var prompterEl = this.prompter.root;
    if (!prompterEl) return;
    var screenLive = MODES[S.mode].screen && (this.state === 'countdown' || this.state === 'recording' || this.state === 'paused');
    if (this.floating.isOpen() && !this.capturesFullSingleScreen()) {
      var target = S.prompter.visible ? this.els.floatPrompterSlot : this.els.stage;
      if (prompterEl.parentNode !== target) {
        target.appendChild(prompterEl);
        this.prompter.rehost();
      }
      this.floating.setTall(!!S.prompter.visible);
      this.prompter.show(!!S.prompter.visible);
      return;
    }
    if (prompterEl.parentNode !== this.els.stage) {
      this.els.stage.appendChild(prompterEl);
      this.prompter.rehost();
    }
    if (screenLive) {
      // Keep S.prompter.visible unchanged, but never draw the script on the
      // main page while a screen recording runs without floating controls.
      this.prompter.show(false);
    } else {
      this.prompter.show(!!S.prompter.visible);
    }
  };

  App.prototype.setPrompterVisible = function (visible) {
    S.prompter.visible = !!visible;
    AVR.saveSettings();
    this.panel.syncPrompter();
    // Turning the teleprompter on in screen-capture preview automatically
    // floats it into its own uncaptured window so it stays readable above apps.
    if (visible && MODES[S.mode].screen && (this.state === 'preview' || this.state === 'recording' || this.state === 'paused')) {
      this.maybeOpenFloating();
    }
    this.syncPrompterHost();
    this.render();
  };

  App.prototype.acquireWakeLock = function () {
    var self = this;
    if (!P.hasWakeLock || this.wakeLock || document.visibilityState !== 'visible') return;
    this.wakeLock = 'pending';
    navigator.wakeLock.request('screen').then(function (lock) {
      if (!LIVE_STATES[self.state] && self.state !== 'preview') {
        lock.release().catch(function () {});
        self.wakeLock = null;
        return;
      }
      self.wakeLock = lock;
      lock.addEventListener('release', function () { if (self.wakeLock === lock) self.wakeLock = null; });
    }).catch(function () { self.wakeLock = null; });
  };

  App.prototype.releaseWakeLock = function () {
    var lock = this.wakeLock;
    this.wakeLock = null;
    if (lock && lock !== 'pending' && lock.release) lock.release().catch(function () {});
  };

  App.prototype.setState = function (state) {
    this.state = state;
    if (state === 'idle' || state === 'review') this.releaseWakeLock();
    if (!LIVE_STATES[state]) document.title = BASE_TITLE;
    this.render();
  };

  function setCtl(btn, icon, label) {
    btn.innerHTML = AVR.icon(icon) + '<span class="ctl-label">' + label + '</span>';
  }

  // One place that maps state to what is on screen.
  App.prototype.render = function () {
    var e = this.els;
    var st = this.state;
    var mode = S.mode;
    var m = MODES[mode];
    var live = st === 'recording' || st === 'paused';
    var screenLive = m.screen && (st === 'countdown' || live);
    var hasPreview = st === 'preview' || st === 'countdown' || live;
    var hasMic = !!this.sources.get('mic');
    var bubble = !!(this.compositor && this.compositor.layout === 'bubble');

    document.body.classList.toggle('screen-live', screenLive);
    this.syncPrompterHost();

    // Stage
    e.stage.dataset.state = st;
    e.stagePlaceholder.hidden = st !== 'idle';
    e.stageBusy.hidden = !(st === 'starting' || st === 'saving');
    e.busyText.textContent = st === 'saving' ? 'Saving your recording…'
      : (m.screen && !this.sources.get('screen') ? 'Waiting for you to choose what to share…' : 'Starting…');
    e.previewBtn.disabled = this.blocked;
    if (st !== 'countdown') e.countdownOverlay.hidden = true;
    e.recBadge.hidden = !live;
    e.recBadge.classList.toggle('paused', st === 'paused');
    var part = this.take && this.take.part > 1 && live ? ' · part ' + this.take.part : '';
    e.recBadgeLabel.textContent = (st === 'paused' ? (this.autoPaused ? 'PAUSED (interrupted)' : 'PAUSED') : 'REC') + part;
    e.stageHint.hidden = !(st === 'preview' && bubble && !this.cameraHidden);

    // Control bar
    e.controlBar.hidden = st === 'review';
    e.reviewBar.hidden = st !== 'review';
    e.meterRow.hidden = st === 'review' || st === 'idle';
    e.recSize.hidden = !live;

    e.recordBtn.disabled = this.blocked || st === 'starting' || st === 'saving';
    e.recordBtn.classList.toggle('recording', live);
    e.recordBtn.classList.toggle('counting', st === 'countdown');
    e.recordBtn.setAttribute('aria-label',
      live ? 'Stop recording (R)' : st === 'countdown' ? 'Cancel countdown (Esc)' : 'Start recording (R)');

    e.pauseBtn.disabled = !live;
    setCtl(e.pauseBtn, st === 'paused' ? 'play-fill' : 'pause-fill', st === 'paused' ? 'Resume' : 'Pause');
    e.pauseBtn.classList.toggle('active', st === 'paused');

    e.muteBtn.disabled = !hasMic;
    e.muteBtn.setAttribute('aria-pressed', String(this.muted));
    e.muteBtn.classList.toggle('danger', this.muted);
    setCtl(e.muteBtn, this.muted ? 'microphone-slash-fill' : 'microphone', this.muted ? 'Unmute mic' : 'Mute mic');

    e.reshareBtn.hidden = !(m.screen && st === 'preview');
    e.reshareBtn.disabled = live || st === 'countdown' || st === 'starting' || st === 'saving';

    e.camToggleBtn.hidden = mode !== 'screencam';
    e.camToggleBtn.disabled = !bubble;
    e.camToggleBtn.setAttribute('aria-pressed', String(this.cameraHidden));
    setCtl(e.camToggleBtn, this.cameraHidden ? 'camera' : 'camera-slash', this.cameraHidden ? 'Show camera' : 'Hide camera');

    // Flip only helps with more than one camera; before permission the count is unknown.
    e.flipBtn.hidden = !(P.isMobile && m.cam && this.cameraCount !== 1 && this.cameraCount !== 0);
    e.flipBtn.disabled = live || st === 'countdown' || st === 'starting';

    e.snapshotBtn.hidden = mode === 'audio' || st === 'idle';
    e.snapshotBtn.disabled = mode === 'audio' || !hasPreview;
    e.prompterBtn.setAttribute('aria-pressed', String(!!S.prompter.visible));
    e.prompterBtn.classList.toggle('active', !!S.prompter.visible);

    var canFloat = AVR.FloatingControls.supported() && m.screen;
    var isFloated = this.floating.isOpen();
    e.popoutBtn.hidden = !canFloat;
    e.popoutBtn.classList.toggle('active', isFloated);
    setCtl(
      e.popoutBtn,
      'picture-in-picture',
      isFloated ? 'Dock window' : (S.prompter.visible ? 'Float teleprompter' : 'Float controls')
    );
    if (e.prompterFloatBtn) {
      e.prompterFloatBtn.hidden = !(canFloat && !isFloated && !this.capturesFullSingleScreen());
    }

    // Settings that cannot change mid-recording
    var hasSysAudio = !!this.sources.track('screen', 'audio');
    this.panel.lock(
      live || st === 'countdown' || st === 'saving' || st === 'starting',
      live && (!this.mixer || !hasMic),
      live && (!this.mixer || !hasSysAudio)
    );
    var lockModes = live || st === 'countdown' || st === 'saving';
    $$('.mode-tab').forEach(function (tab) { tab.classList.toggle('locked', lockModes); });

    this.renderFloating(st, live, hasMic, bubble);
    if (st === 'review') this.review.render();
    this.updateStageAspect();
  };

  App.prototype.renderFloating = function (st, live, hasMic, bubble) {
    var e = this.els;
    var fp = e.floatPanel;
    var fRecord = $('[data-float="record"]', fp);
    var fPause = $('[data-float="pause"]', fp);
    var fMute = $('[data-float="mute"]', fp);
    var fCam = $('[data-float="camera"]', fp);
    var fPrompter = $('[data-float="prompter"]', fp);
    e.floatStatus.classList.toggle('live', live);
    e.floatStatus.classList.toggle('paused', st === 'paused');
    if (!live && st !== 'countdown') e.floatTime.textContent = st === 'saving' ? 'Saving…' : 'Ready';
    setCtl(fRecord, live ? 'stop-fill' : 'record-fill', live ? 'Stop' : 'Record');
    fRecord.disabled = !(live || st === 'preview' || st === 'countdown');
    fPause.disabled = !live;
    setCtl(fPause, st === 'paused' ? 'play-fill' : 'pause-fill', st === 'paused' ? 'Resume' : 'Pause');
    fMute.disabled = !hasMic;
    fMute.classList.toggle('danger', this.muted);
    setCtl(fMute, this.muted ? 'microphone-slash-fill' : 'microphone', this.muted ? 'Unmute' : 'Mute');
    fCam.hidden = !bubble;
    setCtl(fCam, this.cameraHidden ? 'camera' : 'camera-slash', 'Cam');
    if (fPrompter) fPrompter.classList.toggle('active', !!S.prompter.visible);
  };

  function boot() {
    if (!AVR.app) AVR.app = new AVR.App();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window.AVR = window.AVR || {});
