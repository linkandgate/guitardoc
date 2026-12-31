/* keyboard 播放引擎拆分件：jp2：MusicXML + SVG 驱动的简谱渲染器
   原文件 assets/keyboard-core.js 行 4035–5945（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ================= jp2：MusicXML + SVG 驱动的简谱渲染器 =================
  // 不再依赖 efData.js。直接解析 MusicXML 的音高/时值/装饰音/连音/多连音，
  // 用 SVG 符头的横向坐标给每个简谱数字定位，做到「数字位置对应五线谱音符位置」。
  // 所有线条/八度点/弧线都用 div{background+clip-path+box-shadow} 画，
  // 数字/标签用文本 span —— 与 shootJianpu 的位图光栅化契约完全兼容。
  var jp2Rich = null;        // 富解析结果 {notes,rests,measures,fifths,beats,beatType}
  var jp2SourceText = '';    // 原始 MusicXML 文本（导出 song.data.js 给播放器重建简谱用）
  var jp2Reg = {};           // si -> {bi, col}，跨行弧线用
  var JP2_NUM_FONT = "'SparksNMN-EOPNumber','Roman',serif";
  var JP2_SYM_FONT = "'Roman','Times New Roman',serif";
  var JPOPT = null;           // 简谱排版微调（页面可选，见 jpOpt）
  // 数字「墨迹」相对「字盒」的位置（× 字号）：字盒 = jp2Text 给的「高=行高=字号」的方框。
  // 新模式下数字统一按 16px 渲染再缩回去（见 jp2Text），字形高约 0.68 字号；
  // 实测（Chrome 实测墨迹盒）墨迹上下缘相对字盒中心为 ∓0.34 字号（正好居中），
  // 墨迹右缘最多比字盒右缘多出 0.04 字号（各数字字宽不同）。
  // 排八度点/减时线/附点时按墨迹算净空，才不会“看起来仍然贴着数字”。
  var JP_INK_TOP = -0.16;   // 墨迹上缘 = 字盒中心 - 0.34 字号
  var JP_INK_BOT = 0.16;    // 墨迹下缘 = 字盒中心 + 0.34 字号
  var JP_INK_RIGHT = 0.05;  // 墨迹右缘最多比字盒右缘多出 0.04 字号（附点从墨迹右缘起算）
  // 新模式的「渲染字号」：浏览器会把小于 12px 的字号强制放大到 12px，
  // 字形会撑出字盒、八度点全部被挤到数字里面。所以统一用 16px 渲染、再按比例缩回去，
  // 字形体例与字号成比例（与正常字体一致）。
  var JP_RENDER_FS = 16;
  // 数字字形「墨迹」的水平偏移（em）：字形的墨迹并不居中于字盒（字体左右边距不对称），
  // 八度点画在字盒中心就会偏到数字的左上角、看起来“贴着数字”。
  // 这里用 canvas 实测当前字形的墨迹位置（按字符缓存），把点对齐到墨迹中心。
  var JP_INKMAP = null;
  var JP_INK_CTX = null;
  var JP_INK_CX_FB = 0.24;   // 实测回退值：墨迹中心偏字盒中心 0.24em
  function jpInkFor(ch) {
    if (!JP_INKMAP) JP_INKMAP = {};
    var hit = JP_INKMAP[ch];
    if (hit) return hit;
    var m = { cx: JP_INK_CX_FB, right: JP_INK_RIGHT };
    try {
      if (!JP_INK_CTX) JP_INK_CTX = document.createElement('canvas').getContext('2d');
      JP_INK_CTX.font = '400 ' + JP_RENDER_FS + 'px ' + JP2_NUM_FONT;
      var t = JP_INK_CTX.measureText(ch);
      var adv = t.width, L = t.actualBoundingBoxLeft, R = t.actualBoundingBoxRight;
      if (adv > 0) {
        // 墨迹中心相对字盒中心的偏移（字形原点 = 字盒中心 - advance/2）
        m.cx = ((R - L) / 2 - adv / 2) / JP_RENDER_FS;
        // 墨迹右缘相对字盒右缘（字盒宽 0.58em → 右缘在中心 +0.29em）
        m.right = R / JP_RENDER_FS - adv / (2 * JP_RENDER_FS) - 0.29;
      }
    } catch (e) { }
    JP_INKMAP[ch] = m;
    return m;
  }

  // 调号文本（1=C / 1=D♭ …）的实际字宽：canvas 实测后按目标字号换算。
  // 调号字号放大到与音符一样大后，留位必须按真实字宽算 ——
  // 原来那个固定的 1.3×字号 是 0.6×字号 时的宽度，字形会越过首个小节线压到第一列音符。
  var JP_KEY_CTX = null;
  function jpKeyWidth(text, fs) {
    try {
      if (!JP_KEY_CTX) JP_KEY_CTX = document.createElement('canvas').getContext('2d');
      JP_KEY_CTX.font = '400 ' + JP_RENDER_FS + 'px ' + JP2_SYM_FONT;
      var w = JP_KEY_CTX.measureText(text).width;
      if (!(w > 0)) return 0;
      return w * fs / JP_RENDER_FS;
    } catch (e) { return 0; }
  }

  // ── 简谱排版微调（可选，默认不启用）────────────────────────────────────
  // 页面在把谱子喂进来之前设 window.KB_JP_OPT = { … } 就能改简谱的字号与
  // 「数字周边留白」；不设这个变量 → 下面所有新算法整段不启用，
  // 简谱排版与以前逐像素一致（视频导出 / 歌曲生成器页面都不受影响）。
  //   scale    : 数字字号倍数（相对原来的 F）。0.62 ≈ 数字墨迹约 1.2 个谱表间距
  //   hiClear  : 高音点下缘 ↔ 数字上缘 的净空（× 字号）
  //   loClear  : 低音点上缘 ↔ 数字下缘 的净空（× 字号）
  //   undClear : 减时线上缘 ↔ 数字下缘 的净空（× 字号）
  //   augClear : 附点（时值点）左缘 ↔ 数字右缘 的净空（× 字号）
  //   lineThMin: 减时线最小粗细（px）
  function jpOpt() {
    var o = null;
    try { o = window.KB_JP_OPT; } catch (e) { o = null; }
    if (!o || typeof o !== 'object') return null;
    function num(k, dflt) { var v = parseFloat(o[k]); return isFinite(v) ? v : dflt; }
    return {
      scale: Math.max(0.25, Math.min(2, num('scale', 1))),
      hiClear: num('hiClear', 0.12),
      loClear: num('loClear', 0.12),
      undClear: num('undClear', 0.10),
      augClear: num('augClear', 0.12),
      lineThMin: num('lineThMin', 0.6),
      uTh: num('uTh', 0)          // 减时线厚度（px）：0 = 按字号自动算
    };
  }

  function jp2KeyAlter(fifths) {
    var map = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
    var sharpOrder = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
    var flatOrder = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
    var i;
    if (fifths > 0) { for (i = 0; i < fifths && i < 7; i++) map[sharpOrder[i]] = 1; }
    else if (fifths < 0) { for (i = 0; i < -fifths && i < 7; i++) map[flatOrder[i]] = -1; }
    return map;
  }

  // 富解析：保留 voice/staff/type/dots/accidental/slur/tuplet/beam/tie/rest/chord/grace。
  // 时间轴逻辑与 parseMusicXML 完全一致（measure 用 0-based 下标 mi，便于和 score.notes 对键）。
  function parseJpXml(text) {
    var doc;
    try { doc = new DOMParser().parseFromString(text, 'text/xml'); } catch (e) { return null; }
    if (!doc || doc.getElementsByTagName('parsererror').length) return null;
    var root = doc.documentElement;
    if (!root) return null;
    var parts = root.getElementsByTagName('part');
    if (!parts.length) return null;
    var notes = [], rests = [], measures = [];
    var gFifths = 0, gBeats = 4, gBeatType = 4, order = 0;
    var STEP_ORDER = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
    for (var pi = 0; pi < parts.length; pi++) {
      var ms = parts[pi].getElementsByTagName('measure');
      var divisions = 1, t = 0;
      var fifths = gFifths, beats = gBeats, beatType = gBeatType;
      for (var mi = 0; mi < ms.length; mi++) {
        var m = ms[mi];
        var mnum = parseInt(m.getAttribute('number'), 10) || (mi + 1);
        var lastOnset = t;
        var attrs = m.getElementsByTagName('attributes')[0];
        if (attrs) {
          var dv = attrs.getElementsByTagName('divisions')[0];
          if (dv && parseFloat(dv.textContent)) divisions = parseFloat(dv.textContent);
          var kf = attrs.getElementsByTagName('fifths')[0];
          if (kf) fifths = parseInt(kf.textContent, 10) || 0;
          var tb = attrs.getElementsByTagName('beats')[0];
          if (tb) beats = parseInt(tb.textContent, 10) || beats;
          var tt = attrs.getElementsByTagName('beat-type')[0];
          if (tt) beatType = parseInt(tt.textContent, 10) || beatType;
        }
        if (pi === 0) {
          measures[mnum] = { fifths: fifths, beats: beats, beatType: beatType };
          if (mi === 0) { gFifths = fifths; gBeats = beats; gBeatType = beatType; }
        }
        var kids = m.childNodes;
        for (var ci = 0; ci < kids.length; ci++) {
          var node = kids[ci];
          if (node.nodeType !== 1) continue;
          var tag = node.tagName;
          if (tag === 'backup') { var bd = node.getElementsByTagName('duration')[0]; if (bd) t -= (parseFloat(bd.textContent) || 0) / divisions; continue; }
          if (tag === 'forward') { var fd = node.getElementsByTagName('duration')[0]; if (fd) t += (parseFloat(fd.textContent) || 0) / divisions; continue; }
          if (tag !== 'note') continue;
          var isChord = !!node.getElementsByTagName('chord')[0];
          var graceEl = node.getElementsByTagName('grace')[0];
          var isGrace = !!graceEl;
          var graceSlash = isGrace && graceEl.getAttribute('slash') === 'yes';
          // 倚音的有效时值（MuseScore tick）：mscx <duration> 覆盖值决定倚音实际占多长
          var graceDur = 0;
          if (isGrace) { var gmd0 = parseFloat(graceEl.getAttribute('mdur')); if (gmd0 > 0) graceDur = gmd0; }
          var isRest = !!node.getElementsByTagName('rest')[0];
          var durEl = node.getElementsByTagName('duration')[0];
          var dur = durEl ? (parseFloat(durEl.textContent) || 0) / divisions : 0;
          var onset = isChord ? lastOnset : t;
          if (!isChord) lastOnset = t;
          var step = 'C', octave = 4, alter = 0;
          var pt = node.getElementsByTagName('pitch')[0];
          if (pt) {
            var st = pt.getElementsByTagName('step')[0]; if (st) step = st.textContent.trim();
            var oc = pt.getElementsByTagName('octave')[0]; if (oc) octave = parseInt(oc.textContent, 10) || 4;
            var al = pt.getElementsByTagName('alter')[0]; if (al) alter = parseFloat(al.textContent) || 0;
          }
          var midi = (octave + 1) * 12 + (STEP_SEMI[step] || 0) + alter;
          var voiceEl = node.getElementsByTagName('voice')[0];
          var voice = voiceEl ? voiceEl.textContent.trim() : '1';
          var staffEl = node.getElementsByTagName('staff')[0];
          var staff = staffEl ? parseInt(staffEl.textContent, 10) : 0;
          var typeEl = node.getElementsByTagName('type')[0];
          var type = typeEl ? typeEl.textContent.trim() : '';
          var dots = node.getElementsByTagName('dot').length;
          var accEl = node.getElementsByTagName('accidental')[0];
          var accidental = accEl ? accEl.textContent.trim() : '';
          var tieStart = false, tieStop = false;
          var tieEls = node.getElementsByTagName('tie');
          if (!tieEls.length) tieEls = node.getElementsByTagName('tied');
          for (var ti = 0; ti < tieEls.length; ti++) {
            var ty = tieEls[ti].getAttribute('type');
            if (ty === 'start') tieStart = true;
            if (ty === 'stop') tieStop = true;
          }
          var slurs = [], tuplets = [], beams = [];
          // 连音数（actual/normal）在 <time-modification>（note 的直接子元素），不在 <tuplet> 元素内。
          var tmEl = node.getElementsByTagName('time-modification')[0];
          var tmActual = 0, tmNormal = 0;
          if (tmEl) {
            var an0 = tmEl.getElementsByTagName('actual-notes')[0];
            var nn0 = tmEl.getElementsByTagName('normal-notes')[0];
            tmActual = an0 ? (parseInt(an0.textContent, 10) || 0) : 0;
            tmNormal = nn0 ? (parseInt(nn0.textContent, 10) || 0) : 0;
          }
          var nots = node.getElementsByTagName('notations')[0];
          if (nots) {
            var sl = nots.getElementsByTagName('slur');
            for (var sli = 0; sli < sl.length; sli++) slurs.push({ number: sl[sli].getAttribute('number') || '1', type: sl[sli].getAttribute('type') || '' });
            var tu = nots.getElementsByTagName('tuplet');
            for (var tui = 0; tui < tu.length; tui++) {
              var an = tu[tui].getElementsByTagName('actual-notes')[0];
              var nn = tu[tui].getElementsByTagName('normal-notes')[0];
              tuplets.push({ number: tu[tui].getAttribute('number') || '1', type: tu[tui].getAttribute('type') || '', actual: an ? (parseInt(an.textContent, 10) || tmActual) : tmActual, normal: nn ? (parseInt(nn.textContent, 10) || tmNormal) : tmNormal });
            }
          }
          var bm = node.getElementsByTagName('beam');
          for (var bmi = 0; bmi < bm.length; bmi++) beams.push({ number: parseInt(bm[bmi].getAttribute('number'), 10) || 1, value: bm[bmi].textContent.trim() });
          var rec = {
            part: pi, measure: mi, mnum: mnum, ts: onset, dur: dur, halfTone: midi,
            step: step, octave: octave, alter: alter, stepOrder: STEP_ORDER[step] || 0,
            voice: voice, staff: staff, type: type, dots: dots, accidental: accidental,
            grace: isGrace, graceSlash: graceSlash, graceDur: graceDur, chord: isChord, rest: isRest,
            tieStart: tieStart, tieStop: tieStop, slurs: slurs, tuplets: tuplets, beams: beams,
            docOrder: order++, si: -1, svgK: -1, col: null,
            // 渲染期填充
            degree: 1, oct: 0, accSign: '', under: 0, dashes: 0, augDots: 0,
            digitX: 0, topExt: 0, botExt: 0
          };
          if (isRest) rests.push(rec); else notes.push(rec);
          if (!isChord) t += dur;
        }
      }
    }
    if (!notes.length) return null;
    return { notes: notes, rests: rests, measures: measures, fifths: gFifths, beats: gBeats, beatType: gBeatType };
  }

  function jp2Prepare(xmlText) {
    jp2Rich = null; jp2Reg = {}; jp2SourceText = xmlText || '';
    if (!xmlText) return;
    try { jp2Rich = parseJpXml(xmlText); } catch (e) { jp2Rich = null; }
  }

  // 把富解析音符和 score.notes（播放/高亮用的权威序列）按多重键消费式配对，拿到 si。
  function jp2LinkSi() {
    if (!jp2Rich || !score || !score.notes) return;
    var map = {}, i;
    for (i = 0; i < score.notes.length; i++) {
      var n = score.notes[i];
      var key = n.part + '|' + n.measure + '|' + n.ts.toFixed(4) + '|' + n.halfTone + '|' + (n.grace ? 1 : 0);
      (map[key] = map[key] || []).push(i);
    }
    var used = {};
    for (i = 0; i < jp2Rich.notes.length; i++) {
      var r = jp2Rich.notes[i];
      var k = r.part + '|' + r.measure + '|' + r.ts.toFixed(4) + '|' + r.halfTone + '|' + (r.grace ? 1 : 0);
      var arr = map[k];
      if (arr) { for (var j = 0; j < arr.length; j++) { if (!used[arr[j]]) { r.si = arr[j]; used[arr[j]] = 1; break; } } }
    }
  }

  // 终止线（细+粗双线）会被当成两条小节线，间距很近的合并成一条。
  function jp2MergeBars(barXs, thr) {
    thr = thr || 30;
    var out = [];
    for (var i = 0; i < barXs.length; i++) {
      if (out.length && barXs[i] - out[out.length - 1] < thr) continue;
      out.push(barXs[i]);
    }
    return out;
  }

  // ---- DOM 小工具（全部内联样式，导出安全）----
  function jp2Div(parent, x, y, w, h, bg) {
    var d = document.createElement('div');
    d.style.cssText = 'position:absolute;left:' + x.toFixed(2) + 'px;top:' + y.toFixed(2) + 'px;width:' + Math.max(0.3, w).toFixed(2) + 'px;height:' + Math.max(0.3, h).toFixed(2) + 'px;background:' + (bg || '#000') + ';';
    parent.appendChild(d);
    return d;
  }
  // 色带：clip-path 多边形 + box-shadow 取色，shootJianpu 能光栅化。
  function jp2Band(parent, x, y, w, h, poly, color) {
    var d = jp2Div(parent, x, y, w, h, color || '#000');
    d.style.clipPath = 'polygon(' + poly + ')';
    d.style.boxShadow = '0 0 0 0 ' + (color || '#000');
    return d;
  }
  // 直线（小节线/增时线/减时线）：矩形色带，shootJianpu 能光栅化。
  function jp2Rule(parent, x, y, w, h, color) {
    return jp2Band(parent, x, y, w, h, '0 0,100% 0,100% 100%,0 100%', color || '#000');
  }
  function jp2Text(parent, x, y, w, h, text, fontPx, fam, color, align, weight) {
    var s = document.createElement('span');
    // 新模式：按固定的「渲染字号」画，再用 transform 缩回到目标字号（
    // transform 不影响布局，所以字盒/小节线 x 位置不变，只是字形真正变小了）。
    var drawFs = fontPx, extra = '';
    if (JPOPT) {
      drawFs = JP_RENDER_FS;
      var sc = fontPx / JP_RENDER_FS;
      extra = 'transform:scale(' + sc.toFixed(5) + ');transform-origin:50% 50%;';
      // 字盒宽度必须按「渲染字号」等比放大：字形在 16px 下宽约 0.59em，比布局字盒(0.58em×布局字号)
      // 宽得多，居中对齐会溢出 → 文字被推到字盒右侧（墨迹中心偏右约 0.2em），
      // 八度点画在字盒中心就会偏到数字的左上角、看起来贴着数字。
      // 这里把字盒放大 1/sc 倍并保持中心不变 → 缩放后字盒回到原宽，墨迹也回到中心。
      var wEl = w / sc;
      x = x + w / 2 - wEl / 2;
      w = wEl;
    }
    s.style.cssText = 'position:absolute;left:' + x.toFixed(2) + 'px;top:' + y.toFixed(2) + 'px;width:' + w.toFixed(2) + 'px;height:' + h.toFixed(2) + 'px;line-height:' + h.toFixed(2) + 'px;font-size:' + drawFs.toFixed(2) + 'px;font-family:' + (fam || JP2_NUM_FONT) + ';color:' + (color || '#000') + ';text-align:' + (align || 'center') + ';font-weight:' + (weight || '400') + ';white-space:nowrap;overflow:visible;' + extra;
    s.textContent = text;
    parent.appendChild(s);
    return s;
  }
  // 拍号分数式：分子（上）+ 横线（中）+ 分母（下），整体以 cy 为中心竖直居中（需求 m01986：分子分母间横线、间距合适）
  function jp2TimeSig(parent, left, cy, w, fs, beats, beatType) {
    var gap = 0.30 * fs;                       // 分子/分母与横线的间距（需求 m02038：加大间距）
    var barTh = Math.max(1, 0.07 * fs);        // 横线粗细
    jp2Text(parent, left, cy - gap - fs, w, fs, String(beats), fs, JP2_NUM_FONT, '#000', 'center');
    jp2Rule(parent, left, cy - barTh / 2, w, barTh, '#000');
    jp2Text(parent, left, cy + gap, w, fs, String(beatType), fs, JP2_NUM_FONT, '#000', 'center');
  }
  // 弧线（延音线 tie / 连奏线 slur）：画成「弧线层 SVG」里的一条路径。
  // 形状照抄五线谱 MuseEncore 刻版的 tie：一条三次贝塞尔（上沿）+ 一条回程的三次贝塞尔（下沿），
  // 控制点固定落在跨度的 1/5 与 4/5 处（实测刻版 88 条 tie 的控制点比例恒为 0.200），
  // 两条曲线在两端交于同一点 → 两端收尖；中点最厚、沿弧厚度基本不变
  // （实测刻版：中点厚度 = 0.75 × 两条曲线的控制点间距 ≈ 5.95 单位，谱表间距 24.8 单位）。
  // 为什么不用 div+clip-path、也不用一串旋转小矩形：
  //   · div+clip-path：html2canvas（导出 PDF 的光栅器）完全忽略 clip-path，
  //     多边形会被整块填成包围盒实心矩形（页面上是一条粗黑带）；
  //   · 一串旋转小矩形：屏幕上是「撕扯」的折线段，不够像五线谱那种平滑弧线；
  //   · 内联 SVG：真正的矢量曲线，html2canvas（导出 PDF）与 shootJianpu（导出视频）
  //     两条光栅链路上都能正确还原。
  function jp2Arc(inner, x0, y0, x1, y1, apexY, th, color) {
    var svg = inner.__jp2arcSvg;
    if (!svg) {
      var box = inner.__jp2arcBox || { w: 200, h: 60 };
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      svg.setAttribute('width', box.w.toFixed(2));
      svg.setAttribute('height', box.h.toFixed(2));
      svg.setAttribute('viewBox', '0 0 ' + box.w.toFixed(2) + ' ' + box.h.toFixed(2));
      // 必须绝对定位在 0,0：html2canvas 只把「静态定位」的 SVG 画在父容器原点，
      // 绝对定位且带偏移的 SVG 会被整条丢掉（实测）。
      svg.style.cssText = 'position:absolute;left:0;top:0;overflow:visible;pointer-events:none;';
      inner.appendChild(svg);
      inner.__jp2arcSvg = svg;
    }
    var thMax = Math.max(0.9, th * 2.6);          // 中点最大厚度
    var s = x1 - x0;
    var d = (8 * apexY - 7 * y0 - y1) / 6;        // 上沿控制点的纵向偏移（令弧顶正好落在 apexY）
    var dd = thMax / 0.75;                        // 两条曲线的控制点间距 → 中点厚度 = 0.75×dd
    var c1x = x0 + 0.2 * s, c2x = x0 + 0.8 * s;
    var c1y = y0 + d, c2y = y0 + d;
    var c3x = x0 + 0.8 * s, c4x = x0 + 0.2 * s;
    var c3y = y0 + d + dd, c4y = y0 + d + dd;
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d',
      'M' + x0.toFixed(2) + ' ' + y0.toFixed(2) +
      'C' + c1x.toFixed(2) + ' ' + c1y.toFixed(2) + ' ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2) +
      ' ' + x1.toFixed(2) + ' ' + y1.toFixed(2) +
      'C' + c3x.toFixed(2) + ' ' + c3y.toFixed(2) + ' ' + c4x.toFixed(2) + ' ' + c4y.toFixed(2) +
      ' ' + x0.toFixed(2) + ' ' + y0.toFixed(2) + 'Z');
    path.setAttribute('fill', color || '#000');
    path.setAttribute('fill-rule', 'evenodd');
    svg.appendChild(path);
    return path;
  }

  // 时值 → 减时线数 / 增时线数
  function jp2Duration(rec) {
    var t = rec.type;
    var under = 0, dashes = 0;
    if (t === 'whole') dashes = 3;
    else if (t === 'half') dashes = 1;
    else if (t === 'eighth') under = 1;
    else if (t === '16th') under = 2;
    else if (t === '32nd') under = 3;
    else if (t === '64th') under = 4;
    else if (t === 'breve') dashes = 7;
    else {
      // 没有 type 时按 dur 兜底
      var d = rec.dur;
      if (d >= 3.5) dashes = 3; else if (d >= 1.5) dashes = 1;
      else if (d >= 0.75) under = 0; else if (d >= 0.375) under = 1;
      else if (d >= 0.1875) under = 2; else under = 3;
    }
    rec.under = under; rec.dashes = dashes; rec.augDots = rec.dots || 0;
  }

  // 音高 → 简谱数字 / 八度点 / 临时记号
  function jp2Pitch(rec, fifths) {
    var tonicName = KEY_NAMES[(fifths + 7) % 15] || 'C';
    var tonicStep = tonicName.charAt(0);
    var tonicAlter = tonicName.length > 1 ? (tonicName.charAt(1) === '#' ? 1 : -1) : 0;
    var STEP_ORDER = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
    var tonicIdx = 4 * 7 + STEP_ORDER[tonicStep];
    var noteIdx = rec.octave * 7 + rec.stepOrder;
    var diff = noteIdx - tonicIdx;
    var oct = Math.floor(diff / 7);
    var degree = ((diff % 7) + 7) % 7 + 1;
    rec.degree = degree; rec.oct = oct;
    var keyAlter = jp2KeyAlter(fifths);
    var acc = rec.accidental;
    var sign = '';
    if (acc === 'natural') sign = '♮';
    else if (acc === 'sharp') sign = '♯';
    else if (acc === 'flat') sign = '♭';
    else if (acc === 'double-sharp') sign = '×';
    else if (acc === 'flat-flat') sign = '♭♭';
    else if (acc === 'natural-sharp') sign = '♮♯';
    else if (acc === 'natural-flat') sign = '♮♭';
    else {
      var d = rec.alter - (keyAlter[rec.step] || 0);
      if (d > 0) sign = d === 2 ? '×' : new Array(d + 1).join('♯');
      else if (d < 0) sign = new Array(-d + 1).join('♭');
    }
    rec.accSign = sign;
  }

  // 主入口：给每个五线谱块建一行简谱。在 buildFlow 的 noteFrom/noteTo 之后调用。
  function buildJp2Rows(groupW) {
    if (!jp2Rich || !score || !blocks || !blocks.length) return false;
    jp2LinkSi();
    jp2Reg = {};
    var HORIZ = !!window.KB_HORIZ;
    var padX = HORIZ ? 8 : 10;
    // 简谱排版微调（页面可选）：不设 window.KB_JP_OPT = 原样不变
    JPOPT = jpOpt();
    var F = Math.max(9, Math.min(30, groupW * 0.026));
    if (JPOPT) F = Math.max(9 * JPOPT.scale, F * JPOPT.scale);
    var sx = groupW / (blocks[0].vbW || groupW);
    var okCount = 0;
    // 第一遍：给每块分配小节、把 XML 音符/休止 zip 到 SVG 符头，建列。
    var M = 0, i;
    for (i = 0; i < jp2Rich.notes.length; i++) if (jp2Rich.notes[i].mnum > M) M = jp2Rich.notes[i].mnum;
    for (i = 0; i < jp2Rich.rests.length; i++) if (jp2Rich.rests[i].mnum > M) M = jp2Rich.rests[i].mnum;
    // 每块合并后的小节线数 → 小节数。
    // 双小节线（转调/变拍/反复/终止）的两条线间距可达 ~135，固定阈值 30 合并不掉 →
    // 小节数虚高、与 XML 小节数 M 不等 → 退化成按音数 DP 分配，会漏掉每行末尾小节（如第 4 小节）。
    // 这里从小到大试合并阈值，用「合并后总小节数 == M」校验，取首个吻合者（真实小节间距通常 >300，不会被误并）。
    var thrCandidates = [30, 80, 150, 220, 320];
    var blkBars = [], totalMeasures = 0, prevBB = null, prevTM = 0;
    for (var ti = 0; ti < thrCandidates.length; ti++) {
      var thr = thrCandidates[ti];
      var bb = [], tm = 0;
      for (i = 0; i < blocks.length; i++) {
        var mb = jp2MergeBars(blocks[i].barXs || [], thr);
        bb.push(mb);
        tm += Math.max(1, mb.length - 1);
      }
      if (tm === M) { blkBars = bb; totalMeasures = tm; break; }
      if (tm < M) { blkBars = prevBB || bb; totalMeasures = prevTM || tm; break; } // 阈值过大并掉了真实小节，回退上一档
      prevBB = bb; prevTM = tm; blkBars = bb; totalMeasures = tm;
    }
    var sequential = (totalMeasures === M);
    var mStart = 1;
    for (i = 0; i < blocks.length; i++) {
      var blk = blocks[i];
      var bars = blkBars[i];
      var nMeas = Math.max(1, bars.length - 1);
      var m0, m1;
      if (sequential) { m0 = mStart; m1 = mStart + nMeas - 1; mStart = m1 + 1; }
      else { m0 = (blk.mFrom || 0) + 1; m1 = blk.mTo || m0; }
      blk.jp2m0 = m0; blk.jp2m1 = m1;
      jp2MapBlock(blk, i, bars, m0, m1, sx, groupW);
    }
    // 第二遍：渲染每行（需要 jp2Reg 已建好，跨行弧线才能找到伙伴）。
    for (i = 0; i < blocks.length; i++) {
      var b2 = blocks[i];
      if (!b2.jp2cols || !b2.jp2cols.length) { continue; }
      jp2RenderRow(b2, i, groupW, F, sx, padX, HORIZ);
      okCount++;
    }
    // 用精确映射覆盖 svgScoreMap / svgToScore。
    var map = [], inv = [], si;
    for (si = 0; si < score.notes.length; si++) map[si] = -1;
    for (i = 0; i < jp2Rich.notes.length; i++) {
      var r = jp2Rich.notes[i];
      if (r.si >= 0 && r.svgK >= 0) { map[r.si] = r.svgK; if (inv[r.svgK] === undefined) inv[r.svgK] = r.si; }
    }
    var filled = 0;
    for (si = 0; si < map.length; si++) if (map[si] >= 0) filled++;
    if (filled > score.notes.length * 0.5) { svgScoreMap = map; svgToScore = inv; }
    return okCount > 0;
  }

  // ---------- 从刻版 SVG 里读符杠（五线谱上真正连着的音符） ----------
  // 简谱的减时线（八分一条、十六分两条）要跟着五线谱的符杠连成一条：
  // 「符尾相连 → 减时线不断开连接两个数字」，并且按「从上到下」逐层对应：
  //   第 1 层（最外层/离符头最远的符杠，即主符杠）= 第一条减时线；
  //   第 2 层（贴近符头的副符杠）= 第二条减时线；以此类推（三十二分 3 条…）。
  // 例：前八分 + 后十六分（或前十六 + 后八分）：
  //   第 1 层符杠同时连着两个音 → 第一条减时线把两个数字连起来；
  //   第 2 层只挂在十六分音符的符干上（半截短杠）→ 第二条线只画在十六分音符下面。
  //
  // .mscx 里不存符杠（MuseScore 是刻版时才算的），所以从刻版出来的 SVG 上读：
  //   · .Beam 是每层符杠的一段（polygon），bbox 就是它的墨迹范围；
  //   · .Stem 是符干（polyline），一头连符头、一头连符杠。
  // 这里按「符杠 ↔ 符干 ↔ 符头」逐级配对，而不是按 x 区间粗暴覆盖：
  //   · 不会把上下两个谱表的符杠配到对方音符上，也不会跨小节乱配；
  //   · 四分/二分/全音符只有符干、没有符杠 → 永远不会被划上减时线；
  //   · 同一根符干上的和弦符头（同 x 叠置）会一起拿到这几层符杠。
  // 同一音符命中多条符杠时，按「离符头从远到近」排层级（最远的=1 级主符杠，其次=2 级）。
  function svgBeamGroups(svg, vbTop, sysH) {
    var out = [];
    if (!svg || !svg.querySelectorAll) return out;
    var hasWin = (typeof vbTop === 'number' && typeof sysH === 'number');
    var winTop = hasWin ? vbTop - 2 : -Infinity;
    var winBot = hasWin ? vbTop + sysH + 2 : Infinity;
    function inWin(y0, y1) { return !(y1 < winTop || y0 > winBot); }
    var i, j, k;
    // 符头（页面克隆件里 .Note 已按本系统裁剪过）
    var notes = [];
    var nEls = svg.querySelectorAll('.Note');
    for (i = 0; i < nEls.length; i++) {
      var el = nEls[i];
      var mm = /matrix\(([^)]+)\)/.exec(el.getAttribute('transform') || '');
      if (!mm) continue;
      var p = mm[1].split(',').map(parseFloat);
      var bb = null;
      try { bb = el.getBBox(); } catch (e0) { }
      if (!bb || !bb.width) continue;
      var a = p[0], X = p[4], Y = p[5];
      var ncy = Y + a * (bb.y + bb.height / 2);
      if (!inWin(ncy, ncy)) continue;
      notes.push({
        el: el, a: a, cy: ncy,
        left: X + a * bb.x, right: X + a * (bb.x + bb.width),
        cx: X + a * (bb.x + bb.width / 2)
      });
    }
    if (!notes.length) return out;
    // 本系统范围内的符杠
    var beams = [];
    var bEls = svg.querySelectorAll('.Beam');
    for (j = 0; j < bEls.length; j++) {
      var bbb = null;
      try { bbb = bEls[j].getBBox(); } catch (e1) { }
      if (!bbb || !bbb.width) continue;
      if (!inWin(bbb.y, bbb.y + bbb.height)) continue;
      beams.push({ el: bEls[j], x0: bbb.x, x1: bbb.x + bbb.width, y0: bbb.y, y1: bbb.y + bbb.height, cy: bbb.y + bbb.height / 2, notes: [] });
    }
    if (!beams.length) return out;
    // 符干（本系统范围内的）
    var stems = [];
    var sEls = svg.querySelectorAll('.Stem');
    for (j = 0; j < sEls.length; j++) {
      var sbb = null;
      try { sbb = sEls[j].getBBox(); } catch (e2) { }
      if (!sbb) continue;
      if (!inWin(sbb.y, sbb.y + sbb.height)) continue;
      stems.push({ x: sbb.x + sbb.width / 2, y0: sbb.y, y1: sbb.y + sbb.height });
    }
    var usedStems = false;
    if (stems.length) {
      // 1) 符干 ↔ 符头：符干 x 在符头左右缘范围内，符头纵向位置落在符干高度范围附近
      for (j = 0; j < stems.length; j++) {
        var st = stems[j], mine = [];
        for (i = 0; i < notes.length; i++) {
          var nt = notes[i];
          if (st.x >= nt.left - 3 && st.x <= nt.right + 3 && nt.cy >= st.y0 - 7 && nt.cy <= st.y1 + 7) mine.push(nt);
        }
        st.notes = mine;
      }
      // 2) 符杠 ↔ 符干：符杠横向覆盖符干 x，且纵向范围与符干相交（符干会穿过内层符杠）
      for (j = 0; j < beams.length; j++) {
        var bm = beams[j];
        for (i = 0; i < stems.length; i++) {
          var st2 = stems[i];
          if (!st2.notes.length) continue;
          if (st2.x >= bm.x0 - 4 && st2.x <= bm.x1 + 4 && st2.y0 <= bm.y1 + 4 && st2.y1 >= bm.y0 - 4) {
            for (k = 0; k < st2.notes.length; k++) {
              if (bm.notes.indexOf(st2.notes[k]) < 0) bm.notes.push(st2.notes[k]);
            }
          }
        }
      }
      usedStems = true;
    }
    if (!usedStems) {
      // 兜底：极少数旧格式 SVG 没有 .Stem，仍按「符头边缘落在符杠 x 区间内」匹配
      for (j = 0; j < beams.length; j++) {
        var bm0 = beams[j];
        for (i = 0; i < notes.length; i++) {
          var nt0 = notes[i], tol = 6 * nt0.a + 2;
          var onL = (nt0.left >= bm0.x0 - tol && nt0.left <= bm0.x1 + tol);
          var onR = (nt0.right >= bm0.x0 - tol && nt0.right <= bm0.x1 + tol);
          if (!onL && !onR) continue;
          if (Math.abs(bm0.cy - nt0.cy) > 300) continue;
          bm0.notes.push(nt0);
        }
      }
    }
    // 3) 每个符头命中的符杠按「离符头从远到近」编号 1..k，归入各符杠的层级桶
    var anyHit = false;
    for (j = 0; j < beams.length; j++) {
      var bmj = beams[j];
      for (k = 0; k < bmj.notes.length; k++) {
        var hitN = bmj.notes[k];
        (hitN.hits = hitN.hits || []).push({ bj: j, dist: Math.abs(bmj.cy - hitN.cy) });
        anyHit = true;
      }
    }
    if (!anyHit) return out;
    for (i = 0; i < notes.length; i++) {
      var nn = notes[i];
      if (!nn.hits || !nn.hits.length) continue;
      nn.hits.sort(function (p2, q2) { return q2.dist - p2.dist; });
      for (k = 0; k < nn.hits.length; k++) {
        var bk = beams[nn.hits[k].bj];
        bk.lv = bk.lv || {};
        (bk.lv[k + 1] = bk.lv[k + 1] || []).push(nn);
      }
    }
    // 4) 逐条符杠出组：同层里至少连着 2 个符头才算「连成一条」；
    //    只连着 1 个符头的半截符杠（十六分音符的短杠）不出组，由单音减时线兜底画在数字正下方。
    for (j = 0; j < beams.length; j++) {
      var lvs = beams[j].lv;
      if (!lvs) continue;
      for (var L in lvs) {
        var arr = lvs[L];
        if (arr.length < 2) continue;
        arr.sort(function (p3, q3) { return p3.cx - q3.cx; });
        var els = [];
        for (i = 0; i < arr.length; i++) els.push(arr[i].el);
        out.push({ level: parseInt(L, 10), notes: els });
      }
    }
    return out;
  }

  // 把一块的 XML 音符/休止按小节 zip 到 SVG 符头，并建简谱列。
  function jp2MapBlock(blk, bi, bars, m0, m1, sx, groupW) {
    var vbTop = blk.vbTop, sysH = blk.sysH;
    var cropLeft = blk.vbLeft;
    // SVG 符头（含 grace）
    // 符头中心取「墨迹中心」：直接用 <use> 的 bbox 中心（bbox 是引用字形在自己坐标系里的
    // 外接框，中心即墨迹中心；再乘 a 缩放、加 x 平移，就是符头在谱面上的中心）。
    // 不能写死 x + 16.25*a：那是 OSMD 那套 SVG 的符头字形坐标（字形宽 32.5、中心 16.25），
    // 而 MuseEncore 刻版的字形坐标系大 10 倍（同一个字形宽 325、中心 162.5），
    // 写死 16.25 会让简谱数字落在符头的左边缘上，比符头中心偏左 2~3px，看着没对齐。
    function noteHeadCx(el2, X2, a2) {
      try {
        if (el2.getBBox) {
          var bb = el2.getBBox();
          if (bb && bb.width > 0.5) return X2 + a2 * (bb.x + bb.width / 2);
        }
      } catch (e) { }
      return X2 + 16.25 * a2;
    }
    // 谱表分组：刻版 SVG 的 <polyline class="StaffLines"> 每 5 条线 = 一个谱表。
    // 一行（块）里上下两个谱表 = 两个声部（part 0 在上、part 1 在下）。
    // 符头按 y 落到哪个谱表 → 它属于哪个声部。后面配对时必须按声部分组后再 zip：
    // 同一拍上两个声部的符头 x 相同（下谱表符头在上谱表符头正下方），
    // 若把两个声部混在一起按序号 zip，第 2 个音符就会配到另一个声部的符头上，
    // 简谱里两个数字挤到同一列（重叠），且音高与位置全部对调。
    // 注意：一个 SVG 可能含多行谱表，必须只取本块 y 范围（vbTop..vbTop+sysH）内的谱表，
    // 再按自上而下重新编号 0..n-1，才能和 MusicXML 的 part 序号对上。
    var staffBands = [];
    try {
      var slEls = blk.svg.querySelectorAll('.StaffLines');
      var slYs = [];
      for (i = 0; i < slEls.length; i++) {
        var slPts = (slEls[i].getAttribute('points') || '').trim().split(/\s+/)[0].split(',');
        if (slPts.length >= 2) { var slY = parseFloat(slPts[1]); if (!isNaN(slY)) slYs.push(slY); }
      }
      slYs.sort(function (a, b) { return a - b; });
      var slUniq = [];
      for (i = 0; i < slYs.length; i++) if (!slUniq.length || slYs[i] - slUniq[slUniq.length - 1] > 0.5) slUniq.push(slYs[i]);
      var slGroups = [];
      for (i = 0; i < slUniq.length; i++) {
        var slLast = slGroups.length ? slGroups[slGroups.length - 1][slGroups[slGroups.length - 1].length - 1] : -1e9;
        if (slGroups.length && slUniq[i] - slLast <= 40) slGroups[slGroups.length - 1].push(slUniq[i]);
        else slGroups.push([slUniq[i]]);
      }
      for (i = 0; i < slGroups.length; i++) {
        var sg = slGroups[i];
        if (sg[0] >= vbTop - 1 && sg[sg.length - 1] <= vbTop + sysH + 1) staffBands.push(sg);
      }
    } catch (eSl) { staffBands = []; }
    // 符头 → 谱表序号（= 声部）。加线音会超出谱表上下边界，按最近谱表归属。
    function staffOfY(Y) {
      if (!staffBands.length) return -1;
      var bi = -1, bd = 1e9;
      for (var s = 0; s < staffBands.length; s++) {
        var g = staffBands[s];
        var c = (g[0] + g[g.length - 1]) / 2;
        var d = Math.abs(Y - c);
        if (d < bd) { bd = d; bi = s; }
      }
      return bi;
    }
    var svgNotes = [];
    var noteEls = blk.svg.querySelectorAll('.Note');
    for (var i = 0; i < noteEls.length; i++) {
      var el = noteEls[i];
      var tr = el.getAttribute('transform') || '';
      var mm = /matrix\(([^)]+)\)/.exec(tr);
      var a = 1, X = 0, Y = 0;
      if (mm) { var p = mm[1].split(',').map(parseFloat); a = p[0]; X = p[4]; Y = p[5]; }
      else { var xy = matrixXY(el); X = xy.x; Y = xy.y; }
      if (Y < vbTop - 1 || Y > vbTop + sysH + 1) continue;
      svgNotes.push({ el: el, x: X, y: Y, a: a, cx: noteHeadCx(el, X, a), grace: false, staff: staffOfY(Y) });
    }
    // 装饰音的判定：不能写死「符头缩放 < 0.8」。
    // OSMD 那种导出的谱面符头缩放约等于 1，写死阈值没问题；
    // 但 MuseScore 刻版（MuseEncore）的谱面符头缩放只有 0.0992，
    // 写死阈值会把所有符头都当成装饰音 → 简谱数字配不上符头，
    // 只能按小节比例摆位、和谱面对不齐。
    // 改成「相对本行最常见的符头缩放」判断：老格式（缩放≈1）行为不变。
    var aCount = {}, aBest = 0, aBestN = 0, ak;
    for (i = 0; i < svgNotes.length; i++) {
      ak = svgNotes[i].a.toFixed(4);
      aCount[ak] = (aCount[ak] || 0) + 1;
    }
    for (ak in aCount) if (aCount[ak] > aBestN) { aBestN = aCount[ak]; aBest = parseFloat(ak); }
    var aLimit = aBest ? aBest * 0.8 : 0.8;
    for (i = 0; i < svgNotes.length; i++) svgNotes[i].grace = svgNotes[i].a < aLimit;
    svgNotes.sort(function (p, q) { return Math.abs(p.x - q.x) > 3 ? p.x - q.x : q.y - p.y; });
    // SVG 休止
    var svgRests = [];
    var restEls = blk.svg.querySelectorAll('.Rest');
    for (i = 0; i < restEls.length; i++) {
      var rel = restEls[i];
      var rxy = matrixXY(rel);
      if (rxy.y < vbTop - 1 || rxy.y > vbTop + sysH + 1) continue;
      svgRests.push({ el: rel, x: rxy.x, y: rxy.y, cx: rxy.x + 10 });
    }
    svgRests.sort(function (p, q) { return p.x - q.x; });
    // 按小节分箱
    function binOf(cx) {
      var jj = 0;
      for (var q = 1; q < bars.length; q++) { if (cx >= bars[q] - 1) jj = q; }
      return Math.min(jj, Math.max(0, bars.length - 2));
    }
    var noteBins = [], restBins = [], b;
    for (b = 0; b < Math.max(1, bars.length - 1); b++) { noteBins.push([]); restBins.push([]); }
    for (i = 0; i < svgNotes.length; i++) { var nb = binOf(svgNotes[i].cx); if (noteBins[nb]) noteBins[nb].push(svgNotes[i]); }
    for (i = 0; i < svgRests.length; i++) { var rb = binOf(svgRests[i].cx); if (restBins[rb]) restBins[rb].push(svgRests[i]); }
    // 本块的 XML 音符/休止（按 mnum 过滤）
    var xmlNotes = [], xmlRests = [];
    for (i = 0; i < jp2Rich.notes.length; i++) { var rn = jp2Rich.notes[i]; if (rn.mnum >= m0 && rn.mnum <= m1) xmlNotes.push(rn); }
    for (i = 0; i < jp2Rich.rests.length; i++) { var rr = jp2Rich.rests[i]; if (rr.mnum >= m0 && rr.mnum <= m1) xmlRests.push(rr); }
    // 谱表归属校正（容量约束）：
    // 纯几何「就近判谱表」会误判加线音 —— 下方谱表上的高音（如 G#4 在下谱表上方 3 条加线）
    // 离上谱表的中心反而更近，会被划到上谱表 → 符头声部错配，简谱音高与位置全部对调。
    // MusicXML 里每个声部在本块的音符数是确定的，用它做容量约束：
    // 每个谱表分到的符头数必须等于对应声部在本块的音符数。
    // 校正时挑「改判代价最小」的符头迁移（代价 = 到两谱表中心的距离差），
    // 代价最小的那批正是卡在两谱表中间的加线音。
    (function repairStaffAssign() {
      if (!staffBands.length || !xmlNotes.length) return;
      var need = {}, ri, s2;
      for (ri = 0; ri < xmlNotes.length; ri++) need[xmlNotes[ri].part] = (need[xmlNotes[ri].part] || 0) + 1;
      var partIdx = Object.keys(need).map(Number).sort(function (a, b) { return a - b; });
      if (partIdx.length !== staffBands.length) return;    // 谱表数与声部数对不上 → 不校正
      var totalNeed = 0;
      for (ri = 0; ri < partIdx.length; ri++) totalNeed += need[partIdx[ri]];
      if (totalNeed !== svgNotes.length) return;          // 符头总数与音符总数不等 → 不校正
      var centers = [];
      for (ri = 0; ri < staffBands.length; ri++) {
        var gg = staffBands[ri];
        centers.push((gg[0] + gg[gg.length - 1]) / 2);
      }
      var needByStaff = {};
      // 谱表自上而下 = 声部自小到大（part 0 在上谱表、part 1 在下谱表）
      for (ri = 0; ri < partIdx.length; ri++) needByStaff[ri] = need[partIdx[ri]];
      var cur = {};
      for (ri = 0; ri < svgNotes.length; ri++) { var st0 = svgNotes[ri].staff; cur[st0] = (cur[st0] || 0) + 1; }
      for (var guard = 0; guard < svgNotes.length * 2; guard++) {
        var over = -1, under = -1;
        for (s2 = 0; s2 < staffBands.length; s2++) if ((cur[s2] || 0) > (needByStaff[s2] || 0)) { over = s2; break; }
        if (over < 0) break;
        for (s2 = 0; s2 < staffBands.length; s2++) if ((cur[s2] || 0) < (needByStaff[s2] || 0)) { under = s2; break; }
        if (under < 0) break;
        var best = -1, bestDelta = Infinity;
        for (ri = 0; ri < svgNotes.length; ri++) {
          var nn = svgNotes[ri];
          if (nn.staff !== over) continue;
          var dl = Math.abs(nn.y - centers[under]) - Math.abs(nn.y - centers[over]);
          if (dl < bestDelta) { bestDelta = dl; best = ri; }
        }
        if (best < 0) break;
        svgNotes[best].staff = under;
        cur[over]--; cur[under] = (cur[under] || 0) + 1;
      }
    })();
    // 小节内排序：ts, grace 优先, 装饰音保留书写顺序, 主音音高升序, part 降序, docOrder
    // 装饰音不能按音高重排：MusicXML 书写顺序 = 谱面左右顺序 = 官方发声顺序
    // （如 73→72 的下行倚音组，按音高排会整组反过来）。这里按下标 zip 到 SVG 符头，
    // 顺序一旦反了，两个倚音的音高与位置就会对调（简谱里数字左右次序也跟着颠倒）。
    function noteCmp(p, q) {
      if (p.ts !== q.ts) return p.ts - q.ts;
      if (p.grace !== q.grace) return p.grace ? -1 : 1;
      if (p.grace) { if (p.part !== q.part) return q.part - p.part; return p.docOrder - q.docOrder; }
      if (p.halfTone !== q.halfTone) return p.halfTone - q.halfTone;
      if (p.part !== q.part) return q.part - p.part;
      return p.docOrder - q.docOrder;
    }
    var cols = [];
    var measCount = Math.max(1, bars.length - 1);
    for (b = 0; b < measCount; b++) {
      var mnum = m0 + b;
      var xn = xmlNotes.filter(function (r) { return r.mnum === mnum; }).sort(noteCmp);
      var sn = noteBins[b] || [];
      // 配对必须按声部分组：
      // 同一拍上两个声部的符头 x 相同（下谱表符头在上谱表符头正下方），
      // 两个声部混在一起按序号 zip 会整体错位一格 —— 简谱里两个数字挤到同一列（重叠），
      // 且音高与位置全部对调。先按声部拆开，各声部内部再按 grace 拆开配对。
      // 声部判定：XML 的 part 序号 ↔ SVG 的谱表组序号（同一行里上下两个谱表 = 一个 part）。
      var snByPart = {}, xnByPart = {};
      var snUseStaff = true;
      for (i = 0; i < sn.length; i++) {
        var sStaff = sn[i].staff;
        if (sStaff < 0) { snUseStaff = false; break; }
        var sPart = sStaff;                  // 块内谱表序号 = 声部序号（自上而下）
        (snByPart[sPart] = snByPart[sPart] || []).push(sn[i]);
      }
      if (snUseStaff) {
        for (i = 0; i < xn.length; i++) (xnByPart[xn[i].part] = xnByPart[xn[i].part] || []).push(xn[i]);
      } else {
        // 谱表信息不可用（老格式 SVG）→ 退回单组，保持原有行为
        snByPart = { 0: sn };
        xnByPart = { 0: xn };
      }
      var partKeys = Object.keys(snByPart).sort(function (a, b) { return a - b; });
      for (i = 0; i < partKeys.length; i++) {
        var pk = partKeys[i];
        var xnP = xnByPart[pk] || [], snP = snByPart[pk];
        // 装饰音与正常音分别配对：SVG 里装饰符头刻在节拍左侧（x 最小），
        // 而 XML 排序后装饰音未必排在最前（如低音和弦先于高音装饰音），
        // 直接按序号 zip 会把装饰音错配到正常符头、低音错配到装饰符头，
        // 导致简谱装饰音列与主音列重叠。按 grace 标志拆成两组各自 zip 即可对齐。
        var xnG = [], xnR = [], snG = [], snR = [];
        for (var xi = 0; xi < xnP.length; xi++) (xnP[xi].grace ? xnG : xnR).push(xnP[xi]);
        for (var si = 0; si < snP.length; si++) (snP[si].grace ? snG : snR).push(snP[si]);
        zipPair(xnG, snG);
        zipPair(xnR, snR);
      }
      function zipPair(xa, sa) {
        var c = Math.min(xa.length, sa.length), j;
        for (j = 0; j < c; j++) {
          xa[j].svgK = svgFlatIndexOf(blk, sa[j].el);
          xa[j].svgCx = sa[j].cx;
          xa[j].svgGrace = sa[j].grace;
          xa[j]._svgEl = sa[j].el;            // 符杠分组时要用（找它被哪条符杠连着）
        }
        // 若 XML 比 SVG 多（罕见），多出的用比例兜底定位
        for (j = c; j < xa.length; j++) {
          xa[j]._svgEl = null;
          var frac = xa.length > 1 ? j / (xa.length - 1) : 0.5;
          var bx0 = bars[b] || cropLeft, bx1 = bars[b + 1] || (cropLeft + blk.vbW);
          xa[j].svgCx = bx0 + (bx1 - bx0) * (0.15 + 0.7 * frac);
          xa[j].svgK = -1;
        }
      }
      var xr = xmlRests.filter(function (r) { return r.mnum === mnum; }).sort(function (p, q) { return p.ts - q.ts || p.docOrder - q.docOrder; });
      var sr = restBins[b] || [];
      for (i = 0; i < xr.length; i++) {
        if (i < sr.length) { xr[i].svgCx = sr[i].cx; xr[i].svgK = -1; }
        else { var bx0r = bars[b] || cropLeft, bx1r = bars[b + 1] || (cropLeft + blk.vbW); xr[i].svgCx = (bx0r + bx1r) / 2; }
      }
    }
    // 符杠 → 简谱减时线连成一条（与五线谱一致）：
    // 被同一条符杠连着的音符，标成 begin/continue/end，减时线渲染器就会
    // 把这一组的数字用一条不断的线连起来（而不是每个数字各画一条）。
    // 同一条符杠只标「需要这一层减时线」的音符：全/二分/四分音符 under=0、
    // 八分 under=1、十六分 under=2…… 所以第 2 层符杠只落到十六分及更短的音符上
    //（前八分后十六分：第 1 层连两个音、第 2 层只标十六分音符）。
    // 一个音符可以同时入多组（如十六分音符同时在第 1 层主符杠组和第 2 层副符杠组），
    // 所以这里是「按层追加」而不是整组覆盖 rr.beams。
    for (var tq = 0; tq < xmlNotes.length; tq++) jp2Duration(xmlNotes[tq]);
    var beamGid = 0;
    var beamGroups = svgBeamGroups(blk.svg, vbTop, sysH);
    for (var bg = 0; bg < beamGroups.length; bg++) {
      var grp = beamGroups[bg], brecs = [], q, z;
      for (q = 0; q < grp.notes.length; q++) {
        for (z = 0; z < xmlNotes.length; z++) {
          if (xmlNotes[z]._svgEl !== grp.notes[q]) continue;
          var cand = xmlNotes[z];
          if (cand.rest || cand.grace) break;                 // 休止符/装饰音没有减时线
          if (cand.under < grp.level) break;                  // 时值不够这一层（四分/二分/全音符 under=0）
          if (brecs.indexOf(cand) < 0) brecs.push(cand);
          break;
        }
      }
      if (brecs.length < 2) continue;
      // 按 part|voice 拆开标 begin/continue/end：同一条符杠理论上只连一个声部；
      // 万一某份谱面 XML↔SVG 配对有偏差、把别声部的音符混进了同一符杠组，
      // 拆开后各自成一条完整的 begin…end 链，不会出现「无 begin 的 continue」把连线打乱。
      var bkey = {}, bkeys = [];
      for (q = 0; q < brecs.length; q++) {
        var pk2 = brecs[q].part + '|' + brecs[q].voice;
        if (!bkey[pk2]) { bkey[pk2] = []; bkeys.push(pk2); }
        bkey[pk2].push(brecs[q]);
      }
      for (var ki = 0; ki < bkeys.length; ki++) {
        var sub = bkey[bkeys[ki]];
        if (sub.length < 2) continue;
        sub.sort(function (p, r) { return p.svgCx - r.svgCx; });
        beamGid++;   // 这一组（一条符杠的一层）一个组号：渲染时同组音符按横向连成一条
        for (q = 0; q < sub.length; q++) {
          var rr = sub[q];
          if (rr.beams && rr.beams.length && !rr._beamAuto) continue;   // MusicXML 自带 beam 信息时不覆盖
          if (!rr._beamAuto) { rr.beams = []; rr._beamAuto = true; }
          var dupLv = false;
          for (z = 0; z < rr.beams.length; z++) if (rr.beams[z].number === grp.level) { dupLv = true; break; }
          if (dupLv) continue;
          rr.beams.push({
            number: grp.level,
            value: q === 0 ? 'begin' : (q === sub.length - 1 ? 'end' : 'continue'),
            gid: beamGid
          });
        }
      }
    }
    // 每声部各建一组列（简谱一行一个声部）：非 grace 按 ts 合并和弦列；grace/休止独立列。
    function buildColsFor(recs) {
      var byTs = {}, out = [];
      for (var ii = 0; ii < recs.length; ii++) {
        var rec = recs[ii];
        var px = (rec.svgCx - cropLeft) * sx;
        rec.px = px;
        if (rec.rest) {
          // 休止符与「同一拍上另一个声部的音符」同处一列会字面叠印：
          // 简谱一行只画一个声部，同谱表两个声部同拍起音时，
          // 刻版把休止符与音符画在几乎相同的 x（差 1~2px），
          // 简谱若各占一列，两个数字就叠在一起（休止符「0」压在音符上）。
          // 这时把休止符并进音符所在的那一列，按和弦的办法纵向错开。
          var rkey2 = rec.ts.toFixed(4);
          var rc2 = byTs[rkey2];
          if (rc2 && !rc2.grace) {
            // 同一拍上已经有列（音符列 / 另一个声部的休止符列）→ 并进去
            rc2.members.push(rec);
            rec._restInChord = true;   // 记下：这一列里有个休止符
            rc2.rest = !rc2.hasNote;   // 列里没有音符 → 仍是「纯休止列」
          } else {
            var rc3 = { members: [], x: 0, grace: false, rest: true, hasNote: false, ts: rec.ts };
            byTs[rkey2] = rc3;
            out.push(rc3);
            rc3.members.push(rec);
          }
        }
        else if (rec.grace) {
          // 同一拍的装饰音归为一列（纵向叠置），避免多个装饰音 x 相近时横向重叠（需求 m02686 第2点）
          var gkey = 'g' + rec.ts.toFixed(4);
          if (!byTs[gkey]) { byTs[gkey] = { members: [], x: 0, grace: true, rest: false, hasNote: false, ts: rec.ts }; out.push(byTs[gkey]); }
          byTs[gkey].members.push(rec);
        }
        else {
          var key = rec.ts.toFixed(4);
          if (!byTs[key]) { byTs[key] = { members: [], x: 0, grace: false, rest: false, hasNote: true, ts: rec.ts }; out.push(byTs[key]); }
          byTs[key].members.push(rec);
          byTs[key].hasNote = true;
          byTs[key].rest = false;
        }
      }
      for (var ii2 = 0; ii2 < out.length; ii2++) {
        var c = out[ii2];
        // 装饰音列保留书写顺序（与谱面左右次序一致）；和弦列按音高升序（j=0 最低，置底部）。
        if (c.members.length > 1) {
          if (c.grace) c.members.sort(function (p, q) { return p.docOrder - q.docOrder; });
          else c.members.sort(function (p, q) {
            // 音符排前面（按音高升序，低→高），休止符排在音符之上：
            // 音符必须留在最下面，它要保持在行基准线上，行内其它单音才不会高低不齐。
            var pr = p.rest ? 1 : 0, qr = q.rest ? 1 : 0;
            if (pr !== qr) return pr - qr;
            if (pr) return p.part - q.part || p.docOrder - q.docOrder;
            return p.halfTone - q.halfTone || p.part - q.part;
          });
        }
        // 列中心：取「非休止符」成员的平均 x —— 音符必须严格对齐五线谱，休止符不参与平均。
        var sum = 0, cnt = 0;
        for (var jj = 0; jj < c.members.length; jj++) {
          var mm = c.members[jj];
          if (mm.rest) continue;
          sum += mm.px; cnt++;
        }
        if (!cnt) { for (var jj2 = 0; jj2 < c.members.length; jj2++) { sum += c.members[jj2].px; cnt++; } }
        c.x = sum / cnt;
      }
      out.sort(function (p, q) { return p.x - q.x; });
      return out;
    }
    var all = xmlNotes.concat(xmlRests);
    // 全局声部列表（与 SVG 谱表自上而下一致：P1 高音在上，P2 低音在下）
    var partSet = {};
    for (i = 0; i < jp2Rich.notes.length; i++) partSet[jp2Rich.notes[i].part] = 1;
    for (i = 0; i < jp2Rich.rests.length; i++) partSet[jp2Rich.rests[i].part] = 1;
    var parts = Object.keys(partSet).map(Number).sort(function (a, b) { return a - b; });
    if (!parts.length) parts = [0];
    var partCols = {};
    for (var pi = 0; pi < parts.length; pi++) {
      var pp = parts[pi];
      partCols[pp] = buildColsFor(all.filter(function (r) { return r.part === pp; }));
    }
    blk.jp2parts = parts;
    blk.jp2partCols = partCols;
    blk.jp2bars = bars;
    blk.jp2sx = sx;
    blk.jp2cropLeft = cropLeft;
    // 扁平 cols（兼容 arcs / 统计）
    var cols = [];
    for (pi = 0; pi < parts.length; pi++) cols = cols.concat(partCols[parts[pi]]);
    blk.jp2cols = cols;
    // 注册 si → 列（跨行弧线用）
    for (i = 0; i < cols.length; i++) {
      var cc = cols[i];
      cc.bi = bi;
      for (var mj = 0; mj < cc.members.length; mj++) {
        var mr = cc.members[mj];
        mr.col = cc;
        if (mr.si >= 0) jp2Reg[mr.si] = { bi: bi, col: cc };
      }
    }
    // 更新 scoreFrom/scoreTo/mFrom/mTo 与既有约定一致
    var sFrom = -1, sTo = -1;
    for (i = 0; i < score.notes.length; i++) {
      var mn = score.notes[i].measure + 1; // score.notes.measure 是 0-based
      if (mn >= m0 && mn <= m1) { if (sFrom < 0) sFrom = i; sTo = i + 1; }
    }
    if (sFrom >= 0) { blk.scoreFrom = sFrom; blk.scoreTo = sTo; blk.mFrom = m0 - 1; blk.mTo = m1; }
  }

  function svgFlatIndexOf(blk, el) {
    for (var i = 0; i < svgFlat.length; i++) {
      if (svgFlat[i].blk === blocks.indexOf(blk) && svgFlat[i].el === el) return i;
    }
    // 兜底：按元素引用全局找
    for (i = 0; i < svgFlat.length; i++) if (svgFlat[i].el === el) return i;
    return -1;
  }

  // 渲染一行简谱。
  function jp2RenderRow(blk, bi, groupW, F, sx, padX, HORIZ) {
    var bars = blk.jp2bars;
    var cropLeft = blk.jp2cropLeft;
    var parts = blk.jp2parts || [0];
    var partCols = blk.jp2partCols || { 0: blk.jp2cols || [] };
    var graceScale = 0.62;
    // 容器：shootJianpu 取 .flowJp 第一个 div 作为 inner，须包含所有声部子行。
    // margin:0 auto 与 .flowSys svg 的居中方式一致 → 简谱 x 原点严格对齐五线谱 SVG。
    var container = document.createElement('div');
    container.setAttribute('data-jp2', '1');
    container.style.cssText = 'position:relative;width:' + groupW.toFixed(2) + 'px;margin:0 auto;overflow:visible;';
    var bySi = {}, anchors = [], allCols = [], rows = [];
    var yOffset = 0;

    // 渲染单个声部子行，返回 {root, bySi, anchors, h, cols}
    function renderPart(cols, part, showKey, yOff) {
      var i, j, c, r;
      var pF = F;
      // 音高/时值
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        for (j = 0; j < c.members.length; j++) {
          r = c.members[j];
          var fifths = (jp2Rich.measures[r.mnum] && jp2Rich.measures[r.mnum].fifths) || jp2Rich.fifths;
          if (!r.rest) jp2Pitch(r, fifths);
          jp2Duration(r);
        }
      }
      // 精确 x 对齐：每列中心严格 = 对应 SVG 音符 x，不做碰撞松弛（用户要求音符 x 对齐五线谱）。
      // 自适应字号只缩小数字宽度，列中心 c.x 不变 → 对齐始终保持。
      var dotStep, dotR, underGap, lineTh, uTh, digitW, chordGap, minGap;
      function layoutFor(fF) {
        dotStep = 0.30 * fF; dotR = 0.10 * fF;
        // 减时线厚度（单独一档 uTh，不跟小节线共用 lineTh）。
        //   屏幕端默认固定 2px（整数）：
        //     · 整数粗细 → 每条线都落在整像素上，渲染成一整行纯黑，没有半灰的毛边；
        //       小数粗细（如 1.5px）一定是「1 行纯黑 + 1 行 50% 灰」，
        //       那半行灰边在视频转码 / 平台压缩 / 缩略预览时会被随机保留或丢弃 ——
        //       同一首曲子里同一条线在不同位置看起来就时粗时细。
        //     · 同一组里的两条减时线还必须落在完全相同的像素相位上，否则
        //       一条实、一条虚 —— 看上去就是「两条线粗细不一样」。
        //       画线时上缘对齐整像素 → 所有线着色完全一致。
        //     · 导出 PDF 那一页的简谱字号很小（6~7px）、行内容还要再放大 ~2 倍铺到 A4，
        //       写死的 2px 会被放大成 0.52mm；而印刷上更细的线网点化后容易断线
        //       → 那一页用 KB_JP_OPT.uTh 钉 0.6（印出来 0.32mm，和数字比例协调）。
        uTh = (JPOPT && JPOPT.uTh > 0) ? JPOPT.uTh : 2;
        // 相邻两条减时线的间距不能小于厚度，否则会连成一片
        underGap = Math.max(0.24 * fF, uTh + 1);
        lineTh = Math.max(JPOPT ? JPOPT.lineThMin : 1, 0.07 * fF);
        digitW = 0.58 * fF; chordGap = 0.05 * fF; minGap = 0.12 * fF;
        var dotD = Math.max(1.2, 2 * dotR);   // 点的实际直径（与 jp2Dot 内的口径一致）
        for (i = 0; i < cols.length; i++) {
          c = cols[i];
          var n = c.members.length;
          var scale = c.grace ? graceScale : 1;
          var dw = digitW * scale;
          var base = (c.grace && n > 1) ? (n * (dw + chordGap) - chordGap) : dw; // 装饰音并排横排（m02816）；柱式和弦纵向叠置列宽=单数字宽
          var maxExt = base;
          for (j = 0; j < n; j++) {
            r = c.members[j];
            var ext = base + (JPOPT ? (JPOPT.augClear * fF + JP_INK_RIGHT * fF + dotD) : 0.12 * fF) + r.augDots * 0.28 * fF; // 增时线“-”已去除；附点间距加大更清晰
            if (ext > maxExt) maxExt = ext;
          }
          c.base = base; c.w = maxExt; c.dw = dw; c.scale = scale;
          c.left = c.x - base / 2; // 严格居中于 SVG 音符 x
        }
        cols.sort(function (p, q) { return p.left - q.left; });
        for (i = 0; i < cols.length; i++) {
          c = cols[i];
          for (j = 0; j < c.members.length; j++) {
            // 装饰音并排：横向逐个排开同一水平线（m02816）；柱式和弦：同 x 纵向叠置
            c.members[j].digitX = (c.grace && c.members.length > 1) ? (c.left + j * (c.dw + chordGap)) : c.left;
          }
        }
        return cols.length ? cols[cols.length - 1].left + cols[cols.length - 1].w : 0;
      }
      var right = layoutFor(pF);
      var pFMin = JPOPT ? 9 * JPOPT.scale : 9;   // 字号缩小时下限同比缩小，否则会被拉回 9px
      for (var fit = 0; fit < 6 && right > groupW - 2 && pF > pFMin; fit++) {
        pF = Math.max(pFMin, pF * (groupW - 2) / right * 0.99);
        right = layoutFor(pF);
      }
      // 垂直度量（柱式和弦：同列数字纵向叠置，低音在下、高音在上）
      var vGap = 0.14 * pF;
      // 新模式（页面设了 window.KB_JP_OPT）：所有“数字周边留白”按净空量算，
      // 高/低八度点用同一个净空值 → 上下对齐；减时线与附点也各让开一定。
      var dDot = Math.max(1.2, 2 * dotR);
      var hiClear = JPOPT ? JPOPT.hiClear * pF : 0;
      var loClear = JPOPT ? JPOPT.loClear * pF : 0;
      var undClear = JPOPT ? JPOPT.undClear * pF : 0;
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        for (j = 0; j < c.members.length; j++) {
          r = c.members[j];
          var A = r.rest ? 0 : Math.max(0, r.oct);
          var B = r.rest ? 0 : Math.max(0, -r.oct);
          var L = r.grace ? 0 : r.under; // 装饰音不画减时线，也不占减时线高度
          var fsM = pF * c.scale;          // 该音的字号（装饰音小一些）
          var boxTop = -0.5 * fsM, boxBot = 0.5 * fsM;   // 数字盒上/下缘（相对本音中心 cy）
          var top, underBot, lowDotBot, bot;
          if (JPOPT) {
            // 以数字「墨迹」为基准（不是字盒）算净空
            var inkTopY = boxTop - JP_INK_TOP * fsM;   // 墨迹上缘
            var inkBotY = boxBot - JP_INK_BOT * fsM;   // 墨迹下缘（基线）
            // 高音点：第一个点的下缘距墨迹上缘 hiClear
            var hiC = inkTopY - hiClear - dDot / 2;
            var hiTopEdge = hiC - (A > 0 ? (A - 1) * dotStep : 0) - dDot / 2;
            top = Math.max(0.5 * fsM, -hiTopEdge);
            // 减时线：第一条的上缘距墨迹下缘 undClear
            underBot = L > 0 ? (inkBotY + undClear + uTh + (L - 1) * underGap) : 0;
            // 低音点：在减时线堆下方（有减时线）或墨迹下缘下方
            var loBase = (L > 0 ? underBot : inkBotY) + loClear + dDot / 2;
            lowDotBot = B > 0 ? (loBase + (B - 1) * dotStep + dDot / 2) : 0;
            bot = Math.max(0.5 * fsM, underBot, lowDotBot);
            r._hiC = hiC; r._loC = loBase; r._fs = fsM; r._d = dDot;
            r.downReach = B > 0 ? (inkBotY + loClear + dDot + (B - 1) * dotStep) : 0.5 * fsM;
          } else {
            top = A > 0 ? (0.62 * pF + (A - 1) * dotStep + dotR) : 0.5 * pF;
            underBot = L > 0 ? (0.52 * pF + (L - 1) * underGap + uTh) : 0;
            lowDotBot = B > 0 ? ((L > 0 ? underBot + 0.20 * pF : 0.66 * pF) + (B - 1) * dotStep + dotR) : 0;
            bot = Math.max(0.5 * pF, underBot, lowDotBot);
            r.downReach = B > 0 ? (0.66 * pF + (B - 1) * dotStep + dotR) : 0.5 * pF;
          }
          r.topExt = top; r.botExt = bot; r.A = A; r.B = B;
          r.upReach = top;
          // 装饰音抬到「非装饰音水平线」之上：按数字墨迹算（墨迹半高 = 0.5 - JP_INK_BOT 个字号），
          // 小号倚音的字底边刚好落在主数字顶边之上（留一点间隙）→ 倚音数字落在主数字的左上角，
          // 不再和非装饰音挤在同一条水平线上。
          var inkHalf = 0.5 - JP_INK_BOT;
          r.vOff = r.grace ? (-(inkHalf + inkHalf * c.scale + 0.08) * pF) : 0;
        }
      }
      // 和弦纵向层距：整行统一。
      // 原来每组和弦各按自己的「下音向下占位 + 上音向上占位」算层距，
      // 于是同一个和弦层在不同和弦处的高度会差 1~3px（差在八度点/减时线等装饰上），
      // 整行看起来忽高忽低、不在同一水平线上。
      // 这里先量出本行需要的最大层距，所有和弦一律用它 → 同一层的音严格同高，
      // 也顺带保证任何一组和弦都不会挤在一起（层距取最大值 = 不小于任何一组的需求）。
      var chordStep = 0;
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        if (!(c.members.length > 1 && !c.grace)) continue;
        for (j = 1; j < c.members.length; j++) {
          // 「音符 → 休止符」这一段不计入层距：休止符用专门的间距往上放，
          // 不影响本行其它和弦的层距（整行层距必须一致）。
          if (c.members[j].rest || c.members[j - 1].rest) continue;
          var need = (c.members[j].downReach + c.members[j - 1].upReach + vGap);
          if (need > chordStep) chordStep = need;
        }
      }
      if (!(chordStep > 0)) chordStep = pF;

      var maxTop = 0.5 * pF, maxBot = 0.5 * pF;
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        var n = c.members.length;
        var isChord = n > 1 && !c.grace; // 装饰音并排不纵向叠置（m02816）
        // 纵向叠置列 = 和弦列 /「音符 + 同拍另一声部休止符」合并列 / 双休止符列
        c.chordUnder = 0;
        if (isChord) {
          // members 已排好序：音符在前（halfTone 升序，低→高），休止符在后。
          // 层距统一用 chordStep（整行一致），同一层的和弦音才会齐平
          var nn = 0;
          while (nn < n && !c.members[nn].rest) nn++;   // 音符个数
          var raw = [0];
          for (j = 1; j < nn; j++) {
            raw.push(raw[j - 1] - chordStep);
          }
          var span = nn > 0 ? -raw[nn - 1] : 0;
          // 不居中：以最低音（j=0, raw=0）为整行水平基准线，上方音往上叠，
          // 这样柱式和弦的最低音与单音同高，减时线/低音点定位一致。
          for (j = 0; j < nn; j++) c.members[j].vOff = raw[j];
          // 合并列里的休止符：放在该列音符的上方（音符保持行基准线）。
          // 间距取「和弦层距」与「让开上方音符的八度点所需距离」中更大者。
          for (j = nn; j < n; j++) {
            var prevM = c.members[j - 1];
            var needRest = prevM.upReach + c.members[j].downReach + vGap;
            c.members[j].vOff = prevM.vOff - Math.max(chordStep, needRest);
          }
          var chordUnder = 0;
          // 共享减时线只看音符：休止符没有减时线
          for (j = 0; j < n; j++) { if (c.members[j].rest) continue; if (c.members[j].under > chordUnder) chordUnder = c.members[j].under; }
          c.chordUnder = chordUnder;
          // 共享减时线在最低音下方；上方音不再单独画减时线
          var bottom = c.members[0];
          var sharedUnderBot, bottomLow;
          if (JPOPT) {
            // 新模式：共享减时线的上缘距最低音的墨迹下缘 undClear
            var bFs = bottom._fs || pF;
            var bInkBot = 0.5 * bFs - JP_INK_BOT * bFs;
            sharedUnderBot = chordUnder > 0 ? (bInkBot + undClear + uTh + (chordUnder - 1) * underGap) : 0;
            var bLoBase = (chordUnder > 0 ? sharedUnderBot : bInkBot) + loClear + dDot / 2;
            bottomLow = bottom.B > 0 ? (bLoBase + (bottom.B - 1) * dotStep + dDot / 2) : 0;
            bottom._loC = bLoBase;
            bottom.botExt = Math.max(0.5 * (bottom._fs || pF), sharedUnderBot, bottomLow);
          } else {
            sharedUnderBot = chordUnder > 0 ? (0.52 * pF + (chordUnder - 1) * underGap + uTh) : 0;
            bottomLow = bottom.B > 0 ? (sharedUnderBot + 0.20 * pF + (bottom.B - 1) * dotStep + dotR) : 0;
            bottom.botExt = Math.max(0.5 * pF, sharedUnderBot, bottomLow);
          }
          for (j = 1; j < n; j++) c.members[j].botExt = c.members[j].downReach;
        }
        c.topExt = 0.5 * pF; c.botExt = 0.5 * pF;
        for (j = 0; j < n; j++) {
          r = c.members[j];
          var t = r.topExt - r.vOff;
          var b = r.vOff + r.botExt;
          if (t > c.topExt) c.topExt = t;
          if (b > c.botExt) c.botExt = b;
        }
        if (c.topExt > maxTop) maxTop = c.topExt;
        if (c.botExt > maxBot) maxBot = c.botExt;
      }
      // 弧线（先算几何，确定是否需要额外上方空间）
      var arcs = jp2CollectArcs(blk, bi, cols, pF, dotStep, dotR);
      var arcSpace = 0;
      for (i = 0; i < arcs.length; i++) {
        var d = arcs[i].apexDist + arcs[i].th;
        if (arcs[i].kind === 'tuplet' && arcs[i].label) d = arcs[i].apexDist + 0.30 * pF; // 括号顶部数字高度
        if (d > arcSpace) arcSpace = d;
      }
      // 转调 / 变拍号事件：本行小节范围内（不含首小节——首小节调号已在最左显示）相对上一小节的变化，
      // 在简谱上方对应小节线处标注新调号 / 新拍号（需求 m01350）。
      var changeEvents = [];
      if (showKey && jp2Rich.measures) {
        for (var mm = blk.jp2m0 + 1; mm <= blk.jp2m1; mm++) {
          var curA = jp2Rich.measures[mm], prevA = jp2Rich.measures[mm - 1];
          if (!curA || !prevA) continue;
          var keyCh = curA.fifths !== prevA.fifths;
          var timeCh = (curA.beats !== prevA.beats) || (curA.beatType !== prevA.beatType);
          if (!keyCh && !timeCh) continue;
          var bIdx = mm - blk.jp2m0;
          var evX = (bars[bIdx] != null) ? (bars[bIdx] - cropLeft) * sx : null;
          changeEvents.push({ mnum: mm, fifths: curA.fifths, beats: curA.beats, beatType: curA.beatType, keyCh: keyCh, timeCh: timeCh, x: evX });
        }
      }
      var markSpace = 0, anyTimeCh = false, anyKeyCh = false;
      for (i = 0; i < changeEvents.length; i++) { if (changeEvents[i].timeCh) anyTimeCh = true; if (changeEvents[i].keyCh) anyKeyCh = true; }
      if (changeEvents.length) markSpace = (anyTimeCh ? 1.5 : 1.0) * pF;
      // 左侧拍号分数式（首行或行首变拍号）需要额外上下空间，避免加大间距后分子/分母被裁切（需求 m02038）
      if (showKey) {
        var ra0 = jp2Rich.measures[blk.jp2m0], pa0 = jp2Rich.measures[blk.jp2m0 - 1];
        var showLeftTs = (bi === 0) || (ra0 && pa0 && (ra0.beats !== pa0.beats || ra0.beatType !== pa0.beatType));
        if (showLeftTs) {
          // 横版调号/拍号竖式叠置，整体更高（约 ±1.1pF），留足上下空间防裁切
          // 横版是「调号在上、拍号在下」的竖式叠置：叠带总高 = 调号(1×字号) + 间隙 + 拍号分数式，
          // 半高要够，否则叠带上下缘会被裁切（竖版是左右并排，0.74×字号 足够）
          var tsHalf = (HORIZ ? 1.40 : 0.74) * pF;
          if (tsHalf > maxTop) maxTop = tsHalf;
          if (tsHalf > maxBot) maxBot = tsHalf;
        }
      }
      var padTop = 0.15 * pF, padBot = 0.22 * pF;
      var y0 = padTop + markSpace + Math.max(maxTop, arcSpace);
      var H = y0 + maxBot + padBot;
      // 声部子行根 div（相对定位，正常流堆叠）
      var inner = document.createElement('div');
      inner.setAttribute('data-jp2-part', String(part));
      inner.style.cssText = 'position:relative;width:' + groupW.toFixed(2) + 'px;height:' + H.toFixed(2) + 'px;overflow:visible;';
      // 弧线层的尺寸（本行坐标空间；弧线层由 jp2Arc 首次调用时创建）
      inner.__jp2arcBox = { w: groupW, h: H };
      // 小节线
      var barTop = y0 - Math.max(0.8 * pF, maxTop);
      var barBot = y0 + Math.max(0.8 * pF, maxBot);
      for (i = 1; i < bars.length; i++) {
        var bx = (bars[i] - cropLeft) * sx;
        if (bx < 0 || bx > groupW) continue;
        // 全曲最后一小节用终止小节线（细线 + 粗线，粗线在右）
        var isFinal = (bi === blocks.length - 1) && (i === bars.length - 1);
        if (isFinal) {
          var thickW = lineTh * 3;
          var fGap = lineTh * 1.6;
          jp2Rule(inner, bx - thickW / 2, barTop, thickW, barBot - barTop, '#000');
          jp2Rule(inner, bx - thickW / 2 - fGap - lineTh, barTop, lineTh, barBot - barTop, '#000');
        } else {
          jp2Rule(inner, bx - lineTh / 2, barTop, lineTh, barBot - barTop, '#000');
        }
      }
      // 升降号字号倍数：页面里写 window.KB_ACC_SCALE 手动调（相对数字字号 fs 的倍数，默认 0.55，调大更醒目）
      var accScale = parseFloat(window.KB_ACC_SCALE);
      if (!isFinite(accScale) || accScale <= 0) accScale = 0.55;
      // 数字 / 八度点 / 增时线 / 附点 / 临时记号
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        for (j = 0; j < c.members.length; j++) {
          r = c.members[j];
          var fs = pF * c.scale;
          var dw2 = c.dw;
          var dx = r.digitX;
          var cy = y0 + (r.vOff || 0); // 柱式和弦各音纵向中心
          var isChord = c.members.length > 1 && !c.grace;   // 纵向叠置列（和弦 / 音符+休止符）
          var isBottom = isChord && j === 0;
          var glyph = r.rest ? '0' : String(r.degree);
          jp2Text(inner, dx, cy - fs / 2, dw2, fs, glyph, fs, JP2_NUM_FONT, '#000', 'center');
          // 新模式：八度点/附点对齐到数字「墨迹」（字形墨迹不居中于字盒）
          var inkM = JPOPT ? jpInkFor(glyph) : null;
          var dotCx = dx + dw2 / 2 + (inkM ? inkM.cx * fs : 0);
          if (r.accSign) {
            // 升降号字号/位置随数字字号 fs 同步缩放（fs=pF*c.scale）：谱面缩放、装饰音小字号时升降号一起变（需求 m02686 第1点）
            // 字号倍数 accScale 可由页面 window.KB_ACC_SCALE 手动调（默认 0.55）；盒尺寸随字号同比放大，中心锚定数字左上不变
            var afs = accScale * fs;
            var ak = accScale / 0.55;
            var aw = 0.46 * fs * ak, ah = 0.56 * fs * ak;
            var acx = dx - 0.27 * fs, acy = cy - 0.40 * fs;
            // 升降号加粗（需求 m00814）：默认 700，可用 window.KB_ACC_WEIGHT 覆盖；并加同色描边保证符号字体无粗体面时也够粗
            var accW = String(window.KB_ACC_WEIGHT || '800');
            var accEl = jp2Text(inner, acx - aw / 2, acy - ah / 2, aw, ah, r.accSign, afs, JP2_SYM_FONT, '#000', 'center', accW);
            if (accEl) accEl.style.webkitTextStroke = (0.02 * afs).toFixed(2) + 'px #000';
          }
          for (var a = 0; a < r.A; a++) {
            // 高音点：新模式按“净空”算（r._hiC 已计好参考中心）
            var hcy = JPOPT ? (cy + r._hiC - a * dotStep) : (cy - 0.62 * pF - a * dotStep);
            jp2Dot(inner, dotCx, hcy, dotR);
          }
          var lowBase;
          if (JPOPT) {
            lowBase = cy + r._loC;   // 低音点基线（已包含减时线堆与净空）
          } else if (isChord && !isBottom) {
            lowBase = cy + 0.66 * pF; // 柱式上方音：低音点紧贴数字下方
          } else if (isBottom) {
            lowBase = c.chordUnder > 0 ? (cy + 0.52 * pF + (c.chordUnder - 1) * underGap + uTh + 0.20 * pF) : (cy + 0.66 * pF);
          } else {
            lowBase = r.under > 0 ? (cy + 0.52 * pF + (r.under - 1) * underGap + uTh + 0.20 * pF) : (cy + 0.66 * pF);
          }
          for (var bb = 0; bb < r.B; bb++) {
            var cy2 = lowBase + bb * dotStep;
            jp2Dot(inner, dotCx, cy2, dotR);
          }
          r._beamedLevels = {};
          // 增时线“-”已去除（时值由五线谱对齐体现）；附点保留，与八度点同一大小（清晰一致）
          for (var ad = 0; ad < r.augDots; ad++) {
            // 附点（时值点）：新模式走“净空”，不再紧贴数字右缘
            var dotX = JPOPT
              ? (dx + dw2 + (inkM ? inkM.right * r._fs : 0) + JPOPT.augClear * pF + r._d / 2 + ad * 0.28 * pF)
              : (dx + dw2 + 0.12 * pF + ad * 0.28 * pF);
            jp2Dot(inner, dotX, cy, dotR);
          }
        }
      }
      jp2DrawUnderlines(blk, inner, cols, pF, y0, underGap, uTh, digitW, bars, cropLeft, sx);
      for (i = 0; i < arcs.length; i++) jp2DrawArc(inner, arcs[i], y0, pF, groupW);
      // 高亮锚点块
      var pBySi = {}, pAnchors = [];
      for (i = 0; i < cols.length; i++) {
        c = cols[i];
        var hlTop = y0 - c.topExt - 0.12 * pF;
        var hlH = c.topExt + c.botExt + 0.24 * pF;
        var hl = document.createElement('div');
        hl.className = 'SparksNMN-notehl jp2hl';
        var isRestCol = c.rest;
        var bg = isRestCol ? 'rgba(150,150,150,0.18)' : 'rgba(47,129,247,0.18)';
        hl.style.cssText = 'position:absolute;left:' + (c.left - 0.10 * pF).toFixed(2) + 'px;top:' + hlTop.toFixed(2) + 'px;width:' + (c.w + 0.20 * pF).toFixed(2) + 'px;height:' + hlH.toFixed(2) + 'px;background:' + bg + ';visibility:hidden;border-radius:2px;';
        inner.appendChild(hl);
        var leadSi = -1;
        for (j = 0; j < c.members.length; j++) { if (c.members[j].si >= 0) { leadSi = c.members[j].si; break; } }
        var anchor = {
          el: hl, cx: padX + c.left + c.w / 2, top: yOff + hlTop, w: c.w + 0.20 * pF,
          snd: !isRestCol, row: '', _partList: null, si: leadSi, col: c, part: part
        };
        anchor._partList = [anchor];
        c.anchor = anchor;
        pAnchors.push(anchor);
        for (j = 0; j < c.members.length; j++) {
          var mr = c.members[j];
          if (mr.si >= 0) pBySi[mr.si] = anchor;
        }
        if (leadSi >= 0) hl.setAttribute('data-si', String(leadSi));
      }
      // 调号 / 拍号（仅每个系统的第一个声部行显示）
      if (showKey) {
        // 最左调号同步「当前行」起始小节的调性（转调后各行显示各自的 1=X，需求 m01350）
        var rowAttr = jp2Rich.measures[blk.jp2m0] || { fifths: jp2Rich.fifths, beats: jp2Rich.beats, beatType: jp2Rich.beatType };
        var keyName = jianpuKeyName(rowAttr.fifths) || '1=C';
        var firstLeft = cols.length ? cols[0].left : groupW;
        // 调号与简谱音符同字号（pF）；留位按 canvas 实测的真实字宽算，
        // 否则字形会越过首个小节线、压到第一列音符上。
        var keyFs = pF;
        var keyW = jpKeyWidth(keyName, keyFs) || (1.3 * pF);
        // 1=C 放在五线谱最左小节线的外侧（左边）：右缘紧贴该小节线左缘（容许负 x，渲染到左侧留白）
        var bar0px = bars.length ? (bars[0] - cropLeft) * sx : 0;
        var keyX = bar0px - keyW - 0.10 * pF;
        var keyTop = y0 - keyFs / 2;
        // 拍号：首行第一节，或拍号在本行起始小节发生变化时，显示在左侧（需求 m01986 第2点）
        var prevAttr = jp2Rich.measures[blk.jp2m0 - 1];
        var rowTimeCh = prevAttr && (rowAttr.beats !== prevAttr.beats || rowAttr.beatType !== prevAttr.beatType);
        var showLeftTime = (bi === 0 || rowTimeCh);
        if (HORIZ) {
          // 横版：调号 / 拍号在左侧留白里「竖式叠置」（像柱式和弦那样上下排），
          // 与竖版的「调号左 / 拍号右」水平并排区分开；整体竖直居中于本行基准线 y0，
          // 全部落在预留留白内，不压到首列音符、也不被裁切。
          var tsFsH = 0.55 * pF, tsWH = 0.7 * pF;
          var bandH = 2.6 * tsFsH;
          var gapH = 0.18 * pF;
          var totalH = showLeftTime ? (keyFs + gapH + bandH) : keyFs;
          var topH = y0 - totalH / 2;
          jp2Text(inner, keyX, topH, keyW, keyFs, keyName, keyFs, JP2_SYM_FONT, '#000', 'left');
          if (showLeftTime) {
            jp2TimeSig(inner, keyX + (keyW - tsWH) / 2, topH + keyFs + gapH + bandH / 2, tsWH, tsFsH, rowAttr.beats, rowAttr.beatType);
          }
        } else {
          jp2Text(inner, keyX, keyTop, keyW, keyFs, keyName, keyFs, JP2_SYM_FONT, '#000', 'left');
          if (showLeftTime) {
            // 拍号放在最左小节线右侧、与 1=C 拉开距离（避免调号/拍号重叠），且仍在首列音符左侧
            var tsLeft = bar0px + 1.0 * pF;
            var tsFs = 0.55 * pF;
            if (firstLeft > tsLeft + 0.8 * pF) {
              jp2TimeSig(inner, tsLeft, y0, 0.7 * pF, tsFs, rowAttr.beats, rowAttr.beatType);
            }
          }
        }
        // 行内转调 / 变拍号：在简谱上方对应小节线处标注新调号 / 新拍号
        for (var ei = 0; ei < changeEvents.length; ei++) {
          var ev = changeEvents[ei];
          if (ev.x == null) continue;
          var mFs = pF, my = padTop;                      // 行内转调标注：与音符同字号
          var mName = jianpuKeyName(ev.fifths) || '1=C';
          var mW = jpKeyWidth(mName, mFs) || (1.7 * pF);  // 留位按实测字宽
          var tFs = 0.5 * pF;
          if (ev.keyCh && ev.timeCh) {
            // 调号与拍号同一水平并排（需求 m03084）：调号在左、拍号在右，整体居中于小节线，竖直中心对齐，不再上下叠放
            var keyW2 = mW, timeW2 = 0.7 * pF, gap2 = 1.0 * pF;
            var totalW = keyW2 + gap2 + timeW2;
            var bandH = 2.6 * tFs;                 // 拍号分数式整体高
            var ccy = my + bandH / 2;              // 调号 / 拍号共同的竖直中心
            var gLeft = ev.x - totalW / 2;
            if (gLeft < 2) gLeft = 2;
            if (gLeft + totalW > groupW - 2) gLeft = groupW - 2 - totalW;
            jp2Text(inner, gLeft, ccy - mFs / 2, keyW2, mFs, mName, mFs, JP2_SYM_FONT, '#000', 'center');
            jp2TimeSig(inner, gLeft + keyW2 + gap2, ccy, timeW2, tFs, ev.beats, ev.beatType);
          } else {
            if (ev.keyCh) {
              jp2Text(inner, ev.x - mW / 2, my, mW, mFs, mName, mFs, JP2_SYM_FONT, '#000', 'center');
            }
            if (ev.timeCh) {
              // 分数式拍号（分子+横线+分母），整体顶部对齐 my
              jp2TimeSig(inner, ev.x - 0.35 * pF, my + 0.30 * tFs + tFs, 0.7 * pF, tFs, ev.beats, ev.beatType);
            }
          }
        }
      }
      return { root: inner, bySi: pBySi, anchors: pAnchors, h: H, cols: cols };
    }

    // 声部行之间留出间隔（按需求 m01095：声部要有间隔距离）
    var partGap = Math.max(8, Math.round(0.5 * F));
    for (var pi = 0; pi < parts.length; pi++) {
      var pp = parts[pi];
      var pcols = partCols[pp] || [];
      var rr = renderPart(pcols, pp, pi === 0, yOffset);
      container.appendChild(rr.root);
      var gapAfter = (pi < parts.length - 1) ? partGap : 0;
      rr.root.style.marginBottom = gapAfter + 'px';
      yOffset += rr.h + gapAfter;
      for (var kk in rr.bySi) bySi[kk] = rr.bySi[kk];
      anchors = anchors.concat(rr.anchors);
      allCols = allCols.concat(rr.cols);
      rows.push({ part: pp, inner: rr.root, h: rr.h, cols: rr.cols });
    }
    container.style.height = yOffset.toFixed(2) + 'px';
    // 装进 .flowJp
    var jpEl = blk.jpEl;
    if (!jpEl) {
      jpEl = document.createElement('div');
      jpEl.className = 'flowJp';
      blk.jpEl = jpEl;
      if (HORIZ && blk.el && blk.el.parentElement && blk.el.parentElement.classList.contains('flowCol')) {
        blk.el.parentElement.appendChild(jpEl);
      } else if (blk.el && blk.el.parentElement) {
        blk.el.parentElement.insertBefore(jpEl, blk.el.nextSibling);
      } else {
        var host = hostEl(); if (host) host.appendChild(jpEl);
      }
    }
    jpEl.innerHTML = '';
    jpEl.setAttribute('data-jp2', '1');
    // 与 .flowSys 同一盒模型（border-box + 宽度自适应 + 水平 padding=padX），
    // 容器 margin:0 auto 居中 → 简谱与五线谱 SVG 的 x 原点完全一致（小节线/音符严格对齐）。
    var vPad = HORIZ ? 4 : 10;
    jpEl.style.width = '';
    jpEl.style.height = (yOffset + 2 * vPad).toFixed(2) + 'px';
    jpEl.style.padding = (HORIZ ? '4px ' : '0px ') + padX + 'px';
    jpEl.style.margin = HORIZ ? '0px 0 0' : '0px auto 0';
    jpEl.style.boxSizing = 'border-box';
    jpEl.appendChild(container);
    blk.jp2 = { inner: container, bySi: bySi, anchors: anchors, padX: padX, w: groupW, h: yOffset, cols: allCols, rows: rows };
  }

  function jp2Dot(parent, cx, cy, r) {
    var d = Math.max(1.2, r * 2);
    var div = jp2Div(parent, cx - d / 2, cy - d / 2, d, d, '#000');
    // 圆点用 clip-path 近似圆（16 边形，更圆滑清晰）
    var poly = [], N = 16;
    for (var i = 0; i < N; i++) {
      var ang = i / N * Math.PI * 2;
      poly.push((50 + 50 * Math.cos(ang)).toFixed(2) + '% ' + (50 + 50 * Math.sin(ang)).toFixed(2) + '%');
    }
    div.style.clipPath = 'polygon(' + poly.join(',') + ')';
    div.style.boxShadow = '0 0 0 0 #000';
    return div;
  }

  // 减时线：按 (part,voice,beam level) 的 begin/continue/end 画连接线，其余单音画短线。
  // 规则（从上到下逐层）：
  //   第 1 层 = 最上面那条减时线（主符杠连着的音符共用一条不断开的线）；
  //   第 2 层 = 第二条，只画在时值需要两条减时线的音符上（十六分、三十二分…）；
  //   全音符/二分音符/四分音符 under=0，不画减时线；
  //   全部减时线都按小节线切段，任何一段都不会穿过小节线。
  function jp2DrawUnderlines(blk, inner, cols, F, y0, underGap, uTh, digitW, bars, cropLeft, sx) {
    var i, j, r;
    // 小节线 x（px）：画线前按它们切段，保证减时线不穿过小节线
    var barPx = [];
    if (bars && bars.length) {
      for (i = 1; i < bars.length; i++) barPx.push((bars[i] - cropLeft) * sx);
    }
    // 画一段横线（必要时按小节线切成几段，小节线两侧各留一点缝）
    //   yTop = 这条线的上缘（已经是整像素）；厚度统一用 uTh
    function underline(xa, xb, yTop) {
      if (!(xb > xa)) return;
      var segs = [[xa, xb]];
      var half = Math.max(uTh * 0.5, 0.5) + 0.15;
      for (var q = 0; q < barPx.length; q++) {
        var c = barPx[q], z0 = c - half, z1 = c + half, next = [];
        for (var s = 0; s < segs.length; s++) {
          var a0 = segs[s][0], a1 = segs[s][1];
          if (a1 <= z0 || a0 >= z1) { next.push(segs[s]); continue; }
          if (a0 < z0) next.push([a0, z0]);
          if (a1 > z1) next.push([z1, a1]);
        }
        segs = next;
      }
      for (var t = 0; t < segs.length; t++) {
        var w = segs[t][1] - segs[t][0];
        // 上下缘对齐整像素（厚度固定）→ 抗锯齿不产生半灰边，两条线粗细完全一致
        // 打 data-jp2-ul 标记：导出视频光栅化（shootJianpu）据此识别减时线、单独加粗到成片 2px
        if (w > 0.3) {
          var ulEl = jp2Rule(inner, segs[t][0], yTop, w, uTh, '#000');
          if (ulEl) ulEl.setAttribute('data-jp2-ul', '1');
        }
      }
    }
    for (i = 0; i < cols.length; i++) {
      cols[i]._beamedLevels = {};
      for (j = 0; j < cols[i].members.length; j++) { r = cols[i].members[j]; r._cy = y0 + (r.vOff || 0); }
    }
    // 减时线统一基线高度：符杠/和弦共享/单音减时线都画在同一水平基线，层级递增 underGap
    // 减时线基线：新模式按“数字盒下缘 + 净空”算，不再压到数字上
    // 减时线堆的基线：第 1 条线的中心。
    //   新模式：按「数字墨迹下缘 + 净空」算，uTh/2 把厚度算进去 → 线堆随加粗整体下移，净空不变。
    //   旧模式：固定 0.52×F；补 (uTh-1)/2 让线堆随加粗整体下移，
    //           第一条线的上缘仍停在原来的位置（只是变粗，不是往上压数字）。
    var baseY = JPOPT
      ? (y0 + 0.5 * F - JP_INK_BOT * F + JPOPT.undClear * F + uTh / 2)
      : (y0 + 0.52 * F + (uTh - 1) / 2);
    // 整叠减时线对齐整像素：第 1 条线的上缘取整，往下按「固定整数间距」排。
    //   以前每条线各自取整，两条线之间的小数部分不同 → 间距会随所在行差 1px，
    //   同一首里上下两轨（高低轨）的减时线间距看着不一样。现在统一成整数间距。
    var gapInt = Math.max(1, Math.round(underGap));
    var baseTop = Math.round(baseY - uTh / 2);
    // 连接符杠：按 XML beam（part|voice|level 的 begin/continue/end）分组
    var recs = [];
    for (i = 0; i < cols.length; i++) for (j = 0; j < cols[i].members.length; j++) recs.push(cols[i].members[j]);
    // 按横向位置排序（同一列再按 docOrder）：符杠的 begin/continue/end 是按 x 顺序标的，
    // 用 docOrder 排在同一份配对有偏差的谱面（个别行音符配对错位）上会被打乱成「无 begin 的 continue」；
    // 按 x 排则和标 beam 时的顺序一致，连线始终从组首连到组尾。
    recs.sort(function (p, q) {
      if (p.digitX !== q.digitX) return p.digitX - q.digitX;
      return p.docOrder - q.docOrder;
    });
    var open = {}, spans = [], autoGroups = {}, autoKeys = [];
    for (i = 0; i < recs.length; i++) {
      r = recs[i]; if (r.rest || r.grace) continue;
      for (j = 0; j < r.beams.length; j++) {
        var bm = r.beams[j], lvl = bm.number || 1, key = r.part + '|' + r.voice + '|' + lvl;
        if (lvl > r.under) continue;                 // 时值不够这一层（防御：绝不给四分/二分/全音符画线）
        if (bm.gid !== undefined && bm.gid !== null) {
          // SVG 刻版符杠组（.mscz 导入）：按组号归集，同组音符横向连成一条（不依赖 begin/continue/end 顺序）
          if (!autoGroups[bm.gid]) { autoGroups[bm.gid] = { level: lvl, notes: [] }; autoKeys.push(bm.gid); }
          autoGroups[bm.gid].notes.push(r);
          continue;
        }
        if (bm.value === 'begin') open[key] = { level: lvl, notes: [r] };
        else if (bm.value === 'continue' || bm.value === 'end') {
          var sp = open[key]; if (!sp) { sp = open[key] = { level: lvl, notes: [] }; }
          sp.notes.push(r);
          if (bm.value === 'end') { spans.push(sp); delete open[key]; }
        }
      }
    }
    for (var ok in open) if (open[ok].notes.length >= 2) spans.push(open[ok]);
    for (i = 0; i < autoKeys.length; i++) {
      var ag = autoGroups[autoKeys[i]];
      if (ag.notes.length < 2) continue;
      ag.notes.sort(function (p, q) { return (p.digitX - q.digitX) || (p.docOrder - q.docOrder); });
      spans.push(ag);
    }
    // 标记被符杠覆盖的层级（记在「列」上：柱式和弦任一成员带 beam 即整列被覆盖，避免重复画线）
    for (i = 0; i < spans.length; i++) {
      var spn = spans[i];
      if (spn.notes.length < 2) continue;
      for (j = 0; j < spn.notes.length; j++) {
        var nc = spn.notes[j].col; if (nc) { nc._beamedLevels = nc._beamedLevels || {}; nc._beamedLevels[spn.level] = spn; }
      }
    }
    // 画连接符杠：同一基线高度，水平连接整组（宽度随组跨度，厚度 lineTh 统一）
    // 防御：若一个符杠组里混进了不同小节的音符（正常刻版不会），按小节拆开，绝不跨小节连线。
    var drawn = {};
    for (i = 0; i < spans.length; i++) {
      var s = spans[i]; if (s.notes.length < 2) continue;
      var run = [s.notes[0]];
      for (var q2 = 1; q2 <= s.notes.length; q2++) {
        if (q2 < s.notes.length && s.notes[q2].mnum === run[0].mnum) { run.push(s.notes[q2]); continue; }
        if (run.length >= 2) {
          var first = run[0], last = run[run.length - 1];
          var key2 = s.level + '|' + first.docOrder + '|' + last.docOrder;
          if (!drawn[key2]) {
            drawn[key2] = true;
            var x0 = first.digitX, x1 = last.digitX + (last.col ? last.col.dw : digitW);
            underline(x0, x1, baseTop + (s.level - 1) * gapInt);
          }
        } else if (run.length === 1) {
          var only = run[0];
          var okey = s.level + '|' + only.docOrder + '|s';
          if (!drawn[okey]) {
            drawn[okey] = true;
            underline(only.digitX, only.digitX + (only.col ? only.col.dw : digitW), baseTop + (s.level - 1) * gapInt);
          }
        }
        if (q2 < s.notes.length) run = [s.notes[q2]];
      }
    }
    // 柱式和弦共享减时线（未被符杠覆盖的层级），同一基线、等宽 digitW
    for (i = 0; i < cols.length; i++) {
      var cc = cols[i];
      if (!(cc.members.length > 1 && !cc.grace)) continue;
      for (var cl = 1; cl <= cc.chordUnder; cl++) {
        if (cc._beamedLevels && cc._beamedLevels[cl]) continue;
        underline(cc.left, cc.left + digitW, baseTop + (cl - 1) * gapInt);
      }
    }
    // 单音减时线（未被符杠覆盖），同一基线、等宽 digitW
    for (i = 0; i < cols.length; i++) {
      var c2 = cols[i];
      if (c2.members.length > 1 && !c2.grace) continue;
      for (j = 0; j < c2.members.length; j++) {
        r = c2.members[j];
        if (r.rest || r.grace) continue;
        for (var lv = 1; lv <= r.under; lv++) {
          if (c2._beamedLevels && c2._beamedLevels[lv]) continue;
          underline(r.digitX, r.digitX + digitW, baseTop + (lv - 1) * gapInt);
        }
      }
    }
  }

  // 收集弧线（tie/slur/tuplet/grace），几何用「距 y0 上方距离」表示。
  function jp2CollectArcs(blk, bi, cols, F, dotStep, dotR) {
    var arcs = [];
    var i, j, r;
    var recs = [];
    for (i = 0; i < cols.length; i++) for (j = 0; j < cols[i].members.length; j++) recs.push(cols[i].members[j]);
    recs.sort(function (p, q) { return p.docOrder - q.docOrder; });
    function topOf(rr) { return (rr.topExt || 0.5 * F) - (rr.vOff || 0); }
    function colOf(rr) { return rr.col; }
    function noteX(rr) { return rr.digitX + (rr.col ? rr.col.dw : 0.62 * F) / 2; }
    // tie：按 part|voice|midi FIFO
    var tieQ = {};
    for (i = 0; i < recs.length; i++) {
      r = recs[i];
      if (r.rest) continue;
      var tk = r.part + '|' + r.voice + '|' + r.halfTone;
      if (r.tieStop && tieQ[tk] && tieQ[tk].length) {
        var from = tieQ[tk].shift();
        arcs.push(jp2MakeArc(from, r, 'tie', F, bi));
      }
      if (r.tieStart) { (tieQ[tk] = tieQ[tk] || []).push(r); }
    }
    // 连奏线（slur）：按 part|number 配对 start/stop。
    // 以前按需求去掉了 slur 弧线，这里恢复 —— 用户要求「连音、连接音都要有弧线」，
    // 且弧线要与五线谱一致（跨度更大、两端尖中间粗）。
    var slurQ = {};
    for (i = 0; i < recs.length; i++) {
      r = recs[i];
      if (!r.slurs || !r.slurs.length) continue;
      for (j = 0; j < r.slurs.length; j++) {
        var sl2 = r.slurs[j];
        var slk = r.part + '|' + (sl2.number || '1');
        if (sl2.type === 'start') { (slurQ[slk] = slurQ[slk] || []).push(r); }
        else if (sl2.type === 'stop') {
          if (slurQ[slk] && slurQ[slk].length) arcs.push(jp2MakeArc(slurQ[slk].shift(), r, 'slur', F, bi));
        }
      }
    }
    // tuplet：按 part|number
    var tupQ = {};
    for (i = 0; i < recs.length; i++) {
      r = recs[i];
      for (j = 0; j < r.tuplets.length; j++) {
        var tp = r.tuplets[j];
        var tuk = r.part + '|' + tp.number;
        if (tp.type === 'start') { (tupQ[tuk] = tupQ[tuk] || []).push({ rec: r, actual: tp.actual }); }
        else if (tp.type === 'stop') {
          if (tupQ[tuk] && tupQ[tuk].length) {
            var tf = tupQ[tuk].shift();
            var ta = jp2MakeArc(tf.rec, r, 'tuplet', F, bi);
            ta.label = String(tf.actual || '');
            // 横梁高度取整组连音跨度的最高音符（含中间和弦），避免括号压到音符
            var fc2 = tf.rec.col, tc2 = r.col, spanMax = 0;
            if (fc2 && tc2) {
              var loX = Math.min(fc2.left, tc2.left) - 0.01, hiX = Math.max(fc2.left, tc2.left) + 0.01;
              for (var ci = 0; ci < cols.length; ci++) {
                var cc = cols[ci];
                if (cc.left >= loX && cc.left <= hiX && cc.topExt > spanMax) spanMax = cc.topExt;
              }
            }
            if (spanMax > 0) ta.apexDist = spanMax + 0.55 * F;
            arcs.push(ta);
          }
        }
      }
    }
    // 装饰音不画弧线（按需求 m01095：装饰音不需要弧线）
    return arcs;
  }

  // 弧线的定位高度：柱式和弦时取该列「最高音」的上缘。
  // 和弦的音纵向叠置（低音在下、高音在上：vOff 越小越靠上），
  // 弧线若按记录自身的音定位，就会横穿和弦中间的音 —— 一律按最高音定位。
  function jp2ArcTop(rec, F) {
    var col = rec && rec.col;
    if (col && col.members && col.members.length > 1) {
      var mx = -Infinity;
      for (var q = 0; q < col.members.length; q++) {
        var mm = col.members[q];
        if (mm.rest) continue;                 // 休止符排在音符上方，不参与「最高音」
        var t = (mm.topExt || 0.5 * F) - (mm.vOff || 0);
        if (t > mx) mx = t;
      }
      if (mx > -Infinity) return mx;
    }
    return (rec.topExt || 0.5 * F) - (rec.vOff || 0);
  }

  function jp2MakeArc(fromRec, toRec, kind, F, bi) {
    var fc = fromRec.col, tc = toRec.col;
    var sameRow = (fc && tc && fc.bi === bi && tc.bi === bi);
    // 弧线粗细：随字号走，但不再有 1px 硬下限 —— 1px 下限会让简谱里的延音线明显粗过数字笔画，
    // 印到 PDF 上像一条粗黑带。下限改成 0.45px，随字号微增。
    var x0, x1, apexDist, th = Math.max(0.45, 0.055 * F);
    var fTop = jp2ArcTop(fromRec, F), tTop = jp2ArcTop(toRec, F);
    var fx = fromRec.digitX + (fc ? fc.dw : 0.62 * F) / 2;
    var tx = toRec.digitX + (tc ? tc.dw : 0.62 * F) / 2;
    if (kind === 'tie') {
      // 端点落在两个数字的中心（与五线谱 tie 从符头中心起笔一致）。
      // 原来取「数字右缘 → 下一个数字左缘」，跨度只有几像素，短延音线几乎看不出来。
      x0 = fx; x1 = tx;
      apexDist = Math.max(fTop, tTop) + 0.16 * F + 0.20 * F;
    } else if (kind === 'grace') {
      x0 = fx; x1 = tx;
      apexDist = Math.max(fTop, tTop) + 0.18 * F + 0.20 * F;
    } else if (kind === 'tuplet') {
      // 直角括号：横梁盖住整组连音，两端竖腿向下；x 范围扩到首尾数字外侧
      x0 = fromRec.digitX - 0.10 * F;
      x1 = toRec.digitX + (tc ? tc.dw : 0.62 * F) + 0.10 * F;
      apexDist = Math.max(fTop, tTop) + 0.55 * F;
    } else { // slur
      x0 = fx; x1 = tx;
      // 连奏线比延音线高一层：同一对音既有 tie 又有 slur 时两条弧线不叠在一起
      apexDist = Math.max(fTop, tTop) + 0.30 * F + 0.40 * F + 0.22 * F;
    }
    return { kind: kind, from: fromRec, to: toRec, x0: x0, x1: x1, apexDist: apexDist, th: th, sameRow: sameRow, bi: bi, label: '' };
  }

  function jp2DrawArc(inner, arc, y0, F, groupW) {
    var x0 = arc.x0, x1 = arc.x1;
    var baseY0 = y0 - jp2ArcTop(arc.from, F) + 0.02 * F;
    var baseY1 = y0 - jp2ArcTop(arc.to, F) + 0.02 * F;
    var apexY = y0 - arc.apexDist;
    // 连音（三连音/四连音…）：直角括号盖住整组，顶部中央显示数字（需求 m01881）
    if (arc.kind === 'tuplet') {
      if (x1 < x0) { var tt = x0; x0 = x1; x1 = tt; }
      var bY = apexY, legH = 0.30 * F, bth = Math.max(arc.th, 0.7);   // 直角括号比延音线略粗，保持可读
      var numFs = 0.50 * F, numW = 0.55 * F, mid = (x0 + x1) / 2, gap = numW + 0.16 * F;
      if (arc.sameRow) {
        var gl = mid - gap / 2, gr = mid + gap / 2;
        if (gl > x0) jp2Rule(inner, x0, bY, gl - x0, bth, '#000');
        if (x1 > gr) jp2Rule(inner, gr, bY, x1 - gr, bth, '#000');
        jp2Rule(inner, x0, bY, bth, legH, '#000');
        jp2Rule(inner, x1 - bth, bY, bth, legH, '#000');
      } else {
        var toRight2 = (arc.to.col && arc.to.col.bi > arc.bi);
        if (toRight2) {
          jp2Rule(inner, x0, bY, groupW - 1 - x0, bth, '#000');
          jp2Rule(inner, x0, bY, bth, legH, '#000');
        } else {
          jp2Rule(inner, 1, bY, x1 - 1, bth, '#000');
          jp2Rule(inner, x1 - bth, bY, bth, legH, '#000');
        }
      }
      if (arc.label) jp2Text(inner, mid - numW / 2, bY - numFs / 2, numW, numFs, arc.label, numFs, JP2_NUM_FONT, '#000', 'center');
      return;
    }
    if (arc.sameRow) {
      if (x1 < x0) { var tmp = x0; x0 = x1; x1 = tmp; }
      jp2Arc(inner, x0, baseY0, x1, baseY1, apexY, arc.th, '#000');
      if (arc.label) {
        jp2Text(inner, (x0 + x1) / 2 - 0.3 * F, apexY - 0.55 * F, 0.6 * F, 0.5 * F, arc.label, 0.45 * F, JP2_NUM_FONT, '#000', 'center');
      }
    } else {
      // 跨行：画到行边缘的半弧
      var toRight = (arc.to.col && arc.to.col.bi > arc.bi);
      if (toRight) {
        jp2Arc(inner, x0, baseY0, groupW - 1, apexY + 0.1 * F, apexY, arc.th, '#000');
      } else {
        jp2Arc(inner, 1, apexY + 0.1 * F, x1, baseY1, apexY, arc.th, '#000');
      }
    }
  }

  // jp2 锚点查询：jpAnchorFor 顶部拦截后走这里。
  function jp2AnchorFor(blk, si) {
    // 用户要求：删除简谱自身的音符高亮，改用五线谱播放滚动框（已延长到简谱位置）。
    // 返回 null → jpHighlightAt / buildHiEls / jpHiSounding 都不再点亮简谱锚点。
    return null;
  }
  function buildFlow(forceW) {
    var host = hostEl();
    if (!host) return;
    if (!pendingPages.length) return;
    if (!forceW) hFitPass = 0;
    for (var hti = 0; hti < hFitTimers.length; hti++) clearTimeout(hFitTimers[hti]);
    hFitTimers.length = 0;

    // 量宽度前必须可见：隐藏元素 clientWidth 是 0，组宽会算成兜底值
    var wrapNow = wrapEl();
    if (wrapNow) wrapNow.hidden = false;

    // 重排会重建所有简谱行：先收掉播放框，锚点缓存一并作废
    try { hideFlowCursor(); } catch (eHide) { }
    // 自动滚动自己带缓动，别让 CSS 的 smooth 再叠一层
    try { var wr0 = wrapEl(); if (wr0) wr0.style.scrollBehavior = 'auto'; } catch (eSb) { }

    var width = Math.max(280, (host.clientWidth || 800) - 4);
    var groupW = Math.round(forceW || (width * flowZoom));
    if (groupW < 240) groupW = 240;

    // 一行的裁切范围（竖版 / 横版共用同一套几何，避免两套算法算出不同高度）
    function sysGeom(pg, sys, isFirst) {
      var cropLeft = pg.x0;
      var cropW = pg.inkW;

      // 整页音符，用来决定上下要留多少
      var pageNotes = [], pnEls = pg.svg.querySelectorAll('.Note'), pn;
      for (pn = 0; pn < pnEls.length; pn++) {
        var ppos = matrixXY(pnEls[pn]);
        if (ppos) pageNotes.push(ppos);
      }
      // 上界放到「上一系统底与本系统顶的中点」，这样高音 / 加线音符才会被纳入 minY，
      // 又不会把上一系统的低音（加线）抓进来——否则上一系统低音落在本系统裁剪窗里，
      // 会在两系统之间留下残留音符（如 m63-66 与 m67-70 之间）。首系统则本系统顶上方 400。
      // 下界仍收 230，避免抓到下一系统的音符。
      var sysIdx = pg.systems.indexOf(sys);
      var prevSys = sysIdx > 0 ? pg.systems[sysIdx - 1] : null;
      var winTop = prevSys ? (prevSys.bottom + sys.top) / 2 : sys.top - 400;
      var winBot = sys.bottom - 230;
      var minY = Infinity, maxY = -Infinity;
      for (pn = 0; pn < pageNotes.length; pn++) {
        if (pageNotes[pn].y < winTop || pageNotes[pn].y > winBot) continue;
        if (pageNotes[pn].y < minY) minY = pageNotes[pn].y;
        if (pageNotes[pn].y > maxY) maxY = pageNotes[pn].y;
      }
      if (!isFinite(minY)) { minY = sys.top + 130; maxY = sys.bottom - 130; }

      // sys.top 已经是「谱表顶 - 130」，那 130 就是小节号的余量
      var realTop = Math.min(sys.top, minY - 150);
      var realBot = Math.max(sys.bottom, maxY + 90);

      // 再按真实图形包围盒扩展（小节号会被抬高）
      if (pg.decors && pg.decors.length) {
        for (var dz = 0; dz < pg.decors.length; dz++) {
          var dc = pg.decors[dz];
          if (dc.mid < sys.top || dc.mid > sys.bottom) continue;
          if (dc.minY - 12 < realTop) realTop = dc.minY - 12;
          if (dc.maxY + 12 > realBot) realBot = dc.maxY + 12;
        }
      }

      // 横版是一条横向的带子，上下空白要省着用：
      // 上面只留小节号的位置（sys.top 是「谱表顶 - 130」，这里收回到 -70），
      // 下面留歌词/dynamics 的距离即可。
      if (HORIZ) {
        var hBot = sys.bottom - 60;
        if (realBot > hBot) realBot = hBot;
        // 上边距统一成 hHead（横版预排时按所有行里最高处算出来的），
        // 这样各行谱表顶在列里的位置一致，高音 / 8va / 延音线也不会被裁掉。
        var hCropT = Math.round(sys.top + 130 - hHead);
        var hCropB = Math.round(realBot + 14);
        // 横版列与列紧挨，没有竖版那样的页边空白：调号(1=X)/拍号原本画在最左小节线
        // 左侧（负 x），会被 .flowJp 的 overflow:hidden 裁掉、或伸进上一列被盖住。
        // 这里把裁切窗向左扩一段留白（约 4.5% 列宽），让最左小节线右移，
        // 调号/拍号的竖排留白就落在本列内部，不再被遮盖。
        var hGut = Math.round(cropW * 0.045);
        return {
          cropLeft: cropLeft - hGut, cropW: cropW + hGut,
          cropTop: hCropT, cropBot: hCropB,
          sysH: Math.max(60, hCropB - hCropT)
        };
      }

      // 首页：若 SVG 顶部带刻版标题（.Text 等，位于第一行谱表上方），保留 cropTop=0 把标题纳入；
      // 若该导出省略了标题（顶部只有空白），则按普通行裁掉空白上边距，
      // 否则第一行上方会留一大段空白、页面标题与谱面脱节（看起来像「第一行顶部标题没出现」）。
      var cropTop;
      if (isFirst) {
        var hasHeadInk = false;
        var tEls = pg.svg.querySelectorAll('.Text, .Title, .Subtitle, .Composer, .Lyricist');
        for (var ti = 0; ti < tEls.length; ti++) {
          var tr = pathYRange(tEls[ti].getAttribute('d'));
          if (tr && tr.maxY < sys.top + 40) { hasHeadInk = true; break; }
        }
        cropTop = hasHeadInk ? 0 : Math.round(realTop - 20);
      } else {
        cropTop = Math.round(realTop - 20);
      }
      var cropBot = Math.round(realBot + 20);
      return {
        cropLeft: cropLeft, cropW: cropW,
        cropTop: cropTop, cropBot: cropBot,
        sysH: Math.max(80, cropBot - cropTop)
      };
    }

    // 横版：先量出「谱表顶上方最高能到哪」（高音音符、8va、延音线都算），
    // 取所有行里最大的那个当统一上边距——既不会裁掉高处的符号，各行又仍然对齐。
    if (HORIZ) {
      var needHead = 86;
      for (var hq1 = 0; hq1 < pendingPages.length; hq1++) {
        var hpg = pendingPages[hq1];
        var hPts = [], hEls = hpg.svg.querySelectorAll('.Note');
        for (var hn = 0; hn < hEls.length; hn++) {
          var hp = matrixXY(hEls[hn]);
          if (hp) hPts.push(hp);
        }
        for (var hq2 = 0; hq2 < hpg.systems.length; hq2++) {
          var hsy = hpg.systems[hq2];
          var hStaffT = hsy.top + 130;
          var hMin = hStaffT;
          for (var hp2 = 0; hp2 < hPts.length; hp2++) {
            var q = hPts[hp2];
            if (q.y >= hsy.top && q.y <= hsy.bottom && q.y < hMin) hMin = q.y;
          }
          if (hpg.decors && hpg.decors.length) {
            for (var hd = 0; hd < hpg.decors.length; hd++) {
              var hdc = hpg.decors[hd];
              if (hdc.mid < hsy.top || hdc.mid > hsy.bottom) continue;
              if (hdc.minY < hMin) hMin = hdc.minY;
            }
          }
          var hNeed = hStaffT - hMin + 14;
          if (hNeed > needHead) needHead = hNeed;
        }
      }
      hHead = Math.min(240, Math.max(86, Math.round(needHead)));
    }

    // 横版：先量出最高的一行，按「最高行刚好放进谱面区」定统一缩放。
    // 这样每行高度不同、但比例一致（列宽也一致），排成一条横向带子。
    if (HORIZ && !forceW) {
      var HMAX = 0, HCROPW = 0;
      for (var q1 = 0; q1 < pendingPages.length; q1++) {
        var qpg = pendingPages[q1];
        for (var q2 = 0; q2 < qpg.systems.length; q2++) {
          var qg = sysGeom(qpg, qpg.systems[q2], false);
          if (qg.sysH > HMAX) HMAX = qg.sysH;
          if (!HCROPW) HCROPW = qg.cropW;
        }
      }
      var bandH = Math.max(200, ((wrapNow && wrapNow.clientHeight) || host.clientHeight || 600) - 26);
      var kH = bandH / Math.max(1, HMAX);
      groupW = Math.max(240, Math.round(kH * Math.max(1, HCROPW)));
    }

    // jp2：有 MusicXML 富解析结果时不再用 efData 简谱，改由 buildJp2Rows 按 SVG 坐标生成。
    var jpAll = (score && jp2Rich) ? [] : buildJpSections(groupW);
    var jpLines = [];
    for (var ji = 0; ji < jpAll.length; ji++) {
      if (/^musicLine--/.test(String(jpAll[ji].sec.label || ''))) jpLines.push(jpAll[ji]);
    }

    if (hCamRaf) { try { cancelAnimationFrame(hCamRaf); } catch (eCam) { } hCamRaf = 0; }
    hCamCol = null;
    host.innerHTML = '';
    blocks = [];
    svgFlat = [];
    if (HORIZ) {
      host.classList.add('hFlow');
      try { wrapNow.scrollLeft = 0; } catch (eHL) { }
    } else {
      host.classList.remove('hFlow');
      host.style.paddingTop = '';
      host.style.paddingBottom = '';
    }

    var pairCount = 0;
    for (var pi = 0; pi < pendingPages.length; pi++) {
      var pg = pendingPages[pi];
      for (var si = 0; si < pg.systems.length; si++) {
        var sys = pg.systems[si];
        // 横版不带页首标题（标题另有「作品信息」区），每行都从谱表上沿裁，
        // 这样所有列高度一致、拼起来才像一条谱。
        var gm = sysGeom(pg, sys, !HORIZ && pi === 0 && si === 0);
        var cropLeft = gm.cropLeft, cropW = gm.cropW;
        var cropTop = gm.cropTop, cropBot = gm.cropBot, sysH = gm.sysH;

        var clone = pg.svg.cloneNode(true);
        clone.removeAttribute('width');
        clone.removeAttribute('height');
        clone.setAttribute('viewBox', cropLeft + ' ' + cropTop + ' ' + cropW + ' ' + sysH);
        clone.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        clone.setAttribute('width', groupW);
        clone.setAttribute('height', Math.round(groupW * sysH / cropW));

        var notes = [], ns = clone.querySelectorAll('.Note');
        for (var ni = ns.length - 1; ni >= 0; ni--) {
          var el = ns[ni];
          var pos = matrixXY(el);
          if (!pos) { el.parentNode.removeChild(el); continue; }
          if (pos.y < cropTop || pos.y > cropBot) { el.parentNode.removeChild(el); continue; }
          notes.push({ el: el, x: pos.x, y: pos.y });
        }
        notes.sort(function (a, b) {
          if (Math.abs(a.x - b.x) > 3) return a.x - b.x;
          return b.y - a.y;
        });

        var blkSys = document.createElement('div');
        blkSys.className = 'flowSys';
        blkSys.appendChild(clone);
        var flowHost = host;
        if (HORIZ) {
          // 横版：五线谱 + 简谱装进同一列，整列横着排
          flowHost = document.createElement('div');
          flowHost.className = 'flowCol';
          flowHost.appendChild(blkSys);
          host.appendChild(flowHost);
        } else {
          host.appendChild(blkSys);
        }

        var blkJp = null;
        if (pairCount < jpLines.length) {
          blkJp = document.createElement('div');
          blkJp.className = 'flowJp';
          blkJp.appendChild(jpLines[pairCount].el);
          flowHost.appendChild(blkJp);
        }

        var blkIndex = blocks.length;
        // 小节线：MuseScore 导出的 <polyline class="BarLine"> 是绝对坐标，
        // 拿它的 x 就能把这一行的音符精确分到各小节里（不用再按行均分）。
        var barXs = [];
        try {
          var bls = clone.querySelectorAll('.BarLine');
          for (var bi2 = 0; bi2 < bls.length; bi2++) {
            var pts = (bls[bi2].getAttribute('points') || '').trim().split(/\s+/);
            var bx = null, by1 = null, by2 = null;
            for (var pi2 = 0; pi2 < pts.length; pi2++) {
              var xy = pts[pi2].split(',');
              if (xy.length < 2) continue;
              var xx2 = parseFloat(xy[0]), yy2 = parseFloat(xy[1]);
              if (!isFinite(xx2) || !isFinite(yy2)) continue;
              if (bx === null || xx2 < bx) bx = xx2;
              by1 = (by1 === null) ? yy2 : Math.min(by1, yy2);
              by2 = (by2 === null) ? yy2 : Math.max(by2, yy2);
            }
            if (bx === null || by1 === null) continue;
            if (by2 < cropTop || by1 > cropBot) continue;
            barXs.push(bx);
          }
        } catch (eBar) { barXs = []; }
        barXs.sort(function (p, q) { return p - q; });
        var barUniq = [];
        for (var bu = 0; bu < barXs.length; bu++) {
          if (!barUniq.length || Math.abs(barXs[bu] - barUniq[barUniq.length - 1]) > 2) barUniq.push(barXs[bu]);
        }
        blocks.push({
          el: blkSys, jpEl: blkJp, svg: clone,
          vbTop: cropTop, vbLeft: cropLeft, vbW: cropW, sysH: sysH,
          staffTop: sys.top + 130, staffBottom: sys.bottom - 130,
          page: pi, sys: si, noteCount: notes.length, barXs: barUniq
        });

        for (var q = 0; q < notes.length; q++) {
          svgFlat.push({ blk: blkIndex, el: notes[q].el, x: notes[q].x, y: notes[q].y });
        }
        pairCount++;
      }
    }

    flowReady = svgFlat.length > 0;
    svgReady = flowReady;
    svgScoreMap = null;
    svgToScore = null;
    // 谱面重建后立刻重算「行 ↔ 小节」切分，简谱高亮要用 blocks[].scoreFrom/scoreTo
    try { buildSvgScoreMap(); } catch (eBm) { }
    svgPages = pendingPages.slice();
    svgSystems = blocks.slice();
    try { resetScrollPlan(); } catch (eRS) { }   // 谱面重建：滚动时间轴作废

    // 每组在全局音符序列里的区间，简谱列框按这个比例定位
    var accN = 0;
    for (var biN = 0; biN < blocks.length; biN++) {
      blocks[biN]._bars = null;
      blocks[biN].noteFrom = accN;
      accN += blocks[biN].noteCount;
      blocks[biN].noteTo = accN;
    }

    // jp2：用 MusicXML+SVG 生成简谱行（取代 efData）。在 noteFrom/noteTo 之后、锚点统计之前。
    try { if (score && jp2Rich) buildJp2Rows(groupW); } catch (eJp2) { try { console.warn('[jp2] 渲染失败', eJp2); } catch (eL) { } }

    var w = wrapEl();
    if (w) w.hidden = (blocks.length === 0);
    ensureCursor();

    // 简谱音符锚点统计（排查用）：没有锚点说明这份 efData 里没带音符高亮块
    try {
      var anTotal = 0, anLines = 0, anSnd = 0;
      for (var biA = 0; biA < blocks.length; biA++) {
        var aa = jpNoteAnchors(blocks[biA]);
        if (aa.length) anLines++;
        anTotal += aa.length;
        anSnd += jpSounding(blocks[biA]).length;
      }
      console.log('[简谱高亮] 音符锚点 ' + anTotal + ' 个（发声 ' + anSnd + ' 个），覆盖 ' +
        anLines + '/' + blocks.length + ' 组');
    } catch (eAn) { }

    try {
      console.log('[对照流] 五线谱块 ' + blocks.length + '，简谱行 ' + jpLines.length +
        '，音符 ' + svgFlat.length + '，MusicXML ' + (score ? score.notes.length : 0) +
        '，组宽 ' + groupW);
      console.log('[对照流] 每行音符 ' +
        blocks.map(function (b) { return b.noteCount; }).join('/'));
    } catch (e) { }

    if (statusEl) {
      statusEl.textContent = '已载入 ' + pendingPages.length + ' 页 SVG，' +
        blocks.length + ' 组，' + svgFlat.length + ' 个音符';
    }

    curGroup = 0;
    lastGroupW = groupW;
    try { applyPortraitWidth(groupW); } catch (eP) { }
    try { fixJpDots(); } catch (eFix) { }
    try { renderScoreHead(); } catch (eHead) { }
    try { syncBoardLift(); } catch (eLift) { }

    // 竖屏：让「一组 = 五线谱 + 简谱」正好装进可视区
    if (portraitMode && !forceW && blocks.length) {
      var flowH = wrapEl() ? wrapEl().clientHeight : 0;
      if (flowH > 120) {
        var sysH0 = blocks[0].el.offsetHeight || 0;
        var jpH0 = blocks[0].jpEl ? (blocks[0].jpEl.offsetHeight || 0) : 0;
        var pairH = sysH0 + jpH0;
        var budget = flowH * 0.90;
        if (pairH > budget && groupW > 200) {
          var nw = Math.max(200, Math.round(groupW * budget / pairH * 0.98));
          try {
            console.log('[竖屏] 组高 ' + pairH + ' > 预算 ' + Math.round(budget) +
              '，组宽 ' + groupW + ' → ' + nw);
          } catch (e) { }
          buildFlow(nw);
          return;
        }
      }
    }
    // 横版：高度要连简谱一起装进谱面区。先按「最高的一行」粗算，
    // 排完量实际列高（含简谱）再按比例校正；简谱高度不是严格随宽度线性缩放的，
    // 所以最多校正 3 次（hFitPass），让内容占可视高度的 92%，上下各留一点空隙。
    if (HORIZ && blocks.length && hFitPass < 3) {
      var hView = wrapEl() ? wrapEl().clientHeight : 0;
      if (hView > 80) {
        var colH = hColMax();
        var budgetH = Math.max(120, Math.round((hView - 8) * hBandPct));
        if (colH > 0 && Math.abs(colH - budgetH) > Math.max(8, budgetH * 0.02)) {
          var nw2 = Math.max(200, Math.round(groupW * budgetH / colH));
          try {
            console.log('[横版] 列高 ' + colH + ' / 可视 ' + hView +
              '，组宽 ' + groupW + ' → ' + nw2);
          } catch (eHL2) { }
          hFitPass++;
          buildFlow(nw2);
          return;
        }
      }
    }
    // 横版：内容只占 hBandPct 的高度，剩下的空白平均分到谱面区上下，
    // 这样五线谱 + 简谱这一整块在谱面区里垂直居中（各列五线谱顶仍然对齐）。
    if (HORIZ) {
      var availH2 = wrapEl() ? wrapEl().clientHeight : 0;
      var mxH = hColMax();
      if (availH2 > 0 && mxH > 0) {
        var padV = Math.round((availH2 - mxH) / 2);
        if (!(padV > 0)) padV = 0;
        host.style.paddingTop = padV + 'px';
        host.style.paddingBottom = padV + 'px';
      }
    }
    if (HORIZ) { scheduleHFit(350); scheduleHFit(1400); scheduleHFit(2600); }
  }
  // 和弦里的八度点会撞上「上面那个音」：简谱行距约 12.7px，而八度点固定画在
  // 自己那个音上方约 14px（盒子），正好落在上面那个音的笔画里。
  // 这里把这类点挪到两个音之间的空白处：仍然跟着它自己的音，不压字、不挪音符。
  // 注意：点的盒子是整行高，墨迹偏下（约在盒高的 64% 处），数字墨迹才是居中的；
  // 所以落点必须按「墨迹中心」算，否则会压到它自己那个音上。
  // 低八度点（画在音下方）同理，只是往上挪。宽度变了会重建对照流，重建后重新算。
  var JP_DOT_INK = 0.67;     // 点的墨迹中心 ÷ 盒子高（盒子是整行高，墨迹贴底；实测 0.144~0.21，取中间）
  var JP_DIGIT_INK = 0.5;    // 数字的墨迹中心 ÷ 盒子高（居中）
  var JP_DIGIT_HALF = 0.236; // 数字墨迹半高 ÷ 盒子高
  var JP_DOT_HALF = 0.05;    // 点的墨迹半高 ÷ 盒子高

  // 简谱的八度点有两件事要修：
  //  A) 一个音「两个八度以上」会有 2、3、4 个点，导出数据里它们只隔 2.9px（约 0.12em），
  //     小字号下会糊成一个；中间音的点还会顶进下面那个音的笔画里。
  //  B) 单个八度点有时会压到相邻音的笔画上（和弦里常见）。
  // 点的归属直接按 DOM 顺序认：数字后面紧跟的那几个点就是这个数字的
  // （sparks 导出的顺序就是「数字, 点, 点, …」），不靠坐标猜。
  function fixJpDots() {
    var lines = document.querySelectorAll('.flowJp');
    for (var li = 0; li < lines.length; li++) {
      if (lines[li].getAttribute('data-jp2')) continue; // jp2 行自己管八度点，不走 efData 防碰撞
      var spans = lines[li].querySelectorAll('span');
      var items = [];
      for (var k = 0; k < spans.length; k++) {
        var sp = spans[k];
        if (sp.querySelector('span,div')) continue;
        var txt = (sp.textContent || '').trim();
        if (!txt) continue;
        var r = sp.getBoundingClientRect();
        if (r.width < 0.2 || r.height < 0.2) continue;
        var cur = parseFloat(sp.style.marginTop) || 0;
        var isDot = (txt === '.');
        var h = r.height;
        items.push({
          el: sp, txt: txt, h: h, cur: cur, isDot: isDot,
          cx: r.left + r.width / 2,
          ink: (r.top - cur) + (isDot ? JP_DOT_INK : JP_DIGIT_INK) * h,
          half: (isDot ? JP_DOT_HALF : JP_DIGIT_HALF) * h
        });
      }

      var digits = [];
      for (var i = 0; i < items.length; i++) {
        if (!items[i].isDot && /^[0-9]$/.test(items[i].txt)) digits.push(items[i]);
      }
      if (!digits.length) continue;

      // 按 DOM 顺序分组：数字 → 紧跟其后的若干点。
      // 只收「正上方/正下方」的八度点（x 与数字对齐）；附点（附点音符那个点）
      // 是往右偏 ~0.2em 的，不参与分组、也不动它。
      var groups = [], curG = null;
      for (var j = 0; j < items.length; j++) {
        var it = items[j];
        if (it.isDot) {
          if (curG && Math.abs(it.cx - curG.digit.cx) <= 1.2) curG.dots.push(it);
        } else if (/^[0-9]$/.test(it.txt)) {
          curG = { digit: it, dots: [] };
          groups.push(curG);
        } else curG = null;
      }

      for (var gi = 0; gi < groups.length; gi++) {
        var d = groups[gi].digit, ds = groups[gi].dots;
        if (!ds.length) continue;
        var hh = d.h, dotH = (JP_DOT_HALF * 2) * hh;

        var mean = 0;
        for (var m = 0; m < ds.length; m++) mean += ds[m].ink;
        mean /= ds.length;
        var isUp = mean < d.ink;              // 点在数字上方（高八度）

        // 同列、该方向上的相邻音（用来算可用空隙）
        var nb = null;
        for (var q = 0; q < digits.length; q++) {
          var o = digits[q];
          if (o === d) continue;
          if (Math.abs(o.cx - d.cx) > 1.2) continue;
          if (isUp ? (o.ink < d.ink) : (o.ink > d.ink)) {
            if (!nb || Math.abs(o.ink - d.ink) < Math.abs(nb.ink - d.ink)) nb = o;
          }
        }

        if (ds.length === 1) {
          // 单点：只修「压在别人笔画里」的情况，挪到两个音中间的空白
          var hit = null;
          var touch = (JP_DIGIT_HALF + JP_DOT_HALF) * hh + 0.6;
          for (var t = 0; t < digits.length; t++) {
            var g2 = digits[t];
            if (g2 === d || Math.abs(g2.cx - ds[0].cx) > 1.2) continue;
            if (Math.abs(ds[0].ink - g2.ink) <= touch) hit = g2;
          }
          if (hit && Math.abs(d.ink - hit.ink) >= 6) {
            var mv = (hit.ink + d.ink) / 2 - ds[0].ink;
            if (Math.abs(mv) > 0.4) ds[0].el.style.marginTop = (ds[0].cur + mv).toFixed(2) + 'px';
          }
          continue;
        }

        // 多个点：**按导出位置原样保留**（和 sparks 导出的 -简谱.html 逐点一致：
        // 第 1 个点在数字下方 0.172em，之后每多一个八度再 +0.115em）。
        // 只有真的叠在一起（墨迹之间不到 0.3px）才把后面的点往外推一点点，
        // 保证「有几个八度就看得见几个点」，绝不改第一个点的位置。
        var sorted = ds.slice().sort(function (a, b) { return a.ink - b.ink; });
        var dotH2 = 2 * (JP_DOT_HALF * hh);
        var minGap = Math.max(0.3, 0.02 * hh);
        var prevInk = null;
        for (var p = 0; p < sorted.length; p++) {
          var target = sorted[p].ink;
          if (prevInk !== null && target < prevInk + dotH2 + minGap) {
            target = prevInk + dotH2 + minGap;
          }
          var move = target - sorted[p].ink;
          if (Math.abs(move) >= 0.05) {
            sorted[p].el.style.marginTop = (sorted[p].cur + move).toFixed(2) + 'px';
          }
          prevInk = target;
        }
      }
    }
  }

  var curGroup = 0, curNoteGeo = null;

  // MusicXML 音符下标 → SVG 音符下标。
  // 以前是「全曲按比例」：floor(si * SVG总数 / 谱面总数)。
  // 只要有两个音没画出来（这次 314 → 310），从缺音处往后整首歌的框都会差一个音，
  // 第 8 小节以后就明显「框不落在音符上」。
  // 现在改成：先把小节按「每行音符数」分给 9 行（DP 最小误差），
  // 再在每一行内部按比例定位——误差只可能留在那一行里，不会顺延到下一行。
  var svgScoreMap = null;
  var svgToScore = null;              // SVG 下标 → MusicXML 下标（反查，取第一个）
  function buildSvgScoreMap() {
    svgScoreMap = null;
    svgToScore = null;
    try {
      if (!flowReady || !score || !score.notes || !score.notes.length || !blocks.length) return;
      var n = score.notes.length, i, m, b, p;
      var counts = {}, maxM = 0;
      for (i = 0; i < n; i++) {
        var mm = score.notes[i].measure | 0;
        counts[mm] = (counts[mm] || 0) + 1;
        if (mm > maxM) maxM = mm;
      }
      var ms = [];
      for (m = 0; m <= maxM; m++) ms.push(counts[m] || 0);
      var nb = blocks.length, M = ms.length;
      if (nb < 1 || M < nb) return;               // 小节比行还少：没法分，退回按比例

      var pref = [0];
      for (m = 0; m < M; m++) pref.push(pref[m] + ms[m]);

      // dp[b][m]：前 b 行正好覆盖前 m 个小节的最小「音符数误差」
      var dp = [], from = [];
      for (b = 0; b <= nb; b++) {
        var row = [], rowF = [];
        for (m = 0; m <= M; m++) { row.push(Infinity); rowF.push(-1); }
        dp.push(row); from.push(rowF);
      }
      dp[0][0] = 0;
      for (b = 1; b <= nb; b++) {
        var want = blocks[b - 1].noteCount | 0;
        for (m = b; m <= M - (nb - b); m++) {     // 每行至少 1 个小节，后面的行也要留够
          for (p = b - 1; p < m; p++) {
            if (dp[b - 1][p] === Infinity) continue;
            var cost = dp[b - 1][p] + Math.abs((pref[m] - pref[p]) - want);
            if (cost < dp[b][m]) { dp[b][m] = cost; from[b][m] = p; }
          }
        }
      }
      if (dp[nb][M] === Infinity) return;

      var cuts = [M];
      for (b = nb; b >= 1; b--) cuts.unshift(from[b][cuts[0]]);

      var map = new Array(n);
      for (i = 0; i < n; i++) map[i] = -1;
      var bs = 0;
      for (b = 0; b < nb; b++) {
        var m0 = cuts[b], m1 = cuts[b + 1];
        var s0 = pref[m0], s1 = pref[m1];
        var cv = blocks[b].noteCount | 0, cs = s1 - s0;
        // 这一行在「MusicXML 谱面」和「SVG」里各自的音符区间。
        // 简谱高亮那边要按 score.notes 取音，必须用 scoreFrom/scoreTo，
        // 不能再用 noteFrom/noteTo（那是 svgFlat 的下标）。
        blocks[b].scoreFrom = s0;
        blocks[b].scoreTo = s1;
        blocks[b].mFrom = m0;
        blocks[b].mTo = m1 - 1;
        if (cv > 0 && cs > 0) {
          var bx0 = blocks[b].barXs || [];
          var useBars = (bx0.length >= 2 && (bx0.length - 1) === (m1 - m0));
          if (useBars) {
            // 精确：先按真实小节线把 SVG 音符分到各小节，再在小节内对号入座。
            // 这样某一行少画了几个音（本曲第 7、8 行各少 2 个）也只会影响那几个小节，
            // 不会像按行比例那样把误差带到整行。
            var localM = [], q0;
            for (q0 = 0; q0 < cv; q0++) {
              var xk = svgFlat[bs + q0] ? svgFlat[bs + q0].x : 0;
              var jj = 0;
              for (var qi = 1; qi < bx0.length; qi++) { if (xk >= bx0[qi] - 1) jj = qi; }
              localM.push(Math.min(jj, bx0.length - 2));
            }
            for (m = m0; m < m1; m++) {
              var rel = m - m0;
              var svgIdx = [], scIdx = [], q1;
              for (q1 = 0; q1 < cv; q1++) { if (localM[q1] === rel) svgIdx.push(bs + q1); }
              for (q1 = pref[m]; q1 < pref[m + 1]; q1++) scIdx.push(q1);
              if (!svgIdx.length) continue;
              for (q1 = 0; q1 < scIdx.length; q1++) {
                var kk2 = (scIdx.length === svgIdx.length) ? q1
                  : Math.min(svgIdx.length - 1, Math.round(q1 * (svgIdx.length - 1) / Math.max(1, scIdx.length - 1)));
                map[scIdx[q1]] = svgIdx[kk2];
              }
            }
          } else {
            // 这一行音符数正好对得上：一一对应，最准；
            // 对不上（有音符被裁掉）就在这一行内部按序号比例补，误差不会带到下一行。
            for (var s = s0; s < s1; s++) {
              var k = (cs === cv) ? (s - s0)
                : Math.min(cv - 1, Math.round((s - s0) * cv / cs));
              map[s] = bs + k;
            }
          }
        }
        bs += cv;
      }
      svgScoreMap = map;
      var inv = new Array(svgFlat.length);
      for (i = 0; i < inv.length; i++) inv[i] = -1;
      for (i = 0; i < n; i++) {
        var sk = map[i];
        if (sk >= 0 && sk < inv.length && inv[sk] < 0) inv[sk] = i;
      }
      svgToScore = inv;
      try {
        console.log('[谱面映射] 每行小节 ' + cuts.slice(0, -1).map(function (c, idx) {
          return c + '-' + (cuts[idx + 1] - 1);
        }).join(' / '));
      } catch (eL) { }
    } catch (e) { svgScoreMap = null; }
  }

  function svgIndexOfScore(si) {
    if (!flowReady) return -1;
    var n = score ? score.notes.length : 0;
    if (!n) return -1;
    if (svgFlat.length === n) return si;
    if (!svgScoreMap) buildSvgScoreMap();
    if (svgScoreMap && si >= 0 && si < svgScoreMap.length && svgScoreMap[si] >= 0) {
      return svgScoreMap[si];
    }
    return Math.min(svgFlat.length - 1, Math.max(0, Math.floor(si * svgFlat.length / n)));
  }

  // SVG 音符下标 → MusicXML 音符下标。
  // 简谱高亮的入口拿到的是 SVG 下标（positionSvgCursorAt 传进来的 k），
  // 但简谱那边要用 score.notes 找音，所以这里先换回来。
  function scoreOfSvg(k) {
    var n = (score && score.notes) ? score.notes.length : 0;
    if (!n) return -1;
    if (svgFlat.length === n) return k;
    if (!svgScoreMap) buildSvgScoreMap();
    if (svgToScore && k >= 0 && k < svgToScore.length && svgToScore[k] >= 0) return svgToScore[k];
    var guess = Math.floor(k * n / Math.max(1, svgFlat.length));
    return Math.max(0, Math.min(n - 1, guess));
  }

  function clearSvgHi() {
    for (var i = 0; i < svgFlat.length; i++) {
      if (svgFlat[i].el.classList.contains('svghl')) svgFlat[i].el.classList.remove('svghl');
    }
  }

  function ensureCursor() {
    var b = cursorEl(), host = hostEl();
    if (!b) { b = document.createElement('div'); b.id = 'svgCursor'; }
    if (host && b.parentNode !== host) host.appendChild(b);
    var j = cursorJpEl();
    if (!j) { j = document.createElement('div'); j.id = 'jpCursor'; }
    if (host && j.parentNode !== host) host.appendChild(j);
    return b;
  }




  // 从简谱分节里找出「细竖线」（= 小节线），返回它们在行宽中的比例
  function jpBarFracs(blk) {
    if (!blk) return [];
    if (blk._bars) return blk._bars;
    var inner = blk.jpEl && blk.jpEl.querySelector('div');
    if (!inner) { blk._bars = []; return []; }

    var ir = inner.getBoundingClientRect();
    if (!ir.width) return [];

    // 小节线 = SparksNMN-Bravura 字体 + 窄高的 span，
    // 横向位置在 transform 的 translateX(Nem) 里（em 是它自己字号的倍数）
    var out = [];
    var spans = inner.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      var el = spans[i];
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      if ((cs.fontFamily || '').indexOf('Bravura') < 0) continue;

      var r = el.getBoundingClientRect();
      if (r.height < ir.height * 0.15) continue;          // 太矮的肯定不是小节线

      var tr = el.style.transform || '';
      var m = /translateX\(([-\d.]+)em\)/.exec(tr);
      if (!m) continue;

      var fs = parseFloat(cs.fontSize) || 0;
      var xpx = parseFloat(m[1]) * fs;                    // → 像素
      if (!isFinite(xpx)) continue;
      out.push(xpx / ir.width);
    }

    out.sort(function (a, b) { return a - b; });
    // 去掉几乎重合的
    var uniq = [];
    for (var k = 0; k < out.length; k++) {
      if (!uniq.length || out[k] - uniq[uniq.length - 1] > 0.01) uniq.push(out[k]);
    }

    blk._bars = uniq;
    try {
      if (uniq.length) console.log('[简谱小节线] 第 ' + (blk.page + 1) + '页 第 ' + (blk.sys + 1) +
        '组：' + uniq.length + ' 条 ' + uniq.map(function (f) { return f.toFixed(3); }).join(' '));
    } catch (e) { }
    return uniq;
  }

  // 这一组简谱行在 MusicXML 谱面里的音符区间（[scoreFrom, scoreTo)）。
  // 旧代码用 blk.noteFrom/noteTo —— 那是 svgFlat 的下标，和 score.notes 不是一套；
  // 谱面音符数和 SVG 音符数不同时（本曲 314 vs 310），从缺音处起简谱就会错位。
  function blkScoreRange(blk) {
    if (!blk) return [0, 0];
    var a = (typeof blk.scoreFrom === 'number') ? blk.scoreFrom : (blk.noteFrom || 0);
    var b = (typeof blk.scoreTo === 'number') ? blk.scoreTo : (blk.noteTo || 0);
    return [a | 0, b | 0];
  }

  // score 下标 → 所在的五线谱块下标（-1 表示没有）
  function blockOfScore(si) {
    if (!blocks || si < 0) return -1;
    for (var i = 0; i < blocks.length; i++) {
      var rg = blkScoreRange(blocks[i]);
      if (si >= rg[0] && si < rg[1]) return i;
    }
    return -1;
  }

  // 当前小节在本组简谱行里的横向起止比例（按小节均分）
  function measureSpan(blk, idx) {
    try {
      var rng = blkScoreRange(blk);
      if (score && score.notes && blk && idx >= rng[0] && idx < rng[1]) {
        var a = score.notes[rng[0]];
        var b = score.notes[rng[1] - 1];
        var cur = score.notes[idx];
        if (a && b && cur && b.measure >= a.measure) {
          var n = b.measure - a.measure + 1;
          var mi = Math.max(0, Math.min(n - 1, cur.measure - a.measure));

          // 优先用真实小节线，但必须【正好】 n+1 条边界，
          // 否则说明漏检/多检了，用错位的相邻两条会跨两个小节。
          var bars = jpBarFracs(blk);
          // 常见情况：只检出 n 条（各小节右边界），最左边那条是括号、被过滤
          // → 用等间距推出来补上
          if (bars && bars.length === n && n > 0) {
            var stepB = (bars.length > 1) ? (bars[1] - bars[0]) : (1 / n);
            var lead = Math.max(0, bars[0] - stepB);
            bars = [lead].concat(bars);
          }
          if (bars && bars.length === n + 1) {
            return [bars[mi], bars[mi + 1]];
          }
          if (bars && bars.length !== n + 1) {
            try {
              console.log('[简谱小节线] 第 ' + (blk.page + 1) + ' 页第 ' + (blk.sys + 1) +
                ' 组：检测到 ' + bars.length + ' 条，应为 ' + (n + 1) + ' 条 → 退回均分');
            } catch (e) { }
          }
          return [mi / n, (mi + 1) / n];
        }
      }
    } catch (e) { }
    return [0, 1];
  }

  // 当前音符在本组内的横向比例：优先按时间(ts)，退化才按序号
  function groupFrac(blk, idx) {
    try {
      var rng = blkScoreRange(blk);
      if (score && score.notes && blk && idx >= rng[0] && idx < rng[1]) {
        var a = score.notes[rng[0]];
        var b = score.notes[rng[1] - 1];
        var cur = score.notes[idx];
        if (a && b && cur && b.ts > a.ts) {
          var f = (cur.ts - a.ts) / (b.ts - a.ts);
          return Math.max(0, Math.min(1, f));
        }
      }
    } catch (e) { }
    var r2 = blkScoreRange(blk);
    if (r2[1] > r2[0]) {
      return Math.max(0, Math.min(1, (idx - r2[0]) / (r2[1] - r2[0])));
    }
    return 0.5;
  }

