// Media source, preview pipeline, compositor, and noise profile methods for AVR.App.
// This file attaches pipeline methods to AVR.App.prototype after js/app.js loads.
(function (AVR) {
  'use strict';

  var App = AVR.App;
  var S = AVR.settings;
  var P = AVR.platform;
  var MODES = AVR.MODES;
  var LIVE_STATES = AVR.LIVE_STATES;
  var aspectValue = AVR.aspectValue;
  var stopStream = AVR.Sources.stopStream;

  // ---------------------------------------------------------------- sources

  App.prototype.refreshDevices = function () {
    var self = this;
    return this.sources.enumerate().then(function (list) {
      self.panel.setDevices(list);
      self.cameraCount = list.cams.length;
      self.render();
    }).catch(function () { /* device names are a nicety */ });
  };

  App.prototype.setSource = function (kind, stream) {
    this.releaseVideoEl(kind);
    this.sources.set(kind, stream);
    if (kind === 'mic') {
      var mic = this.sources.track('mic');
      if (mic) mic.enabled = !this.muted;
    }
  };

  App.prototype.releaseSource = function (kind) {
    this.releaseVideoEl(kind);
    this.sources.release(kind);
  };

  App.prototype.releaseAll = function () {
    this.teardownPipeline();
    this.releaseSource('screen');
    this.releaseSource('cam');
    this.releaseSource('mic');
  };

  App.prototype.hasLiveSources = function () {
    var m = MODES[S.mode];
    if (m.screen) return this.sources.isLive('screen');
    if (m.cam) return this.sources.isLive('cam');
    return this.sources.isLive('mic');
  };

  App.prototype.startPreview = function () {
    var self = this;
    if (this.blocked || LIVE_STATES[this.state]) return Promise.resolve(false);
    var mode = S.mode;
    var need = MODES[mode];
    var src = this.sources;
    var wantMic = src.wantsMic();
    var token = ++this.startToken;
    var stale = function () { return token !== self.startToken; };
    if (this.state === 'review') this.review.clear();
    this.teardownPipeline();
    this.setState('starting');
    this.setPlaceholderNote('');

    if (!need.screen) this.releaseSource('screen');
    if (!need.cam) this.releaseSource('cam');
    if (!wantMic) this.releaseSource('mic');

    var warnings = [];
    var chain = Promise.resolve();

    // Ask for the screen first, while the click still counts as a user gesture.
    if (need.screen && !src.get('screen')) {
      chain = chain.then(function () {
        return src.getScreen().then(function (s) {
          if (stale()) { stopStream(s); return; }
          self.setSource('screen', s);
          self.checkSystemAudio(s);
          self.checkFullScreenLeak();
        }, function (err) {
          err.what = 'screen';
          throw err;
        });
      });
    }

    chain = chain.then(function () {
      if (stale()) return;
      var needCam = need.cam && !src.get('cam');
      var needMic = wantMic && !src.get('mic');
      var screenOnly = 'Camera unavailable, so this will record the screen only. ';
      if (needCam && needMic) {
        return src.getCameraAndMic().then(function (r) {
          if (stale()) { stopStream(r.cam); stopStream(r.mic); return; }
          self.setSource('cam', r.cam);
          self.setSource('mic', r.mic);
          if (r.micError) warnings.push('Recording without a microphone. ' + AVR.describeMediaError(r.micError, 'microphone'));
        }, function (err) {
          if (mode === 'screencam') {
            warnings.push(screenOnly + AVR.describeMediaError(err, 'camera'));
            return src.getMic().then(function (mic) {
              if (stale()) { stopStream(mic); return; }
              self.setSource('mic', mic);
            }, function () {});
          }
          err.what = 'camera';
          throw err;
        });
      }
      if (needCam) {
        return src.getCamera().then(function (cam) {
          if (stale()) { stopStream(cam); return; }
          self.setSource('cam', cam);
        }, function (err) {
          if (mode === 'screencam') {
            warnings.push(screenOnly + AVR.describeMediaError(err, 'camera'));
            return;
          }
          err.what = 'camera';
          throw err;
        });
      }
      if (needMic) {
        return src.getMic().then(function (mic) {
          if (stale()) { stopStream(mic); return; }
          self.setSource('mic', mic);
        }, function (err) {
          if (mode === 'audio') { err.what = 'microphone'; throw err; }
          warnings.push('Recording without a microphone. ' + AVR.describeMediaError(err, 'microphone'));
        });
      }
    });

    return chain.then(function () {
      if (stale()) return false;
      if (!self.hasLiveSources()) throw new Error('The source stopped before the preview could start.');
      return self.buildPipeline().then(function () {
        if (stale()) return false;
        self.setState('preview');
        warnings.forEach(function (w) { AVR.toast(w, 'warning', { timeout: 9000 }); });
        self.refreshDevices();
        return true;
      });
    }).catch(function (err) {
      if (stale()) return false;
      var what = err && err.what;
      var cancelled = what === 'screen' && err && (err.name === 'NotAllowedError' || err.name === 'AbortError') && !/system/i.test(err.message || '');
      AVR.log(cancelled ? 'info' : 'warn', cancelled ? 'share-cancelled' : 'preview-failed', (what || 'source') + ' ' + ((err && err.name) || '') + ' ' + ((err && err.message) || ''));
      self.releaseAll();
      self.setState('idle');
      var msg = what ? AVR.describeMediaError(err, what) : (err && err.message) || 'Could not start the preview.';
      self.setPlaceholderNote(cancelled ? '' : msg, !cancelled);
      if (!cancelled) AVR.toast(msg, 'error');
      return false;
    });
  };

  App.prototype.checkSystemAudio = function (screenStream) {
    if (!S.systemAudio || this.warnedNoSystemAudio) return;
    if (screenStream.getAudioTracks().length) return;
    this.warnedNoSystemAudio = true;
    var msg = (P.isFirefox || P.isSafari)
      ? 'This browser records your microphone but not sound playing on the computer.'
      : 'No computer sound was shared. To include it next time, tick "Share audio" in the sharing dialog.';
    AVR.toast(msg, 'info', { timeout: 8000 });
  };

  App.prototype.screenSurface = function () {
    var t = this.sources.track('screen', 'video');
    var st = t && t.getSettings ? t.getSettings() : null;
    return (st && st.displaySurface) || '';
  };

  // True when an Entire screen share runs on a single display: floating
  // controls or a stage teleprompter would be captured into the video.
  App.prototype.capturesFullSingleScreen = function () {
    return MODES[S.mode].screen && this.screenSurface() === 'monitor' && !(window.screen && window.screen.isExtended);
  };

  App.prototype.checkFullScreenLeak = function () {
    if (this.warnedFullScreen || !this.capturesFullSingleScreen()) return;
    if (!S.prompter.visible && !S.floatingControls) return;
    this.warnedFullScreen = true;
    AVR.toast(
      'Entire screen records everything on this display, so floating controls and the teleprompter stay hidden during capture. Use Share to pick a window or tab instead.',
      'info',
      { timeout: 10000 }
    );
  };

  App.prototype.reshareScreen = function () {
    if (LIVE_STATES[this.state] || this.state === 'starting') return;
    this.warnedFullScreen = false;
    this.releaseSource('screen');
    this.startPreview();
  };

  // Re-opens one source after a device or setting change, without asking to
  // share the screen again.
  App.prototype.restartSource = function (kind) {
    var self = this;
    if (this.state !== 'preview') return;
    if (kind === 'cam' && !MODES[S.mode].cam) return;
    var token = ++this.startToken;
    var src = this.sources;
    var getter = kind === 'cam' ? src.getCamera() : (src.wantsMic() ? src.getMic() : Promise.resolve(null));
    this.releaseSource(kind);
    this.teardownPipeline();
    this.setState('starting');
    return getter.then(function (stream) {
      if (token !== self.startToken) { stopStream(stream); return; }
      self.setSource(kind, stream);
      return self.buildPipeline().then(function () {
        self.setState('preview');
        self.refreshDevices();
      });
    }).catch(function (err) {
      if (token !== self.startToken) return;
      AVR.toast(AVR.describeMediaError(err, kind === 'cam' ? 'camera' : 'microphone'), 'error');
      if (self.hasLiveSources()) {
        self.buildPipeline().then(function () { self.setState('preview'); });
      } else {
        self.releaseAll();
        self.setState('idle');
      }
    });
  };

  App.prototype.onVideoSettingChanged = function () {
    if (this.state !== 'preview') return;
    var self = this;
    this.sources.retuneScreen();
    if (MODES[S.mode].cam) this.restartSource('cam');
    else if (this.sources.get('screen')) {
      setTimeout(function () {
        if (self.state === 'preview') self.buildPipeline();
      }, 300);
    }
  };

  App.prototype.flipCamera = function () {
    if (this.state !== 'preview' && this.state !== 'idle') return;
    S.facingMode = S.facingMode === 'user' ? 'environment' : 'user';
    S.videoDeviceId = '';
    S.mirror = S.facingMode === 'user';
    AVR.saveSettings();
    this.panel.syncDevices();
    if (this.state === 'preview') this.restartSource('cam');
  };

  App.prototype.onSourceEnded = function (kind) {
    var live = this.state === 'recording' || this.state === 'paused';
    var mode = S.mode;
    AVR.log(live ? 'warn' : 'info', 'source-ended', kind + ' during ' + this.state);
    if (live) {
      if (kind === 'screen') {
        AVR.toast('Screen sharing ended, so the recording was stopped and saved.', 'info');
        this.stopRecording();
      } else if (kind === 'cam') {
        if (mode === 'camera') {
          AVR.toast('The camera disconnected. The recording so far was saved.', 'warning');
          this.stopRecording();
        } else {
          AVR.toast('The camera disconnected. Recording continues with the screen only.', 'warning');
          if (this.compositor) this.compositor.showCamera = false;
        }
      } else if (kind === 'mic') {
        if (mode === 'audio') {
          AVR.toast('The microphone disconnected. The recording so far was saved.', 'warning');
          this.stopRecording();
        } else {
          AVR.toast('The microphone disconnected. Recording continues without sound from it.', 'warning');
        }
      }
      return;
    }
    if (this.state === 'preview' || this.state === 'countdown') {
      if (this.state === 'countdown') this.cancelCountdown();
      this.releaseSource(kind);
      var required = (kind === 'screen' && MODES[mode].screen) || (kind === 'cam' && mode === 'camera') || (kind === 'mic' && mode === 'audio');
      if (required) {
        this.releaseAll();
        this.setState('idle');
        if (kind !== 'screen') this.setPlaceholderNote(kind === 'cam' ? 'The camera disconnected.' : 'The microphone disconnected.', true);
      } else {
        var self = this;
        this.buildPipeline().then(function () { self.render(); });
      }
    }
  };

  // iPhones and Android phones cut off the camera and microphone when the app
  // goes to the background or a call comes in. Pause instead of recording a
  // frozen picture, and carry on when they come back.
  App.prototype.onTrackMute = function (kind, track, muted) {
    var mode = S.mode;
    var relevant = (mode === 'camera' && kind === 'cam') || (mode === 'audio' && kind === 'mic');
    if (!relevant) return;
    if (muted && this.state === 'recording') {
      if (this.pause(true)) AVR.toast('Recording paused: the ' + (kind === 'cam' ? 'camera' : 'microphone') + ' was interrupted. It resumes when it comes back.', 'warning');
    } else if (!muted && this.state === 'paused' && this.autoPaused) {
      if (this.resume()) AVR.toast('Recording resumed.', 'success');
    }
  };

  App.prototype.onVisibilityChange = function () {
    var visible = document.visibilityState === 'visible';
    if (visible) {
      if (LIVE_STATES[this.state] || this.state === 'preview') this.acquireWakeLock();
      if (this.state === 'paused' && this.autoPaused) {
        var cam = this.sources.track('cam');
        if (!cam || !cam.muted) {
          if (this.resume()) AVR.toast('Recording resumed.', 'success');
        }
      }
    } else if (P.isMobile && this.state === 'recording' && S.mode === 'camera') {
      if (this.pause(true)) AVR.toast('Recording paused while the app was in the background.', 'warning');
    }
    // Animation frames stop in a hidden tab; move the meter to the floating
    // window (if open) or restart it on return.
    this.meterView.start();
  };

  // ---------------------------------------------------------------- pipeline

  // A hidden <video> that feeds a source into the compositor. Started with
  // play(), not autoplay: Chrome pauses muted autoplay videos that are off
  // screen, and these are deliberately tiny and hidden.
  App.prototype.sourceVideo = function (kind) {
    if (this.srcVideos[kind]) return this.srcVideos[kind];
    var v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.srcObject = new MediaStream(this.sources.get(kind).getVideoTracks());
    this.els.sourceHost.appendChild(v);
    AVR.playSafely(v);
    this.srcVideos[kind] = v;
    return v;
  };

  App.prototype.releaseVideoEl = function (kind) {
    var v = this.srcVideos[kind];
    if (!v) return;
    v.srcObject = null;
    v.remove();
    this.srcVideos[kind] = null;
  };

  App.prototype.buildPipeline = function () {
    var self = this;
    var e = this.els;
    var mode = S.mode;
    var src = this.sources;
    this.teardownPipeline();
    var size = AVR.formats.presetSize(S.resolution);
    var waitFor = Promise.resolve();

    if (mode === 'camera' && src.get('cam')) {
      var camTrack = src.track('cam');
      var target = aspectValue(S.aspect);
      var st = camTrack && camTrack.getSettings ? camTrack.getSettings() : {};
      var actual = st.width && st.height ? st.width / st.height : 0;
      if (target && (!actual || Math.abs(actual - target) / target > 0.02)) {
        if (AVR.Compositor.canRunOffThread() && st.width && st.height) {
          var fastCrop = AVR.Compositor.cropSize(st.width, st.height, target, size.long);
          this.makeCompositor({ width: fastCrop.width, height: fastCrop.height, layout: 'fill', mainTrack: camTrack });
        } else {
          var camVideo = this.sourceVideo('cam');
          waitFor = AVR.waitForVideo(camVideo).then(function () {
            var crop = AVR.Compositor.cropSize(camVideo.videoWidth || 1280, camVideo.videoHeight || 720, target, size.long);
            self.makeCompositor({ width: crop.width, height: crop.height, layout: 'fill', main: camVideo, mainTrack: camTrack });
          });
        }
      } else {
        e.previewVideo.srcObject = src.get('cam');
        e.previewVideo.hidden = false;
        AVR.playSafely(e.previewVideo);
        waitFor = AVR.waitForVideo(e.previewVideo);
      }
    } else if (mode === 'screencam' && src.get('screen') && src.get('cam')) {
      var scrTrack = src.track('screen', 'video');
      var cmTrack = src.track('cam', 'video');
      var scrSt = scrTrack && scrTrack.getSettings ? scrTrack.getSettings() : {};
      if (AVR.Compositor.canRunOffThread() && scrSt.width && scrSt.height) {
        var fastFit = AVR.Compositor.fitSize(scrSt.width, scrSt.height, size.long);
        this.makeCompositor({
          width: fastFit.width,
          height: fastFit.height,
          layout: 'bubble',
          mainTrack: scrTrack,
          camTrack: cmTrack,
        });
      } else {
        var screenVideo = this.sourceVideo('screen');
        var camVid = this.sourceVideo('cam');
        waitFor = Promise.all([AVR.waitForVideo(screenVideo), AVR.waitForVideo(camVid, 3000)]).then(function () {
          var fit = AVR.Compositor.fitSize(screenVideo.videoWidth || 1920, screenVideo.videoHeight || 1080, size.long);
          self.makeCompositor({
            width: fit.width,
            height: fit.height,
            layout: 'bubble',
            main: screenVideo,
            camera: camVid,
            mainTrack: scrTrack,
            camTrack: cmTrack,
          });
        });
      }
    } else if (MODES[mode].screen && src.get('screen')) {
      e.previewVideo.srcObject = new MediaStream(src.get('screen').getVideoTracks());
      e.previewVideo.hidden = false;
      AVR.playSafely(e.previewVideo);
      waitFor = AVR.waitForVideo(e.previewVideo);
    } else if (mode === 'audio') {
      this.meterView.showViz(true);
    }

    var meterTrack = src.track('mic') || src.track('screen', 'audio');
    this.meterView.attach(this.engine.meter(meterTrack));
    e.meterIcon.setAttribute('href', src.get('mic') ? '#i-microphone' : '#i-speaker-high');

    if (mode === 'camera' || mode === 'audio') this.acquireWakeLock();

    return waitFor.then(function () {
      self.applyMirror();
      self.updateStageAspect();
      self.panel.updateQualityHint();
    });
  };

  App.prototype.makeCompositor = function (opts) {
    var c = new AVR.Compositor({
      width: opts.width,
      height: opts.height,
      fps: S.fps,
      layout: opts.layout,
      main: opts.main,
      camera: opts.camera,
      mainTrack: opts.mainTrack,
      camTrack: opts.camTrack,
      bubble: S.bubble,
      mirror: S.mirror,
    });
    c.showCamera = !this.cameraHidden;
    c.onBubbleMoved = function () { AVR.saveSettings(); };
    this.els.canvasHost.innerHTML = '';
    this.els.canvasHost.appendChild(c.canvas);
    this.els.canvasHost.hidden = false;
    c.start();
    this.compositor = c;
    return c;
  };

  App.prototype.teardownPipeline = function () {
    var e = this.els;
    if (this.compositor) {
      this.compositor.stop();
      this.compositor = null;
    }
    e.canvasHost.innerHTML = '';
    e.canvasHost.hidden = true;
    e.previewVideo.srcObject = null;
    e.previewVideo.hidden = true;
    this.meterView.showViz(false);
    this.meterView.detach();
    // Source <video> elements that no longer feed anything can go.
    var m = MODES[S.mode];
    if (this.srcVideos.screen && !m.screen) this.releaseVideoEl('screen');
    if (this.srcVideos.cam && !(m.cam && (S.mode === 'screencam' || S.aspect !== 'auto'))) this.releaseVideoEl('cam');
  };

  App.prototype.applyMirror = function () {
    var mirror = S.mirror && S.mode === 'camera';
    this.els.previewVideo.classList.toggle('mirrored', mirror && !this.compositor);
    this.els.canvasHost.classList.toggle('mirrored', mirror && !!this.compositor);
    if (this.compositor && this.compositor.layout === 'bubble') {
      this.compositor.mirror = S.mirror;
      this.compositor.draw();
    }
  };

  // The frame size that will be recorded, or null for audio / no source.
  App.prototype.outputSize = function () {
    if (this.compositor) return { width: this.compositor.canvas.width, height: this.compositor.canvas.height };
    var v = this.els.previewVideo;
    if (!v.hidden && v.videoWidth) return { width: v.videoWidth, height: v.videoHeight };
    return null;
  };

  App.prototype.updateStageAspect = function () {
    var size = this.outputSize();
    var ratio = size ? size.width / size.height : 16 / 9;
    if (this.state === 'review') ratio = this.review.aspect() || 16 / 9;
    ratio = Math.min(2.4, Math.max(0.5, ratio || 16 / 9));
    this.els.stage.style.setProperty('--stage-ar', ratio.toFixed(4));
    var chip = this.els.stageChip;
    if (size && (this.state === 'preview' || this.state === 'recording' || this.state === 'paused')) {
      chip.textContent = size.width + '×' + size.height + ' · ' + S.fps + ' fps';
      chip.hidden = false;
    } else {
      chip.hidden = true;
    }
  };

  // ---------------------------------------------------------------- noise

  App.prototype.sampleLiveNoise = function () {
    var self = this;
    if (this.samplingNoise || LIVE_STATES[this.state]) return;
    if (!this.sources.wantsMic()) {
      AVR.toast('Select a microphone in Sources first.', 'warning');
      return;
    }
    this.engine.resume();
    var existingMic = this.sources.track('mic');
    var tempStream = null;
    var ready = existingMic
      ? Promise.resolve(existingMic)
      : this.sources.getMic().then(function (s) {
          tempStream = s;
          return AVR.Sources.firstTrack(s, 'audio');
        });

    this.samplingNoise = true;
    this.panel.updateNoiseProfileStatus(true);
    ready.then(function (track) {
      return self.engine.sampleTrackNoise(track, 2.4);
    }).then(function (prof) {
      S.patternDenoise = true;
      AVR.saveSettings();
      if (self.mixer) {
        self.mixer.setNoiseProfile(prof);
        self.mixer.setDenoise(true, S.denoiseStrength / 100);
      }
      AVR.toast('Room noise pattern captured and active.', 'success');
    }).catch(function (err) {
      AVR.toast((err && err.message) || 'Could not sample room noise.', 'error');
    }).then(function () {
      if (tempStream) stopStream(tempStream);
      self.samplingNoise = false;
      self.panel.updateNoiseProfileStatus(false);
    });
  };

  App.prototype.clearNoiseProfile = function () {
    if (AVR.dsp) AVR.dsp.clearProfile();
    S.patternDenoise = false;
    AVR.saveSettings();
    if (this.mixer) {
      this.mixer.setNoiseProfile(null);
      this.mixer.setDenoise(false, S.denoiseStrength / 100);
    }
    this.panel.updateNoiseProfileStatus(false);
    AVR.toast('Saved noise pattern cleared.', 'info');
  };
})(window.AVR = window.AVR || {});
