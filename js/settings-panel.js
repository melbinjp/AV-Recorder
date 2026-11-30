// The settings sidebar. It holds only controls that change the result in a way
// people notice: devices, one video quality choice, two volumes, the bubble
// size, the script and the countdown. Everything else is automatic.
(function (AVR) {
  'use strict';

  var $$ = AVR.$$;
  var S = AVR.settings;
  var P = AVR.platform;

  // handlers: videoChanged(), deviceChanged(kind), micGainChanged(gain),
  //   systemGainChanged(gain), bubbleChanged(), prompterVisibilityChanged(visible),
  //   qualityChanged(), outputSize() -> {width, height} | null
  function SettingsPanel(prompter, handlers) {
    this.prompter = prompter;
    this.h = handlers;
    var ids = [
      'videoSource', 'audioSource', 'permissionHint',
      'videoPreset', 'aspect', 'qualityHint',
      'micGain', 'micGainValue', 'systemGain', 'systemGainValue',
      'prompterScript', 'prompterSettings', 'countdown',
    ];
    var els = {};
    ids.forEach(function (id) { els[id] = document.getElementById(id); });
    this.els = els;
    this.bind();
    this.updateQualityHint();
  }

  SettingsPanel.prototype.bind = function () {
    var self = this;
    var e = this.els;
    var h = this.h;

    function select(el, key, parse, after) {
      el.value = String(S[key]);
      if (el.value !== String(S[key]) && el.options.length) S[key] = parse(el.value);
      el.addEventListener('change', function () {
        S[key] = parse(el.value);
        AVR.saveSettings();
        if (after) after();
      });
    }
    var str = function (v) { return v; };
    var num = function (v) { return Number(v); };

    // One choice sets resolution, frame rate and bitrate together.
    select(e.videoPreset, 'preset', str, function () {
      AVR.applyPreset(S);
      self.updateQualityHint();
      h.videoChanged();
    });
    select(e.aspect, 'aspect', str, function () { self.updateQualityHint(); h.videoChanged(); });
    select(e.countdown, 'countdown', num);

    e.videoSource.addEventListener('change', function () {
      S.videoDeviceId = e.videoSource.value;
      AVR.saveSettings();
      h.deviceChanged('cam');
    });
    e.audioSource.addEventListener('change', function () {
      S.audioDeviceId = e.audioSource.value;
      AVR.saveSettings();
      h.deviceChanged('mic');
    });

    e.micGain.value = Math.round(S.micGain * 100);
    e.micGainValue.textContent = e.micGain.value + '%';
    e.micGain.addEventListener('input', function () {
      S.micGain = Number(e.micGain.value) / 100;
      e.micGainValue.textContent = e.micGain.value + '%';
      AVR.saveSettings();
      h.micGainChanged(S.micGain);
    });

    e.systemGain.value = Math.round(S.systemGain * 100);
    e.systemGainValue.textContent = e.systemGain.value + '%';
    e.systemGain.addEventListener('input', function () {
      S.systemGain = Number(e.systemGain.value) / 100;
      e.systemGainValue.textContent = e.systemGain.value + '%';
      AVR.saveSettings();
      h.systemGainChanged(S.systemGain);
    });

    // Speed, text size and mirroring live on the teleprompter's own toolbar.
    var p = S.prompter;
    var prompter = this.prompter;
    e.prompterScript.value = p.text;
    e.prompterScript.addEventListener('input', function () {
      p.text = e.prompterScript.value;
      prompter.setText(p.text);
      AVR.saveSettings();
    });

    $$('.segmented[data-setting]').forEach(function (group) {
      var path = group.getAttribute('data-setting').split('.');
      function sync() {
        $$('button', group).forEach(function (b) {
          b.setAttribute('aria-checked', String(S[path[0]][path[1]] === b.getAttribute('data-value')));
        });
      }
      group.addEventListener('click', function (ev) {
        var b = ev.target.closest ? ev.target.closest('button[data-value]') : null;
        if (!b) return;
        S[path[0]][path[1]] = b.getAttribute('data-value');
        AVR.saveSettings();
        sync();
        h.bubbleChanged();
      });
      sync();
    });
  };

  SettingsPanel.prototype.updateQualityHint = function () {
    var actual = this.h.outputSize();
    var preset = AVR.formats.presetSize(S.resolution);
    var size = actual || { width: preset.long, height: preset.short };
    var bits = AVR.formats.videoBitrate(size.width, size.height, S.fps, S.quality) + AVR.formats.audioBitrate(S.quality);
    this.els.qualityHint.textContent = 'About ' + AVR.formatBytes((bits / 8) * 60) + ' per minute at most' +
      (actual ? ' (' + size.width + '×' + size.height + ')' : '') + '. Simple screens use much less.';
  };

  SettingsPanel.prototype.setDevices = function (list) {
    var e = this.els;
    e.permissionHint.hidden = list.labelled || !list.any;

    function fill(select, devices, defaultLabel, prefix, extra) {
      select.innerHTML = '';
      var def = document.createElement('option');
      def.value = '';
      def.textContent = defaultLabel;
      select.appendChild(def);
      devices.forEach(function (d, i) {
        var o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || prefix + ' ' + (i + 1);
        select.appendChild(o);
      });
      (extra || []).forEach(function (x) {
        var o = document.createElement('option');
        o.value = x.value;
        o.textContent = x.label;
        select.appendChild(o);
      });
    }
    fill(e.videoSource, list.cams, P.isMobile ? 'Default (use Flip to switch)' : 'Default camera', 'Camera');
    fill(e.audioSource, list.mics, 'Default microphone', 'Microphone', [{ value: 'none', label: 'No microphone' }]);
    this.syncDevices();
  };

  SettingsPanel.prototype.syncDevices = function () {
    var e = this.els;
    e.videoSource.value = S.videoDeviceId;
    if (e.videoSource.value !== S.videoDeviceId) e.videoSource.value = '';
    e.audioSource.value = S.audioDeviceId;
    if (e.audioSource.value !== S.audioDeviceId) e.audioSource.value = '';
  };

  // Settings that cannot change while recording (or while a source starts).
  SettingsPanel.prototype.lock = function (locked, micGainLocked, sysGainLocked) {
    var e = this.els;
    [e.videoSource, e.audioSource, e.videoPreset, e.aspect].forEach(function (el) {
      el.disabled = locked;
    });
    e.micGain.disabled = !!micGainLocked;
    e.systemGain.disabled = !!sysGainLocked;
  };

  SettingsPanel.prototype.openPrompterEditor = function () {
    var e = this.els;
    e.prompterSettings.open = true;
    e.prompterScript.focus();
  };

  // The script editor is the only prompter field here, so nothing to sync.
  SettingsPanel.prototype.syncPrompter = function () {};

  AVR.SettingsPanel = SettingsPanel;
})(window.AVR = window.AVR || {});
