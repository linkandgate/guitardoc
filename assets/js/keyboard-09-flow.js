/* keyboard 播放引擎拆分件：对照流：SVG 五线谱 + 简谱字体 + 分节 + 构建
   原文件 assets/keyboard-core.js 行 3505–4034（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ================= 对照流：SVG 五线谱 + 简谱 =================
  var MEAS_PER_LINE = 4;
  var flowZoom = 0.85;              // 谱面缩放（默认不铺满）
  // 横版（16:9）页面在加载 core 之前设 window.KB_HORIZ = true：
  // 谱面排成一条横向滚动的带子，镜头按 scrollLeft 跟随；竖版完全不受影响。
  var HORIZ = !!window.KB_HORIZ;
  var hFitPass = 0;                 // 横版按列高校正宽度的次数（最多 3 次）
  var hHead = 86;                   // 横版：每列「谱表顶」上方统一留多少（px，按行里最高的音/装饰取）
  var hBandPct = (function () {     // 横版：谱面区占可视高度的比例（侧栏「谱面」的数值）
    var v = parseFloat(window.KB_H_BAND);
    return (isFinite(v) && v >= 0.5 && v <= 0.98) ? v : 0.92;
  })();
  var blocks = [];                  // 每个五线谱块
  var svgFlat = [];                 // 全局音符顺序
  var flowReady = false;
  var sysNow = -1;
  var svgReady = false, svgPages = [], svgSystems = [];
  var pendingPages = [];            // [{svg, vbW, vbH, x0, x1, inkW, systems, decors}]

  function wrapEl() { return document.getElementById('svgWrap'); }
  function hostEl() { return document.getElementById('svgHost'); }
  function cursorEl() { return document.getElementById('svgCursor'); }
  function cursorJpEl() { return document.getElementById('jpCursor'); }

  function matrixXY(el) {
    var tr = el.getAttribute('transform');
    if (!tr) return null;
    var m = /matrix\(\s*([^)]+)\)/.exec(tr);
    if (!m) return null;
    var v = m[1].split(',');
    if (v.length !== 6) return null;
    return { x: parseFloat(v[4]), y: parseFloat(v[5]) };
  }

  function pathYRange(d) {
    if (!d) return null;
    var nums = d.match(/-?\d+(?:\.\d+)?/g);
    if (!nums || nums.length < 4) return null;
    var minY = Infinity, maxY = -Infinity;
    for (var i = 0; i + 1 < nums.length; i += 2) {
      var y = parseFloat(nums[i + 1]);
      if (isNaN(y)) continue;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!isFinite(minY)) return null;
    return { minY: minY, maxY: maxY, mid: (minY + maxY) / 2 };
  }

  function parseSvgDoc(text) {
    var doc;
    try { doc = new DOMParser().parseFromString(text, 'image/svg+xml'); } catch (e) { return null; }
    var svg = doc && doc.documentElement;
    if (!svg || svg.tagName === 'parsererror') return null;

    var vb = svg.getAttribute('viewBox');
    if (!vb) return null;
    var p = vb.split(/[\s,]+/).map(Number);
    if (p.length < 4) return null;
    var vbW = p[2], vbH = p[3];

    var ys = [], ls = svg.querySelectorAll('.StaffLines'), i;
    var x0 = Infinity, x1 = -Infinity;
    for (i = 0; i < ls.length; i++) {
      var pts = ls[i].getAttribute('points') || '';
      var nums = pts.match(/-?\d+(?:\.\d+)?/g) || [];
      if (nums.length >= 2) {
        var ya = parseFloat(nums[1]);
        if (!isNaN(ya)) ys.push(ya);
      }
      for (var q2 = 0; q2 + 1 < nums.length; q2 += 2) {
        var xa = parseFloat(nums[q2]);
        if (isNaN(xa)) continue;
        if (xa < x0) x0 = xa;
        if (xa > x1) x1 = xa;
      }
    }
    if (!isFinite(x0) || !isFinite(x1) || x1 <= x0) { x0 = 0; x1 = vbW; }
    ys.sort(function (a, b) { return a - b; });

    var groups = [], cur = null;
    for (i = 0; i < ys.length; i++) {
      if (!cur || ys[i] - cur[cur.length - 1] > 40) { cur = [ys[i]]; groups.push(cur); }
      else cur.push(ys[i]);
    }
    var staves = [];
    for (i = 0; i < groups.length; i++) {
      if (groups[i].length >= 3) staves.push({ top: groups[i][0], bottom: groups[i][groups[i].length - 1] });
    }
    var systems = [];
    for (i = 0; i + 1 < staves.length; i += 2) {
      systems.push({ top: staves[i].top - 130, bottom: staves[i + 1].bottom + 130 });
    }
    if (!systems.length && staves.length) {
      systems.push({ top: staves[0].top - 130, bottom: staves[0].bottom + 130 });
    }

    // 谱表之外的图形（小节号会被抬高、连音线弧顶等）
    var decors = [];
    var dsel = svg.querySelectorAll(
      '.MeasureNumber, .SlurSegment, .Tuplet, .Dynamic, .Tempo, .Harmony,' +
      '.Fingering, .RehearsalMark, .StaffText, .SystemText, .Marker, .Articulation');
    for (i = 0; i < dsel.length; i++) {
      var dr = pathYRange(dsel[i].getAttribute('d'));
      if (dr) decors.push(dr);
    }

    return {
      svg: svg, vbW: vbW, vbH: vbH, x0: x0, x1: x1, inkW: (x1 - x0),
      systems: systems, decors: decors, text: text
    };
  }

  // ---------- 简谱字体 ----------
  // 简谱真正离不开的只有下面这几个「符号/数字」字体（加起来 ~400KB）：
  //   SparksNMN-EOPNumber 3KB 数字、SparksNMN-Bravura 328KB 小节线/符号、
  //   SparksNMN-mscore-20 20KB 升降号、Roman 51KB 调号等文字
  // 中文大字体（CommonLight / CommonSerif / CommonBlack）已移除：jp2 简谱的中文
  // 标题/文字一律走系统字体（body 的 Microsoft YaHei 等），不再加载 4~8MB 的 CJK 字体。
  var CORE_FAMS = ['Roman', 'RomanItalic', 'SparksNMN-EOPNumber',
    'SparksNMN-mscore-20', 'SparksNMN-Bravura'];
  var TEXT_FAMS = [];
  var FAMS = TEXT_FAMS.concat(CORE_FAMS);
  var fontsReady = false, fontsInjected = false;

  function fmtFor(u) {
    if (/\.woff2$/i.test(u)) return ' format("woff2")';
    if (/\.woff$/i.test(u)) return ' format("woff")';
    if (/\.ttf$/i.test(u)) return ' format("truetype")';
    if (/\.otf$/i.test(u)) return ' format("opentype")';
    return '';
  }

  // 字体来源，优先级：
  //   1) window.fontRootList = [ 'https://…/font/', … ]  多源兜底，按顺序尝试（推荐）
  //   2) window.fontLocalRoot（+ 可选的 window.fontCdnRoot）  单个源
  // 每个源后面的路径都是 fontLoadData 里的 url（如 roman/roman.woff2），
  // 所以以 "/" 结尾的目录最省心；没写结尾的会自动补上。
  function fontRoots() {
    var roots = [];
    var list = window.fontRootList;
    if (list && list.length) {
      for (var i = 0; i < list.length; i++) {
        var r = String(list[i] || '').trim();
        if (!r) continue;
        if (!/\/$/.test(r)) r += '/';
        roots.push(r);
      }
      if (roots.length) return roots;
    }
    var local = window.fontLocalRoot || 'assets/fonts/';
    if (!/\/$/.test(local)) local += '/';
    roots.push(local);
    var cdn = String(window.fontCdnRoot || '').trim();
    if (cdn) {
      if (!/\/$/.test(cdn)) cdn += '/';
      roots.push(cdn);
    }
    return roots;
  }

  function injectFonts() {
    if (fontsInjected) return;
    fontsInjected = true;
    var list = window.fontLoadData || [];
    if (!list.length) return;
    var skipText = (window.KB_JP_TEXT_FONTS === false);   // 关掉中文大字体（4~8MB/个）
    var roots = fontRoots();
    var css = [];
    var skipped = 0;
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      if (skipText && TEXT_FAMS.indexOf(f.name) >= 0) { skipped++; continue; }
      var parts = [];
      for (var r = 0; r < roots.length; r++) {
        parts.push('url("' + roots[r] + f.url + '")' + fmtFor(f.url));
      }
      css.push('@font-face{font-family:"' + f.name + '";src:' + parts.join(',') +
        ';font-weight:' + (f.weight || 'normal') + ';font-display:swap;}');
    }
    var st = document.createElement('style');
    st.id = 'jpFontCss';
    st.textContent = css.join('\n');
    document.head.appendChild(st);
    if (skipped) {
      try {
        console.log('[字体] KB_JP_TEXT_FONTS=false：跳过 ' + skipped +
          ' 个中文字体，简谱里的中文用系统字体显示');
      } catch (e) { }
    }
  }

  // 字体是否真的用上了：canvas 里比较「带这个字体」和「纯 fallback」的文本宽度。
  // （document.fonts.check() 在字体族名/字重对不上时会误报 false，这里不用它。）
  function fontUsable(name) {
    try {
      var cv = document.createElement('canvas').getContext('2d');
      if (!cv) return true;
      var t = '0123456789';
      cv.font = '40px monospace';
      var w0 = cv.measureText(t).width;
      cv.font = '40px "' + name + '", monospace';
      var w1 = cv.measureText(t).width;
      return Math.abs(w0 - w1) > 0.5;
    } catch (e) { return true; }
  }

  // 只等「核心符号字体」（~400KB）就放行渲染；中文字体（4~8MB/个）不阻塞首屏，
  // 等它到位浏览器会自动换字形（位置都是按 em 算的，不会因为换字体而重排）。
  function waitFonts(cb) {
    injectFonts();
    var done = false;
    var fin = function () {
      if (done) return;
      done = true;
      fontsReady = true;
      try {
        if (!fontUsable('SparksNMN-EOPNumber')) {
          console.warn('[字体] 简谱字体没加载上（可能是字体源不可达 / 被拦截）。' +
            '当前字体源：' + fontRoots().join('  |  '));
        }
      } catch (e) { }
      cb();
    };
    var jobs = [];
    try {
      if (document.fonts && document.fonts.load) {
        for (var i = 0; i < CORE_FAMS.length; i++) {
          jobs.push(document.fonts.load('16px "' + CORE_FAMS[i] + '"'));
        }
      }
    } catch (e) { }
    if (!jobs.length) { fin(); return; }
    Promise.all(jobs).then(fin).catch(fin);
    setTimeout(fin, 3000);
  }

  // ---------- 简谱分节 ----------
  function buildJpSections(width) {
    var data = window.efData || [];
    if (!data.length) return [];
    var BASE = 100;
    var probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;';
    document.body.appendChild(probe);

    var probes = [], i, k;
    for (i = 0; i < data.length; i++) {
      var d = document.createElement('div');
      d.style.cssText = 'position:relative;width:1px;font-size:' + BASE + 'px;';
      d.innerHTML = data[i].element;
      probe.appendChild(d);
      probes.push(d);
    }

    var maxW = 0;
    for (i = 0; i < data.length; i++) {
      if (!/^musicLine--/.test(String(data[i].label || ''))) continue;
      var pr = probes[i].getBoundingClientRect();
      var all = probes[i].querySelectorAll('*');
      for (k = 0; k < all.length; k++) {
        var kr = all[k].getBoundingClientRect();
        if (kr.width < 0.5 && kr.height < 0.5) continue;
        var right = kr.right - pr.left;
        if (right > maxW) maxW = right;
      }
    }
    probe.innerHTML = '';
    document.body.removeChild(probe);

    var U = (maxW > 10) ? (width * BASE / maxW) : (width / 64);
    U *= 0.985;

    var out = [];
    for (i = 0; i < data.length; i++) {
      var sec = data[i];
      var box = document.createElement('div');
      // line-height 必须和 sparks 导出的 .wcl-equifield-root 一样是 1.15：
      // efData 的 span 全是「top:0 + transform:translateY(Nem)」绝对定位，
      // 字形在自身行盒里居中，行高变了字形的落点就跟着变。之前继承了页面的 1.5，
      // 八度点（字号只有数字的一半）比数字多下移 0.087em，就压到下面的音上、
      // 几个点糊在一起。改成 1.15 后和参考页（sparks 导出的 -简谱.html）逐点对齐。
      box.style.cssText = 'position:relative;overflow:hidden;margin:0 auto;line-height:1.15;' +
        'width:' + width + 'px;font-size:' + U + 'px;' +
        'height:' + Math.max(1, Math.round((sec.height || 0) * U)) + 'px;';
      box.innerHTML = sec.element;
      out.push({ sec: sec, el: box });
    }
    try { console.log('[简谱] 内容宽 ' + maxW.toFixed(1) + 'px → 字号 ' + U.toFixed(2) + 'px'); } catch (e) { }
    return out;
  }

  // ---------- 构建对照流 ----------
  var portraitMode = false;
  var lastGroupW = 0;
  var hFitTimers = [];
  // 横版：量「当前 DOM 里所有列」的最高值（blocks[] 里可能还有上一轮留下的旧列）
  function hColMax() {
    var host = hostEl();
    if (!host) return 0;
    var list = host.querySelectorAll('.flowCol');
    var h = 0;
    for (var i = 0; i < list.length; i++) {
      var x = list[i].offsetHeight || 0;
      if (x > h) h = x;
    }
    return h;
  }
  // 横版：简谱/字体是排完以后才量得准的，buildFlow 里那次校正可能量早了。
  // 排完 350ms / 1400ms / 2600ms 各再量一次，仍偏差就再校正（受 hFitPass 上限约束）。
  function scheduleHFit(delay) {
    if (!HORIZ) return;
    var wait = delay || 350;
    hFitTimers.push(setTimeout(function () {
      try {
        if (!HORIZ || !blocks.length || hFitPass >= 3) return;
        var wrap = wrapEl();
        if (!wrap) return;
        var hView = wrap.clientHeight || 0;
        if (hView < 80) return;
        var colH = hColMax();
        var budgetH = Math.max(120, Math.round((hView - 8) * hBandPct));
        if (colH > 0 && lastGroupW > 0 &&
          Math.abs(colH - budgetH) > Math.max(8, budgetH * 0.02)) {
          hFitPass++;
          console.log('[横版·延迟校正] 列高 ' + colH + ' / 预算 ' + budgetH +
            '，组宽 ' + lastGroupW);
          buildFlow(Math.max(200, Math.round(lastGroupW * budgetH / colH)));
        }
      } catch (eSHF) { }
    }, wait));
  }
  var boardAspect = 0;      // 键盘自身的高宽比（首次记录）

  function rebuildKeys(tries) {
    var keys = document.getElementById('keys');
    if (!keys) return;
    if (keys.clientWidth > 0) {
      try { buildKeyboard(); } catch (e) { }
      return;
    }
    if ((tries || 0) < 10) {
      requestAnimationFrame(function () { rebuildKeys((tries || 0) + 1); });
    }
  }

  // 键盘整体上移：默认「2 个键盘高」。三种来源，优先级从小到大：
  //   1) 引擎兜底 2（键盘高度的倍数）
  //   2) 页面里写的默认值 window.KB_BOARD_LIFT（倍数）/ window.KB_BOARD_LIFT_PX（像素）
  //      —— 写了它就不读 localStorage，每次打开都是文件里的值
  //   3) 运行时用「键盘」输入框 / 键盘 ↑↓ 调的（只影响本次打开，不写 localStorage）
  // 没写页面默认值时，运行时调整才按页面记住（localStorage key: kb-lift:<页面名>）。
  var boardLiftPx = null;          // 运行时调过的绝对值；null = 用默认值

  function liftStoreKey() { return 'kb-lift:' + headPageName(); }

  function fileLift(v) {
    var px = parseFloat(window.KB_BOARD_LIFT_PX);
    if (isFinite(px) && px >= 0) return Math.min(px, Math.max(120, v * 8));
    var pct = parseFloat(window.KB_BOARD_LIFT);
    if (isFinite(pct) && pct >= 0) return Math.max(0, Math.min(4, pct)) * v;
    return null;
  }

  function hasFileLift() {
    var px = parseFloat(window.KB_BOARD_LIFT_PX);
    if (isFinite(px) && px >= 0) return true;
    var pct = parseFloat(window.KB_BOARD_LIFT);
    return isFinite(pct) && pct >= 0;
  }

  function loadBoardLift() {
    boardLiftPx = null;
    if (hasFileLift()) return;      // 文件里定死了默认值，就不读上次存的
    try {
      var v = parseFloat(localStorage.getItem(liftStoreKey()));
      boardLiftPx = isFinite(v) ? Math.max(0, v) : null;
    } catch (e) { boardLiftPx = null; }
  }

  // 录制页收到的「键盘上移」是跟舞台宽成比例的值（编辑页 540、录制页 1080，px 不能直接搬），
  // 存成比例，每次同步时按当前舞台宽算 px —— 这样舞台变宽（进 rec-mode）后也不会停在旧 px 上。
  var boardLiftRatio = null;

  // 横版的「键盘高低 / 琴键高」按舞台高的比例记，数值对外显示成当前舞台下的 px，
  // 这样 0 就是贴底，窗口缩放后比例不变。
  var hLiftRatio = null, hKeyRatio = null;
  function hStageH() {
    var st = document.querySelector('.stage');
    return st ? (st.clientHeight || 0) : 0;
  }
  function hLiftPx() {
    var H = hStageH();
    return (hLiftRatio != null && H > 0) ? Math.round(hLiftRatio * H) : 0;
  }
  function hKeyPx() {
    var H = hStageH();
    if (!(H > 0)) return 0;
    if (hKeyRatio != null) return Math.round(hKeyRatio * H);
    // 默认键高 = 舞台高的 20%；页面可用 window.KB_H_KEY_RATIO 改（0.06 ~ 0.45）
    var v = parseFloat(window.KB_H_KEY_RATIO);
    return Math.round(H * ((isFinite(v) && v >= 0.06 && v <= 0.45) ? v : 0.20));
  }
  function setHLift(px) {
    var H = hStageH();
    if (!(H > 0)) return;
    var v = parseFloat(px);
    hLiftRatio = isFinite(v) ? Math.max(0, Math.min(0.45, v / H)) : 0;
    var bd = document.getElementById('board');
    if (bd) bd.style.marginBottom = Math.round(hLiftRatio * H) + 'px';
    try { syncBoardLift(); } catch (e) { }
    hRelayout();
  }
  function setHKey(px) {
    var H = hStageH();
    if (!(H > 0)) return;
    var v = parseFloat(px);
    hKeyRatio = isFinite(v) ? Math.max(0.06, Math.min(0.45, v / H)) : 0.20;
    applyHKeyHeight();
    hRelayout();
  }
  function applyHKeyHeight() {
    var st = document.querySelector('.stage');
    if (!st || !HORIZ) return;
    st.style.setProperty('--kb-key-h', hKeyPx() + 'px');
    try { syncBoardLift(); } catch (e) { }
    if (typeof window.refreshStepInputs === 'function') {
      try { window.refreshStepInputs(); } catch (eR) { }
    }
  }
  // 谱面区 / 键盘高度变了，整条谱要重排（防抖，避免连续输入时反复排）
  var hRelayoutTimer = null;
  function hRelayout() {
    if (!HORIZ) return;
    if (hRelayoutTimer) clearTimeout(hRelayoutTimer);
    hRelayoutTimer = setTimeout(function () {
      hRelayoutTimer = null;
      try { buildFlow(); } catch (e) { }
    }, 40);
  }

  function liftTarget(h) {
    if (HORIZ) return hLiftPx();                    // 横版：0 = 键盘贴舞台底
    if (boardLiftRatio !== null) {
      var stW = (document.querySelector('.stage') || {}).clientWidth || 0;
      if (stW > 0) return boardLiftRatio * stW;
    }
    if (boardLiftPx !== null) return boardLiftPx;   // 本次打开时调过的
    var fl = fileLift(h);                            // 页面文件里的默认值
    if (fl !== null) return fl;
    return h * 2;                                    // 引擎兜底：2 个键盘高
  }

  function setBoardLiftRatio(r) {
    var v = parseFloat(r);
    boardLiftRatio = isFinite(v) ? Math.max(0, Math.min(1.2, v)) : null;
    boardLiftPx = null;
    syncBoardLift();
  }

  function syncBoardLift() {
    var st = document.querySelector('.stage');
    var bd = document.getElementById('board');
    if (!st || !bd) return;
    var h = bd.getBoundingClientRect().height || 0;
    if (HORIZ) {
      // 横版：键盘在舞台底部，--kb-lift 换成 margin-bottom（0 = 贴底）
      bd.style.marginBottom = Math.round(hLiftPx()) + 'px';
    }
    st.style.setProperty('--kb-lift', liftTarget(h).toFixed(1) + 'px');
    if (typeof window.refreshStepInputs === 'function') {
      try { window.refreshStepInputs(); } catch (eR) { }
    }
  }

  // 键盘 ↑ / ↓：调过之后按页面存绝对值（除非文件里写了默认值）
  function nudgeBoardLift(delta) {
    var st = document.querySelector('.stage');
    var bd = document.getElementById('board');
    if (!st || !bd) return;
    var h = bd.getBoundingClientRect().height || 0;
    var max = Math.max(120, (st.getBoundingClientRect().height || 800) * 0.6);
    var next = Math.min(max, Math.max(0, liftTarget(h) + delta));
    boardLiftPx = next;
    if (!hasFileLift()) {
      try { localStorage.setItem(liftStoreKey(), String(Math.round(next))); } catch (e) { }
    }
    syncBoardLift();
    try { console.log('[键盘] 上移 ' + Math.round(next) + 'px'); } catch (e2) { }
  }

  function setBoardLift(px) {
    var v = parseFloat(px);
    boardLiftPx = isFinite(v) ? Math.max(0, v) : 0;
    if (!hasFileLift()) {
      try { localStorage.setItem(liftStoreKey(), String(Math.round(boardLiftPx))); } catch (e) { }
    }
    syncBoardLift();
  }

  (function wireKbButtons() {
    var up = document.getElementById('kbUp');
    var down = document.getElementById('kbDown');
    // 一格 12px；按住 Shift 点 = 微调 4px
    function step(ev) { return (ev && ev.shiftKey) ? 4 : 12; }
    if (up && up.addEventListener) up.addEventListener('click', function (ev) { nudgeBoardLift(-step(ev)); });
    if (down && down.addEventListener) down.addEventListener('click', function (ev) { nudgeBoardLift(step(ev)); });
  })();
  loadBoardLift();

  // 页面里写的默认谱面缩放（window.KB_FLOW_ZOOM），启动就生效；
  // 之后用输入框/按钮调整仍然可以在运行时改
  (function applyPageZoom() {
    var z = parseFloat(window.KB_FLOW_ZOOM);
    if (isFinite(z) && z > 0) flowZoom = Math.max(0.25, Math.min(1.4, z));
  })();

  // 竖屏：键盘宽度对齐谱面组宽，高度按原比例缩放
  // 竖屏下不对键盘做宽度/高度缩放：
  // 白键黑键都是按容器宽度算绝对坐标，容器一变窄而键位没来得及重算，
  // 就会全部跑到可视区外（表现为整块黑）。这里只保证样式干净。
  function applyPortraitWidth() {
    var board = document.getElementById('board');
    if (!board) return;
    board.style.maxWidth = '';
    board.style.margin = '';
    board.style.height = '';
    board.style.minHeight = '';
  }

