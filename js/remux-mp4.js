(function (AVR) {
  'use strict';

  // Lossless MP4 and fragmented fMP4 video extractor and fast-start AAC muxer.
  function concatBytes(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len), off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
  }

  function boxType(b, p) { return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]); }
  function isMp4(bytes) { return !!bytes && bytes.length > 12 && boxType(bytes, 4) === 'ftyp'; }

  function iterBoxes(b, s, e, cb) {
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (var p = s; p + 8 <= e;) {
      var sz = dv.getUint32(p, false), tp = boxType(b, p + 4), h = 8;
      if (sz === 1) { if (p + 16 > e) break; sz = dv.getUint32(p + 8, false) * 4294967296 + dv.getUint32(p + 12, false); h = 16; }
      else if (sz === 0) sz = e - p;
      if (sz < h || p + sz > e) break;
      cb(tp, p, p + h, p + sz, dv);
      p += sz;
    }
  }

  function mp4Box(tp, parts) {
    var list = Array.isArray(parts) ? parts : [parts], len = 0;
    for (var i = 0; i < list.length; i++) len += list[i].length;
    var out = new Uint8Array(8 + len), off = 8;
    new DataView(out.buffer).setUint32(0, 8 + len, false);
    for (var c = 0; c < 4; c++) out[4 + c] = tp.charCodeAt(c);
    for (var j = 0; j < list.length; j++) { out.set(list[j], off); off += list[j].length; }
    return out;
  }

  function u32Arr(vals) {
    var b = new Uint8Array(vals.length * 4), dv = new DataView(b.buffer);
    for (var i = 0; i < vals.length; i++) dv.setUint32(i * 4, vals[i] >>> 0, false);
    return b;
  }

  function rle(arr, norm) {
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = norm(arr[i]);
      if (out.length && out[out.length - 1].v === v) out[out.length - 1].c++;
      else out.push({ c: 1, v: v });
    }
    return out;
  }

  // Parse standard moov sample tables or fragmented moof/traf runs for the first video track.
  function extractMp4Video(raw) {
    var vid = null, trex = {}, top = [];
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
          var tid = 0, wFp = 0, hFp = 0, mat = null, ts = 90000, hdl = '', stsd = null;
          var sizes = [], offs = [], stsc = [], stts = [], ctts = [], syncs = null;
          iterBoxes(raw, mds, me, function (ttp, ts0, tds, te0, tdv) {
            if (ttp === 'tkhd') {
              var v = raw[tds], wh = v === 1 ? tds + 88 : tds + 76;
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
                      var i, n;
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
              var di = 0, ci = 0;
              for (var ti = 0; ti < stts.length; ti++) for (var tc = 0; tc < stts[ti].c && di < smp.length; tc++) smp[di++].dur = stts[ti].d;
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
        var nx = top[bi + 1], fbPos = nx && nx.tp === 'mdat' ? nx.ds : bx.be + 8;
        iterBoxes(raw, bx.ds, bx.be, function (ftp, fs, fds, fe) {
          if (ftp !== 'traf') return;
          var tfId = 0, base = bx.bs, dDur = def.dur, dSz = def.size, dFlg = def.flags, cur = fbPos;
          iterBoxes(raw, fds, fe, function (utp, us, uds, ue, udv) {
            if (utp === 'tfhd' && uds + 8 <= ue) {
              var tf = udv.getUint32(uds, false) & 0xffffff, p = uds + 8;
              tfId = udv.getUint32(uds + 4, false);
              if (tf & 1) { base = udv.getUint32(p, false) * 4294967296 + udv.getUint32(p + 4, false); p += 8; }
              if (tf & 2) p += 4;
              if (tf & 8) { dDur = udv.getUint32(p, false); p += 4; }
              if (tf & 16) { dSz = udv.getUint32(p, false); p += 4; }
              if (tf & 32) dFlg = udv.getUint32(p, false);
            } else if (utp === 'trun' && tfId === vid.trackId && uds + 8 <= ue) {
              var tv = raw[uds], trf = udv.getUint32(uds, false) & 0xffffff, cnt = udv.getUint32(uds + 4, false);
              var q = uds + 8, fFlg = null;
              if (trf & 1) { cur = base + udv.getInt32(q, false); q += 4; }
              if (trf & 4) { fFlg = udv.getUint32(q, false); q += 4; }
              for (var s = 0; s < cnt; s++) {
                var dur = (trf & 256) ? udv.getUint32(q, false) : dDur; if (trf & 256) q += 4;
                var sz = (trf & 512) ? udv.getUint32(q, false) : dSz; if (trf & 512) q += 4;
                var flg = (trf & 1024) ? udv.getUint32(q, false) : (s === 0 && fFlg !== null ? fFlg : dFlg); if (trf & 1024) q += 4;
                var cts = 0; if (trf & 2048) { cts = tv === 1 ? udv.getInt32(q, false) : udv.getUint32(q, false); q += 4; }
                // Mark non-sync frames when sample_is_non_sync_sample or sample_depends_on=1 is set.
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
    var tkhd = new Uint8Array(84), tdv = new DataView(tkhd.buffer);
    tkhd[3] = 3; tdv.setUint32(12, o.id, false); tdv.setUint32(20, o.movieMs, false);
    tdv.setUint16(32, o.audio ? 0x0100 : 0, false); tkhd.set(mat, 40);
    tdv.setUint32(76, o.wFp || 0, false); tdv.setUint32(80, o.hFp || 0, false);
    var mdhd = new Uint8Array(24), mdv = new DataView(mdhd.buffer);
    mdv.setUint32(12, o.ts, false); mdv.setUint32(16, o.dur, false); mdv.setUint16(20, 0x55c4, false);
    var hdlr = new Uint8Array(25), ht = o.audio ? 'soun' : 'vide';
    for (var i = 0; i < 4; i++) hdlr[8 + i] = ht.charCodeAt(i);
    var runs = rle(o.durs, function (d) { return Math.max(1, d | 0); }), sttsV = [0, runs.length];
    for (var r = 0; r < runs.length; r++) sttsV.push(runs[r].c, runs[r].v);
    var stbl = [mp4Box('stsd', [u32Arr([0, 1]), o.entry]), mp4Box('stts', u32Arr(sttsV))];
    if (o.cts && o.cts.some(function (x) { return x !== 0; })) {
      var cr = rle(o.cts, function (c) { return c | 0; }), cb = new Uint8Array(8 + cr.length * 8), cdv = new DataView(cb.buffer);
      cb[0] = 1; cdv.setUint32(4, cr.length, false);
      for (var k = 0; k < cr.length; k++) { cdv.setUint32(8 + k * 8, cr[k].c, false); cdv.setInt32(12 + k * 8, cr[k].v, false); }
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

  // Write moov before mdat so playback starts before the full file downloads.
  function muxMp4(vid, raw, aacPkts, asc, ch, sr, durMs) {
    var ftyp = mp4Box('ftyp', new Uint8Array([105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50, 97, 118, 99, 49, 109, 112, 52, 49]));
    var slices = [], payLen = 0, vSz = [], vDur = [], vCts = [], vSync = [], vOff = [], vTicks = 0;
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
    var aSz = [], aDur = [], aOff = [], aTicks = 0;
    for (var j = 0; j < aacPkts.length; j++) {
      var ap = aacPkts[j].data;
      aOff.push(payLen); aSz.push(ap.length); aDur.push(1024); aTicks += 1024;
      slices.push(ap); payLen += ap.length;
    }
    var ascB = asc && asc.length ? asc : new Uint8Array([0x11, ch === 1 ? 0x88 : 0x90]);
    var decCfg = concatBytes([new Uint8Array([4, 15 + ascB.length, 0x40, 0x15, 0, 0, 0]), u32Arr([192000, 192000]), new Uint8Array([5, ascB.length]), ascB]);
    var esds = mp4Box('esds', [new Uint8Array([0, 0, 0, 0, 3, 6 + decCfg.length, 0, 2, 0]), decCfg, new Uint8Array([6, 1, 2])]);
    var aHdr = new Uint8Array(28), adv = new DataView(aHdr.buffer);
    adv.setUint16(6, 1, false); adv.setUint16(16, ch, false); adv.setUint16(18, 16, false); adv.setUint32(24, (sr << 16) >>> 0, false);
    var aEntry = mp4Box('mp4a', [aHdr, esds]);
    var mMs = Math.max(1, Math.round(durMs));

    function moovAt(base) {
      var mvhd = new Uint8Array(100), mdv = new DataView(mvhd.buffer);
      mdv.setUint32(12, 1000, false); mdv.setUint32(16, mMs, false); mdv.setUint32(20, 0x10000, false);
      mdv.setUint16(24, 0x0100, false); mdv.setUint32(36, 0x10000, false); mdv.setUint32(52, 0x10000, false);
      mdv.setUint32(68, 0x40000000, false); mdv.setUint32(96, vid ? 3 : 2, false);
      var kids = [mp4Box('mvhd', mvhd)];
      if (vid) kids.push(buildMp4Trak({ id: 1, audio: false, ts: vid.timescale, dur: vTicks, movieMs: mMs, wFp: vid.widthFp, hFp: vid.heightFp, matrix: vid.matrix, entry: vid.stsdEntry, sizes: vSz, durs: vDur, cts: vCts, sync: vSync, offs: vOff.map(function (x) { return base + x; }) }));
      if (aSz.length) kids.push(buildMp4Trak({ id: vid ? 2 : 1, audio: true, ts: sr, dur: aTicks, movieMs: mMs, entry: aEntry, sizes: aSz, durs: aDur, offs: aOff.map(function (x) { return base + x; }) }));
      return mp4Box('moov', kids);
    }

    var dummy = moovAt(0), moov = moovAt(ftyp.length + dummy.length + 8), mdatH = new Uint8Array(8);
    new DataView(mdatH.buffer).setUint32(0, 8 + payLen, false);
    mdatH.set([109, 100, 97, 116], 4);
    return new Blob([ftyp, moov, mdatH].concat(slices), { type: vid ? 'video/mp4' : 'audio/mp4' });
  }

  AVR.remuxMp4 = { isMp4: isMp4, extractVideo: extractMp4Video, mux: muxMp4 };
})(window.AVR = window.AVR || {});
