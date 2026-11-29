// Playback of a finished recording on the stage, and its actions: download,
// share, sample noise pattern, clean noise, save a frame, export WAV, delete.
(function (AVR) {
  'use strict';

  // handlers: deleted(id), newRecording(), loaded(), flash(),
  //   noiseSampled(), cleaned(info, blob)
  function Review(handlers) {
    this.h = handlers;
    this.item = null;
    var ids = [
      'stage', 'playbackVideo', 'reviewInfo', 'downloadBtn', 'shareBtn',
      'sampleClipNoiseBtn', 'cleanAudioBtn', 'frameBtn', 'wavBtn', 'deleteBtn', 'newBtn',
    ];
    var els = {};
    ids.forEach(function (id) { els[id] = document.getElementById(id); });
    this.els = els;
    this.bind();
  }

  Review.prototype.bind = function () {
    var self = this;
    var e = this.els;
    e.downloadBtn.addEventListener('click', function () { self.download(); });
    e.shareBtn.addEventListener('click', function () { self.share(); });
    e.sampleClipNoiseBtn.addEventListener('click', function () { self.sampleNoiseHere(); });
    e.cleanAudioBtn.addEventListener('click', function () { self.cleanNoise(); });
    e.frameBtn.addEventListener('click', function () { self.saveFrame(); });
    e.wavBtn.addEventListener('click', function () { self.exportWav(); });
    e.deleteBtn.addEventListener('click', function () { self.remove(); });
    e.newBtn.addEventListener('click', function () { self.h.newRecording(); });
    e.playbackVideo.addEventListener('error', function () {
      if (self.item) AVR.toast('This browser cannot preview this file, but you can still download it.', 'warning');
    });
    e.playbackVideo.addEventListener('loadedmetadata', function () {
      if (self.item) self.h.loaded();
    });
  };

  // info: {id, name, ext, kind|mode, durationMs, saved}
  Review.prototype.show = function (info, blob) {
    this.clear();
    this.item = {
      id: info.id,
      name: info.name,
      ext: info.ext,
      mode: info.mode || (info.kind === 'audio' ? 'audio' : 'screen'),
      kind: info.kind || (info.mode === 'audio' ? 'audio' : 'video'),
      durationMs: info.durationMs,
      blob: blob,
      url: URL.createObjectURL(blob),
      saved: info.saved !== false,
    };
    var e = this.els;
    e.playbackVideo.src = this.item.url;
    e.playbackVideo.hidden = false;
    e.stage.classList.toggle('is-audio', this.item.kind === 'audio');
    this.render();
  };

  Review.prototype.clear = function () {
    var e = this.els;
    if (this.item) URL.revokeObjectURL(this.item.url);
    this.item = null;
    e.playbackVideo.pause();
    e.playbackVideo.removeAttribute('src');
    try { e.playbackVideo.load(); } catch (err) { /* nothing loaded */ }
    e.playbackVideo.hidden = true;
    e.stage.classList.remove('is-audio');
  };

  Review.prototype.play = function () {
    AVR.playSafely(this.els.playbackVideo);
  };

  Review.prototype.aspect = function () {
    var v = this.els.playbackVideo;
    return v.videoWidth ? v.videoWidth / v.videoHeight : 0;
  };

  Review.prototype.rename = function (id, name) {
    if (this.item && this.item.id === id) {
      this.item.name = name;
      this.render();
    }
  };

  Review.prototype.fileName = function (ext) {
    return AVR.safeFilename(this.item.name) + '.' + (ext || this.item.ext);
  };

  Review.prototype.render = function () {
    var r = this.item;
    if (!r) return;
    var e = this.els;
    e.reviewInfo.innerHTML = '';
    var strong = document.createElement('strong');
    strong.textContent = r.name;
    e.reviewInfo.appendChild(strong);
    e.reviewInfo.appendChild(document.createTextNode(
      ' · ' + AVR.formatDuration(r.durationMs) + ' · ' + AVR.formatBytes(r.blob.size) + ' · ' + String(r.ext).toUpperCase() +
      (r.saved ? '' : ' · not saved in browser, download it now')));
    e.shareBtn.hidden = !AVR.canShareFile(r.blob, this.fileName());
    e.frameBtn.hidden = r.kind === 'audio';
  };

  Review.prototype.sampleNoiseHere = function () {
    var self = this;
    var r = this.item;
    if (!r || !AVR.dsp) return;
    var btn = this.els.sampleClipNoiseBtn;
    var atSec = Number(this.els.playbackVideo.currentTime) || 0;
    btn.disabled = true;
    btn.classList.add('busy');
    AVR.dsp.learnFromMediaBlob(r.blob, atSec, 2.2).then(function () {
      if (self.h.noiseSampled) self.h.noiseSampled();
      AVR.toast(
        'Noise pattern sampled around ' + AVR.formatDuration(atSec * 1000) + '. Click Clean noise to strip it from this recording.',
        'success',
        { timeout: 6000 }
      );
    }).catch(function (err) {
      AVR.toast((err && err.message) || 'Could not sample noise from this recording.', 'error');
    }).then(function () {
      btn.disabled = false;
      btn.classList.remove('busy');
    });
  };

  Review.prototype.cleanNoise = function () {
    var self = this;
    var r = this.item;
    if (!r || !AVR.dsp) return;
    var btn = this.els.cleanAudioBtn;
    var video = this.els.playbackVideo;
    var w = video.videoWidth || 0;
    var h = video.videoHeight || 0;
    btn.disabled = true;
    btn.classList.add('busy');
    var strength = (AVR.settings && AVR.settings.denoiseStrength ? AVR.settings.denoiseStrength : 75) / 100;
    AVR.dsp.cleanMediaBlob(r.blob, {
      kind: r.kind,
      ext: r.ext,
      strength: strength,
      gain: 1,
    }).then(function (res) {
      var cleanName = / \(clean\)$/i.test(r.name) ? r.name : r.name + ' (clean)';
      return AVR.store.saveCompleteBlob({
        name: cleanName,
        mode: r.mode,
        kind: r.kind,
        mimeType: res.mimeType,
        ext: res.ext,
        width: w,
        height: h,
        durationMs: res.durationMs || r.durationMs,
      }, res.blob).then(function (saved) {
        var info = {
          id: saved.id,
          name: cleanName,
          mode: r.mode,
          kind: r.kind,
          ext: res.ext,
          durationMs: res.durationMs || r.durationMs,
          saved: saved.saved,
        };
        if (self.h.cleaned) self.h.cleaned(info, res.blob);
        AVR.toast(
          res.usedSavedProfile
            ? 'Noise pattern removed (original video untouched).'
            : 'Background noise auto-detected and removed (original video untouched).',
          'success'
        );
      });
    }).catch(function (err) {
      AVR.toast('Could not clean noise: ' + ((err && err.message) || 'unsupported format'), 'error');
    }).then(function () {
      btn.disabled = false;
      btn.classList.remove('busy');
    });
  };

  Review.prototype.download = function () {
    if (this.item) AVR.downloadBlob(this.item.blob, this.fileName());
  };

  Review.prototype.share = function () {
    var r = this.item;
    if (!r) return;
    var name = this.fileName();
    if (!AVR.canShareFile(r.blob, name)) {
      AVR.toast('This device cannot share this file. Use Download instead.', 'warning');
      return;
    }
    AVR.shareFile(r.blob, name, r.name).catch(function (err) {
      if (err && err.name === 'AbortError') return;
      AVR.toast('Sharing failed: ' + ((err && err.message) || 'unknown error'), 'error');
    });
  };

  Review.prototype.saveFrame = function () {
    var self = this;
    var r = this.item;
    if (!r || r.kind === 'audio') return;
    var video = this.els.playbackVideo;
    AVR.frameToPng(video).then(function (blob) {
      var t = AVR.formatDuration(video.currentTime * 1000).replace(/:/g, '.');
      AVR.downloadBlob(blob, AVR.safeFilename(r.name + ' frame ' + t) + '.png');
      self.h.flash();
    }).catch(function () {
      AVR.toast('Play or seek the video to the frame you want first.', 'info');
    });
  };

  Review.prototype.exportWav = function () {
    var self = this;
    var r = this.item;
    if (!r) return;
    var btn = this.els.wavBtn;
    btn.disabled = true;
    btn.classList.add('busy');
    AVR.wav.fromBlob(r.blob).then(function (wav) {
      AVR.downloadBlob(wav, self.fileName('wav'));
    }).catch(function () {
      AVR.toast('Could not convert this recording to WAV in this browser.', 'error');
    }).then(function () {
      btn.disabled = false;
      btn.classList.remove('busy');
    });
  };

  Review.prototype.remove = function () {
    var self = this;
    var r = this.item;
    if (!r || !window.confirm('Delete this recording? This cannot be undone.')) return;
    AVR.store.deleteRecording(r.id).catch(function () {}).then(function () {
      self.h.deleted(r.id);
    });
  };

  AVR.Review = Review;
})(window.AVR = window.AVR || {});
