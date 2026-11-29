// Cleans a finished recording: a background Worker removes clicks and steady
// background noise from the audio, then remux-webm.js / remux-mp4.js put the
// cleaned audio back next to the original video packets (no video re-encode).
//
// The noise floor is always learned from the clip's own quietest moments.
// Saved profiles from 2.1.0-2.2.1 are deleted on load: some were learned while
// someone was talking, which made the cleaner remove voice.
(function (AVR) {
  'use strict';

  var kernel = AVR.voiceKernel;

  try {
    window.localStorage.removeItem('avr.noiseProfile.v1');
    window.localStorage.removeItem('avr.noiseProfile.v2');
  } catch (e) { /* storage unavailable */ }

  var WORKER_CODE =
    'var K=(' + AVR.makeVoiceKernel.toString() + ')();' +
    'onmessage=function(e){var d=e.data||{};' +
    'var sr=d.sampleRate||48000,chs=d.channels||[];' +
    'var fl=chs.length?K.learnSpectrum(new Float32Array(chs[0]),sr,true):null;' +
    'var out=[];for(var c=0;c<chs.length;c++){' +
    '  var r=K.denoiseChannel(new Float32Array(chs[c]),sr,fl,d.strength,d.gain,{voicePolish:true,patternDenoise:true});' +
    '  out.push(r.buffer);' +
    '}' +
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
          var sr = payload.sampleRate || 48000;
          var fl = payload.channels.length ? kernel.learnSpectrum(new Float32Array(payload.channels[0]), sr, true) : null;
          resolve({
            channels: payload.channels.map(function (b) {
              return kernel.denoiseChannel(new Float32Array(b), sr, fl, payload.strength, payload.gain, { voicePolish: true, patternDenoise: true }).buffer;
            }),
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

  function cleanMediaBlob(blob, opts) {
    var o = opts || {};
    var strength = typeof o.strength === 'number' ? o.strength : 0.75;
    var gain = typeof o.gain === 'number' ? o.gain : 1;

    return decodeBlobAudio(blob).then(function (dec) {
      var ab = dec.audioBuffer;
      var raw = dec.rawBytes;
      var sr = ab.sampleRate;
      var nCh = Math.min(2, ab.numberOfChannels);
      var bufs = [];
      var xfer = [];
      for (var c = 0; c < nCh; c++) {
        var cp = new Float32Array(ab.getChannelData(c));
        bufs.push(cp.buffer);
        xfer.push(cp.buffer);
      }

      return runWorker({
        type: 'clean',
        channels: bufs,
        sampleRate: sr,
        strength: strength,
        gain: gain,
      }, xfer).then(function (res) {
        var chs = res.channels.map(function (b) { return new Float32Array(b); });
        var durMs = Math.round((chs[0].length * 1000) / sr);
        var isAudio = o.kind === 'audio' || /^audio\//i.test(blob.type || '');

        if (!isAudio && AVR.remuxWebm && AVR.remuxWebm.isWebm(raw)) {
          return encodeWebCodecsAudio(chs, sr, 'opus', 192000).then(function (enc) {
            var wm = AVR.remuxWebm.remux(raw, enc.packets, nCh, sr, durMs, false);
            if (!wm) throw new Error('Could not remux WebM video.');
            return { blob: wm, ext: 'webm', mimeType: 'video/webm', durationMs: durMs };
          });
        }
        if (!isAudio && AVR.remuxMp4 && AVR.remuxMp4.isMp4(raw)) {
          var vid = AVR.remuxMp4.extractVideo(raw);
          if (vid) {
            return encodeWebCodecsAudio(chs, sr, 'mp4a.40.2', 192000).then(function (enc) {
              var mp4 = AVR.remuxMp4.mux(vid, raw, enc.packets, enc.description, nCh, sr, durMs);
              return { blob: mp4, ext: 'mp4', mimeType: 'video/mp4', durationMs: durMs };
            });
          }
        }
        var wantMp4 = /\.m4a$|mp4|m4a/i.test(o.ext || blob.type || '');
        var codec = wantMp4 ? 'mp4a.40.2' : 'opus';
        return encodeWebCodecsAudio(chs, sr, codec, 192000).then(function (enc) {
          var aBlob = wantMp4
            ? AVR.remuxMp4.mux(null, raw, enc.packets, enc.description, nCh, sr, durMs)
            : AVR.remuxWebm.remux(null, enc.packets, nCh, sr, durMs, true);
          return { blob: aBlob, ext: wantMp4 ? 'm4a' : 'webm', mimeType: wantMp4 ? 'audio/mp4' : 'audio/webm', durationMs: durMs };
        }).catch(function () {
          var wav = AVR.wav.encode({
            numberOfChannels: nCh,
            sampleRate: sr,
            length: chs[0].length,
            getChannelData: function (idx) { return chs[idx]; },
          });
          return { blob: wav, ext: 'wav', mimeType: 'audio/wav', durationMs: durMs };
        });
      });
    });
  }

  AVR.dsp = {
    BINS: kernel.BINS,
    learnSpectrum: kernel.learnSpectrum,
    denoiseChannel: kernel.denoiseChannel,
    resampleFloor: kernel.resampleFloor,
    cleanMediaBlob: cleanMediaBlob,
  };
})(window.AVR = window.AVR || {});
