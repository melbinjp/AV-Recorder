(function (AVR) {
  'use strict';

  // Lossless WebM video and Opus audio remuxer.
  function concatBytes(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var off = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], off);
      off += parts[j].length;
    }
    return out;
  }

  function isWebm(bytes) {
    return !!bytes && bytes.length >= 4 &&
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }

  // Read an EBML variable-size integer; keep marker bits for element IDs.
  function vint(b, pos, keep) {
    if (pos >= b.length || !b[pos]) return null;
    var len = 1;
    var mask = 0x80;
    while (!(b[pos] & mask)) { len++; mask >>= 1; }
    if (len > (keep ? 4 : 8) || pos + len > b.length) return null;
    var v = keep ? b[pos] : b[pos] & (mask - 1);
    var ones = (b[pos] & (mask - 1)) === mask - 1;
    for (var i = 1; i < len; i++) {
      v = v * 256 + b[pos + i];
      if (b[pos + i] !== 0xff) ones = false;
    }
    return { len: len, value: v, unknown: !keep && ones };
  }

  function ebmlUintVal(b, p, n) {
    var v = 0;
    for (var i = 0; i < n; i++) v = v * 256 + b[p + i];
    return v;
  }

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

  function ebmlF64(id, val) {
    var b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, val, false);
    return ebmlEl(id, b);
  }

  function ebmlStr(id, s) {
    var b = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return ebmlEl(id, b);
  }

  function opusTrackEntry(num, ch, sr) {
    var h = new Uint8Array(19);
    for (var i = 0; i < 8; i++) h[i] = 'OpusHead'.charCodeAt(i);
    h[8] = 1;
    h[9] = ch;
    new DataView(h.buffer).setUint32(12, sr, true);
    return ebmlEl(0xae, [
      ebmlUint(0xd7, num), ebmlUint(0x73c5, num), ebmlUint(0x83, 2),
      ebmlStr(0x86, 'A_OPUS'), ebmlEl(0x63a2, h),
      ebmlEl(0xe1, [ebmlF64(0xb5, sr), ebmlUint(0x9f, ch), ebmlUint(0x6264, 16)]),
    ]);
  }

  // Interleave video blocks and Opus packets into clusters bounded by keyframes or 25s.
  function makeWebmClusters(vidBlocks, opusPkts, audNum) {
    var items = vidBlocks.slice();
    for (var j = 0; j < opusPkts.length; j++) {
      items.push({
        isV: false,
        ms: Math.max(0, Math.round(opusPkts[j].timestampUs / 1000)),
        key: true,
        trk: audNum,
        frame: opusPkts[j].data,
      });
    }
    items.sort(function (a, b) {
      return a.ms !== b.ms ? a.ms - b.ms : (a.isV ? 1 : 0) - (b.isV ? 1 : 0);
    });
    var clusters = [];
    var cStart = 0;
    var parts = [];
    function flush() {
      if (parts.length) {
        clusters.push(ebmlEl(0x1f43b675, [ebmlUint(0xe7, cStart)].concat(parts)));
        parts = [];
      }
    }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var rel = it.ms - cStart;
      if (!parts.length || rel > 25000 || (it.isV && it.key && rel >= 2000)) {
        flush();
        cStart = it.ms;
        rel = 0;
      }
      var hdr = new Uint8Array([0x80 | (it.trk & 0x7f), (rel >> 8) & 255, rel & 255, it.isV ? it.flags : 0x80]);
      parts.push(concatBytes([new Uint8Array([0xa3]), ebmlSize(4 + it.frame.length), hdr, it.frame]));
    }
    flush();
    return clusters;
  }

  // Copy video blocks without re-encoding and mux with new Opus packets.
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
      return new Blob(
        [ebml, new Uint8Array([0x18, 0x53, 0x80, 0x67]), ebmlSize(aLen), info, aTrks].concat(aClus),
        { type: 'audio/webm' }
      );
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
              vidBlocks.push({
                isV: true,
                ms: Math.max(0, cMs + Math.round((rel * scale) / 1e6)),
                key: (raw[o + 2] & 0x80) !== 0,
                flags: raw[o + 2],
                trk: vidNum,
                frame: raw.subarray(o + 3, ce),
              });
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
          var iId = vint(raw, ip, true);
          var iSz = iId && vint(raw, ip + iId.len, false);
          if (!iId || !iSz || iSz.unknown) break;
          if (iId.value === 0x2ad7b1 && iSz.value <= 8) scale = ebmlUintVal(raw, ip + iId.len + iSz.len, iSz.value) || scale;
          ip += iId.len + iSz.len + iSz.value;
        }
      } else if (eId.value === 0x1654ae6b) {
        for (var tp = dPos; tp < eEnd;) {
          var tId = vint(raw, tp, true);
          var tSz = tId && vint(raw, tp + tId.len, false);
          if (!tId || !tSz || tSz.unknown) break;
          var td = tp + tId.len + tSz.len;
          var te = td + tSz.value;
          if (tId.value === 0xae && !vidEntry) {
            var tn = 0;
            var tt = 0;
            for (var ep = td; ep < te;) {
              var fId = vint(raw, ep, true);
              var fSz = fId && vint(raw, ep + fId.len, false);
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
    return new Blob(
      [head, new Uint8Array([0x18, 0x53, 0x80, 0x67]), ebmlSize(bodyLen), info, trks].concat(clus),
      { type: 'video/webm' }
    );
  }

  AVR.remuxWebm = { isWebm: isWebm, remux: remuxWebm };
})(window.AVR = window.AVR || {});
