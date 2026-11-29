// Off-main-thread spectral noise profiler, live AudioWorklet suppressor, and
// lossless video/audio noise cleaner.
//
// Runs in two contexts:
//  1. <script src="js/audio-dsp.js">: attaches AVR.dsp on window, manages the
//     noise profile, runs offline cleaning inside a Worker, and remuxes cleaned
//     audio into WebM or MP4 without re-encoding video frames.
//  2. audioWorklet.addModule('js/audio-dsp.js'): registers 'avr-denoise' on the
//     dedicated audio rendering thread.
(function () {
  'use strict';

  var PROFILE_KEY = 'avr.noiseProfile.v1';

  function makeDspKernel() {
    var N = 1024;
    var HOP = 512;
    var BINS = 513;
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

    function learnSpectrum(samples, sampleRate, autoQuiet) {
      if (!samples || samples.length < N) return null;
      var re = new Float32Array(N);
      var im = new Float32Array(N);
      var frames = [];
      var energies = [];
      var stride = samples.length > sampleRate * 20 ? HOP * 2 : HOP;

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
      if (autoQuiet && frames.length >= 8) {
        var ord = energies.map(function (e, idx) { return { e: e, idx: idx }; });
        ord.sort(function (a, b) { return a.e - b.e; });
        var take = Math.max(4, Math.min(80, Math.ceil(ord.length * 0.2)));
        sel = [];
        for (var m = 0; m < take; m++) sel.push(frames[ord[m].idx]);
      }

      var floor = new Float32Array(BINS);
      var col = new Float32Array(sel.length);
      var pIdx = Math.min(sel.length - 1, Math.floor(sel.length * 0.78));
      for (var bin = 0; bin < BINS; bin++) {
        for (var f = 0; f < sel.length; f++) col[f] = sel[f][bin];
        col.sort();
        floor[bin] = col[pIdx];
      }
      return floor;
    }

    function createChannelState() {
      var sg = new Float32Array(BINS);
      sg.fill(1);
      return {
        prev: new Float32Array(BINS),
        sg: sg,
        raw: new Float32Array(BINS),
        fg: new Float32Array(BINS),
        re: new Float32Array(N),
        im: new Float32Array(N),
      };
    }

    function suppressFrame(st, floor, strength, sr) {
      var re = st.re;
      var im = st.im;
      fft(re, im, false);
      var s = Math.min(1, Math.max(0, strength == null ? 0.75 : strength));
      var over = 1 + s * 2.4;
      var minG = Math.max(0.012, 0.16 * (1 - s));
      var hpBins = Math.max(1, Math.round((65 * N) / (sr || 48000)));
      var raw = st.raw;
      var fg = st.fg;
      var k;

      for (k = 0; k < BINS; k++) {
        var mag = Math.hypot(re[k], im[k]);
        var nMag = floor[k] * over;
        var inst = mag > nMag ? mag - nMag : 0;
        var dd = 0.86 * st.prev[k] + 0.14 * inst;
        var g = dd / (dd + nMag + 1e-12);
        if (g < minG) g = minG;
        if (k < hpBins) g *= k / hpBins;
        raw[k] = g;
      }
      fg[0] = 0.7 * raw[0] + 0.3 * raw[1];
      for (k = 1; k < BINS - 1; k++) fg[k] = 0.25 * raw[k - 1] + 0.5 * raw[k] + 0.25 * raw[k + 1];
      fg[BINS - 1] = 0.3 * raw[BINS - 2] + 0.7 * raw[BINS - 1];

      for (k = 0; k < BINS; k++) {
        var tgt = fg[k];
        var g2 = st.sg[k] + (tgt > st.sg[k] ? 0.68 : 0.24) * (tgt - st.sg[k]);
        st.sg[k] = g2;
        st.prev[k] = Math.hypot(re[k], im[k]) * g2;
        re[k] *= g2;
        im[k] *= g2;
      }
      for (k = 1; k < BINS - 1; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      im[0] = 0;
      im[512] = 0;
      fft(re, im, true);
    }

    function denoiseChannel(input, sr, floor, strength, gain) {
      var len = input.length;
      var out = new Float32Array(len);
      var g = gain == null ? 1 : gain;
      if (!floor || len < N || strength <= 0) {
        for (var c = 0; c < len; c++) out[c] = Math.max(-1, Math.min(1, input[c] * g));
        return out;
      }
      var padded = new Float32Array(len + N * 2);
      padded.set(input, N);
      var acc = new Float32Array(padded.length);
      var st = createChannelState();
      for (var pos = 0; pos + N <= padded.length; pos += HOP) {
        for (var n = 0; n < N; n++) { st.re[n] = padded[pos + n] * win[n]; st.im[n] = 0; }
        suppressFrame(st, floor, strength, sr);
        for (var j = 0; j < N; j++) acc[pos + j] += st.re[j] * win[j];
      }
      for (var m = 0; m < len; m++) out[m] = Math.max(-1, Math.min(1, acc[m + N] * g));
      return out;
    }

    return {
      N: N, HOP: HOP, BINS: BINS, win: win,
      resampleFloor: resampleFloor, learnSpectrum: learnSpectrum,
      createChannelState: createChannelState, suppressFrame: suppressFrame,
      denoiseChannel: denoiseChannel,
    };
  }

  var G = typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis);

  // Context 1: AudioWorkletProcessor on the audio thread
  if (G && typeof G.registerProcessor === 'function' && typeof G.AudioWorkletProcessor === 'function') {
    var K = makeDspKernel();
    class DenoiseWorklet extends G.AudioWorkletProcessor {
      constructor() {
        super();
        this.enabled = false;
        this.strength = 0.75;
        this.floor = null;
        this.learning = false;
        this.chunks = [];
        this.samples = 0;
        this.target = Math.round((G.sampleRate || 48000) * 2.4);
        this.ringLen = K.N * 4;
        this.ch = [this._ring(), this._ring()];
        var proc = this;
        this.port.onmessage = function (ev) {
          var d = ev.data || {};
          if (d.type === 'config') {
            if (typeof d.enabled === 'boolean') proc.enabled = d.enabled;
            if (typeof d.strength === 'number') proc.strength = d.strength;
          } else if (d.type === 'profile') {
            proc.floor = d.floor ? K.resampleFloor(d.floor, d.sampleRate || G.sampleRate, G.sampleRate || 48000) : null;
          } else if (d.type === 'learn-start') {
            proc.learning = true;
            proc.chunks = [];
            proc.samples = 0;
            proc.target = Math.round((G.sampleRate || 48000) * (d.seconds || 2.4));
          }
        };
      }
      _ring() {
        return {
          inp: new Float32Array(this.ringLen),
          out: new Float32Array(this.ringLen),
          w: 0, r: 0, fill: 0, ready: 0, primed: false,
          dsp: K.createChannelState(),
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

        if (!this.enabled || !this.floor || !inp || !inp.length) {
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
          var st = this.ch[c] || (this.ch[c] = this._ring());
          for (var s = 0; s < bLen; s++) {
            st.inp[st.w] = src[s];
            st.w = (st.w + 1) & mask;
            if (++st.fill >= K.HOP) {
              st.fill -= K.HOP;
              var fs = (st.w - K.N + this.ringLen) & mask;
              for (var k = 0; k < K.N; k++) { st.dsp.re[k] = st.inp[(fs + k) & mask] * K.win[k]; st.dsp.im[k] = 0; }
              K.suppressFrame(st.dsp, this.floor, this.strength, sr);
              for (var j = 0; j < K.N; j++) st.out[(fs + j) & mask] += st.dsp.re[j] * K.win[j];
              if (!st.primed) { st.r = fs; st.ready = K.HOP; st.primed = true; } else st.ready += K.HOP;
            }
            if (st.ready > 0) {
              var v = st.out[st.r];
              st.out[st.r] = 0;
              st.r = (st.r + 1) & mask;
              st.ready--;
              dst[s] = v < -1 ? -1 : v > 1 ? 1 : v;
            } else dst[s] = 0;
          }
        }
        return true;
      }
    }
    G.registerProcessor('avr-denoise', DenoiseWorklet);
    return;
  }

  // Context 2: Window API + Offline Worker + Lossless WebM/MP4 Video Remuxer
  if (typeof window === 'undefined') return;

  var AVR = (window.AVR = window.AVR || {});
  var kernel = makeDspKernel();

  function concatBytes(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
  }

  function loadSavedProfile() {
    try {
      var raw = window.localStorage.getItem(PROFILE_KEY);
      var p = raw ? JSON.parse(raw) : null;
      if (!p || !Array.isArray(p.floor) || p.floor.length !== kernel.BINS) return null;
      return { floor: new Float32Array(p.floor), sampleRate: Number(p.sampleRate) || 48000, updatedAt: Number(p.updatedAt) || 0 };
    } catch (e) { return null; }
  }

  var activeProfile = loadSavedProfile();

  function saveProfile(floor, sampleRate) {
    if (!floor || floor.length !== kernel.BINS) return null;
    var arr = new Array(kernel.BINS);
    for (var i = 0; i < kernel.BINS; i++) arr[i] = Math.round(floor[i] * 1e6) / 1e6;
    activeProfile = { floor: new Float32Array(floor), sampleRate: Number(sampleRate) || 48000, updatedAt: Date.now() };
    try { window.localStorage.setItem(PROFILE_KEY, JSON.stringify({ floor: arr, sampleRate: activeProfile.sampleRate, updatedAt: activeProfile.updatedAt })); } catch (e) { /* ignore */ }
    return activeProfile;
  }

  function clearProfile() {
    activeProfile = null;
    try { window.localStorage.removeItem(PROFILE_KEY); } catch (e) { /* ignore */ }
  }

  var WORKER_CODE =
    'var K=(' + makeDspKernel.toString() + ')();' +
    'onmessage=function(e){var d=e.data||{};' +
    'if(d.type==="learn"){var f=K.learnSpectrum(new Float32Array(d.samples),d.sampleRate,!!d.autoQuiet);postMessage({floor:f?f.buffer:null},f?[f.buffer]:[]);return;}' +
    'var sr=d.sampleRate||48000,chs=d.channels||[];' +
    'var fl=d.floor?K.resampleFloor(new Float32Array(d.floor),d.floorRate||sr,sr):null;' +
    'if(!fl&&chs.length)fl=K.learnSpectrum(new Float32Array(chs[0]),sr,true);' +
    'var out=[];for(var c=0;c<chs.length;c++){var r=K.denoiseChannel(new Float32Array(chs[c]),sr,fl,d.strength,d.gain);out.push(r.buffer);}' +
    'postMessage({channels:out,sampleRate:sr},out);};';

  function runWorker(payload, xfer) {
    return new Promise(function (resolve, reject) {
      var url = null;
      var w = null;
      function done() {
        if (w) { try { w.terminate(); } catch (e) { /* ignore */ } w = null; }
        if (url) { URL.revokeObjectURL(url); url = null; }
      }
      try {
        url = URL.createObjectURL(new Blob([WORKER_CODE], { type: 'text/javascript' }));
        w = new Worker(url);
        w.onmessage = function (ev) { done(); resolve(ev.data); };
        w.onerror = function (err) { done(); reject(err || new Error('Worker error')); };
        w.postMessage(payload, xfer || []);
      } catch (e) {
        done();
        try {
          if (payload.type === 'learn') {
            var f = kernel.learnSpectrum(new Float32Array(payload.samples), payload.sampleRate, !!payload.autoQuiet);
            resolve({ floor: f ? f.buffer : null });
            return;
          }
          var sr = payload.sampleRate || 48000;
          var fl = payload.floor ? kernel.resampleFloor(new Float32Array(payload.floor), payload.floorRate || sr, sr) : null;
          if (!fl && payload.channels.length) fl = kernel.learnSpectrum(new Float32Array(payload.channels[0]), sr, true);
          resolve({
            channels: payload.channels.map(function (b) { return kernel.denoiseChannel(new Float32Array(b), sr, fl, payload.strength, payload.gain).buffer; }),
            sampleRate: sr,
          });
        } catch (err2) { reject(err2); }
      }
    });
  }

  function decodeBlobAudio(blob) {
    var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Offline) return Promise.reject(new Error('This browser cannot decode audio.'));
    var read = blob.arrayBuffer ? blob.arrayBuffer() : new Response(blob).arrayBuffer();
    return read.then(function (buf) {
      var ctx = new Offline(2, 1, 48000);
      return new Promise(function (resolve, reject) {
        var settled = false;
        function ok(ab) { if (!settled) { settled = true; resolve({ audioBuffer: ab, rawBytes: new Uint8Array(buf) }); } }
        function fail(e) { if (!settled) { settled = true; reject(e || new Error('Could not decode audio track.')); } }
        var p = ctx.decodeAudioData(buf.slice(0), ok, fail);
        if (p && p.then) p.then(ok, fail);
      });
    });
  }

  function learnFromMediaBlob(blob, centerSec, windowSec) {
    return decodeBlobAudio(blob).then(function (res) {
      var ab = res.audioBuffer;
      var sr = ab.sampleRate;
      var ch0 = ab.getChannelData(0);
      var winLen = Math.round((windowSec || 2.2) * sr);
      var start = typeof centerSec === 'number' && centerSec >= 0
        ? Math.max(0, Math.min(ch0.length - winLen, Math.round(centerSec * sr - winLen * 0.25)))
        : 0;
      var slice = ch0.slice(start, Math.min(ch0.length, start + Math.max(kernel.N * 2, winLen)));
      return runWorker({ type: 'learn', samples: slice.buffer, sampleRate: sr, autoQuiet: typeof centerSec !== 'number' }, [slice.buffer]).then(function (out) {
        if (!out.floor) throw new Error('Could not sample noise from this clip.');
        return saveProfile(new Float32Array(out.floor), sr);
      });
    });
  }

  function encodeWebCodecsAudio(channels, sr, codec, bitrate) {
    if (typeof window.AudioEncoder !== 'function' || typeof window.AudioData !== 'function') {
      return Promise.reject(new Error('AudioEncoder unavailable'));
    }
    var nCh = Math.min(2, channels.length);
    var total = channels[0].length;
    var cfg = { codec: codec, sampleRate: sr, numberOfChannels: nCh, bitrate: bitrate || 192000 };
    return window.AudioEncoder.isConfigSupported(cfg).then(function (sup) {
      if (!sup || !sup.supported) throw new Error('Codec unsupported: ' + codec);
      return new Promise(function (resolve, reject) {
        var packets = [];
        var desc = null;
        var enc = new window.AudioEncoder({
          output: function (chunk, meta) {
            if (!desc && meta && meta.decoderConfig && meta.decoderConfig.description) {
              var md = meta.decoderConfig.description;
              desc = new Uint8Array(md.buffer ? md.buffer.slice(md.byteOffset, md.byteOffset + md.byteLength) : md);
            }
            var data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            packets.push({ data: data, timestampUs: chunk.timestamp });
          },
          error: reject,
        });
        enc.configure(cfg);
        for (var off = 0; off < total; off += 4096) {
          var len = Math.min(4096, total - off);
          var planar = new Float32Array(len * nCh);
          for (var c = 0; c < nCh; c++) planar.set(channels[c].subarray(off, off + len), c * len);
          var ad = new window.AudioData({
            format: 'f32-planar', sampleRate: sr, numberOfFrames: len,
            numberOfChannels: nCh, timestamp: Math.round((off * 1e6) / sr), data: planar,
          });
          enc.encode(ad);
          ad.close();
        }
        enc.flush().then(function () { enc.close(); resolve({ packets: packets, description: desc }); }, reject);
      });
    });
  }

  // ---- Lossless WebM Video + Opus Remuxer ----
  function vint(b, pos, keep) {
    if (pos >= b.length || !b[pos]) return null;
    var len = 1;
    var mask = 0x80;
    while (!(b[pos] & mask)) { len++; mask >>= 1; }
    if (len > (keep ? 4 : 8) || pos + len > b.length) return null;
    var v = keep ? b[pos] : b[pos] & (mask - 1);
    var ones = (b[pos] & (mask - 1)) === mask - 1;
    for (var i = 1; i < len; i++) { v = v * 256 + b[pos + i]; if (b[pos + i] !== 0xff) ones = false; }
    return { len: len, value: v, unknown: !keep && ones };
  }

  function ebmlUintVal(b, p, n) { var v = 0; for (var i = 0; i < n; i++) v = v * 256 + b[p + i]; return v; }

  function ebmlSize(sz) {
    var n = 1;
    while (n < 8 && sz > Math.pow(2, 7 * n) - 2) n++;
    var o = new Uint8Array(n);
    var v = sz;
    for (var i = n - 1; i >= 0; i--) { o[i] = v % 256; v = Math.floor(v / 256); }
    o[0] |= 0x80 >> (n - 1);
    return o;
  }

  function ebmlEl(id, body) {
    var idB = id <= 0xff ? [id] : id <= 0xffff ? [(id >> 8) & 255, id & 255]
      : id <= 0xffffff ? [(id >> 16) & 255, (id >> 8) & 255, id & 255]
      : [(id >>> 24) & 255, (id >> 16) & 255, (id >> 8) & 255, id & 255];
    var pay = body instanceof Uint8Array ? body : concatBytes(body);
    return concatBytes([new Uint8Array(idB), ebmlSize(pay.length), pay]);
  }

  function ebmlUint(id, val) {
    var a = [];
    var v = val;
    do { a.unshift(v & 255); v = Math.floor(v / 256); } while (v > 0);
    return ebmlEl(id, new Uint8Array(a));
  }

  function ebmlF64(id, val) { var b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, val, false); return ebmlEl(id, b); }
  function ebmlStr(id, s) { var b = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return ebmlEl(id, b); }

  function opusTrackEntry(num, ch, sr) {
    var h = new Uint8Array(19);
    for (var i = 0; i < 8; i++) h[i] = 'OpusHead'.charCodeAt(i);
    h[8] = 1; h[9] = ch;
    new DataView(h.buffer).setUint32(12, sr, true);
    return ebmlEl(0xae, [
      ebmlUint(0xd7, num), ebmlUint(0x73c5, num), ebmlUint(0x83, 2),
      ebmlStr(0x86, 'A_OPUS'), ebmlEl(0x63a2, h),
      ebmlEl(0xe1, [ebmlF64(0xb5, sr), ebmlUint(0x9f, ch), ebmlUint(0x6264, 16)]),
    ]);
  }

  function makeWebmClusters(vidBlocks, opusPkts, audNum) {
    var items = vidBlocks.slice();
    for (var j = 0; j < opusPkts.length; j++) {
      items.push({ isV: false, ms: Math.max(0, Math.round(opusPkts[j].timestampUs / 1000)), key: true, trk: audNum, frame: opusPkts[j].data });
    }
    items.sort(function (a, b) { return a.ms !== b.ms ? a.ms - b.ms : (a.isV ? 1 : 0) - (b.isV ? 1 : 0); });
    var clusters = [];
    var cStart = 0;
    var parts = [];
    function flush() {
      if (parts.length) { clusters.push(ebmlEl(0x1f43b675, [ebmlUint(0xe7, cStart)].concat(parts))); parts = []; }
    }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var rel = it.ms - cStart;
      if (!parts.length || rel > 25000 || (it.isV && it.key && rel >= 2000)) { flush(); cStart = it.ms; rel = 0; }
      var hdr = new Uint8Array([0x80 | (it.trk & 0x7f), (rel >> 8) & 255, rel & 255, it.isV ? it.flags : 0x80]);
      parts.push(concatBytes([new Uint8Array([0xa3]), ebmlSize(4 + it.frame.length), hdr, it.frame]));
    }
    flush();
    return clusters;
  }

  function remuxWebm(raw, opusPkts, ch, sr, durMs, audioOnly) {
    var info = ebmlEl(0x1549a966, [ebmlUint(0x2ad7b1, 1000000), ebmlF64(0x4489, durMs)]);
    if (audioOnly) {
      var ebml = ebmlEl(0x1a45dfa3, [
        ebmlUint(0x4286, 1), ebmlUint(0x42f7, 1), ebmlUint(0x42f2, 4),
        ebmlUint(0x42f3, 8), ebmlStr(0x4282, 'webm'), ebmlUint(0x4287, 4), ebmlUint(0x4285, 2),
      ]);
      var aTrks = ebmlEl(0x1654ae6b, [opusTrackEntry(1, ch, sr)]);
      var aClus = makeWebmClusters([], opusPkts, 1);
      var aLen = info.length + aTrks.length + aClus.reduce(function (s, x) { return s + x.length; }, 0);
      return new Blob([ebml, new Uint8Array([0x18, 0x53, 0x80, 0x67]), ebmlSize(aLen), info, aTrks].concat(aClus), { type: 'audio/webm' });
    }
    var id0 = vint(raw, 0, true);
    var sz0 = id0 && vint(raw, id0.len, false);
    if (!id0 || id0.value !== 0x1a45dfa3 || !sz0 || sz0.unknown) return null;
    var head = raw.subarray(0, id0.len + sz0.len + sz0.value);
    var segId = vint(raw, head.length, true);
    var segSz = segId && vint(raw, head.length + segId.len, false);
    if (!segId || segId.value !== 0x18538067 || !segSz) return null;

    var p = head.length + segId.len + segSz.len;
    var end = segSz.unknown ? raw.length : Math.min(raw.length, p + segSz.value);
    var scale = 1000000;
    var vidEntry = null;
    var vidNum = 0;
    var vidBlocks = [];

    while (p < end) {
      var eId = vint(raw, p, true);
      var eSz = eId && vint(raw, p + eId.len, false);
      if (!eId || !eSz) break;
      var dPos = p + eId.len + eSz.len;
      if (eId.value === 0x1f43b675) {
        var cMs = 0;
        var cLim = eSz.unknown ? end : Math.min(end, dPos + eSz.value);
        p = dPos;
        while (p < cLim) {
          var cId = vint(raw, p, true);
          if (!cId || (eSz.unknown && (cId.value === 0x1f43b675 || cId.value === 0x1c53bb6b))) break;
          var cSz = vint(raw, p + cId.len, false);
          if (!cSz || cSz.unknown) { p = cLim; break; }
          var cd = p + cId.len + cSz.len;
          var ce = cd + cSz.value;
          if (ce > raw.length) { p = raw.length; break; }
          if (cId.value === 0xe7) cMs = Math.round((ebmlUintVal(raw, cd, cSz.value) * scale) / 1e6);
          else if (cId.value === 0xa3 && vidNum && cSz.value > 4) {
            var bt = vint(raw, cd, false);
            if (bt && bt.value === vidNum) {
              var o = cd + bt.len;
              var rel = (raw[o] << 8) | raw[o + 1];
              if (rel & 0x8000) rel -= 0x10000;
              vidBlocks.push({ isV: true, ms: Math.max(0, cMs + Math.round((rel * scale) / 1e6)), key: (raw[o + 2] & 0x80) !== 0, flags: raw[o + 2], trk: vidNum, frame: raw.subarray(o + 3, ce) });
            }
          }
          p = ce;
        }
        continue;
      }
      if (eSz.unknown || dPos + eSz.value > end) break;
      var eEnd = dPos + eSz.value;
      if (eId.value === 0x1549a966) {
        for (var ip = dPos; ip < eEnd;) {
          var iId = vint(raw, ip, true); var iSz = iId && vint(raw, ip + iId.len, false);
          if (!iId || !iSz || iSz.unknown) break;
          if (iId.value === 0x2ad7b1 && iSz.value <= 8) scale = ebmlUintVal(raw, ip + iId.len + iSz.len, iSz.value) || scale;
          ip += iId.len + iSz.len + iSz.value;
        }
      } else if (eId.value === 0x1654ae6b) {
        for (var tp = dPos; tp < eEnd;) {
          var tId = vint(raw, tp, true); var tSz = tId && vint(raw, tp + tId.len, false);
          if (!tId || !tSz || tSz.unknown) break;
          var td = tp + tId.len + tSz.len; var te = td + tSz.value;
          if (tId.value === 0xae && !vidEntry) {
            var tn = 0; var tt = 0;
            for (var ep = td; ep < te;) {
              var fId = vint(raw, ep, true); var fSz = fId && vint(raw, ep + fId.len, false);
              if (!fId || !fSz || fSz.unknown) break;
              var fd = ep + fId.len + fSz.len;
              if (fId.value === 0xd7) tn = ebmlUintVal(raw, fd, fSz.value);
              else if (fId.value === 0x83) tt = ebmlUintVal(raw, fd, fSz.value);
              ep = fd + fSz.value;
            }
            if (tt === 1) { vidNum = tn; vidEntry = raw.subarray(tp, te); }
          }
          tp = te;
        }
      }
      p = eEnd;
    }
    if (!vidEntry || !vidBlocks.length) return null;
    var audNum = vidNum === 1 ? 2 : 1;
    var trks = ebmlEl(0x1654ae6b, [vidEntry, opusTrackEntry(audNum, ch, sr)]);
    var clus = makeWebmClusters(vidBlocks, opusPkts, audNum);
    var bodyLen = info.length + trks.length + clus.reduce(function (s, x) { return s + x.length; }, 0);
    return new Blob([head, new Uint8Array([0x18, 0x53, 0x80, 0x67]), ebmlSize(bodyLen), info, trks].concat(clus), { type: 'video/webm' });
  }

  // ---- Lossless MP4 Video (Standard + fMP4) + AAC Remuxer ----
  function boxType(b, p) { return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]); }

  function iterBoxes(b, s, e, cb) {
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (var p = s; p + 8 <= e;) {
      var sz = dv.getUint32(p, false);
      var tp = boxType(b, p + 4);
      var h = 8;
      if (sz === 1) { if (p + 16 > e) break; sz = dv.getUint32(p + 8, false) * 4294967296 + dv.getUint32(p + 12, false); h = 16; }
      else if (sz === 0) sz = e - p;
      if (sz < h || p + sz > e) break;
      cb(tp, p, p + h, p + sz, dv);
      p += sz;
    }
  }

  function mp4Box(tp, parts) {
    var list = Array.isArray(parts) ? parts : [parts];
    var len = 0;
    for (var i = 0; i < list.length; i++) len += list[i].length;
    var out = new Uint8Array(8 + len);
    new DataView(out.buffer).setUint32(0, 8 + len, false);
    for (var c = 0; c < 4; c++) out[4 + c] = tp.charCodeAt(c);
    var off = 8;
    for (var j = 0; j < list.length; j++) { out.set(list[j], off); off += list[j].length; }
    return out;
  }

  function u32Arr(vals) {
    var b = new Uint8Array(vals.length * 4);
    var dv = new DataView(b.buffer);
    for (var i = 0; i < vals.length; i++) dv.setUint32(i * 4, vals[i] >>> 0, false);
    return b;
  }

  function extractMp4Video(raw) {
    var vid = null;
    var trex = {};
    var top = [];
    iterBoxes(raw, 0, raw.length, function (tp, bs, ds, be) {
      top.push({ tp: tp, bs: bs, ds: ds, be: be });
      if (tp !== 'moov') return;
      iterBoxes(raw, ds, be, function (mtp, ms, mds, me) {
        if (mtp === 'mvex') {
          iterBoxes(raw, mds, me, function (xtp, xs, xds, xe, xdv) {
            if (xtp === 'trex' && xe - xds >= 24) {
              trex[xdv.getUint32(xds + 4, false)] = { dur: xdv.getUint32(xds + 12, false), size: xdv.getUint32(xds + 16, false), flags: xdv.getUint32(xds + 20, false) };
            }
          });
        } else if (mtp === 'trak' && !vid) {
          var tid = 0; var wFp = 0; var hFp = 0; var mat = null; var ts = 90000; var hdl = ''; var stsd = null;
          var sizes = []; var offs = []; var stsc = []; var stts = []; var ctts = []; var syncs = null;
          iterBoxes(raw, mds, me, function (ttp, ts0, tds, te0, tdv) {
            if (ttp === 'tkhd') {
              var v = raw[tds];
              var wh = v === 1 ? tds + 88 : tds + 76;
              if (wh + 8 <= te0) {
                tid = tdv.getUint32(v === 1 ? tds + 20 : tds + 12, false);
                mat = raw.subarray(v === 1 ? tds + 52 : tds + 40, (v === 1 ? tds + 52 : tds + 40) + 36);
                wFp = tdv.getUint32(wh, false); hFp = tdv.getUint32(wh + 4, false);
              }
            } else if (ttp === 'mdia') {
              iterBoxes(raw, tds, te0, function (dtp, ds0, dds, de0, ddv) {
                if (dtp === 'mdhd') ts = ddv.getUint32(raw[dds] === 1 ? dds + 20 : dds + 12, false) || 90000;
                else if (dtp === 'hdlr' && dds + 12 <= de0) hdl = boxType(raw, dds + 8);
                else if (dtp === 'minf') {
                  iterBoxes(raw, dds, de0, function (itp, is0, ids, ie0) {
                    if (itp !== 'stbl') return;
                    iterBoxes(raw, ids, ie0, function (stp, ss, sds, se, sdv) {
                      var i; var n;
                      if (stp === 'stsd' && sds + 8 < se) { var esz = sdv.getUint32(sds + 8, false); if (sds + 8 + esz <= se) stsd = raw.subarray(sds + 8, sds + 8 + esz); }
                      else if (stp === 'stsz' && sds + 12 <= se) { var u = sdv.getUint32(sds + 4, false); n = sdv.getUint32(sds + 8, false); for (i = 0; i < n; i++) sizes.push(u || sdv.getUint32(sds + 12 + i * 4, false)); }
                      else if (stp === 'stco' && sds + 8 <= se) { n = sdv.getUint32(sds + 4, false); for (i = 0; i < n; i++) offs.push(sdv.getUint32(sds + 8 + i * 4, false)); }
                      else if (stp === 'co64' && sds + 8 <= se) { n = sdv.getUint32(sds + 4, false); for (i = 0; i < n; i++) offs.push(sdv.getUint32(sds + 8 + i * 8, false) * 4294967296 + sdv.getUint32(sds + 12 + i * 8, false)); }
                      else if (stp === 'stsc' && sds + 8 <= se) { n = sdv.getUint32(sds + 4, false); for (i = 0; i < n; i++) stsc.push({ f: sdv.getUint32(sds + 8 + i * 12, false), n: sdv.getUint32(sds + 12 + i * 12, false) }); }
                      else if (stp === 'stts' && sds + 8 <= se) { n = sdv.getUint32(sds + 4, false); for (i = 0; i < n; i++) stts.push({ c: sdv.getUint32(sds + 8 + i * 8, false), d: sdv.getUint32(sds + 12 + i * 8, false) }); }
                      else if (stp === 'ctts' && sds + 8 <= se) { var cv = raw[sds]; n = sdv.getUint32(sds + 4, false); for (i = 0; i < n; i++) ctts.push({ c: sdv.getUint32(sds + 8 + i * 8, false), o: cv === 1 ? sdv.getInt32(sds + 12 + i * 8, false) : sdv.getUint32(sds + 12 + i * 8, false) }); }
                      else if (stp === 'stss' && sds + 8 <= se) { n = sdv.getUint32(sds + 4, false); syncs = {}; for (i = 0; i < n; i++) syncs[sdv.getUint32(sds + 8 + i * 4, false)] = true; }
                    });
                  });
                }
              });
            }
          });
          if (hdl === 'vide' && stsd) {
            var smp = [];
            if (sizes.length && offs.length && stsc.length) {
              var si = 0;
              for (var c = 0; c < offs.length && si < sizes.length; c++) {
                var per = stsc[0].n;
                for (var r = 0; r < stsc.length; r++) if (c + 1 >= stsc[r].f) per = stsc[r].n;
                var cur = offs[c];
                for (var k = 0; k < per && si < sizes.length; k++) {
                  smp.push({ offset: cur, size: sizes[si], dur: 3000, cts: 0, sync: syncs ? !!syncs[si + 1] : si === 0 });
                  cur += sizes[si++];
                }
              }
              var di = 0;
              for (var ti = 0; ti < stts.length; ti++) for (var tc = 0; tc < stts[ti].c && di < smp.length; tc++) smp[di++].dur = stts[ti].d;
              var ci = 0;
              for (var xi = 0; xi < ctts.length; xi++) for (var xc = 0; xc < ctts[xi].c && ci < smp.length; xc++) smp[ci++].cts = ctts[xi].o;
            }
            vid = { trackId: tid, widthFp: wFp, heightFp: hFp, matrix: mat, timescale: ts, stsdEntry: stsd, samples: smp };
          }
        }
      });
    });
    if (!vid) return null;
    if (!vid.samples.length) {
      var def = trex[vid.trackId] || { dur: Math.round(vid.timescale / 30), size: 0, flags: 0 };
      for (var bi = 0; bi < top.length; bi++) {
        var bx = top[bi];
        if (bx.tp !== 'moof') continue;
        var nx = top[bi + 1];
        var fbPos = nx && nx.tp === 'mdat' ? nx.ds : bx.be + 8;
        iterBoxes(raw, bx.ds, bx.be, function (ftp, fs, fds, fe) {
          if (ftp !== 'traf') return;
          var tfId = 0; var base = bx.bs; var dDur = def.dur; var dSz = def.size; var dFlg = def.flags; var cur = fbPos;
          iterBoxes(raw, fds, fe, function (utp, us, uds, ue, udv) {
            if (utp === 'tfhd' && uds + 8 <= ue) {
              var tf = udv.getUint32(uds, false) & 0xffffff;
              tfId = udv.getUint32(uds + 4, false);
              var p = uds + 8;
              if (tf & 1) { base = udv.getUint32(p, false) * 4294967296 + udv.getUint32(p + 4, false); p += 8; }
              if (tf & 2) p += 4;
              if (tf & 8) { dDur = udv.getUint32(p, false); p += 4; }
              if (tf & 16) { dSz = udv.getUint32(p, false); p += 4; }
              if (tf & 32) dFlg = udv.getUint32(p, false);
            } else if (utp === 'trun' && tfId === vid.trackId && uds + 8 <= ue) {
              var tv = raw[uds]; var trf = udv.getUint32(uds, false) & 0xffffff; var cnt = udv.getUint32(uds + 4, false);
              var q = uds + 8;
              if (trf & 1) { cur = base + udv.getInt32(q, false); q += 4; }
              var fFlg = null;
              if (trf & 4) { fFlg = udv.getUint32(q, false); q += 4; }
              for (var s = 0; s < cnt; s++) {
                var dur = (trf & 256) ? udv.getUint32(q, false) : dDur; if (trf & 256) q += 4;
                var sz = (trf & 512) ? udv.getUint32(q, false) : dSz; if (trf & 512) q += 4;
                var flg = (trf & 1024) ? udv.getUint32(q, false) : (s === 0 && fFlg !== null ? fFlg : dFlg); if (trf & 1024) q += 4;
                var cts = 0; if (trf & 2048) { cts = tv === 1 ? udv.getInt32(q, false) : udv.getUint32(q, false); q += 4; }
                if (sz > 0 && cur >= 0 && cur + sz <= raw.length) {
                  vid.samples.push({ offset: cur, size: sz, dur: dur || Math.round(vid.timescale / 30), cts: cts, sync: !((flg & 0x10000) || (flg & 0x3000000) === 0x1000000) });
                }
                cur += sz;
              }
            }
          });
        });
      }
    }
    return vid.samples.length ? vid : null;
  }

  function buildMp4Trak(o) {
    var mat = o.matrix || new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0]);
    var tkhd = new Uint8Array(84); var tdv = new DataView(tkhd.buffer);
    tkhd[3] = 3; tdv.setUint32(12, o.id, false); tdv.setUint32(20, o.movieMs, false);
    tdv.setUint16(32, o.audio ? 0x0100 : 0, false); tkhd.set(mat, 40);
    tdv.setUint32(76, o.wFp || 0, false); tdv.setUint32(80, o.hFp || 0, false);
    var mdhd = new Uint8Array(24); var mdv = new DataView(mdhd.buffer);
    mdv.setUint32(12, o.ts, false); mdv.setUint32(16, o.dur, false); mdv.setUint16(20, 0x55c4, false);
    var hdlr = new Uint8Array(25);
    var ht = o.audio ? 'soun' : 'vide';
    for (var i = 0; i < 4; i++) hdlr[8 + i] = ht.charCodeAt(i);

    var runs = [];
    for (var j = 0; j < o.durs.length; j++) {
      var d = Math.max(1, o.durs[j] | 0);
      if (runs.length && runs[runs.length - 1].d === d) runs[runs.length - 1].c++;
      else runs.push({ c: 1, d: d });
    }
    var sttsV = [0, runs.length];
    for (var r = 0; r < runs.length; r++) sttsV.push(runs[r].c, runs[r].d);
    var stbl = [mp4Box('stsd', [u32Arr([0, 1]), o.entry]), mp4Box('stts', u32Arr(sttsV))];
    if (o.cts && o.cts.some(function (x) { return x !== 0; })) {
      var cr = [];
      for (var c = 0; c < o.cts.length; c++) {
        var cv = o.cts[c] | 0;
        if (cr.length && cr[cr.length - 1].o === cv) cr[cr.length - 1].c++;
        else cr.push({ c: 1, o: cv });
      }
      var cb = new Uint8Array(8 + cr.length * 8); var cdv = new DataView(cb.buffer);
      cb[0] = 1; cdv.setUint32(4, cr.length, false);
      for (var k = 0; k < cr.length; k++) { cdv.setUint32(8 + k * 8, cr[k].c, false); cdv.setInt32(12 + k * 8, cr[k].o, false); }
      stbl.push(mp4Box('ctts', cb));
    }
    if (o.sync) stbl.push(mp4Box('stss', u32Arr([0, o.sync.length].concat(o.sync))));
    stbl.push(
      mp4Box('stsc', u32Arr([0, 1, 1, 1, 1])),
      mp4Box('stsz', u32Arr([0, 0, o.sizes.length].concat(o.sizes))),
      mp4Box('stco', u32Arr([0, o.offs.length].concat(o.offs)))
    );
    var mhd = o.audio ? mp4Box('smhd', new Uint8Array(8)) : mp4Box('vmhd', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]));
    var dinf = mp4Box('dinf', mp4Box('dref', [u32Arr([0, 1]), mp4Box('url ', new Uint8Array([0, 0, 0, 1]))]));
    return mp4Box('trak', [mp4Box('tkhd', tkhd), mp4Box('mdia', [mp4Box('mdhd', mdhd), mp4Box('hdlr', hdlr), mp4Box('minf', [mhd, dinf, mp4Box('stbl', stbl)])])]);
  }

  function muxMp4(vid, raw, aacPkts, asc, ch, sr, durMs) {
    var ftyp = mp4Box('ftyp', new Uint8Array([105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50, 97, 118, 99, 49, 109, 112, 52, 49]));
    var slices = []; var payLen = 0;
    var vSz = []; var vDur = []; var vCts = []; var vSync = []; var vOff = []; var vTicks = 0;
    if (vid) {
      for (var i = 0; i < vid.samples.length; i++) {
        var s = vid.samples[i];
        vOff.push(payLen); vSz.push(s.size); vDur.push(s.dur); vCts.push(s.cts || 0);
        if (s.sync) vSync.push(i + 1);
        vTicks += s.dur;
        var sl = raw.subarray(s.offset, s.offset + s.size);
        slices.push(sl); payLen += sl.length;
      }
      if (!vSync.length) vSync.push(1);
    }
    var aSz = []; var aDur = []; var aOff = []; var aTicks = 0;
    for (var j = 0; j < aacPkts.length; j++) {
      var ap = aacPkts[j].data;
      aOff.push(payLen); aSz.push(ap.length); aDur.push(1024); aTicks += 1024;
      slices.push(ap); payLen += ap.length;
    }
    var ascB = asc && asc.length ? asc : new Uint8Array([0x11, ch === 1 ? 0x88 : 0x90]);
    var decCfg = concatBytes([new Uint8Array([4, 15 + ascB.length, 0x40, 0x15, 0, 0, 0]), u32Arr([192000, 192000]), new Uint8Array([5, ascB.length]), ascB]);
    var esds = mp4Box('esds', [new Uint8Array([0, 0, 0, 0, 3, 6 + decCfg.length, 0, 2, 0]), decCfg, new Uint8Array([6, 1, 2])]);
    var aHdr = new Uint8Array(28); var adv = new DataView(aHdr.buffer);
    adv.setUint16(6, 1, false); adv.setUint16(16, ch, false); adv.setUint16(18, 16, false); adv.setUint32(24, (sr << 16) >>> 0, false);
    var aEntry = mp4Box('mp4a', [aHdr, esds]);
    var mMs = Math.max(1, Math.round(durMs));

    function moovAt(base) {
      var mvhd = new Uint8Array(100); var mdv = new DataView(mvhd.buffer);
      mdv.setUint32(12, 1000, false); mdv.setUint32(16, mMs, false); mdv.setUint32(20, 0x10000, false);
      mdv.setUint16(24, 0x0100, false); mdv.setUint32(36, 0x10000, false); mdv.setUint32(52, 0x10000, false);
      mdv.setUint32(68, 0x40000000, false); mdv.setUint32(96, vid ? 3 : 2, false);
      var kids = [mp4Box('mvhd', mvhd)];
      if (vid) {
        kids.push(buildMp4Trak({ id: 1, audio: false, ts: vid.timescale, dur: vTicks, movieMs: mMs, wFp: vid.widthFp, hFp: vid.heightFp, matrix: vid.matrix, entry: vid.stsdEntry, sizes: vSz, durs: vDur, cts: vCts, sync: vSync, offs: vOff.map(function (x) { return base + x; }) }));
      }
      if (aSz.length) {
        kids.push(buildMp4Trak({ id: vid ? 2 : 1, audio: true, ts: sr, dur: aTicks, movieMs: mMs, entry: aEntry, sizes: aSz, durs: aDur, offs: aOff.map(function (x) { return base + x; }) }));
      }
      return mp4Box('moov', kids);
    }

    var dummy = moovAt(0);
    var moov = moovAt(ftyp.length + dummy.length + 8);
    var mdatH = new Uint8Array(8);
    new DataView(mdatH.buffer).setUint32(0, 8 + payLen, false);
    mdatH.set([109, 100, 97, 116], 4);
    return new Blob([ftyp, moov, mdatH].concat(slices), { type: vid ? 'video/mp4' : 'audio/mp4' });
  }

  function cleanMediaBlob(blob, opts) {
    var o = opts || {};
    var strength = typeof o.strength === 'number' ? o.strength : 0.75;
    var gain = typeof o.gain === 'number' ? o.gain : 1;
    var prof = o.profile || activeProfile;
    var usedSaved = !!prof;

    return decodeBlobAudio(blob).then(function (dec) {
      var ab = dec.audioBuffer;
      var raw = dec.rawBytes;
      var sr = ab.sampleRate;
      var nCh = Math.min(2, ab.numberOfChannels);
      var bufs = []; var xfer = [];
      for (var c = 0; c < nCh; c++) { var cp = new Float32Array(ab.getChannelData(c)); bufs.push(cp.buffer); xfer.push(cp.buffer); }

      return runWorker({
        type: 'clean', channels: bufs, sampleRate: sr,
        floor: prof ? Array.prototype.slice.call(prof.floor) : null,
        floorRate: prof ? prof.sampleRate : sr,
        strength: strength, gain: gain,
      }, xfer).then(function (res) {
        var chs = res.channels.map(function (b) { return new Float32Array(b); });
        var durMs = Math.round((chs[0].length * 1000) / sr);
        var isAudio = o.kind === 'audio' || /^audio\//i.test(blob.type || '');

        if (!isAudio && raw.length > 4 && raw[0] === 0x1a && raw[1] === 0x45 && raw[2] === 0xdf && raw[3] === 0xa3) {
          return encodeWebCodecsAudio(chs, sr, 'opus', 192000).then(function (enc) {
            var wm = remuxWebm(raw, enc.packets, nCh, sr, durMs, false);
            if (!wm) throw new Error('Could not remux WebM video.');
            return { blob: wm, ext: 'webm', mimeType: 'video/webm', durationMs: durMs, usedSavedProfile: usedSaved };
          });
        }
        if (!isAudio && raw.length > 12 && boxType(raw, 4) === 'ftyp') {
          var vid = extractMp4Video(raw);
          if (vid) {
            return encodeWebCodecsAudio(chs, sr, 'mp4a.40.2', 192000).then(function (enc) {
              var mp4 = muxMp4(vid, raw, enc.packets, enc.description, nCh, sr, durMs);
              return { blob: mp4, ext: 'mp4', mimeType: 'video/mp4', durationMs: durMs, usedSavedProfile: usedSaved };
            });
          }
        }
        var wantMp4 = /\.m4a$|mp4|m4a/i.test(o.ext || blob.type || '');
        var codec = wantMp4 ? 'mp4a.40.2' : 'opus';
        return encodeWebCodecsAudio(chs, sr, codec, 192000).then(function (enc) {
          var aBlob = wantMp4 ? muxMp4(null, raw, enc.packets, enc.description, nCh, sr, durMs) : remuxWebm(null, enc.packets, nCh, sr, durMs, true);
          return { blob: aBlob, ext: wantMp4 ? 'm4a' : 'webm', mimeType: wantMp4 ? 'audio/mp4' : 'audio/webm', durationMs: durMs, usedSavedProfile: usedSaved };
        }).catch(function () {
          var wav = AVR.wav.encode({ numberOfChannels: nCh, sampleRate: sr, length: chs[0].length, getChannelData: function (idx) { return chs[idx]; } });
          return { blob: wav, ext: 'wav', mimeType: 'audio/wav', durationMs: durMs, usedSavedProfile: usedSaved };
        });
      });
    });
  }

  AVR.dsp = {
    BINS: kernel.BINS,
    learnSpectrum: kernel.learnSpectrum,
    denoiseChannel: kernel.denoiseChannel,
    resampleFloor: kernel.resampleFloor,
    getProfile: function () { return activeProfile; },
    hasProfile: function () { return !!activeProfile; },
    saveProfile: saveProfile,
    clearProfile: clearProfile,
    learnFromMediaBlob: learnFromMediaBlob,
    cleanMediaBlob: cleanMediaBlob,
  };
})();
