/* keyboard 播放引擎拆分件：导出视频（canvas + MediaRecorder + MP4 + 屏幕共享 + 曲谱快照）
   原文件 assets/keyboard-core.js 行 563–1016（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ---------- 导出视频（canvas 渲染 + MediaRecorder） ----------
  var exporting = false;

  function downloadBlob(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
  }

  // ---------- 谱面背景纸面图片（页面「谱面」下拉选了「背景纸张」里的图时生效） ----------
  // 导出位图（五线谱/简谱）和录制帧都要沿用页面同款纸面：这里从 body 的 --sheet-bg-img
  // 变量取图片地址（与 CSS 同源），cover 放大/缩小适配目标矩形；没选纸面就回白纸。
  var sheetPaperImg = null, sheetPaperUrl = '';
  function sheetPaper() {
    var u = '';
    try { u = getComputedStyle(document.body).getPropertyValue('--sheet-bg-img') || ''; } catch (e) { }
    var m = /url\(["']?(.+?)["']?\)/.exec(u);
    if (!m) return null;
    if (m[1] !== sheetPaperUrl) {
      sheetPaperUrl = m[1];
      sheetPaperImg = null;
      var im = new Image();
      im.onload = function () { sheetPaperImg = im; };
      im.src = m[1];
    }
    return sheetPaperImg;
  }
  // 纸面图片是异步加载的：首烤位图前等它就绪（最多 2.5s），否则第一帧烤成白纸
  function sheetEnsure(cb) {
    var t0 = Date.now();
    (function poll() {
      var im = sheetPaper();
      if (im || Date.now() - t0 > 2500) { cb(); return; }
      setTimeout(poll, 60);
    })();
  }
  // 页面「模糊」输入框写的 --sheet-bg-blur（px，以当前页舞台宽为基准）；
  // 换算到目标画布宽：成片 1080 宽代表页面整条舞台宽，等比放大模糊半径
  function sheetBlurPx(canvasW) {
    var b = 0;
    try { b = parseFloat(getComputedStyle(document.body).getPropertyValue('--sheet-bg-blur')) || 0; } catch (e) { }
    if (!(b > 0)) return 0;
    var sw = 0;
    var st = document.querySelector('.stage');
    if (st) sw = st.clientWidth || 0;
    if (!(sw > 0) || !(canvasW > 0)) return b;
    return b * (canvasW / sw);
  }
  function sheetFill(c, x, y, w, h) {
    var im = sheetPaper();
    if (!im || !im.naturalWidth) {
      c.fillStyle = '#ffffff';
      c.fillRect(x, y, w, h);
      return;
    }
    var iw = im.naturalWidth, ih = im.naturalHeight;
    // 背景模糊跟随页面设置：页面 CSS 的 blur(px) 以当前页舞台宽为基准，
    // 成片画布按「画布宽 / 舞台宽」等比换算，保证成片与页面观感一致
    var bp = sheetBlurPx(c.canvas.width);
    var m = bp > 0 ? Math.ceil(bp * 3) + 8 : 0;   // 外扩量：高斯尾巴约 3σ，扩够才不留半透明边角
    var s = Math.max((w + 2 * m) / iw, (h + 2 * m) / ih);
    var dw = iw * s, dh = ih * s;
    var dx = x + (w - dw) / 2, dy = y + (h - dh) / 2;
    if (bp <= 0) {
      c.drawImage(im, dx, dy, dw, dh);
      return;
    }
    c.save();
    c.beginPath();
    c.rect(x, y, w, h);
    c.clip();
    c.filter = 'blur(' + bp + 'px)';
    c.drawImage(im, dx, dy, dw, dh);
    c.restore();
  }

  // ---------- 导出视频（MP4）：WebCodecs 编码 + mp4-muxer 封装 ----------
  // 由 recordStage() 驱动：舞台被 canvas 逐帧重画（stgRenderFrame），
  //   画布帧 → VideoEncoder(H.264) ┐
  //   播放音频 → AudioEncoder(AAC) ┴→ mp4-muxer → Blob → 上传给本地服务
  var mp4 = {
    on: false, muxer: null, venc: null, aenc: null,
    t0: 0, nextUs: 0, frameUs: 0, fps: 30,
    vCount: 0, aCount: 0, chunks: [], frames: 0,
    sampleRate: 48000, sp: null, spZero: null, wantAudio: false, err: ''
  };

  function mp4MuxerLib() { return window.Mp4Muxer || null; }

  function pickAvcCodec(w, h, fps) {
    // H.264 High profile。Chrome 112 的 H.264 编码器只认 avc1.640028 这一档，
    // 写成 level 4.2/5.0 会报 "Encoder initialization error."，所以固定用它。
    return 'avc1.640028';
  }

  // 屏幕共享的画面比 DOM 晚一点出来（编码/合成有延迟），声音是按实时的，
  // 所以默认在音频**前面补 syncMs 的静音**，让声画对齐；成片里声音快了就调大，慢了就调小。
  function startPcmCapture(syncMs) {
    stopPcmCapture();
    if (!ac || !master) return;
    mp4.sampleRate = Math.round(ac.sampleRate || 48000);
    mp4.chunks = [];
    mp4.frames = 0;
    var pad = Math.max(0, Math.round((parseFloat(syncMs) || 0) / 1000 * mp4.sampleRate));
    if (pad > 0) {
      mp4.chunks.push(new Float32Array(pad));
      mp4.chunks.push(new Float32Array(pad));
      mp4.frames += pad;
    }
    try {
      var sp = ac.createScriptProcessor(4096, 2, 2);
      sp.onaudioprocess = function (ev) {
        if (!mp4.on) return;
        var ib = ev.inputBuffer;
        var n = ib.length;
        var c0 = ib.getChannelData(0);
        var c1 = ib.numberOfChannels > 1 ? ib.getChannelData(1) : c0;
        var L = new Float32Array(n), R = new Float32Array(n);
        L.set(c0);
        R.set(c1);
        mp4.chunks.push(L);
        mp4.chunks.push(R);
        mp4.frames += n;
      };
      var zero = ac.createGain();
      zero.gain.value = 0;
      master.connect(sp);
      sp.connect(zero);
      zero.connect(ac.destination);
      mp4.sp = sp;
      mp4.spZero = zero;
    } catch (e) { mp4.sp = null; }
  }

  function stopPcmCapture() {
    try { if (mp4.sp) mp4.sp.disconnect(); } catch (e) { }
    try { if (mp4.spZero) mp4.spZero.disconnect(); } catch (e2) { }
    try { if (mp4.sp && master) master.disconnect(mp4.sp); } catch (e3) { }
    mp4.sp = null;
    mp4.spZero = null;
  }

  // 把录到的 PCM 拼成 AudioData 喂给 AAC 编码器
  function encodeCapturedAudio() {
    var AE = window.AudioEncoder;
    if (!AE || !mp4.aenc || !mp4.frames) return Promise.resolve();
    var rate = mp4.sampleRate, total = mp4.frames;
    var L = new Float32Array(total), R = new Float32Array(total);
    var pos = 0;
    for (var i = 0; i + 1 < mp4.chunks.length; i += 2) {
      var a = mp4.chunks[i], b = mp4.chunks[i + 1];
      var n = Math.min(a.length, total - pos);
      L.set(a.subarray(0, n), pos);
      R.set(b.subarray(0, n), pos);
      pos += n;
      if (pos >= total) break;
    }
    mp4.chunks = [];
    var CH = 1024, p = 0;
    while (p < total) {
      var n2 = Math.min(CH, total - p);
      var buf = new Float32Array(n2 * 2);
      buf.set(L.subarray(p, p + n2), 0);
      buf.set(R.subarray(p, p + n2), n2);
      try {
        var ad = new AudioData({
          format: 'f32-planar', sampleRate: rate, numberOfFrames: n2,
          numberOfChannels: 2, timestamp: Math.round(p / rate * 1e6), data: buf
        });
        mp4.aenc.encode(ad);
        ad.close();
      } catch (e) { break; }
      p += n2;
    }
    try { return mp4.aenc.flush(); } catch (e2) { return Promise.resolve(); }
  }

  // ============ 导出视频：屏幕共享（当前标签页）+ 裁剪舞台 + MP4 ============
  // 仿 simple-jp-keyboard 的做法：录「页面上真实的 9:16 画面」，所见即所得
  // （曲名/作品信息/调号速度拍号/简谱/键盘/节拍都在），不再用 canvas 重画谱面。

  function mp4InitFor(s, useAudio) {
    var lib = mp4MuxerLib();
    if (!lib || !window.VideoEncoder || !window.VideoFrame) return false;
    // 60fps 时 Chrome 的 H.264 编码器不支持，改用 VP9 编，服务端再用 ffmpeg 转回 H.264 60fps
    var encVp9 = (s.fps >= 50);
    mp4.on = true;
    mp4.err = '';
    mp4.vencErr = '';
    mp4.encErr = '';
    mp4.vCount = 0;
    mp4.aCount = 0;
    mp4.fps = s.fps;
    mp4.frameUs = 1e6 / s.fps;
    mp4.nextUs = 0;
    mp4.wantAudio = useAudio;
    mp4.sampleRate = Math.round((ac && ac.sampleRate) || 48000);
    try {
      mp4.muxer = new lib.Muxer({
        target: new lib.ArrayBufferTarget(),
        video: { codec: encVp9 ? 'vp9' : 'avc', width: s.W, height: s.H },
        audio: useAudio
          ? { codec: 'aac', numberOfChannels: 2, sampleRate: mp4.sampleRate }
          : undefined,
        fastStart: 'in-memory',
        firstTimestampBehavior: 'offset'
      });
    } catch (e) {
      mp4.err = '封装器初始化失败：' + (e && e.message ? e.message : e);
      return false;
    }
    try {
      mp4.venc = new window.VideoEncoder({
        output: function (chunk, meta) {
          try {
            if (!mp4.meta0) {
              mp4.meta0 = meta ? ('keys=' + Object.keys(meta).join(',') + ';dc=' + (meta.decoderConfig ? Object.keys(meta.decoderConfig).join(',') : 'null')) : 'no-meta';
            }
            mp4.muxer.addVideoChunk(chunk, meta);
          } catch (e) { mp4.err = '写视频帧失败：' + (e && e.message ? e.message : e); }
        },
        error: function (e) {
          if (!mp4.vencErr) mp4.vencErr = '视频编码错误：' + (e && e.message ? e.message : e);
          mp4.err = mp4.vencErr;
        }
      });
      var vcfg = {
        codec: encVp9 ? 'vp09.00.10.08' : pickAvcCodec(s.W, s.H, s.fps), width: s.W, height: s.H,
        framerate: s.fps,
        // 谱面是「文字 + 细线」，给足码率才不糊。
        // 另外必须用 constant 模式：默认的 variable 模式遇到「白底 + 谱面慢慢滚」这种极简画面会自动降到
        // 1~2Mbps（实测 1080×1920@30fps 只出 1.6Mbps），用户看文件属性就会觉得画质被砍了。
        // 1080×1920@30fps ≈ 3.7Mbps，@60fps ≈ 7.5Mbps（上限 16Mbps）。
        bitrate: Math.min(16000000, Math.round(s.W * s.H * s.fps * 0.06)),
        bitrateMode: 'constant',
        // 1080p60 硬件编码器在部分机器上初始化失败，60fps 走软件编码更稳
        hardwareAcceleration: (s.fps >= 50 ? 'prefer-software' : 'no-preference'),
        latencyMode: 'quality'
      };
      try {
        mp4.venc.configure(vcfg);
      } catch (eCfg) {
        delete vcfg.latencyMode;          // 老版本不认这个字段
        delete vcfg.bitrateMode;          // 不支持 constant 模式就退回默认
        mp4.venc.configure(vcfg);
      }
    } catch (e2) {
      mp4.err = 'H.264 编码器不可用：' + (e2 && e2.message ? e2.message : e2);
      return false;
    }
    if (useAudio) {
      try {
        mp4.aenc = new window.AudioEncoder({
          output: function (chunk, meta) {
            try { mp4.muxer.addAudioChunk(chunk, meta); mp4.aCount++; } catch (e) { }
          },
          error: function (e) { try { console.warn('[导出] 音频编码错误', e); } catch (e2) { } }
        });
        mp4.aenc.configure({
          codec: 'mp4a.40.2', sampleRate: mp4.sampleRate,
          numberOfChannels: 2, bitrate: 128000
        });
      } catch (e3) { mp4.aenc = null; }
    }
    return true;
  }

  // 舞台录制（recordStage）的收尾入口：歌曲播完 / Esc / 外部取消都会走这里
  function stopExport(keep) {
    if (STG && STG.on) stgFinish(!!keep);
  }

  // ---------------- 导出：曲谱快照 ----------------
  var curMeasureNo = -1;      // 当前正在播放的小节（0 基）

  // 导出用：每组五线谱 + 简谱各一张位图
  var scoreBitmaps = [];
  var jpBitmaps = [];

  function shootScore(done) {
    scoreBitmaps = [];
    if (!blocks.length) { if (done) done(); return; }

    sheetEnsure(function () {
    var pending = blocks.length, failed = 0;
    blocks.forEach(function (b, i) {
      var svgEl = b.svg || (b.el && b.el.querySelector('svg'));
      if (!svgEl) { if (--pending === 0) finish(); return; }

      var clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      var wAttr = parseFloat(clone.getAttribute('width')) || 1000;
      var hAttr = parseFloat(clone.getAttribute('height')) || 300;

      var str;
      try { str = new XMLSerializer().serializeToString(clone); }
      catch (e) { if (--pending === 0) finish(); return; }

      var url = URL.createObjectURL(new Blob([str], { type: 'image/svg+xml;charset=utf-8' }));
      var img = new Image();
      img.onload = function () {
        try {
          var c = document.createElement('canvas');
          c.width = Math.round(wAttr);
          c.height = Math.round(hAttr);
          var cc = c.getContext('2d');
          if (!sheetPaper()) sheetFill(cc, 0, 0, c.width, c.height);   // 没纸面→白纸；有纸面→位图留透明，录制画布铺整张连续纸面（避免行间接缝）
          cc.drawImage(img, 0, 0, c.width, c.height);
          scoreBitmaps[i] = c;
        } catch (e2) { failed++; }
        URL.revokeObjectURL(url);
        if (--pending === 0) finish();
      };
      img.onerror = function () {
        failed++;
        URL.revokeObjectURL(url);
        if (--pending === 0) finish();
      };
      img.src = url;
    });
    });

    function finish() {
      try { shootJianpu(); } catch (eJ) { }
      try {
        console.log('[导出] 五线谱位图 ' + scoreBitmaps.length + '/' + blocks.length +
          (failed ? ('，失败 ' + failed) : ''));
      } catch (e) { }
      if (done) done();
    }
  }

  // 简谱是 HTML+CSS（时值线用 box-shadow、形状用 clip-path），
  // canvas 画不了，这里按真实渲染几何重绘一遍。
  // 把 clip-path: polygon(...) 解析成 0~1 的相对点。
  // 简谱的音符高亮块本身是个 37×55 的大方块，靠 clip-path 裁成「贴着数字」的小块，
  // 只记外框矩形会被画成一个大方框，所以必须把多边形一起记下来。
  function expPolyOf(el) {
    var cp = '';
    try { cp = getComputedStyle(el).clipPath || ''; } catch (e) { }
    if (cp.indexOf('polygon') !== 0) return null;
    var body = cp.slice(cp.indexOf('(') + 1, cp.lastIndexOf(')'));
    var r = el.getBoundingClientRect();
    var seg = body.split(','), pts = [], i, xy, fx, fy, nx, ny;
    for (i = 0; i < seg.length; i++) {
      xy = seg[i].trim().split(/\s+/);
      if (xy.length < 2) continue;
      fx = xy[0]; fy = xy[1];
      nx = fx.indexOf('%') >= 0 ? parseFloat(fx) / 100 : parseFloat(fx) / Math.max(1, r.width);
      ny = fy.indexOf('%') >= 0 ? parseFloat(fy) / 100 : parseFloat(fy) / Math.max(1, r.height);
      if (isNaN(nx) || isNaN(ny)) continue;
      pts.push([nx, ny]);
    }
    return pts.length >= 3 ? pts : null;
  }

  // 把简谱里所有高亮方块先全部藏起来，返回还原函数。
  // 为什么不能用 jpHiReset([])：它只认识 jpHiNow 里记着的那几个 —— 上一次播放/上一次录制
  // 留下的点亮（后来 jpHiNow 被清掉了）它管不到，那些方块就会被烤进简谱位图，
  // 于是成片里「播过的音符一直亮着」。
  function jpHideAll() {
    var saved = [];
    try {
      var els = document.querySelectorAll('#svgHost .SparksNMN-notehl');
      for (var i = 0; i < els.length; i++) {
        saved.push([els[i], els[i].style.cssText]);
        els[i].style.visibility = 'hidden';
        els[i].style.opacity = '0';
      }
    } catch (eHA) { }
    jpHiNow = [];
    return function () {
      for (var j = 0; j < saved.length; j++) {
        try { saved[j][0].style.cssText = saved[j][1]; } catch (eHR) { }
      }
    };
  }

  // 收尾/重播时把简谱高亮彻底清干净：jpHiReset([]) 只认 jpHiNow 记得的那些，
  // 记不住的就一直亮着（成片里最后一组会一直高亮到结尾）

  function jpClearAll() {
    try { jpHiReset([]); } catch (eJC) { }
    try {
      var els = document.querySelectorAll('#svgHost .SparksNMN-notehl');
      for (var i = 0; i < els.length; i++) {
        var e = els[i];
        if (e.style.visibility === 'visible') {
          e.style.visibility = 'hidden';
          e.style.opacity = '0';
          e.style.filter = '';
          e.classList.remove('jpHit');
        }
      }
    } catch (eJC2) { }
    jpHiNow = [];
  }

  // 带 transform 的矩形（简谱弧线的旋转小段）→ 按旋转后的四边形画，不能用外接矩形。
  function jpDrawRotRect(cx, el, cs, ox, oy) {
    var tm = /matrix\(([^)]+)\)/.exec(cs.transform || '');
    if (!tm) return false;
    var v = tm[1].split(',').map(parseFloat);
    if (v.length < 6 || !isFinite(v[0])) return false;
    var a = v[0], b = v[1], c2 = v[2], d2 = v[3];
    var w = el.offsetWidth, h = el.offsetHeight;
    if (!(w > 0) || !(h > 0)) return false;
    // transform-origin（默认 50% 50%）：% 按元素宽高换算，px 直接用
    var tox = w / 2, toy = h / 2;
    var op = String(cs.transformOrigin || '').trim().split(/\s+/);
    if (op.length >= 2) {
      var fx = /%$/.test(op[0]) ? parseFloat(op[0]) / 100 * w : parseFloat(op[0]);
      var fy = /%$/.test(op[1]) ? parseFloat(op[1]) / 100 * h : parseFloat(op[1]);
      if (isFinite(fx)) tox = fx;
      if (isFinite(fy)) toy = fy;
    }
    var r = el.getBoundingClientRect();
    var cxc = r.left - ox + r.width / 2, cyc = r.top - oy + r.height / 2;
    // 旋转后的外接矩形中心 = 图形中心 → 反推未变换时盒原点 T = AABB中心 - M*(盒中心 - 原点)
    var ddx = w / 2 - tox, ddy = h / 2 - toy;
    var Tx = cxc - (a * ddx + c2 * ddy), Ty = cyc - (b * ddx + d2 * ddy);
    function map(px3, py3) {
      var ux = px3 - tox, uy = py3 - toy;
      return [Tx + a * ux + c2 * uy, Ty + b * ux + d2 * uy];
    }
    var p0 = map(0, 0), p1 = map(w, 0), p2 = map(w, h), p3 = map(0, h);
    cx.beginPath();
    cx.moveTo(p0[0], p0[1]); cx.lineTo(p1[0], p1[1]);
    cx.lineTo(p2[0], p2[1]); cx.lineTo(p3[0], p3[1]);
    cx.closePath();
    return true;
  }

  // 内联 SVG（简谱弧线）→ 画到 canvas。
  // 简谱的弧线用内联 SVG 画（见 keyboard-10-jp2.js 的 jp2Arc）：
  // html2canvas 不支持 clip-path，弧线若用 div+clip-path，导出 PDF 时会变成一块粗黑矩形；
  // 内联 SVG 在这里按 path 自己解析绘制，弧形能正确还原。
  function jpSvgPath(cx, d, ox, oy, k) {
    var toks = String(d || '').match(/[a-zA-Z]|[-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?/g);
    if (!toks || toks.length < 4) return;
    var i = 0, cmd = '', qx, qy, ex, ey;
    cx.beginPath();
    while (i < toks.length) {
      var tk = toks[i];
      if (/[a-zA-Z]/.test(tk)) {
        cmd = tk.toUpperCase();
        i++;
        if (cmd === 'Z') { cx.closePath(); cmd = ''; }
        continue;
      }
      if (cmd === 'M') { cx.moveTo(ox + (+toks[i]) * k, oy + (+toks[i + 1]) * k); i += 2; cmd = 'L'; }
      else if (cmd === 'L') { cx.lineTo(ox + (+toks[i]) * k, oy + (+toks[i + 1]) * k); i += 2; }
      else if (cmd === 'Q') {
        qx = +toks[i]; qy = +toks[i + 1]; ex = +toks[i + 2]; ey = +toks[i + 3]; i += 4;
        cx.quadraticCurveTo(ox + qx * k, oy + qy * k, ox + ex * k, oy + ey * k);
      }
      else if (cmd === 'C') {
        var b1x = +toks[i], b1y = +toks[i + 1], b2x = +toks[i + 2], b2y = +toks[i + 3];
        var bex = +toks[i + 4], bey = +toks[i + 5]; i += 6;
        cx.bezierCurveTo(ox + b1x * k, oy + b1y * k, ox + b2x * k, oy + b2y * k, ox + bex * k, oy + bey * k);
      }
      else i++;
    }
  }

  // 内联 SVG 元素 → 画到 canvas（弧线 path / 圆点 polygon）。
  function jpSvgDraw(cx, el, ox, oy, boxW) {
    var vbw = parseFloat(el.getAttribute('width')) || boxW || 0;
    var k = (vbw > 0 && boxW > 0) ? (boxW / vbw) : 1;
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) {
      var kid = kids[i];
      var kn = (kid.localName || '').toLowerCase();
      cx.save();
      cx.fillStyle = kid.getAttribute('fill') || '#000';
      if (kn === 'path') {
        jpSvgPath(cx, kid.getAttribute('d'), ox, oy, k);
      } else if (kn === 'polygon') {
        var pps = (kid.getAttribute('points') || '').trim().split(/\s+/);
        cx.beginPath();
        for (var j = 0; j < pps.length; j++) {
          var pxy = pps[j].split(',');
          var ppx = parseFloat(pxy[0]), ppy = parseFloat(pxy[1]);
          if (isNaN(ppx) || isNaN(ppy)) continue;
          if (j === 0) cx.moveTo(ox + ppx * k, oy + ppy * k); else cx.lineTo(ox + ppx * k, oy + ppy * k);
        }
        cx.closePath();
      }
      cx.fill();
      cx.restore();
    }
  }

  function shootJianpu() {
    jpBitmaps = [];
    // 截图前先收掉所有播放高亮，否则点亮过的方块会被烤进位图（成片里一直亮着）
    var jpRestore = jpHideAll();
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      var inner = b.jpEl ? b.jpEl.querySelector('div') : null;
      if (!inner) { jpBitmaps[i] = null; continue; }

      // DomPaint 根 div 的子元素全是绝对定位，自身高度是 0；
      // 真正有尺寸的是外面这层框（简谱行），量它才对。
      var frame = inner.parentElement || inner;
      var w = frame.offsetWidth, h = frame.offsetHeight;
      if (!w || !h) { jpBitmaps[i] = null; continue; }

      var S = 2;
      var cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(w * S));
      cv.height = Math.max(1, Math.round(h * S));
      var cx = cv.getContext('2d');
      cx.scale(S, S);
      if (!sheetPaper()) sheetFill(cx, 0, 0, w, h);   // 没纸面→白纸；有纸面→留透明（multiply 只把墨色叠到画布纸面上）

      var ir = frame.getBoundingClientRect();

      var all = inner.querySelectorAll('*');

      for (var k = 0; k < all.length; k++) {
        var el = all[k];
        var cs;
        try { cs = getComputedStyle(el); } catch (e) { continue; }
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        // 高亮方块（.SparksNMN-notehl）只是「播放时点亮」的覆盖层，不属于谱面本身：
        // 无论当时是否亮着，都不许烤进简谱位图，否则成片里会一直亮着。
        // 所有 SparksNMN-* 的高亮覆盖层（notehl / sechl / secsel …）都属于「播放时点亮」，
        // 不是谱面本身 —— 它们的背景色是调色板，一旦被烤进位图，成片里就会整行常亮。
        var clsAll = String(el.className || '');
        // 还有一类高亮覆盖层没有 class，只有内联的调色板背景 + clip-path：
        // 谱面文字/线条都是黑白的，所以「背景带明显色相」的元素一律当作高亮，不进位图。
        var bgm = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(cs.backgroundColor || '');
        if (bgm) {
          var mr = +bgm[1], mg = +bgm[2], mb = +bgm[3];
          if (Math.max(mr, mg, mb) - Math.min(mr, mg, mb) > 30) continue;
        }
        if (clsAll.indexOf('SparksNMN-') >= 0) continue;

        var r = el.getBoundingClientRect();
        if (r.width < 0.3 || r.height < 0.3) continue;
        var x = r.left - ir.left, y = r.top - ir.top;

        // 内联 SVG（简谱弧线）：自己按 path/polygon 画。
        // SVG 子元素由 <svg> 根统一处理，这里跳过，避免重复画。
        if (el.ownerSVGElement) continue;
        if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
          jpSvgDraw(cx, el, x, y, r.width);
          continue;
        }

        // 线条：clip-path + box-shadow 颜色
        var cp = cs.clipPath || '';
        if (cp.indexOf('polygon') === 0) {
          var pts = cp.slice(cp.indexOf('(') + 1, cp.lastIndexOf(')')).split(',');
          // 色带上下缘对齐到「偶数设备像素」：
          //   简谱位图是 2 倍分辨率（canvas scale(S=2)），合成到成片时又按 0.5 倍贴回去
          //   （drawImage：位图 2w → 目标 w）。顶边若落在奇数设备像素（= 半个 CSS 像素），
          //   缩小一半后就比别的轨偏了半个像素 —— 同样粗细的线，一条渲染成「整行黑 + 半行灰」，
          //   另一条渲染成「半行灰 + 整行黑」，看起来就是「减时线粗细不均匀」。
          //   对齐到偶数设备像素后，位图里每条线都是纯黑实心块，缩到成片相位完全相同。
          var ySnap = Math.round(y * S / 2) * 2 / S;
          cx.save();
          cx.beginPath();
          for (var pi2 = 0; pi2 < pts.length; pi2++) {
            var xy = pts[pi2].trim().split(/\s+/);
            // 多边形坐标两种单位都要认：% 按元素宽高换算，px 直接用。
            var px2 = x + (String(xy[0]).indexOf('%') >= 0 ? parseFloat(xy[0]) / 100 * r.width : parseFloat(xy[0]));
            var py2 = ySnap + (String(xy[1]).indexOf('%') >= 0 ? parseFloat(xy[1]) / 100 * r.height : parseFloat(xy[1]));
            if (pi2 === 0) cx.moveTo(px2, py2); else cx.lineTo(px2, py2);
          }
          cx.closePath();
          cx.clip();
          var cm = /rgba?\([^)]+\)|#[0-9a-f]{3,6}/i.exec(cs.boxShadow || '');
          cx.fillStyle = cm ? cm[0] : '#000000';
          cx.fillRect(x, ySnap, r.width, r.height);
          cx.restore();
          continue;
        }

        // 旋转过的普通矩形（简谱弧线的小段）：按 transform 后的四边形画
        if (cs.transform && cs.transform !== 'none') {
          var bgT = cs.backgroundColor || '';
          if (bgT && bgT !== 'rgba(0, 0, 0, 0)' && bgT !== 'transparent') {
            if (jpDrawRotRect(cx, el, cs, ir.left, ir.top)) {
              cx.fillStyle = bgT;
              cx.fill();
              continue;
            }
          }
        }

        // 文字
        var txt = '';
        for (var c2 = 0; c2 < el.childNodes.length; c2++) {
          if (el.childNodes[c2].nodeType === 3) txt += el.childNodes[c2].nodeValue;
        }
        txt = txt.replace(/\s+/g, ' ').trim();
        if (!txt) continue;

        var sc = 1, ms = (el.style.transform || '').match(/scale\(([\d.]+)\)/g);
        if (ms) { for (var mi = 0; mi < ms.length; mi++) sc *= parseFloat(/scale\(([\d.]+)\)/.exec(ms[mi])[1]); }
        var fs = parseFloat(cs.fontSize) * sc;
        if (!isFinite(fs) || fs < 0.8) continue;

        cx.fillStyle = cs.color || '#000000';
        cx.font = (cs.fontWeight || '400') + ' ' + fs.toFixed(2) + 'px ' + cs.fontFamily;
        cx.textBaseline = 'middle';
        var al = (cs.textAlign === 'left') ? 'left' : (cs.textAlign === 'right') ? 'right' : 'center';
        cx.textAlign = al;
        var tx = x + (al === 'center' ? r.width / 2 : al === 'right' ? r.width : 0);
        cx.fillText(txt, tx, y + r.height / 2);
      }

      jpBitmaps[i] = cv;
    }
    try {
      var ok = 0;
      for (var z = 0; z < jpBitmaps.length; z++) if (jpBitmaps[z]) ok++;
      console.log('[导出] 简谱位图 ' + ok + '/' + blocks.length);
    } catch (e) { }
    try { jpRestore(); } catch (eJR) { }
  }

  // 把谱面画到导出画布上：
  //   · 按宽度铺满
  //   · 纵向按「整行」取景，并做缓动，换行时不跳
  //   · 光标框是 DOM 元素、不在 SVG 位图里，这里单独补画
  var exportScrollY = null;

  // 回弹位移：页面上是 tick 里写 translateY(1px)，最近 0.14s 内按下再多 3px，
  // 都是固定像素（不随键高变），这里照抄同样的数值。
  function dipOf(m, t, kbH, held) {
    var d = held ? 1 : 0;
    var st = lastStart[m];
    if (st === undefined) return d;
    var e = t - st;
    if (e < 0 || e > 0.14) return d;
    return 1 + 3 * (1 - e / 0.14);
  }

