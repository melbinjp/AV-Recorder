// Default-on voice-priority studio processor and spectral noise suppressor.
//
// Runs identically in two contexts:
//  1. <script src="js/voice-studio.js">: exposes AVR.voiceKernel on window for
//     unit tests and the offline video-cleaning Worker.
//  2. audioWorklet.addModule('js/voice-studio.js'): registers the real-time
//     'avr-denoise' AudioWorkletProcessor on the browser's audio thread.
//
// Design rule: NEVER filter or muffle the speaker's voice.
//  - Sub-ms impulse de-clicker removes sharp mouse, key, and mouth clicks (<0.7ms)
//    by crossfading to the local vocal contour while leaving consonants intact.
//  - 75 Hz Butterworth high-pass removes desk thumps and plosive air pops while
//    preserving full male and female chest resonance (95 Hz+).
//  - Harmonic + SNR speech-presence detector holds unity gain (1.0) across the
//    speaker's voice harmonics and a gentle floor between harmonics while talking,
//    then applies deep spectral suppression (-30 dB) during pauses.
//  - 1.3ms lookahead true-peak limiter (-1 dBFS) stops sudden loud blasts cleanly.
(function () {
  'use strict';

  function makeVoiceKernel() {
    var N = 1024;
    var HOP = 512;
    var BINS = 513;
    var CEIL = 0.891; // -1.0 dBFS true-peak safety ceiling
    var win = new Float32Array(N);
    var bitRev = new Int16Array(N);
    var cosTbl = new Float32Array(512);
    var sinTbl = new Float32Array(512);
    var i;

    for (i = 0; i < N; i++) {
      win[i] = Math.sin((Math.PI * (i + 0.5)) / N);
      var r = 0;
      var x = i;
      for (var b = 0; b < 10; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      bitRev[i] = r;
    }
    for (i = 0; i < 512; i++) {
      var ang = (-2 * Math.PI * i) / N;
      cosTbl[i] = Math.cos(ang);
      sinTbl[i] = Math.sin(ang);
    }

    function fft(re, im, inv) {
      var j;
      var t;
      for (i = 0; i < N; i++) {
        j = bitRev[i];
        if (j > i) {
          t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      var sign = inv ? -1 : 1;
      for (var sz = 2; sz <= N; sz <<= 1) {
        var half = sz >> 1;
        var step = N / sz;
        for (i = 0; i < N; i += sz) {
          var ti = 0;
          for (j = i; j < i + half; j++) {
            var c = cosTbl[ti];
            var s = sinTbl[ti] * sign;
            var k2 = j + half;
            var tr = re[k2] * c - im[k2] * s;
            var tm = re[k2] * s + im[k2] * c;
            re[k2] = re[j] - tr;
            im[k2] = im[j] - tm;
            re[j] += tr;
            im[j] += tm;
            ti += step;
          }
        }
      }
      if (inv) {
        for (i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
      }
    }

    function makeHpCoeffs(sr) {
      var w0 = (2 * Math.PI * 75) / (sr || 48000);
      var cosw = Math.cos(w0);
      var alpha = Math.sin(w0) * Math.SQRT1_2;
      var a0 = 1 + alpha;
      var b0 = (1 + cosw) / 2 / a0;
      return {
        b0: b0, b1: -(1 + cosw) / a0, b2: b0,
        a1: (-2 * cosw) / a0, a2: (1 - alpha) / a0,
      };
    }

    function createPreState(sr) {
      var LA = 64;
      return {
        hp: makeHpCoeffs(sr),
        z1: 0, z2: 0,
        x1: 0, x2: 0,
        slowCurv: 0.002,
        slowEnv: 0.01,
        lp: 0,
        burstRun: 0,
        laLen: LA,
        rawBuf: new Float32Array(LA),
        lpBuf: new Float32Array(LA),
        duckBuf: new Float32Array(LA),
        pos: 0,
      };
    }

    // 75 Hz plosive HPF + narrow (<0.6ms) impulse de-clicker that never touches
    // speech fricatives ('s', 't', 'k') or vowel harmonics.
    function preSample(st, rawIn, active) {
      if (!active) return rawIn;
      var hp = st.hp;
      var x = hp.b0 * rawIn + st.z1;
      st.z1 = hp.b1 * rawIn - hp.a1 * x + st.z2;
      st.z2 = hp.b2 * rawIn - hp.a2 * x;

      var ax = x < 0 ? -x : x;
      st.slowEnv += (ax > st.slowEnv ? 0.006 : 0.001) * (ax - st.slowEnv);
      var curv = Math.abs(x - 2 * st.x1 + st.x2);
      st.x2 = st.x1;
      st.x1 = x;
      st.lp += 0.18 * (x - st.lp);

      var sharp = curv > Math.max(0.028, st.slowCurv * 8.0) && ax > st.slowEnv * 2.5 + 0.015;
      if (sharp) {
        st.burstRun++;
      } else {
        st.burstRun = 0;
        st.slowCurv += 0.004 * (curv - st.slowCurv);
      }

      var L = st.laLen;
      var idx = st.pos;
      var outRaw = st.rawBuf[idx];
      var outLp = st.lpBuf[idx];
      var duck = st.duckBuf[idx];

      st.rawBuf[idx] = x;
      st.lpBuf[idx] = st.lp;
      st.duckBuf[idx] = 0;

      // True mechanical/mouth clicks are <28 samples (<0.58ms); longer bursts are speech consonants.
      if (sharp && st.burstRun <= 28) {
        var span = 36;
        for (var d = 0; d < span; d++) {
          var p = (idx - d + L) % L;
          var w = 0.5 * (1 + Math.cos((Math.PI * d) / span));
          if (w > st.duckBuf[p]) st.duckBuf[p] = w;
        }
      }
      st.pos = (idx + 1) % L;
      return outRaw * (1 - duck) + outLp * duck;
    }

    function createPostState() {
      var LA = 64;
      return {
        limGain: 1,
        hold: 0,
        laLen: LA,
        buf: new Float32Array(LA),
        pos: 0,
      };
    }

    // Transparent 1.0 unity passband for normal voice with a 1.3ms lookahead
    // brickwall safety limiter at -1.0 dBFS so sudden loud slams never clip or jolt.
    function postSample(st, x, polishOn) {
      if (!polishOn) return x < -1 ? -1 : x > 1 ? 1 : x;
      var ax = x < 0 ? -x : x;
      var needed = ax > CEIL ? CEIL / ax : 1;

      if (needed < st.limGain) {
        st.limGain += 0.18 * (needed - st.limGain);
        if (needed < st.limGain * 0.88) st.limGain = needed;
        st.hold = 96;
      } else if (st.hold > 0) {
        st.hold--;
      } else {
        st.limGain += 0.002 * (1 - st.limGain);
      }

      var out = st.buf[st.pos] * st.limGain;
      st.buf[st.pos] = x;
      st.pos = (st.pos + 1) % st.laLen;
      return out < -CEIL ? -CEIL : out > CEIL ? CEIL : out;
    }

    function resampleFloor(floor, fromRate, toRate) {
      if (!floor || floor.length !== BINS) return null;
      if (!fromRate || !toRate || Math.abs(fromRate - toRate) < 50) return new Float32Array(floor);
      var out = new Float32Array(BINS);
      var ratio = toRate / fromRate;
      for (var k = 0; k < BINS; k++) {
        var sb = k * ratio;
        if (sb >= BINS - 1) out[k] = floor[BINS - 1];
        else {
          var idx = sb | 0;
          var f = sb - idx;
          out[k] = floor[idx] * (1 - f) + floor[idx + 1] * f;
        }
      }
      return out;
    }

    // Sorts frames by RMS energy and takes the median of the quietest frames
    // (60% during 2.5s calibration, 15% on full clips) so accidental spoken words
    // are discarded while steady tonal fan/AC hum peaks are captured accurately.
    function learnSpectrum(samples, sampleRate, autoQuiet) {
      if (!samples || samples.length < N) return null;
      var rate = sampleRate || 48000;
      var re = new Float32Array(N);
      var im = new Float32Array(N);
      var frames = [];
      var energies = [];
      var stride = samples.length > rate * 20 ? HOP * 2 : HOP;

      for (var pos = 0; pos + N <= samples.length; pos += stride) {
        var sq = 0;
        for (var n = 0; n < N; n++) {
          var s = samples[pos + n];
          sq += s * s;
          re[n] = s * win[n];
          im[n] = 0;
        }
        var rms = Math.sqrt(sq / N);
        if (rms < 1e-6) continue;
        fft(re, im, false);
        var mags = new Float32Array(BINS);
        for (var k = 0; k < BINS; k++) mags[k] = Math.hypot(re[k], im[k]);
        frames.push(mags);
        energies.push(rms);
      }
      if (!frames.length) return new Float32Array(BINS);

      var sel = frames;
      var quietRms = energies[0];
      if (frames.length >= 4) {
        var ord = energies.map(function (e, idx) { return { e: e, idx: idx }; });
        ord.sort(function (a, b) { return a.e - b.e; });
        var frac = autoQuiet ? 0.15 : 0.55;
        var take = Math.max(3, Math.min(autoQuiet ? 45 : 200, Math.ceil(ord.length * frac)));
        sel = [];
        for (var q = 0; q < take; q++) sel.push(frames[ord[q].idx]);
        quietRms = ord[Math.floor(take * 0.5)].e;
      }

      var floor = new Float32Array(BINS);
      var col = new Float32Array(sel.length);
      var medIdx = Math.floor(sel.length * 0.5);
      var safeScale = autoQuiet && quietRms > 0.06 ? 0.25 : 1.0;
      for (var bin = 0; bin < BINS; bin++) {
        for (var f = 0; f < sel.length; f++) col[f] = sel[f][bin];
        col.sort();
        floor[bin] = col[medIdx] * safeScale;
      }
      return floor;
    }

    function createChannelState(sr) {
      var sg = new Float32Array(BINS);
      sg.fill(1);
      return {
        prevSnr: new Float32Array(BINS),
        sg: sg,
        raw: new Float32Array(BINS),
        fg: new Float32Array(BINS),
        autoFloor: new Float32Array(BINS),
        autoSeeded: false,
        minVoiceE: 1e6,
        speechHold: 0,
        deEssGain: 1,
        re: new Float32Array(N),
        im: new Float32Array(N),
        pre: createPreState(sr || 48000),
        post: createPostState(),
      };
    }

    function suppressFrame(st, floor, strength, sr, polishOn, patternOn) {
      var re = st.re;
      var im = st.im;
      fft(re, im, false);
      var rate = sr || 48000;
      var binHz = rate / N;
      var s = Math.min(1, Math.max(0, strength == null ? 0.75 : strength));
      var over = 0.95 + s * 0.85; // 1.59x at 75%: cleans noise without eating speech
      var pauseFloorG = patternOn && floor ? Math.max(0.02, 0.14 * (1 - s)) : 0.22;

      var vLo = Math.max(2, Math.round(115 / binHz));
      var vHi = Math.min(BINS - 1, Math.round(3600 / binHz));
      var pHi = Math.min(BINS - 1, Math.round(1150 / binHz));
      var sLo = Math.max(vHi + 1, Math.round(4500 / binHz));
      var sHi = Math.min(BINS - 1, Math.round(10000 / binHz));

      var voiceE = 0;
      var harshE = 0;
      var pitchSum = 0;
      var pitchMax = 0;
      var mags = st.raw;
      var k;
      for (k = 0; k < BINS; k++) {
        var m = Math.hypot(re[k], im[k]);
        mags[k] = m;
        if (k >= vLo && k <= vHi) voiceE += m * m;
        if (k >= vLo && k <= pHi) {
          pitchSum += m;
          if (m > pitchMax) pitchMax = m;
        }
        if (k >= sLo && k <= sHi) harshE += m * m;
      }

      // Update continuous minimum-statistics ambient floor only during quiet non-speech.
      var pitchBins = Math.max(1, pHi - vLo + 1);
      var crest = pitchSum > 1e-9 ? pitchMax / (pitchSum / pitchBins) : 1;

      if (voiceE > 1e-10) {
        if (!st.autoSeeded) {
          if (crest < 3.0) {
            for (k = 0; k < BINS; k++) st.autoFloor[k] = mags[k] * 0.6;
            st.minVoiceE = voiceE;
            st.autoSeeded = true;
          }
        } else {
          if (voiceE < st.minVoiceE) st.minVoiceE = voiceE;
          else st.minVoiceE *= 1.002;
          if (voiceE <= st.minVoiceE * 1.8 && crest < 2.8) {
            for (k = 0; k < BINS; k++) {
              st.autoFloor[k] += 0.06 * (mags[k] - st.autoFloor[k]);
            }
          } else {
            for (k = 0; k < BINS; k++) {
              if (mags[k] < st.autoFloor[k]) st.autoFloor[k] += 0.15 * (mags[k] - st.autoFloor[k]);
            }
          }
        }
      }

      // Compute noise floor energy across the vocal band to detect speech accurately.
      var useSampled = patternOn && !!floor;
      var autoScale = polishOn ? 0.9 : 0;
      var floorVoiceE = 0;
      for (k = vLo; k <= vHi; k++) {
        var nf = st.autoFloor[k] * autoScale;
        if (useSampled && floor[k] > nf) nf = floor[k];
        floorVoiceE += nf * nf;
      }

      var isSpeech = (floorVoiceE > 1e-12 && voiceE > floorVoiceE * 2.4) ||
        (crest > 3.3 && voiceE > Math.max(1e-7, floorVoiceE * 1.35));
      if (isSpeech) st.speechHold = 18; // ~190ms hang-over protects soft word endings
      else if (st.speechHold > 0) st.speechHold--;
      var speechActive = st.speechHold > 0;

      // Gentle de-esser ONLY when piercing >4.5 kHz sibilance exceeds vocal body.
      var sibTarget = 1;
      if (polishOn && harshE > voiceE * 1.4 + 1e-4) {
        sibTarget = Math.max(0.66, Math.pow((voiceE * 1.4 + 1e-4) / harshE, 0.35));
      }
      st.deEssGain += (sibTarget < st.deEssGain ? 0.5 : 0.2) * (sibTarget - st.deEssGain);

      var voiceTopBin = Math.min(BINS - 1, Math.round(7500 / binHz));
      var fg = st.fg;

      for (k = 0; k < BINS; k++) {
        var mag = mags[k];
        var nMag = st.autoFloor[k] * autoScale;
        if (useSampled && floor[k] * over > nMag) nMag = floor[k] * over;

        var g = 1;
        if (nMag > 1e-9) {
          var postSnr = (mag * mag) / (nMag * nMag + 1e-18);
          var instSnr = postSnr > 1 ? postSnr - 1 : 0;
          var xi = 0.72 * st.prevSnr[k] + 0.28 * instSnr;
          g = xi / (1 + xi);

          if (speechActive && k >= 2 && k <= voiceTopBin) {
            // Voice-priority guarantee: preserve speaker harmonics at 1.0 unity
            // and never hollow out inter-harmonic valleys while speaking.
            if (mag >= nMag * 1.3) g = 1;
            else if (g < 0.52) g = 0.52;
          } else if (g < pauseFloorG) {
            g = pauseFloorG;
          }
          st.prevSnr[k] = postSnr * g * g;
        } else {
          st.prevSnr[k] = 1;
        }

        if (polishOn && k >= sLo && k <= sHi && st.deEssGain < 0.99) {
          var bell = Math.sin((Math.PI * (k - sLo)) / Math.max(1, sHi - sLo));
          g *= 1 - (1 - st.deEssGain) * bell;
        }
        mags[k] = g;
      }

      fg[0] = 0.7 * mags[0] + 0.3 * mags[1];
      for (k = 1; k < BINS - 1; k++) fg[k] = 0.25 * mags[k - 1] + 0.5 * mags[k] + 0.25 * mags[k + 1];
      fg[BINS - 1] = 0.3 * mags[BINS - 2] + 0.7 * mags[BINS - 1];

      for (k = 0; k < BINS; k++) {
        var tgt = fg[k];
        // Instantaneous rise when voice appears so word attacks are never clipped.
        var g2 = st.sg[k] + (tgt > st.sg[k] ? 0.85 : 0.22) * (tgt - st.sg[k]);
        st.sg[k] = g2;
        re[k] *= g2;
        im[k] *= g2;
      }
      for (k = 1; k < BINS - 1; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      im[0] = 0;
      im[512] = 0;
      fft(re, im, true);
    }

    function denoiseChannel(input, sr, floor, strength, gain, opts) {
      var o = opts || {};
      var polishOn = o.voicePolish !== false;
      var patternOn = o.patternDenoise !== false && !!floor;
      var len = input.length;
      var out = new Float32Array(len);
      var g = gain == null ? 1 : gain;
      if ((!polishOn && !patternOn) || len < N) {
        for (var c = 0; c < len; c++) out[c] = Math.max(-1, Math.min(1, input[c] * g));
        return out;
      }

      var st = createChannelState(sr || 48000);
      var la = st.pre.laLen;
      var pad = N;
      var padded = new Float32Array(len + pad * 2);
      for (var p = 0; p < len + la; p++) {
        var v = p < len ? input[p] : 0;
        var cleanIn = preSample(st.pre, v, polishOn);
        if (p >= la) padded[pad + p - la] = cleanIn;
      }

      var acc = new Float32Array(padded.length);
      for (var pos = 0; pos + N <= padded.length; pos += HOP) {
        for (var n = 0; n < N; n++) { st.re[n] = padded[pos + n] * win[n]; st.im[n] = 0; }
        suppressFrame(st, floor, strength, sr, polishOn, patternOn);
        for (var j = 0; j < N; j++) acc[pos + j] += st.re[j] * win[j];
      }

      var postLa = st.post.laLen;
      for (var m = 0; m < len + postLa; m++) {
        var sVal = m < len ? acc[m + pad] * g : 0;
        var lim = postSample(st.post, sVal, polishOn);
        if (m >= postLa) out[m - postLa] = lim;
      }
      var fade = Math.min(Math.round((sr || 48000) * 0.01), len >> 3);
      for (var f = 0; f < fade; f++) {
        var fw = f / fade;
        out[f] *= fw;
        out[len - 1 - f] *= fw;
      }
      return out;
    }

    return {
      N: N, HOP: HOP, BINS: BINS, win: win,
      resampleFloor: resampleFloor,
      learnSpectrum: learnSpectrum,
      createChannelState: createChannelState,
      preSample: preSample,
      postSample: postSample,
      suppressFrame: suppressFrame,
      denoiseChannel: denoiseChannel,
    };
  }

  var G = typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis);

  if (G && typeof G.registerProcessor === 'function' && typeof G.AudioWorkletProcessor === 'function') {
    var K = makeVoiceKernel();
    class VoiceStudioWorklet extends G.AudioWorkletProcessor {
      constructor() {
        super();
        this.voicePolish = true;
        this.patternDenoise = false;
        this.strength = 0.75;
        this.floor = null;
        this.learning = false;
        this.chunks = [];
        this.samples = 0;
        this.target = Math.round((G.sampleRate || 48000) * 2.4);
        this.ringLen = K.N * 4;
        var sr = G.sampleRate || 48000;
        this.ch = [this._ring(sr), this._ring(sr)];
        var proc = this;
        this.port.onmessage = function (ev) {
          var d = ev.data || {};
          if (d.type === 'config') {
            if (typeof d.voicePolish === 'boolean') proc.voicePolish = d.voicePolish;
            if (typeof d.enabled === 'boolean') proc.patternDenoise = d.enabled;
            if (typeof d.strength === 'number') proc.strength = d.strength;
          } else if (d.type === 'profile') {
            proc.floor = d.floor ? K.resampleFloor(d.floor, d.sampleRate || sr, sr) : null;
          } else if (d.type === 'learn-start') {
            proc.learning = true;
            proc.chunks = [];
            proc.samples = 0;
            proc.target = Math.round(sr * (d.seconds || 2.4));
          }
        };
      }
      _ring(sr) {
        return {
          inp: new Float32Array(this.ringLen),
          out: new Float32Array(this.ringLen),
          w: 0, r: 0, fill: 0, ready: 0, primed: false,
          dsp: K.createChannelState(sr),
        };
      }
      process(inputs, outputs) {
        var inp = inputs[0];
        var out = outputs[0];
        if (!out || !out.length) return true;
        var nCh = out.length;
        var bLen = out[0].length;
        var sr = G.sampleRate || 48000;

        if (this.learning && inp && inp[0]) {
          var cp = new Float32Array(inp[0]);
          this.chunks.push(cp);
          this.samples += cp.length;
          if (this.samples >= this.target) {
            this.learning = false;
            var all = new Float32Array(this.samples);
            var off = 0;
            for (var li = 0; li < this.chunks.length; li++) { all.set(this.chunks[li], off); off += this.chunks[li].length; }
            this.chunks = [];
            this.floor = K.learnSpectrum(all, sr, false);
            this.port.postMessage({ type: 'learned', floor: this.floor ? Array.prototype.slice.call(this.floor) : null, sampleRate: sr });
          }
        }

        var active = this.voicePolish || (this.patternDenoise && !!this.floor);
        if (!active || !inp || !inp.length) {
          for (var c0 = 0; c0 < nCh; c0++) {
            var s0 = inp && (inp[c0] || inp[0]);
            if (s0) out[c0].set(s0); else out[c0].fill(0);
          }
          return true;
        }

        var mask = this.ringLen - 1;
        for (var c = 0; c < nCh; c++) {
          var src = inp[c] || inp[0];
          var dst = out[c];
          var st = this.ch[c] || (this.ch[c] = this._ring(sr));
          for (var s = 0; s < bLen; s++) {
            var pre = K.preSample(st.dsp.pre, src[s], this.voicePolish);
            st.inp[st.w] = pre;
            st.w = (st.w + 1) & mask;
            if (++st.fill >= K.HOP) {
              st.fill -= K.HOP;
              var fs = (st.w - K.N + this.ringLen) & mask;
              for (var k = 0; k < K.N; k++) { st.dsp.re[k] = st.inp[(fs + k) & mask] * K.win[k]; st.dsp.im[k] = 0; }
              K.suppressFrame(st.dsp, this.floor, this.strength, sr, this.voicePolish, this.patternDenoise && !!this.floor);
              for (var j = 0; j < K.N; j++) st.out[(fs + j) & mask] += st.dsp.re[j] * K.win[j];
              if (!st.primed) { st.r = fs; st.ready = K.HOP; st.primed = true; } else st.ready += K.HOP;
            }
            if (st.ready > 0) {
              var rawOut = st.out[st.r];
              st.out[st.r] = 0;
              st.r = (st.r + 1) & mask;
              st.ready--;
              dst[s] = K.postSample(st.dsp.post, rawOut, this.voicePolish);
            } else {
              dst[s] = 0;
            }
          }
        }
        return true;
      }
    }
    G.registerProcessor('avr-denoise', VoiceStudioWorklet);
    return;
  }

  if (typeof window === 'undefined') return;
  var AVR = (window.AVR = window.AVR || {});
  AVR.makeVoiceKernel = makeVoiceKernel;
  AVR.voiceKernel = makeVoiceKernel();
})();
