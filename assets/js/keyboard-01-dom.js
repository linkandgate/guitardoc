/* keyboard 播放引擎拆分件：DOM 取元素 + 键盘绘制 + 状态（状态块须与 buildKeyboard 同件：行 171 的调用读 prevOn/pressedStyle，原 IIFE 靠 var 提升在调用时为 undefined）
   原文件 assets/keyboard-core.js 行 9–187（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';

  // ---------- DOM ----------
  // 演示页和播放页共用这份引擎，但两边 DOM 不一样：播放页只保留舞台 + 控制条，
  // 其它的（导入按钮、导出视频、状态栏、图例…）都没有。这里用 ui() 取元素，
  // 取不到就给一个「空元素」顶着 —— 相关功能自然失效，但不会报错。
  function ui(id, fallback) {
    var el = document.getElementById(id);
    if (el) return el;
    var o = {
      style: {}, className: '', textContent: '', innerHTML: '',
      value: '', checked: false, disabled: false, hidden: false, options: [],
      classList: {
        add: function () { }, remove: function () { },
        toggle: function () { }, contains: function () { return false; }
      },
      addEventListener: function () { },
      removeEventListener: function () { },
      appendChild: function () { return null; },
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      getBoundingClientRect: function () {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      }
    };
    if (fallback) {
      for (var k in fallback) o[k] = fallback[k];
    }
    return o;
  }

  var keysRoot = ui('keys');
  var playBtn = ui('playBtn');
  var restartBtn = ui('restartBtn');
  var soundChk = ui('soundChk', { checked: true });
  var labelChk = ui('labelChk', { checked: true });
  var colorModeSel = ui('colorMode', { value: 'octave' });
  // 88 键模式已取消（需求：界面不再提供「88 键」选项，键区固定跟随曲子音域）。
  // 页面里已删掉 #fullChk 元素 → ui() 返回占位对象；这里再把 checked 钉死为 false，
  // 旧数据里的 full88 也不会再把 88 键模式打开（setter 空实现，赋值不会报错）。
  var fullChk = ui('fullChk', { checked: false });
  Object.defineProperty(fullChk, 'checked', { get: function () { return false; }, set: function () { } });
  var startMeasSel = document.getElementById('startMeas');
  var volInput = ui('vol', { value: '100' });
  var statusEl = ui('status');
  var timeEl = ui('time');
  var barfill = ui('barfill');
  var legendEl = ui('legend');
  var expBtn = ui('expBtn');

  // ---------- 键盘绘制 ----------
  var BLACK = { 1: 1, 3: 1, 6: 1, 8: 1, 10: 1 };
  // 黑键命名沿用教学惯例：D♭ E♭ F♯ A♭ B♭
  var NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  var keyEls = {};          // midi -> element
  var viewLow = 21, viewHigh = 108;
  var lastWi = 0;           // 最近一次 buildKeyboard 的白键数（供宽度复查）
  var narrowRecheck = null; // 键床太窄时的延迟复查定时器
  // 黑键比例：固定值，不提供滑块。页面键盘与视频导出共用这两个数。
  var KW = 0.75;            // 黑键宽度 ÷ 白键宽度
  var KH = 0.56;            // 黑键长度 ÷ 白键长度

  function isWhite(m) { return !BLACK[m % 12]; }
  function noteName(m) { return NAMES[m % 12] + (Math.floor(m / 12) - 1); }

  // 按下时的配色方案
  var COLOR_MODE = 'octave';

  // 每个八度一种颜色：低八度蓝紫 → 高八度红，全部取深色（明度 42%）
  function octaveHue(o) {
    return Math.round(265 - Math.max(0, Math.min(8, o)) * 33.125);
  }
  function octaveColor(m) {
    var o = Math.floor(m / 12) - 1;                 // A0~B0 → 0，C8 → 8
    return 'hsl(' + octaveHue(o) + ', 66%, 42%)';
  }

  // 音区配色：低音蓝紫 → 高音红，连续渐变
  function pitchHue(m) {
    var t = Math.max(0, Math.min(1, (m - 21) / 87));
    return 250 - 250 * t;
  }
  function pitchColor(m) {
    return 'hsl(' + Math.round(pitchHue(m)) + ', 68%, 44%)';
  }

  /* 按键高亮每帧都会问一次颜色。原来每次都现拼 hsl() 字符串 ——
     一首曲子几百个音、每秒六十帧，字符串垃圾堆得很快。
     这里按「配色方案 + 音高 + 声部」缓存：换配色方案时键自然不同，不用手动清缓存。 */
  var colorCache = {};
  function colorOf(n) {
    var part = (n && typeof n.part === 'number') ? n.part : 0;
    var key = COLOR_MODE + '|' + n.midi + '|' + part;
    var c = colorCache[key];
    if (c !== undefined) return c;
    if (COLOR_MODE === 'octave') c = octaveColor(n.midi);
    else if (COLOR_MODE === 'track') c = n.trackColor || '#2f81f7';
    else if (COLOR_MODE === 'keytype') c = isWhite(n.midi) ? '#2f81f7' : '#ffb86b';
    else if (COLOR_MODE === 'pitch') c = pitchColor(n.midi);
    else c = '#2f81f7';                            // uniform
    colorCache[key] = c;
    return c;
  }

  // 只画 low~high（两端都落在白键上），像教学键盘那样一段一段地看
  function buildKeyboard(low, high) {
    low = Math.max(21, Math.min(108, low));
    high = Math.min(108, Math.max(low + 12, high));
    while (low > 21 && !isWhite(low)) low--;
    while (high < 108 && !isWhite(high)) high++;

    var items = [], wi = 0, m;
    for (m = low; m <= high; m++) {
      if (isWhite(m)) { items.push({ m: m, black: false, wi: wi }); wi++; }
      else items.push({ m: m, black: true, wi: wi - 1 });
    }

    var W = 100 / wi;                       // 一个白键的宽度（百分比）
    var pxW = keysRoot.clientWidth / wi;    // 一个白键的像素宽，用来定字号
    var fWhite = Math.max(7, Math.min(11, pxW * 0.36));
    var fBlack = Math.max(6, Math.min(9, pxW * 0.30));
    var blackNarrow = (pxW * KW) < 15;      // 黑键太窄时省掉八度数字

    keysRoot.innerHTML = '';
    keyEls = {};
    prevOn = {};
    pressedStyle = {};

    var sawNarrow = false;   // 本次构建是否有白键因太窄被隐掉音名
    items.forEach(function (it) {
      var d = document.createElement('div');
      d.className = 'key ' + (it.black ? 'black' : 'white');
      d.dataset.midi = String(it.m);   // 供外部校验/工具识别键位（不影响渲染）
      if (it.black) {
        var bw = W * KW, cx = (it.wi + 1) * W;
        d.style.left = (cx - bw / 2) + '%';
        d.style.width = 'calc(' + bw + '% + 0.4px)';
        d.style.height = (KH * 100) + '%';
      } else {
        // 宽度多给 0.5px：百分比定位在小数累加时会出现亚像素缝隙
        // （表现就是某两个键之间露出一条背景线），重叠一点即可消除。
        d.style.left = (it.wi * W) + '%';
        d.style.width = 'calc(' + W + '% + 0.5px)';
      }
      var lab = document.createElement('span');
      lab.className = 'lab';
      // 键太窄时整体隐藏；能显示时一律带音区（C4 / D4），不再退化成纯字母
      var tooNarrow = pxW < 11;
      if (it.black || tooNarrow) {
        if (!it.black) sawNarrow = true;
        lab.textContent = '';
        lab.style.visibility = 'hidden';
      } else {
        lab.textContent = noteName(it.m);
        lab.style.fontSize = fWhite + 'px';
        lab.style.visibility = labelChk.checked ? 'visible' : 'hidden';
      }
      d.appendChild(lab);
      keysRoot.appendChild(d);
      keyEls[it.m] = d;
    });

    viewLow = low;
    viewHigh = high;

    // 构建时键床宽度还没就绪（pxW<11 会把音名整板隐掉，boot 时布局未稳定就会中招）：
    // 记下来，等宽度就绪后复查一次并重建，避免音名丢失
    lastWi = wi;
    if (sawNarrow) {
      clearTimeout(narrowRecheck);
      narrowRecheck = setTimeout(function () {
        narrowRecheck = null;
        if (lastWi > 0 && keysRoot.clientWidth / lastWi >= 11) buildKeyboard(viewLow, viewHigh);
      }, 400);
    }
  }

  // 按曲子实际用到的音域取景，至少 2 个八度
  function fitRange(list) {
    var lo = 108, hi = 21;
    list.forEach(function (n) {
      if (n.midi < lo) lo = n.midi;
      if (n.midi > hi) hi = n.midi;
    });
    if (hi - lo < 24) {
      var pad = Math.ceil((24 - (hi - lo)) / 2);
      lo -= pad; hi += pad;
    }
    return [Math.max(21, lo), Math.min(108, hi)];
  }

  buildKeyboard(viewLow, viewHigh);

  // ---------- 状态 ----------
  var notes = [];        // { midi, time, dur, vel, color }
  var total = 0;         // 总时长（秒）
  var prevOn = {};       // 上一帧亮着的键
  var active = [];       // 正在响的音符（增量维护，避免每帧扫全表）
  var recentOn = [];     // 最近 0.2 秒内新按下的音符（做回弹用）
  var pressedStyle = {}; // midi -> 已写入的 transform，避免重复赋值
  var lastUi = 0;        // 进度条/时间文字的上次刷新时间
  var schedPtr = 0;      // 已调度的音符下标
  var visPtr = 0;        // 已触发过弹奏动效的音符下标
  var lastStart = {};    // midi -> 最近一次按下的时间（画布导出用）
  var startTime = 0;     // 音乐 0 时刻对应的 audioContext 时间
  var playing = false;
  var nodes = [];        // 已创建的振荡器，用于重播时清理

