// Web Audio plumbing: level meters, and mixing the microphone with system audio.
//
// Mixing matters because MediaRecorder records only the first audio track of a
// stream. Handing it a screen's audio track and a microphone track separately
// silently drops one of them, so both are mixed into a single track first.
//
// The mixer holds only gain nodes. Do not add live processing here: an
// AudioWorklet in this path (2.1.0-2.2.1) caused frozen gaps in saved video.
// Noise cleaning runs after recording, in audio-clean.js.
//
// Nothing here is ever connected audibly to the speakers, so there is no
// feedback loop. Meters feed a muted gain node, which keeps them processing in
// browsers that skip nodes not connected to the output.
(function (AVR) {
  'use strict';

  function AudioEngine() {
    this.ctx = null;
    this.sink = null;
  }

  AudioEngine.prototype.context = function () {
    if (this.ctx && this.ctx.state !== 'closed') return this.ctx;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    // No forced sampleRate: Firefox refuses to connect a microphone whose rate
    // differs from the context's.
    try {
      this.ctx = new Ctx({ latencyHint: 'interactive' });
    } catch (e) {
      try { this.ctx = new Ctx(); } catch (e2) { return null; }
    }
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(this.ctx.destination);
    return this.ctx;
  };

  // Must be called from a user gesture at least once (autoplay policies).
  AudioEngine.prototype.resume = function () {
    var ctx = this.context();
    if (ctx && ctx.state !== 'running') {
      try { ctx.resume().catch(function () {}); } catch (e) { /* ignore */ }
    }
    return ctx;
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

  // Returns {peak, rms} as linear values in 0..1.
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

  // A short ramp instead of a jump, so a volume change or mute never clicks.
  function rampGain(node, ctx, target) {
    if (!node) return;
    try {
      var t = ctx.currentTime;
      node.gain.cancelScheduledValues(t);
      node.gain.setTargetAtTime(target, t, 0.01);
    } catch (e) {
      node.gain.value = target;
    }
  }

  // opts: {mic, system, micGain, systemGain, muted}
  function Mixer(engine, opts) {
    var ctx = engine.ctx;
    this.ctx = ctx;
    this.dest = ctx.createMediaStreamDestination();
    this.bus = ctx.createGain();
    this.bus.connect(this.dest);
    this.nodes = [this.bus];
    this.micGain = null;
    this.sysGain = null;
    this.gainValue = opts.micGain == null ? 1 : opts.micGain;
    this.sysGainValue = opts.systemGain == null ? 1 : opts.systemGain;
    this.muted = !!opts.muted;
    if (opts.mic) {
      var micSrc = ctx.createMediaStreamSource(new MediaStream([opts.mic]));
      this.micGain = ctx.createGain();
      this.micGain.gain.value = this.muted ? 0 : this.gainValue;
      micSrc.connect(this.micGain);
      this.micGain.connect(this.bus);
      this.nodes.push(micSrc, this.micGain);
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

  Mixer.prototype.setMicGain = function (g) {
    this.gainValue = g;
    if (!this.muted) rampGain(this.micGain, this.ctx, g);
  };

  Mixer.prototype.setSystemGain = function (g) {
    this.sysGainValue = g;
    rampGain(this.sysGain, this.ctx, g);
  };

  Mixer.prototype.setMicMuted = function (muted) {
    this.muted = muted;
    rampGain(this.micGain, this.ctx, muted ? 0 : this.gainValue);
  };

  Mixer.prototype.dispose = function () {
    this.nodes.forEach(function (n) { try { n.disconnect(); } catch (e) { /* ignore */ } });
    try { this.track.stop(); } catch (e) { /* ignore */ }
  };

  AVR.AudioEngine = AudioEngine;
})(window.AVR = window.AVR || {});
