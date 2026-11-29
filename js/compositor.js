// Draws video sources onto a canvas and exposes the result as a video track.
//
// Two layouts:
//  - "bubble": a screen capture with the camera in a draggable circle/box on top
//  - "fill":   one source cropped to a chosen aspect ratio (e.g. 9:16 for Shorts)
//
// When the browser supports OffscreenCanvas, MediaStreamTrackProcessor, and
// MediaStreamTrackGenerator, all compositing runs inside a dedicated Web Worker
// so the main UI thread does zero per-frame work. Elsewhere, a Worker timer
// drives a main-thread canvas with a pre-rendered bubble ring sprite (never
// running Gaussian shadowBlur per frame).
(function (AVR) {
  'use strict';

  var BUBBLE_SIZES = { s: 0.24, m: 0.32, l: 0.42 };

  var TICKER_SRC =
    'var t=0;onmessage=function(e){clearInterval(t);if(e.data>0)t=setInterval(function(){postMessage(0)},e.data)};';

  // Self-contained Worker script for off-main-thread VideoFrame compositing.
  var WORKER_SRC = [
    'var SIZES={s:0.24,m:0.32,l:0.42};',
    'var canvas=null,ctx=null,writer=null,timer=0,writing=false;',
    'var state={layout:"bubble",fps:30,mirror:false,showCamera:true,bubble:{size:"m",shape:"circle",x:1,y:1}};',
    'var mainFrame=null,camFrame=null,ringCache=null,ringKey="";',
    'function frameW(f){return f?(f.displayWidth||f.codedWidth||0):0;}',
    'function frameH(f){return f?(f.displayHeight||f.codedHeight||0):0;}',
    'function roundedRect(c,x,y,w,h,r){',
    '  r=Math.min(r,w/2,h/2);c.beginPath();c.moveTo(x+r,y);',
    '  c.arcTo(x+w,y,x+w,y+h,r);c.arcTo(x+w,y+h,x,y+h,r);',
    '  c.arcTo(x,y+h,x,y,r);c.arcTo(x,y,x+w,y,r);c.closePath();',
    '}',
    'function shapePath(c,r,shape){',
    '  if(shape==="circle"){c.beginPath();c.arc(r.x+r.w/2,r.y+r.h/2,r.w/2,0,Math.PI*2);c.closePath();}',
    '  else{roundedRect(c,r.x,r.y,r.w,r.h,Math.min(r.w,r.h)*(shape==="rounded"?0.2:0.06));}',
    '}',
    'function bubbleRect(W,H,b){',
    '  var base=Math.min(W,H),frac=SIZES[b.size]||SIZES.m,w,h;',
    '  if(b.shape==="rect"){h=base*frac*0.8;w=(h*16)/9;}else{w=h=base*frac;}',
    '  var m=base*0.03,x=m+(W-w-2*m)*b.x,y=m+(H-h-2*m)*b.y;',
    '  return{x:Math.round(x),y:Math.round(y),w:Math.round(w),h:Math.round(h),margin:m};',
    '}',
    'function getRing(r,shape){',
    '  var key=r.w+"x"+r.h+":"+shape;',
    '  if(ringCache&&ringKey===key)return ringCache;',
    '  var pad=Math.ceil(r.h*0.16)+6;',
    '  var oc=new OffscreenCanvas(r.w+pad*2,r.h+pad*2);',
    '  var g=oc.getContext("2d");',
    '  var box={x:pad,y:pad,w:r.w,h:r.h};',
    '  g.save();',
    '  g.shadowColor="rgba(0,0,0,0.45)";',
    '  g.shadowBlur=Math.round(r.h*0.08);',
    '  g.shadowOffsetY=Math.round(r.h*0.02);',
    '  shapePath(g,box,shape);',
    '  g.fillStyle="#111";g.fill();',
    '  g.restore();',
    '  ringKey=key;ringCache={canvas:oc,pad:pad};',
    '  return ringCache;',
    '}',
    'function drawCover(c,f,x,y,w,h,mirror){',
    '  var vw=frameW(f),vh=frameH(f);if(!vw||!vh)return;',
    '  var sc=Math.max(w/vw,h/vh),sw=w/sc,sh=h/sc,sx=(vw-sw)/2,sy=(vh-sh)/2;',
    '  if(mirror){c.save();c.translate(x+w,y);c.scale(-1,1);c.drawImage(f,sx,sy,sw,sh,0,0,w,h);c.restore();}',
    '  else{c.drawImage(f,sx,sy,sw,sh,x,y,w,h);}',
    '}',
    'function drawContain(c,f,W,H){',
    '  var vw=frameW(f),vh=frameH(f);if(!vw||!vh)return;',
    '  var sc=Math.min(W/vw,H/vh),w=vw*sc,h=vh*sc;',
    '  if(w<W-1||h<H-1){c.fillStyle="#000";c.fillRect(0,0,W,H);}',
    '  c.drawImage(f,(W-w)/2,(H-h)/2,w,h);',
    '}',
    'function render(emit){',
    '  if(!ctx||!canvas)return;',
    '  var W=canvas.width,H=canvas.height;',
    '  if(mainFrame){',
    '    if(state.layout==="fill")drawCover(ctx,mainFrame,0,0,W,H,false);',
    '    else drawContain(ctx,mainFrame,W,H);',
    '  }else{ctx.fillStyle="#000";ctx.fillRect(0,0,W,H);}',
    '  if(state.layout==="bubble"&&state.showCamera&&camFrame){',
    '    var r=bubbleRect(W,H,state.bubble),sh=state.bubble.shape;',
    '    var ring=getRing(r,sh);',
    '    ctx.drawImage(ring.canvas,r.x-ring.pad,r.y-ring.pad);',
    '    ctx.save();shapePath(ctx,r,sh);ctx.clip();',
    '    drawCover(ctx,camFrame,r.x,r.y,r.w,r.h,state.mirror);',
    '    ctx.restore();',
    '    ctx.save();shapePath(ctx,r,sh);',
    '    ctx.lineWidth=Math.max(2,Math.round(r.h*0.022));',
    '    ctx.strokeStyle="rgba(255,255,255,0.92)";ctx.stroke();ctx.restore();',
    '  }',
    '  if(emit&&writer&&!writing){',
    '    try{',
    '      var vf=new VideoFrame(canvas,{timestamp:Math.round(performance.now()*1000)});',
    '      writing=true;',
    '      writer.write(vf).then(function(){try{vf.close();}catch(e){}writing=false;},function(){try{vf.close();}catch(e){}writing=false;});',
    '    }catch(e){writing=false;}',
    '  }',
    '}',
    'function pump(readable,slot){',
    '  if(!readable)return;',
    '  var reader=readable.getReader();',
    '  function next(){',
    '    reader.read().then(function(res){',
    '      if(res.done)return;',
    '      if(slot==="main"){if(mainFrame)try{mainFrame.close();}catch(e){}mainFrame=res.value;}',
    '      else{if(camFrame)try{camFrame.close();}catch(e){}camFrame=res.value;}',
    '      next();',
    '    }).catch(function(){});',
    '  }',
    '  next();',
    '}',
    'function stopAll(){',
    '  clearInterval(timer);timer=0;',
    '  if(mainFrame){try{mainFrame.close();}catch(e){}mainFrame=null;}',
    '  if(camFrame){try{camFrame.close();}catch(e){}camFrame=null;}',
    '  if(writer){try{writer.close();}catch(e){}writer=null;}',
    '}',
    'onmessage=function(e){',
    '  var d=e.data||{};',
    '  if(d.type==="init"){',
    '    canvas=d.canvas;ctx=canvas.getContext("2d",{alpha:false,desynchronized:true})||canvas.getContext("2d",{alpha:false});',
    '    state=d.state;writer=d.writable?d.writable.getWriter():null;',
    '    pump(d.mainReadable,"main");pump(d.camReadable,"cam");',
    '    var iv=Math.max(8,Math.round(1000/(state.fps||30)));',
    '    render(true);',
    '    timer=setInterval(function(){render(true);},iv);',
    '  }else if(d.type==="state"){',
    '    if(d.bubble)state.bubble=d.bubble;',
    '    if(typeof d.mirror==="boolean")state.mirror=d.mirror;',
    '    if(typeof d.showCamera==="boolean")state.showCamera=d.showCamera;',
    '    render(false);',
    '  }else if(d.type==="snap"){',
    '    if(!canvas){postMessage({id:d.id,blob:null});return;}',
    '    canvas.convertToBlob({type:d.mime||"image/png",quality:0.92}).then(function(b){',
    '      postMessage({id:d.id,blob:b});',
    '    },function(){postMessage({id:d.id,blob:null});});',
    '  }else if(d.type==="stop"){stopAll();}',
    '};',
  ].join('\n');

  function Ticker(fps, fn) {
    this.worker = null;
    this.url = null;
    this.timer = 0;
    var interval = Math.max(8, Math.round(1000 / fps));
    try {
      this.url = URL.createObjectURL(new Blob([TICKER_SRC], { type: 'text/javascript' }));
      this.worker = new Worker(this.url);
      this.worker.onmessage = fn;
      this.worker.postMessage(interval);
    } catch (e) {
      this.worker = null;
      this.timer = setInterval(fn, interval);
    }
  }

  Ticker.prototype.stop = function () {
    if (this.worker) {
      try { this.worker.postMessage(0); this.worker.terminate(); } catch (e) { /* ignore */ }
    }
    if (this.url) URL.revokeObjectURL(this.url);
    clearInterval(this.timer);
    this.worker = null;
  };

  function even(n) {
    return Math.max(2, Math.round(n / 2) * 2);
  }

  function ready(video) {
    return video && video.readyState >= 2 && video.videoWidth > 0;
  }

  function drawCover(ctx, video, x, y, w, h, mirror) {
    var vw = video.videoWidth;
    var vh = video.videoHeight;
    var scale = Math.max(w / vw, h / vh);
    var sw = w / scale;
    var sh = h / scale;
    var sx = (vw - sw) / 2;
    var sy = (vh - sh) / 2;
    if (mirror) {
      ctx.save();
      ctx.translate(x + w, y);
      ctx.scale(-1, 1);
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
      ctx.restore();
    } else {
      ctx.drawImage(video, sx, sy, sw, sh, x, y, w, h);
    }
  }

  function drawContain(ctx, video, W, H) {
    var vw = video.videoWidth;
    var vh = video.videoHeight;
    var scale = Math.min(W / vw, H / vh);
    var w = vw * scale;
    var h = vh * scale;
    if (w < W - 1 || h < H - 1) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }
    ctx.drawImage(video, (W - w) / 2, (H - h) / 2, w, h);
  }

  function roundedRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function shapePath(ctx, r, shape) {
    if (shape === 'circle') {
      ctx.beginPath();
      ctx.arc(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, 0, Math.PI * 2);
      ctx.closePath();
    } else {
      roundedRect(ctx, r.x, r.y, r.w, r.h, Math.min(r.w, r.h) * (shape === 'rounded' ? 0.2 : 0.06));
    }
  }

  function canRunOffThread() {
    return typeof window.OffscreenCanvas === 'function' &&
      typeof window.MediaStreamTrackProcessor === 'function' &&
      typeof window.MediaStreamTrackGenerator === 'function' &&
      typeof window.VideoFrame === 'function' &&
      typeof window.HTMLCanvasElement !== 'undefined' &&
      typeof window.HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';
  }

  // opts: {width, height, fps, layout, main, camera, mainTrack, camTrack, bubble, mirror}
  function Compositor(opts) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-canvas';
    this.canvas.width = even(opts.width);
    this.canvas.height = even(opts.height);
    this.ctx = null;
    this.fps = opts.fps || 30;
    this.layout = opts.layout || 'bubble';
    this.main = opts.main || null;
    this.camera = opts.camera || null;
    this.mainTrack = opts.mainTrack || null;
    this.camTrack = opts.camTrack || null;
    this.bubble = opts.bubble || { size: 'm', shape: 'circle', x: 1, y: 1 };
    this.mirror = !!opts.mirror;
    this.showCamera = true;
    this.stream = null;
    this.ticker = null;
    this.worker = null;
    this.workerUrl = null;
    this.offThread = false;
    this.snapSeq = 0;
    this.snapCallbacks = {};
    this._ringCache = null;
    this._ringKey = '';
    this.drag = null;
    this.onBubbleMoved = null;
    this._bindPointer();
  }

  Compositor.even = even;
  Compositor.canRunOffThread = canRunOffThread;

  Compositor.fitSize = function (w, h, maxLong) {
    var s = Math.min(1, maxLong / Math.max(w, h));
    return { width: even(w * s), height: even(h * s) };
  };

  Compositor.cropSize = function (w, h, aspect, maxLong) {
    var cw = w;
    var ch = w / aspect;
    if (ch > h) {
      ch = h;
      cw = h * aspect;
    }
    return Compositor.fitSize(cw, ch, maxLong);
  };

  Compositor.prototype.start = function () {
    if (this.mainTrack && canRunOffThread() && this._startOffThread()) return;
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    var self = this;
    this.draw();
    this.ticker = new Ticker(this.fps, function () { self.draw(); });
  };

  Compositor.prototype._startOffThread = function () {
    var self = this;
    try {
      var offscreen = this.canvas.transferControlToOffscreen();
      var mainProc = new window.MediaStreamTrackProcessor({ track: this.mainTrack });
      var camProc = this.camTrack ? new window.MediaStreamTrackProcessor({ track: this.camTrack }) : null;
      var gen = new window.MediaStreamTrackGenerator({ kind: 'video' });
      this.workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
      this.worker = new Worker(this.workerUrl);
      this.worker.onmessage = function (ev) {
        var d = ev.data || {};
        if (d.id && self.snapCallbacks[d.id]) {
          var cb = self.snapCallbacks[d.id];
          delete self.snapCallbacks[d.id];
          cb(d.blob || null);
        }
      };
      var transfer = [offscreen, mainProc.readable, gen.writable];
      if (camProc) transfer.push(camProc.readable);
      this.worker.postMessage({
        type: 'init',
        canvas: offscreen,
        mainReadable: mainProc.readable,
        camReadable: camProc ? camProc.readable : null,
        writable: gen.writable,
        state: {
          layout: this.layout,
          fps: this.fps,
          mirror: this.mirror,
          showCamera: this.showCamera,
          bubble: { size: this.bubble.size, shape: this.bubble.shape, x: this.bubble.x, y: this.bubble.y },
        },
      }, transfer);
      this.stream = new MediaStream([gen]);
      this.offThread = true;
      return true;
    } catch (e) {
      if (this.worker) { try { this.worker.terminate(); } catch (err) { /* ignore */ } this.worker = null; }
      if (this.workerUrl) { URL.revokeObjectURL(this.workerUrl); this.workerUrl = null; }
      this.offThread = false;
      return false;
    }
  };

  Compositor.prototype._syncWorkerState = function () {
    if (!this.offThread || !this.worker) return;
    this.worker.postMessage({
      type: 'state',
      mirror: !!this.mirror,
      showCamera: !!this.showCamera,
      bubble: { size: this.bubble.size, shape: this.bubble.shape, x: this.bubble.x, y: this.bubble.y },
    });
  };

  Compositor.prototype.captureStream = function () {
    if (!this.stream) {
      var fn = this.canvas.captureStream || this.canvas.mozCaptureStream;
      if (!fn) throw new Error('This browser cannot record a canvas.');
      this.stream = fn.call(this.canvas, this.fps);
    }
    return this.stream;
  };

  Compositor.prototype.bubbleRect = function () {
    var W = this.canvas.width;
    var H = this.canvas.height;
    var base = Math.min(W, H);
    var frac = BUBBLE_SIZES[this.bubble.size] || BUBBLE_SIZES.m;
    var w;
    var h;
    if (this.bubble.shape === 'rect') {
      h = base * frac * 0.8;
      w = (h * 16) / 9;
    } else {
      w = h = base * frac;
    }
    var margin = base * 0.03;
    var x = margin + (W - w - 2 * margin) * this.bubble.x;
    var y = margin + (H - h - 2 * margin) * this.bubble.y;
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), margin: margin };
  };

  // Builds the bubble drop-shadow sprite once per size/shape instead of running
  // Gaussian blur on every frame.
  Compositor.prototype._getRing = function (r, shape) {
    var key = r.w + 'x' + r.h + ':' + shape;
    if (this._ringCache && this._ringKey === key) return this._ringCache;
    var pad = Math.ceil(r.h * 0.16) + 6;
    var rc = document.createElement('canvas');
    rc.width = r.w + pad * 2;
    rc.height = r.h + pad * 2;
    var g = rc.getContext('2d');
    var box = { x: pad, y: pad, w: r.w, h: r.h };
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.45)';
    g.shadowBlur = Math.round(r.h * 0.08);
    g.shadowOffsetY = Math.round(r.h * 0.02);
    shapePath(g, box, shape);
    g.fillStyle = '#111';
    g.fill();
    g.restore();
    this._ringKey = key;
    this._ringCache = { canvas: rc, pad: pad };
    return this._ringCache;
  };

  Compositor.prototype.draw = function () {
    if (this.offThread) {
      this._syncWorkerState();
      return;
    }
    var ctx = this.ctx;
    if (!ctx) return;
    var W = this.canvas.width;
    var H = this.canvas.height;

    if (ready(this.main)) {
      if (this.layout === 'fill') drawCover(ctx, this.main, 0, 0, W, H, false);
      else drawContain(ctx, this.main, W, H);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }

    if (this.layout === 'bubble' && this.showCamera && ready(this.camera)) {
      var r = this.bubbleRect();
      var shape = this.bubble.shape;
      var ring = this._getRing(r, shape);
      ctx.drawImage(ring.canvas, r.x - ring.pad, r.y - ring.pad);

      ctx.save();
      shapePath(ctx, r, shape);
      ctx.clip();
      drawCover(ctx, this.camera, r.x, r.y, r.w, r.h, this.mirror);
      ctx.restore();

      ctx.save();
      shapePath(ctx, r, shape);
      ctx.lineWidth = Math.max(2, Math.round(r.h * 0.022));
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.stroke();
      ctx.restore();
    }
  };

  Compositor.prototype.snapshot = function (type) {
    var self = this;
    var mime = type || 'image/png';
    if (this.offThread && this.worker) {
      return new Promise(function (resolve) {
        var id = ++self.snapSeq;
        var timer = setTimeout(function () {
          delete self.snapCallbacks[id];
          resolve(null);
        }, 3000);
        self.snapCallbacks[id] = function (blob) {
          clearTimeout(timer);
          resolve(blob);
        };
        self.worker.postMessage({ type: 'snap', id: id, mime: mime });
      });
    }
    var canvas = this.canvas;
    return new Promise(function (resolve) {
      canvas.toBlob(function (b) { resolve(b); }, mime, 0.92);
    });
  };

  Compositor.prototype._bindPointer = function () {
    var self = this;
    var c = this.canvas;

    function toCanvas(e) {
      var rect = c.getBoundingClientRect();
      var scale = Math.min(rect.width / c.width, rect.height / c.height) || 1;
      var ox = (rect.width - c.width * scale) / 2;
      var oy = (rect.height - c.height * scale) / 2;
      return { x: (e.clientX - rect.left - ox) / scale, y: (e.clientY - rect.top - oy) / scale };
    }

    function hasCam() {
      if (self.offThread) return !!self.camTrack && self.camTrack.readyState === 'live';
      return ready(self.camera);
    }

    function over(p) {
      if (self.layout !== 'bubble' || !self.showCamera || !hasCam()) return false;
      var r = self.bubbleRect();
      return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    }

    c.addEventListener('pointerdown', function (e) {
      var p = toCanvas(e);
      if (!over(p)) return;
      var r = self.bubbleRect();
      self.drag = { dx: p.x - r.x, dy: p.y - r.y, id: e.pointerId };
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      c.classList.add('dragging');
      e.preventDefault();
    });

    c.addEventListener('pointermove', function (e) {
      var p = toCanvas(e);
      if (!self.drag) {
        c.style.cursor = over(p) ? 'grab' : '';
        return;
      }
      var r = self.bubbleRect();
      var W = c.width;
      var H = c.height;
      var freeW = W - r.w - 2 * r.margin;
      var freeH = H - r.h - 2 * r.margin;
      self.bubble.x = freeW > 0 ? Math.min(1, Math.max(0, (p.x - self.drag.dx - r.margin) / freeW)) : 0;
      self.bubble.y = freeH > 0 ? Math.min(1, Math.max(0, (p.y - self.drag.dy - r.margin) / freeH)) : 0;
      self.draw();
    });

    function end() {
      if (!self.drag) return;
      self.drag = null;
      c.classList.remove('dragging');
      if (self.onBubbleMoved) self.onBubbleMoved();
    }
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
  };

  Compositor.prototype.stop = function () {
    if (this.ticker) this.ticker.stop();
    this.ticker = null;
    if (this.worker) {
      try { this.worker.postMessage({ type: 'stop' }); this.worker.terminate(); } catch (e) { /* ignore */ }
      this.worker = null;
    }
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
    if (this.stream) this.stream.getTracks().forEach(function (t) { t.stop(); });
    this.stream = null;
    this.offThread = false;
    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  };

  AVR.Compositor = Compositor;
})(window.AVR = window.AVR || {});
