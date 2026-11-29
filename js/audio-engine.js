// Web Audio plumbing: level meters, smooth click-free microphone + system
// mixer, and real-time AudioWorklet voice-priority & noise-pattern processing.
(function (AVR) {
  'use strict';

  function AudioEngine() {
    this.ctx = null;
    this.sink = null;
    this.workletPromise = null;
    this.workletReady = false;
  }

  AudioEngine.prototype.context = function () {
    if (this.ctx && this.ctx.state !== 'closed') return this.ctx;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try {
      this.ctx = new Ctx({ latencyHint: 'interactive' });
    } catch (e) {
      try { this.ctx = new Ctx(); } catch (e2) { return null; }
    }
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(this.ctx.destination);
    this.workletPromise = null;
    this.workletReady = false;
    return this.ctx;
  };

  AudioEngine.prototype.resume = function () {
    var ctx = this.context();
    if (ctx && ctx.state !== 'running') {
      try { ctx.resume().catch(function () {}); } catch (e) { /* ignore */ }
    }
    return ctx;
  };

  AudioEngine.prototype.ensureWorklet = function () {
    var self = this;
    var ctx = this.resume();
    if (!ctx || !ctx.audioWorklet || typeof window.AudioWorkletNode !== 'function') {
      return Promise.resolve(false);
    }
    if (this.workletPromise) return this.workletPromise;
    this.workletPromise = ctx.audioWorklet.addModule('js/voice-studio.js').then(function () {
      self.workletReady = true;
      return true;
    }, function () {
      self.workletReady = false;
      return false;
    });
    return this.workletPromise;
  };

  AudioEngine.prototype.sampleTrackNoise = function (track, seconds) {
    var self = this;
    var dur = seconds || 2.4;
    if (!track || track.readyState !== 'live') {
      return Promise.reject(new Error('Start the microphone preview first so room noise can be sampled.'));
    }
    return this.ensureWorklet().then(function (ok) {
      var ctx = self.resume();
      if (ok && ctx) {
        return new Promise(function (resolve, reject) {
          var src = ctx.createMediaStreamSource(new MediaStream([track]));
          var node = new window.AudioWorkletNode(ctx, 'avr-denoise');
          var done = false;
          var timer = setTimeout(function () {
            if (done) return;
            done = true;
            try { src.disconnect(); node.disconnect(); } catch (e) { /* ignore */ }
            reject(new Error('Sampling timed out. Check that the microphone is unmuted.'));
          }, Math.round((dur + 3) * 1000));
          node.port.onmessage = function (ev) {
            var d = ev.data || {};
            if (d.type !== 'learned' || done) return;
            done = true;
            clearTimeout(timer);
            try { src.disconnect(); node.disconnect(); } catch (e) { /* ignore */ }
            if (!d.floor) {
              reject(new Error('Microphone signal was completely silent; unmute and try again.'));
              return;
            }
            resolve(AVR.dsp.saveProfile(new Float32Array(d.floor), d.sampleRate));
          };
          src.connect(node);
          node.connect(self.sink);
          node.port.postMessage({ type: 'learn-start', seconds: dur });
        });
      }
      return new Promise(function (resolve, reject) {
        try {
          var rec = new MediaRecorder(new MediaStream([track]));
          var chunks = [];
          rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
          rec.onerror = function (e) { reject((e && e.error) || new Error('Could not sample audio')); };
          rec.onstop = function () {
            var blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
            AVR.dsp.learnFromMediaBlob(blob, 0, dur).then(resolve, reject);
          };
          rec.start();
          setTimeout(function () { if (rec.state === 'recording') rec.stop(); }, Math.round(dur * 1000));
        } catch (err) {
          reject(err);
        }
      });
    });
  };

  AudioEngine.prototype.meter = function (trackOrNode) {
    var ctx = this.context();
    if (!ctx || !trackOrNode) return null;
    try {
      return new Meter(this, trackOrNode);
    } catch (e) {
      return null;
    }
  };

  AudioEngine.prototype.mixer = function (opts) {
    var ctx = this.resume();
    if (!ctx || !ctx.createMediaStreamDestination) return null;
    try {
      return new Mixer(this, opts);
    } catch (e) {
      return null;
    }
  };

  function Meter(engine, trackOrNode) {
    var ctx = engine.ctx;
    var isNode = typeof trackOrNode.connect === 'function';
    this.ownsSource = !isNode;
    this.source = isNode ? trackOrNode : ctx.createMediaStreamSource(new MediaStream([trackOrNode]));
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.55;
    this.source.connect(this.analyser);
    this.analyser.connect(engine.sink);
    this.floats = this.analyser.getFloatTimeDomainData ? new Float32Array(this.analyser.fftSize) : null;
    this.bytes = new Uint8Array(this.analyser.fftSize);
  }

  Meter.prototype.read = function () {
    var peak = 0;
    var sum = 0;
    var n;
    if (this.floats) {
      this.analyser.getFloatTimeDomainData(this.floats);
      n = this.floats.length;
      for (var i = 0; i < n; i++) {
        var v = this.floats[i];
        var a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        sum += v * v;
      }
    } else {
      this.analyser.getByteTimeDomainData(this.bytes);
      n = this.bytes.length;
      for (var j = 0; j < n; j++) {
        var s = (this.bytes[j] - 128) / 128;
        var b = s < 0 ? -s : s;
        if (b > peak) peak = b;
        sum += s * s;
      }
    }
    return { peak: Math.min(1, peak), rms: Math.sqrt(sum / n) };
  };

  Meter.prototype.dispose = function () {
    if (this.ownsSource) {
      try { this.source.disconnect(); } catch (e) { /* already gone */ }
    } else {
      try { this.source.disconnect(this.analyser); } catch (e2) { /* already gone */ }
    }
    try { this.analyser.disconnect(); } catch (e3) { /* already gone */ }
  };

  // Smooth exponential gain ramp prevents DC step clicks when changing volume or muting.
  function smoothGain(gainNode, ctx, target) {
    if (!gainNode) return;
    try {
      var t = ctx.currentTime;
      gainNode.gain.cancelScheduledValues(t);
      gainNode.gain.setTargetAtTime(target, t, 0.01);
    } catch (e) {
      gainNode.gain.value = target;
    }
  }

  // opts: {mic, system, micGain, systemGain, voicePolish, denoiseEnabled, denoiseStrength, noiseProfile, muted}
  function Mixer(engine, opts) {
    var self = this;
    var ctx = engine.ctx;
    this.engine = engine;
    this.dest = ctx.createMediaStreamDestination();
    this.bus = ctx.createGain();
    // 18ms soft fade-in eliminates startup pop at the beginning of a take.
    this.bus.gain.setValueAtTime(0, ctx.currentTime);
    this.bus.gain.setTargetAtTime(1, ctx.currentTime, 0.008);
    this.bus.connect(this.dest);
    this.nodes = [this.bus];
    this.micSrc = null;
    this.micGain = null;
    this.sysGain = null;
    this.denoiseNode = null;
    this.gainValue = opts.micGain == null ? 1 : opts.micGain;
    this.sysGainValue = opts.systemGain == null ? 1 : opts.systemGain;
    this.muted = !!opts.muted;
    this.voicePolish = opts.voicePolish !== false;
    this.denoiseEnabled = !!opts.denoiseEnabled;
    this.denoiseStrength = opts.denoiseStrength == null ? 0.75 : opts.denoiseStrength;
    this.disposed = false;

    if (opts.mic) {
      this.micSrc = ctx.createMediaStreamSource(new MediaStream([opts.mic]));
      this.micGain = ctx.createGain();
      this.micGain.gain.value = this.muted ? 0 : this.gainValue;
      this.nodes.push(this.micSrc, this.micGain);

      var needsWorklet = this.voicePolish || this.denoiseEnabled;
      if (engine.workletReady && typeof window.AudioWorkletNode === 'function') {
        this._attachDenoiseNode(opts.noiseProfile);
      } else {
        this.micSrc.connect(this.micGain);
        if (needsWorklet) {
          engine.ensureWorklet().then(function (ok) {
            if (ok && !self.disposed && self.micSrc && !self.denoiseNode) {
              try { self.micSrc.disconnect(self.micGain); } catch (e) { /* ignore */ }
              self._attachDenoiseNode(AVR.dsp && AVR.dsp.getProfile());
            }
          });
        }
      }
      this.micGain.connect(this.bus);
    }

    if (opts.system) {
      var sysSrc = ctx.createMediaStreamSource(new MediaStream([opts.system]));
      this.sysGain = ctx.createGain();
      this.sysGain.gain.value = this.sysGainValue;
      sysSrc.connect(this.sysGain);
      this.sysGain.connect(this.bus);
      this.nodes.push(sysSrc, this.sysGain);
    }

    this.track = this.dest.stream.getAudioTracks()[0];
  }

  Mixer.prototype._attachDenoiseNode = function (profile) {
    try {
      var dn = new window.AudioWorkletNode(this.engine.ctx, 'avr-denoise');
      this.denoiseNode = dn;
      this.nodes.push(dn);
      var prof = profile || (AVR.dsp && AVR.dsp.getProfile());
      if (prof) {
        dn.port.postMessage({ type: 'profile', floor: prof.floor, sampleRate: prof.sampleRate });
      }
      dn.port.postMessage({
        type: 'config',
        voicePolish: this.voicePolish,
        enabled: this.denoiseEnabled,
        strength: this.denoiseStrength,
      });
      this.micSrc.connect(dn);
      dn.connect(this.micGain);
    } catch (e) {
      this.denoiseNode = null;
      this.micSrc.connect(this.micGain);
    }
  };

  Mixer.prototype.setMicGain = function (g) {
    this.gainValue = g;
    if (this.micGain && !this.muted) smoothGain(this.micGain, this.engine.ctx, g);
  };

  Mixer.prototype.setSystemGain = function (g) {
    this.sysGainValue = g;
    if (this.sysGain) smoothGain(this.sysGain, this.engine.ctx, g);
  };

  Mixer.prototype.setMicMuted = function (muted) {
    this.muted = muted;
    if (this.micGain) smoothGain(this.micGain, this.engine.ctx, muted ? 0 : this.gainValue);
  };

  Mixer.prototype._syncWorklet = function () {
    var self = this;
    if (this.denoiseNode) {
      this.denoiseNode.port.postMessage({
        type: 'config',
        voicePolish: this.voicePolish,
        enabled: this.denoiseEnabled,
        strength: this.denoiseStrength,
      });
    } else if ((this.voicePolish || this.denoiseEnabled) && this.micSrc && !this.disposed) {
      this.engine.ensureWorklet().then(function (ok) {
        if (ok && !self.disposed && self.micSrc && !self.denoiseNode) {
          try { self.micSrc.disconnect(self.micGain); } catch (e) { /* ignore */ }
          self._attachDenoiseNode(AVR.dsp && AVR.dsp.getProfile());
        }
      });
    }
  };

  Mixer.prototype.setVoicePolish = function (on) {
    this.voicePolish = !!on;
    this._syncWorklet();
  };

  Mixer.prototype.setDenoise = function (enabled, strength) {
    this.denoiseEnabled = !!enabled;
    if (typeof strength === 'number') this.denoiseStrength = strength;
    this._syncWorklet();
  };

  Mixer.prototype.setNoiseProfile = function (profile) {
    if (this.denoiseNode) {
      this.denoiseNode.port.postMessage({
        type: 'profile',
        floor: profile ? profile.floor : null,
        sampleRate: profile ? profile.sampleRate : 48000,
      });
    }
  };

  Mixer.prototype.dispose = function () {
    this.disposed = true;
    this.nodes.forEach(function (n) { try { n.disconnect(); } catch (e) { /* ignore */ } });
    try { this.track.stop(); } catch (e) { /* ignore */ }
  };

  AVR.AudioEngine = AudioEngine;
})(window.AVR = window.AVR || {});
