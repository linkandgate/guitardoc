/* keyboard 播放引擎拆分件：谱面信息（曲名/调号/拍号/速度）+ 标题距顶 + 底部字幕
   原文件 assets/keyboard-core.js 行 1241–1724（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ---------- 谱面顶部的「谱面信息」：曲名 + 1=X | NN BPM | 4/4 ----------
  // 数据来源：MusicXML（key/time/sound tempo）优先，其次 MIDI（header.tempos /
  // timeSignatures / keySignatures）。没有对应字段就不显示那一项。
  var KEY_NAMES = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
  var midiInfo = { tempo: 0, beats: 0, beatType: 0, key: '' };

  function jianpuKeyName(fifths) {
    if (typeof fifths !== 'number' || !isFinite(fifths)) return '';
    var i = Math.max(-7, Math.min(7, Math.round(fifths))) + 7;
    return '1=' + KEY_NAMES[i].replace(/#/g, '♯').replace(/b/g, '♭');
  }

  // MIDI 的 keySignatures 给的是 'C' / 'Am' 这种，换成简谱的 1=X
  // （小调和它的关系大调同调号，所以直接按五度数查表即可）
  function midiKeyToJianpu(k) {
    var s = String(k || '').trim().replace(/m$/i, '');
    var map = {
      'Cb': -7, 'Gb': -6, 'Db': -5, 'Ab': -4, 'Eb': -3, 'Bb': -2, 'F': -1,
      'C': 0, 'G': 1, 'D': 2, 'A': 3, 'E': 4, 'B': 5, 'F#': 6, 'C#': 7
    };
    if (!s || !(s in map)) return '';
    return jianpuKeyName(map[s]);
  }

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 去掉文件后缀（作品标题不应出现 .musicxml / .mid 等扩展名）
  function stripFileExt(s) {
    return String(s == null ? '' : s).replace(/\.(musicxml|mxl|xml|mid|midi|svg|mp3|wav|flac|ogg|jpg|jpeg|png|webp|gif|txt|json|js)$/i, '');
  }

  // 自动值：曲名、以及「调号 | 速度 | 拍号」那一行
  function autoHeadTitle() {
    var t = (scoreMeta && scoreMeta.title) || '';
    if (!t) t = titleFromJp() || '';
    if (!t) t = (score && score.title) || '';
    if (!t) t = String(curLabel || '');
    return stripFileExt(t).trim();
  }

  function autoHeadMeta() {
    var info = (score && score.info) || {};
    var key = jianpuKeyName(info.fifths) || midiKeyToJianpu(midiInfo.key);
    var tempo = Math.round(info.tempo || midiInfo.tempo || 0);
    var beats = info.beats || midiInfo.beats || 0;
    var beatType = info.beatType || midiInfo.beatType || 0;
    var meta = [];
    if (key) meta.push(key);
    if (tempo > 0) meta.push(tempo + ' BPM');
    if (beats && beatType) meta.push(beats + '/' + beatType);
    return meta.join(' | ');
  }

  // 集合（如「原神谱 · 4集」）的水平位置：页面里 window.KB_COL_LEFT（距左 px，默认 30）
  // 或 window.KB_COL_RIGHT（距右 px，写了它贴右边并忽略 KB_COL_LEFT）
  // 集合用字：默认「期」（小红书），抖音/快手页面里写 window.KB_COL_UNIT = '集'
  function colUnit() {
    var u = window.KB_COL_UNIT;
    return (typeof u === 'string' && u.trim()) ? u.trim().slice(0, 2) : '期';
  }
  function colPos() {
    var r = parseFloat(window.KB_COL_RIGHT);
    if (isFinite(r)) return { right: r };
    var l = parseFloat(window.KB_COL_LEFT);
    return { left: isFinite(l) ? l : 30 };
  }
  function applyColStyle() {
    var head = document.getElementById('scoreHead') || document.querySelector('.stage');
    if (!head) return;
    var p = colPos();
    if (p.right != null) {
      head.style.setProperty('--kb-col-right', p.right + 'px');
      head.style.removeProperty('--kb-col-left');
    } else {
      head.style.setProperty('--kb-col-left', p.left + 'px');
      head.style.removeProperty('--kb-col-right');
    }
  }

  // 集合文字里的「期 / 集」跟着当前平台走：作品信息是跨平台共享的，
  // 但小红书用「期」、抖音/快手用「集」，换平台时只换这个尾字，数字和其余文字不动。
  function colTextForPlatform(col) {
    var s = String(col || '').trim();
    if (!s) return '';
    var u = colUnit();
    if (u === '期' || u === '集') {
      if (/[期集]$/.test(s)) s = s.slice(0, -1) + u;
      else if (/\d$/.test(s)) s = s + u;   // 只写了数字（如「4」）就补上平台用字
    }
    return s;
  }

  function renderScoreHead() {
    var el = document.getElementById('scoreHead');
    if (!el) return;
    if (window.KB_NO_SCORE_HEAD) { el.hidden = true; return; }
    var e = headEdits.songs[headSongKey()] || {};
    var title = String(e.title || autoHeadTitle() || '').trim();
    var meta = String(e.meta || autoHeadMeta() || '').trim();
    var sub = String(headEdits.sub || '').trim();
    // 集合信息（例如「原神谱 · 4期」）和副标题同一行：集合绝对定位在左侧，副标题仍居中；
    // 曲名单独一行、照样居中，所以集合不参与任何居中计算
    var col = colTextForPlatform(e.col);
    if (!title && !meta && !sub && !col) { el.hidden = true; el.innerHTML = ''; return; }
    var colCls = 'sh-col' + (colPos().right != null ? ' to-right' : '');
    // 横版：副标题放到标题右侧（间隔 50px），竖版保持原来「标题一行、副标题一行」
    var subInline = HORIZ && !!sub && !!title;
    el.classList.toggle('h-head', HORIZ);
    // 横版：副标题在标题右侧，集合浮在左上角（不占行高）
    var rowHasText = !!(sub && !subInline);
    var colHtml = col ? '<div class="' + colCls + (HORIZ ? ' h-corner' : '') + '">' + escHtml(col) + '</div>' : '';
    var rowHtml = (rowHasText || (col && !HORIZ))
      ? '<div class="sh-row' + (rowHasText ? '' : ' col-only') + '">' +
      ((sub && !subInline) ? '<div class="sh-sub">' + escHtml(sub) + '</div>' : '') +
      (HORIZ ? '' : colHtml) +
      '</div>'
      : '';
    el.innerHTML =
      (title ? '<div class="sh-title">' +
        '<span class="sh-name">' + escHtml(title) + '</span>' +
        (subInline ? '<span class="sh-sub">' + escHtml(sub) + '</span>' : '') +
        '</div>' : '') +
      rowHtml +
      (HORIZ ? colHtml : '') +
      (meta ? '<div class="sh-meta">' + escHtml(meta) + '</div>' : '');
    applyColStyle();
    applyHeadSizes();
    el.hidden = false;
  }

  // ---------- 谱面信息的手动修改 ----------
  // 副标题（作品信息，例如「原神 · 璃月」）按页面记；标题 / 谱面信息按曲目记。
  // 都存在 localStorage（键 kb-head:<页面>），刷新还在。
  var headEdits = { sub: '', songs: {}, sizes: { title: 0, sub: 0 } };
  // 字号（px，0 = 用 CSS 默认）：标题 25 / 副标题 13
  var headSizes = { title: 0, sub: 0 };
  function headPageName() {
    var base = 'page';
    try { base = String(location.pathname || '').split('/').pop() || 'page'; } catch (e) { }
    // 合并页（一个文件装多个平台）用 window.KB_PAGE_NS 做后缀，
    // 各平台的 键盘位置/琴键高/标题距顶 分开存：kb-*:<页面>|<平台>
    // （字幕文本是跨平台共用的，键里不带平台后缀，见 captionStoreKey）
    var ns = String(window.KB_PAGE_NS || '').trim();
    return base + (ns ? '|' + ns : '');
  }
  // 作品信息（标题 / 副标题 / 集合 / 谱面信息 / 字号）是「这首曲子」的属性，
  // 跟发到哪个平台无关：换平台要显示同一套，所以键里不带平台后缀。
  function workPageName() {
    try { return String(location.pathname || '').split('/').pop() || 'page'; } catch (e) { return 'page'; }
  }
  function headStoreKey() { return 'kb-head:' + workPageName(); }
  function headLegacyKey() { return 'kb-head:' + headPageName(); }
  function headSongKey() { return autoHeadTitle() || '(未命名)'; }

  // 抬头（集合 / 副标题 / 谱面信息）跟着舞台宽度等比放大：
  // 编辑页舞台约 540 宽、录制页是 1080 宽，字号如果写死 px，成片里就只剩一半大小。
  // 这里把「舞台宽 ÷ 540」写成 CSS 变量 --kb-ui-scale，CSS 里用 calc(14px * var(--kb-ui-scale))，
  // 于是页面上看到的比例和 1080×1920 成片里完全一致。
  var UI_REF_W = 540;
  function uiScale() {
    var st = document.querySelector('.stage');
    var w = st ? st.clientWidth : 0;
    if (!(w > 0)) return 1;
    return Math.max(0.55, Math.min(2.6, w / UI_REF_W));
  }
  function syncUiScale() {
    var st = document.querySelector('.stage');
    if (!st) return;
    var w = st.clientWidth || 0;
    st.style.setProperty('--kb-ui-scale', uiScale().toFixed(3));
    // 还有一套「按 1080 画布写的 px」：字幕距底边、琴键高这些参数说的都是「成片 1080 宽下多少 px」，
    // 编辑页（540 宽）显示时要乘 0.5，录制页（1080 宽）就是原值 —— 这样预览和成片位置一致
    if (w > 0) st.style.setProperty('--kb-px-scale', (Math.max(0.2, Math.min(3, w / 1080))).toFixed(4));
  }

  // 字号默认值也允许写在页面文件里：window.KB_HEAD_TITLE_SIZE / window.KB_HEAD_SUB_SIZE
  // （单位同样是编辑页 540 宽的 px；副标题会按舞台比例放大，集合信息跟着副标题一起变）
  function headSizeFallback(which) {
    var v = parseFloat(which === 'title' ? window.KB_HEAD_TITLE_SIZE : window.KB_HEAD_SUB_SIZE);
    return (isFinite(v) && v > 0) ? v : 0;
  }

  function applyHeadSizes() {
    var head = document.getElementById('scoreHead') || document.querySelector('.stage');
    if (!head) return;
    syncUiScale();
    var t = headSizes.title > 0 ? headSizes.title : headSizeFallback('title');
    var s = headSizes.sub > 0 ? headSizes.sub : headSizeFallback('sub');
    if (t > 0) head.style.setProperty('--kb-head-title-size', t + 'px');
    else head.style.removeProperty('--kb-head-title-size');
    // 副标题填的是「540 宽」下的 px，乘舞台比例这件事交给 CSS 的 calc 做（--kb-ui-scale 会随窗口变），
    // 这里只存原始数字；集合信息用的是同一个变量，所以副标题改多大它就多大
    if (s > 0) head.style.setProperty('--kb-head-sub-size', s + 'px');
    else head.style.removeProperty('--kb-head-sub-size');
  }

  function setHeadSizes(t, s) {
    var tv = parseFloat(t), sv = parseFloat(s);
    headSizes.title = (isFinite(tv) && tv > 0) ? Math.max(8, Math.min(120, tv)) : 0;
    headSizes.sub = (isFinite(sv) && sv > 0) ? Math.max(6, Math.min(80, sv)) : 0;
    headEdits.sizes = { title: headSizes.title, sub: headSizes.sub };
    applyHeadSizes();
  }

  function loadHeadEdits() {
    headEdits = { sub: '', songs: {}, sizes: { title: 0, sub: 0 } };
    headSizes = { title: 0, sub: 0 };
    try {
      var raw = localStorage.getItem(headStoreKey());
      // 老版本把作品信息按平台分开存（kb-head:<页面>|<平台>）：读到旧键就迁移到公共键
      if (!raw) {
        raw = localStorage.getItem(headLegacyKey());
        if (raw) { try { localStorage.setItem(headStoreKey(), raw); } catch (eM) { } }
      }
      var o = JSON.parse(raw || 'null');
      if (o && typeof o === 'object') {
        headEdits.sub = String(o.sub || '');
        headEdits.songs = (o.songs && typeof o.songs === 'object') ? o.songs : {};
        if (o.sizes && typeof o.sizes === 'object') {
          var tv = parseFloat(o.sizes.title), sv = parseFloat(o.sizes.sub);
          headSizes.title = (isFinite(tv) && tv > 0) ? Math.max(8, Math.min(120, tv)) : 0;
          headSizes.sub = (isFinite(sv) && sv > 0) ? Math.max(6, Math.min(80, sv)) : 0;
          headEdits.sizes = { title: headSizes.title, sub: headSizes.sub };
        }
      }
    } catch (e) { }
    // 兼容旧的「作品信息」键
    if (!headEdits.sub) {
      try {
        headEdits.sub = String(localStorage.getItem('kb-work:' + workPageName())
          || localStorage.getItem('kb-work:' + headPageName()) || '');
      } catch (e2) { }
    }
    applyHeadSizes();
  }
  function saveHeadEdits() {
    try { localStorage.setItem(headStoreKey(), JSON.stringify(headEdits)); } catch (e) { }
    try { localStorage.removeItem(headLegacyKey()); } catch (eL2) { }
    try { localStorage.removeItem('kb-work:' + workPageName()); } catch (e2) { }
    try { localStorage.removeItem('kb-work:' + headPageName()); } catch (e3) { }
  }
  // ---------- 标题与舞台顶边的距离（--kb-head-top）----------
  // 来源优先级：本次打开时按钮调的 > 页面里写的 window.KB_HEAD_TOP >
  // localStorage 里记住的值（kb-head-top:<页面名>）> 默认 10
  function headTopStoreKey() { return 'kb-head-top:' + headPageName(); }
  function headTopPx() {
    var el = document.getElementById('scoreHead');
    var v = el ? parseFloat(getComputedStyle(el).paddingTop) : 10;
    return isFinite(v) ? Math.round(v) : 10;
  }
  function fileHeadTop() {
    var v = parseFloat(window.KB_HEAD_TOP);
    return isFinite(v) ? Math.max(0, Math.min(300, v)) : null;
  }
  function syncHeadTop(px) {
    var stage = document.querySelector('.stage');
    if (!stage) return;
    var v = (px == null) ? 10 : Math.max(0, Math.min(300, px));
    stage.style.setProperty('--kb-head-top', v.toFixed(0) + 'px');
  }
  function setHeadTop(px) {
    var v = parseFloat(px);
    if (!isFinite(v)) return;
    v = Math.max(0, Math.min(300, v));
    // 文件里写了默认值就不写 localStorage（每次打开都回到文件值）
    if (fileHeadTop() === null) {
      try { localStorage.setItem(headTopStoreKey(), String(Math.round(v))); } catch (e) { }
    }
    syncHeadTop(v);
  }
  function loadHeadTop() {
    var v = fileHeadTop();
    if (v === null) {
      try {
        var s = parseFloat(localStorage.getItem(headTopStoreKey()));
        if (isFinite(s)) v = s;
      } catch (e) { }
    }
    syncHeadTop(isFinite(v) ? v : 10);
  }

  function setWorkLabel(v) {
    headEdits.sub = String(v == null ? '' : v).trim();
    saveHeadEdits();
    try { renderScoreHead(); } catch (e2) { }
  }

  // ---------- 底部字幕：显示在键盘下方那块空白里，按曲长平均分给每一行 ----------
  // 按钮「字幕」弹窗里填多行文本 + 距底边 px；
  // 第 i 行显示区间 = [i*dur/n, (i+1)*dur/n)，空白行就是一段空白。
  // 「距底边」留空（null）= 在那块空白里上下左右都居中。
  var captionLines = [], captionOffset = null, captionLastIdx = -2;   // null = 居中

  function fileCaptionBottom() {
    var v = parseFloat(window.KB_CAPTION_BOTTOM);
    return isFinite(v) ? Math.max(0, Math.min(400, v)) : null;
  }

  // 平台默认字幕：平台参数里写的那句（三家可以各写一份），页面里没存过字幕时用它
  function fileCaptionText() {
    var t = window.KB_CAPTION_TEXT;
    return (t == null) ? '' : String(t).replace(/\r\n/g, '\n');
  }

  // 字幕文本是跨平台共用的属性（和作品信息一样）：在任意平台上改的字幕，
  // 切到别家平台也显示同一份，所以键里不带平台后缀。
  // 「距底边」位置不受影响：各平台仍由自己的 KB_CAPTION_BOTTOM 控制。
  function captionStoreKey() { return 'kb-caption:' + workPageName(); }
  function captionEl() { return document.getElementById('kbCaption'); }

  function applyCaptionStyle() {
    var st = document.querySelector('.stage');
    if (st) {
      if (captionOffset == null) st.style.removeProperty('--kb-caption-bottom');
      else st.style.setProperty('--kb-caption-bottom', Math.max(0, captionOffset) + 'px');
    }
    var el = captionEl();
    if (el) el.classList.toggle('center', captionOffset == null);
  }

  function normalizeCaptionLines(text) {
    var arr = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
    while (arr.length && !String(arr[arr.length - 1]).trim()) arr.pop();
    return arr;
  }

  function setCaptionText(text, offset) {
    captionLines = normalizeCaptionLines(text);
    // 对话框填什么就用什么（留空 = 居中）；页面里的 KB_CAPTION_BOTTOM 只是「默认值」，
    // 刷新后会回到它，这里不强制覆盖
    if (offset === '' || offset == null) captionOffset = null;   // 留空 = 居中
    else if (isFinite(parseFloat(offset))) {
      captionOffset = Math.max(0, Math.min(400, parseFloat(offset)));
    }
    captionLastIdx = -2;
    applyCaptionStyle();
    try {
      var keep = { text: captionLines.join('\n') };
      if (fileCaptionBottom() === null) keep.offset = captionOffset;
      localStorage.setItem(captionStoreKey(), JSON.stringify(keep));
    } catch (e) { }
    updateCaption(captionNow());
  }

  function loadCaption() {
    var fixed = fileCaptionBottom();
    // 先清空再读：切平台时换的是另一条存档键，不清空就会把上一家的字幕/位置带过来
    captionLines = [];
    captionOffset = null;
    try {
      var o = JSON.parse(localStorage.getItem(captionStoreKey()) || 'null');
      if (o && typeof o === 'object') {
        captionLines = normalizeCaptionLines(o.text || '');
        if (fixed === null && o.offset !== undefined) {
          captionOffset = (o.offset === null || o.offset === '') ? null
            : (isFinite(parseFloat(o.offset)) ? Math.max(0, Math.min(400, parseFloat(o.offset))) : null);
        }
      }
    } catch (e) { }
    // 没存过、或者存的是空字幕 → 用平台默认字幕（三家各一份；想彻底不要就把平台参数里那句删掉）
    if (!captionLines.length || !captionLines.join('').trim()) {
      var dftCap = fileCaptionText();
      if (dftCap && dftCap.trim()) captionLines = normalizeCaptionLines(dftCap);
    }
    if (fixed !== null) captionOffset = fixed;
    applyCaptionStyle();
    updateCaption(0);
  }

  function captionNow() {
    try {
      if (playing && ac && startTime) return Math.max(0, ac.currentTime - startTime);
    } catch (e) { }
    return 0;
  }

  function updateCaption(t) {
    var el = captionEl();
    if (!el) return;
    if (!captionLines.length || !captionLines.join('').trim()) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    var n = captionLines.length;
    var dur = (typeof total === 'number' && total > 0.2) ? total : 0;
    var idx = 0;
    if (dur > 0) idx = Math.min(n - 1, Math.max(0, Math.floor((t || 0) / (dur / n))));
    if (idx === captionLastIdx) return;
    captionLastIdx = idx;
    el.textContent = captionLines[idx] || '';
    el.hidden = !String(el.textContent).trim();
  }

  // 弹窗：多行文本 + 距底边像素
  function ensureCaptionModal() {
    var m = document.getElementById('captionModal');
    if (m) return m;
    m = document.createElement('div');
    m.className = 'modal';
    m.id = 'captionModal';
    m.hidden = true;
    m.innerHTML =
      '<div class="modal-card cap-card">' +
      '<h3>底部字幕</h3>' +
      '<label class="head-field"><span>文本（回车分一行，一行显示一段）</span>' +
      '<textarea id="capText" rows="8" spellcheck="false"></textarea></label>' +
      '<label class="head-field"><span>距底边（px，0~400；留空 = 在空白区里居中）</span>' +
      '<input type="text" id="capGap" inputmode="numeric"></label>' +
      '<div class="tip">每行显示时长 = 歌曲时长 ÷ 行数（平均分）。留一行空白就空一段；'
      + '文字显示在键盘下方那块空白里。</div>' +
      '<div class="row">' +
      '<button class="btn" id="capClear">清除</button>' +
      '<button class="btn" id="capCancel">取消</button>' +
      '<button class="btn primary" id="capSave">保存</button>' +
      '</div></div>';
    (document.querySelector('.kb-md') || document.body).appendChild(m);
    var save = document.getElementById('capSave');
    var cancel = document.getElementById('capCancel');
    var clear = document.getElementById('capClear');
    if (save) save.addEventListener('click', function () {
      var tEl = document.getElementById('capText');
      var gEl = document.getElementById('capGap');
      setCaptionText(tEl ? tEl.value : '', gEl ? gEl.value : captionOffset);
      m.hidden = true;
    });
    if (cancel) cancel.addEventListener('click', function () { m.hidden = true; });
    if (clear) clear.addEventListener('click', function () {
      var tEl = document.getElementById('capText');
      if (tEl) tEl.value = '';
      setCaptionText('', captionOffset);
      m.hidden = true;
    });
    m.addEventListener('click', function (ev) { if (ev.target === m) m.hidden = true; });
    m.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') m.hidden = true;
      else if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        if (save) save.click();
      }
    });
    return m;
  }

  function openCaptionEditor() {
    var m = ensureCaptionModal();
    var tEl = document.getElementById('capText');
    var gEl = document.getElementById('capGap');
    if (tEl) tEl.value = captionLines.join('\n');
    if (gEl) gEl.value = (captionOffset == null) ? '' : String(captionOffset);
    m.hidden = false;
    try { if (tEl) tEl.focus(); } catch (e) { }
  }

  // 曲名：优先 MusicXML 的 <credit>/<work-title>，没有就取简谱里字号最大的一行字
  // （sparks 导出把「曲名-简谱」写成 font-size:7em 的 span，比音符的 4.6em 大）。
  // 直接读 efData 的 HTML 字符串，不依赖那一节有没有被排进对照流。
  function titleFromJp() {
    var ef = window.efData || [];
    var best = '', bestFs = 0;
    for (var i = 0; i < ef.length && i < 4; i++) {
      var html = String(ef[i].element || '');
      var re = /font-size:\s*([\d.]+)em[^>]*>([^<]{1,80})</g;
      var m;
      while ((m = re.exec(html))) {
        var fs = parseFloat(m[1]) || 0;
        var t = m[2].replace(/\s+/g, ' ').trim();
        if (!t || /^[0-9.\-=+#♭♯b\s]+$/.test(t)) continue;
        if (fs > bestFs) { bestFs = fs; best = t; }
      }
      if (best) break;
    }
    if (!best) {
      var sp = document.querySelector('.flowJp span');
      if (sp) best = '';
    }
    return String(best || '').replace(/\s*[-—·]?\s*(简谱|五线谱)\s*$/, '').trim();
  }

  function describeScore() {
    if (!score) return '';
    return score.notes.length + ' 个音符 · ' + score.measures + ' 小节' +
      (score.parts > 1 ? ' · ' + score.parts + ' 声部' : '');
  }

