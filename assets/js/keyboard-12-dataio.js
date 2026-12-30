/* keyboard 播放引擎拆分件：键盘保底初始化 + 数据导出/载入
   原文件 assets/keyboard-core.js 行 7592–8459（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ===== 键盘保底初始化 =====
  // buildKeyboard(low, high) 不传参时 low/high 会是 NaN，循环一次都不执行，
  // 结果就是「#keys 里一个键都没有」——整块黑。
  (function ensureKeyboard() {
    var tries = 0;
    function go() {
      var k = document.getElementById('keys');
      if (!k) return;
      if (k.children.length > 0) return;              // 已经建好，不动
      if (k.clientWidth <= 0) {                       // 布局还没就绪
        if (++tries < 20) requestAnimationFrame(go);
        return;
      }
      var lo = (typeof viewLow === 'number' && isFinite(viewLow)) ? viewLow : 21;
      var hi = (typeof viewHigh === 'number' && isFinite(viewHigh)) ? viewHigh : 108;
      try { buildKeyboard(lo, hi); } catch (e) { }
      try {
        console.log('[键盘] 保底构建 ' + lo + '-' + hi +
          '，键数 ' + k.children.length + '，容器宽 ' + k.clientWidth);
      } catch (e2) { }
    }
    go();
    window.addEventListener('resize', function () {
      requestAnimationFrame(function () {
        var k = document.getElementById('keys');
        if (!k || k.clientWidth <= 0) return;
        var lo = (typeof viewLow === 'number' && isFinite(viewLow)) ? viewLow : 21;
        var hi = (typeof viewHigh === 'number' && isFinite(viewHigh)) ? viewHigh : 108;
        try { buildKeyboard(lo, hi); } catch (e) { }
      });
    });
  })();


  // 谱面大小：同时缩放五线谱与简谱（两者共用一个组宽）。
  // 按钮和 window.KeyboardPlayer.setZoom() 走同一条路。
  function changeZoom(d) {
    flowZoom = Math.min(1.4, Math.max(0.25, Math.round((flowZoom + d) * 100) / 100));
    if (pendingPages.length) buildFlow();
    if (statusEl) statusEl.textContent = '谱面大小 ' + Math.round(flowZoom * 100) + '%';
    if (typeof window.refreshStepInputs === 'function') {
      try { window.refreshStepInputs(); } catch (eR) { }
    }
    try { console.log('[谱面] 缩放 ' + Math.round(flowZoom * 100) + '%'); } catch (e) { }
    return flowZoom;
  }

  // 谱面大小按钮：页面里有 #scoreMinus / #scorePlus 就能用
  (function wireZoomButtons() {
    var a = document.getElementById('scoreMinus');
    var b = document.getElementById('scorePlus');
    if (a) a.addEventListener('click', function () { changeZoom(-0.08); });
    if (b) b.addEventListener('click', function () { changeZoom(+0.08); });
  })();

  // 「谱面」「键盘」「琴键高」输入框：**显示当前值**（谱面 = 缩放百分比，键盘 = 上移像素，
  // 琴键高 = 1080 宽版面下的键盘高度 px），改成新数字回车即设成那个值；Esc 还原。
  // 值变了（换歌、缩放、窗口变化）输入框跟着刷新。
  (function wireStepInputs() {
    var zEl = document.getElementById('zoomStep');
    var lEl = document.getElementById('liftStep');
    var kEl = document.getElementById('keyHStep');

    function curZoomPct() { return HORIZ ? Math.round(hBandPct * 100) : Math.round(flowZoom * 100); }
    function curLiftPx() {
      var bd = document.getElementById('board');
      var h = bd ? (bd.getBoundingClientRect().height || 0) : 0;
      return Math.round(HORIZ ? hLiftPx() : liftTarget(h));
    }
    function curKeyH() {
      if (HORIZ) {
        var bd2 = document.getElementById('board');
        return bd2 ? Math.round(bd2.getBoundingClientRect().height) : 0;
      }
      return Math.round(keyHPref());
    }

    window.refreshStepInputs = function () {
      try {
        if (zEl && document.activeElement !== zEl) zEl.value = String(curZoomPct());
        if (lEl && document.activeElement !== lEl) lEl.value = String(curLiftPx());
        if (kEl && document.activeElement !== kEl) kEl.value = String(curKeyH());
      } catch (e) { }
    };

    function bind(el, cur, apply, allowEmpty) {
      if (!el || !el.addEventListener) return;
      var go = function () {
        var raw = String(el.value == null ? '' : el.value).trim();
        var v = parseFloat(raw);
        if (!raw || !isFinite(v)) {
          // 清空 = 恢复默认（只有「琴键高」允许这样，其余两个框清空按取消处理）
          if (allowEmpty) { try { apply(null); } catch (eE) { } }
          el.value = String(cur());
          return;
        }
        if (Math.round(v) !== cur()) {
          try { apply(Math.round(v)); } catch (e) { }
        }
        el.value = String(cur());
      };
      el.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); go(); el.blur(); }
        else if (ev.key === 'Escape') { el.value = String(cur()); el.blur(); }
      });
      el.addEventListener('change', go);
      el.addEventListener('blur', go);
      el.addEventListener('focus', function () {
        setTimeout(function () { try { el.select(); } catch (e) { } }, 0);
      });
    }

    // 谱面：竖版输缩放百分比（25~140）；横版输「谱面区占舞台高度的百分比」（50~98）
    bind(zEl, curZoomPct, function (pct) {
      if (HORIZ) {
        var v = Math.max(50, Math.min(98, Math.round(pct))) / 100;
        if (Math.abs(v - hBandPct) > 0.004) { hBandPct = v; hFitPass = 0; hRelayout(); }
        return;
      }
      changeZoom(pct / 100 - flowZoom);
      window.refreshStepInputs();
    });
    // 键盘：输入上移像素（0 ~ 舞台高 60%），回车设成该值；横版 0 = 贴底
    bind(lEl, curLiftPx, function (px) {
      if (HORIZ) { setHLift(px); return; }
      setBoardLift(px);
      window.refreshStepInputs();
    });
    // 琴键高：竖版是 1080 宽版面下的键盘高度（px）；横版是当前 16:9 舞台里的键盘高度（px）
    // 最后一个 true = 允许清空，清空就回到页面里写的默认值（window.KB_KEY_H_DEFAULT）
    bind(kEl, curKeyH, function (px) {
      if (HORIZ) { setHKey(px); return; }
      setKeyH(px);
      window.refreshStepInputs();
    }, true);

    window.refreshStepInputs();
  })();


  // 把「曲名/制谱者」镜像到左侧控制栏顶部
  (function mirrorSongInfo() {
    var src = document.getElementById('scoreInfo');
    var header = document.querySelector('header');
    if (!src || !header) return;
    // 页面可以不要这块镜像：引入本文件前设 window.KB_SIDE_INFO_OFF = 1。
    if (window.KB_SIDE_INFO_OFF) return;
    var dst = document.createElement('div');
    dst.id = 'sideInfo';
    dst.className = 'side-info';
    header.appendChild(dst);   // 放到最下方，按钮位置不受影响
    var sync = function () {
      dst.innerHTML = src.innerHTML || '';
      dst.hidden = !src.innerHTML;
    };
    sync();
    try {
      new MutationObserver(sync).observe(src, {
        childList: true, subtree: true, characterData: true
      });
    } catch (e) { }
  })();


  // 把底部图例/提示也镜像到左侧
  (function mirrorLegend() {
    var src = document.getElementById('legend');
    var header = document.querySelector('header');
    if (!src || !header) return;
    var dst = document.createElement('div');
    dst.id = 'sideLegend';
    dst.className = 'side-legend';
    header.appendChild(dst);
    var sync = function () { dst.innerHTML = src.innerHTML || src.textContent || ''; };
    sync();
    try {
      new MutationObserver(sync).observe(src, { childList: true, subtree: true, characterData: true });
    } catch (e) { }
  })();


  // 调试接口（用 CDP 检查简谱小节线检测结果）
  try {
    window.__dbg = {
      blocks: function () { return blocks; },
      pages: function () { return pendingPages; },
      bars: jpBarFracs,
      span: measureSpan,
      score: function () { return score; },
      map: function () { return scoreMap; },
      align: function () { return alignInfo; },
      // 重跑一遍匹配，拿「补洞之前」的原始结果（排查对齐问题用）
      rawAlign: function () {
        if (!alignSList) return null;
        var r = alignList(notes, alignSList);
        return { map: r.map, matched: r.matched, dbg: r.dbg };
      },
      notes: function () { return notes; },
      svgFlat: function () { return svgFlat; },
      jpAnchors: jpNoteAnchors,
      jpSounding: jpSounding,
      jpFrac: jpBoxFrac,
      jpTarget: jpNoteFrac,
      jpAt: positionSvgCursorAt,
      importFiles: loadImportedFiles,
      shootJianpu: shootJianpu,
      shootScore: shootScore,
      jpBitmaps: function () { return jpBitmaps; },
      exportSong: function (opts) { return exportSongFile(opts); },
      collectSong: function () { return collectSongData(); },
      jp2Rich: function () { return jp2Rich; },
      jianpuKeyName: jianpuKeyName,
      jp2Arcs: function (bi) {
        var b = blocks[bi]; if (!b || !b.jp2) return null;
        var F = Math.max(9, Math.min(30, b.jp2.w * 0.026));
        var out = [];
        (b.jp2.rows || []).forEach(function (row) {
          var arcs = jp2CollectArcs(b, bi, row.cols, F, 0.30 * F, 0.075 * F);
          arcs.forEach(function (a) {
            out.push({
              part: row.part, kind: a.kind, label: a.label || '', fromDeg: a.from.degree, toDeg: a.to.degree,
              fromMnum: a.from.mnum, toMnum: a.to.mnum, x0: +a.x0.toFixed(1), x1: +a.x1.toFixed(1),
              apexDist: +a.apexDist.toFixed(1), sameRow: a.sameRow,
              fTop: +((a.from.topExt || 0) - (a.from.vOff || 0)).toFixed(1),
              tTop: +((a.to.topExt || 0) - (a.to.vOff || 0)).toFixed(1)
            });
          });
        });
        return out;
      },
      // 音符组（播放框 / 简谱高亮按组推进）
      groups: function () { return GROUPS; },
      svgMap: function () { return svgScoreMap; },
      svgAt: function (si) { return svgIndexOfScore(si); },
      scoreOfSvg: function (k) { return scoreOfSvg(k); },
      // 简谱侧排查：当前点亮的方块、以及每行的 score/SVG 区间
      jpNow: function () {
        var out = [];
        for (var qi = 0; qi < jpHiNow.length; qi++) {
          var ai = jpHiNow[qi];
          var cls = String((ai.el && ai.el.className) || '');
          var mm = /notehl-(\d+)-(\d+)-(\d+)/.exec(cls);
          var dg = ai.dig;
          if (!dg && ai.el) {
            try {
              var nx = ai.el.nextElementSibling;
              if (nx) dg = String(nx.textContent || '').replace(/\s+/g, '').slice(0, 3);
            } catch (eD) { }
          }
          out.push({
            row: mm ? mm[1] : null, sys: mm ? (+mm[2]) : null, seq: mm ? (+mm[3]) : null,
            dig: dg, cx: Math.round(ai.cx), gray: !!ai.gray
          });
        }
        return out;
      },
      jpRows: function () {
        var out = [];
        for (var bi = 0; bi < blocks.length; bi++) {
          var bq = blocks[bi];
          var rq = blkScoreRange(bq);
          out.push({
            blk: bi, page: bq.page, sys: bq.sys,
            noteFrom: bq.noteFrom, noteTo: bq.noteTo,
            scoreFrom: rq[0], scoreTo: rq[1], jp: !!bq.jpEl
          });
        }
        return out;
      },
      // 简谱锚点自检：某个 score 音符会点亮哪一格（排查对齐用）
      jpPick: function (k) {
        if (!score || !score.notes || !score.notes[k]) return null;
        var blk = null, rng = null;
        for (var i = 0; i < blocks.length; i++) {
          var rr = blkScoreRange(blocks[i]);
          if (k >= rr[0] && k < rr[1]) { blk = blocks[i]; rng = rr; break; }
        }
        if (!blk) return null;
        var a = null;
        try { a = jpAnchorByOrder(blk, k); } catch (eP) { }
        var bands = jpPartAnchors(blk);
        var out = {
          k: k, blk: blocks.indexOf(blk), part: score.notes[k].part,
          measure: score.notes[k].measure, bands: bands.map(function (b) { return b.list.length; }),
          dig: null, cx: null, bandTop: null
        };
        if (a) {
          out.cx = Math.round(a.cx);
          out.bandTop = Math.round(a.top);
          try {
            var nx = a.el.nextElementSibling;
            out.dig = nx ? String(nx.textContent || '').replace(/\s+/g, '') : '';
          } catch (eD) { }
        }
        return out;
      },
      jpDump: function (bi) {
        var lay = jpLayout(blocks[bi]);
        if (!lay) return null;
        var out = { base: lay.base, rows: [] };
        for (var ri = 0; ri < lay.rows.length; ri++) {
          var row = lay.rows[ri], o = { id: row.id, cols: {} };
          for (var kk in row.cols) {
            o.cols[kk] = row.cols[kk].map(function (c) {
              return c.dig + '@' + Math.round(c.cx) + (c.gray ? '(g)' : '');
            });
          }
          out.rows.push(o);
        }
        return out;
      },
      buildGroups: buildGroups, groupAt: groupAt,
      groupNow: function () { return gPtr; },
      // 直接点亮某一组（不依赖播放进度），排查 buildHiEls 路径用
      hiGroup: function (gi) {
        if (!GROUPS || !GROUPS.list[gi]) return 0;
        var g = GROUPS.list[gi];
        try { buildHiEls(g); } catch (eB) { }
        try { jpHiReset(g.hiEls || []); } catch (eR) { }
        return (g.hiEls || []).length;
      },
      // 某一组的方块 + 各自的发声时刻（排查「琶音按和弦一起亮」用）
      hiList: function (gi) {
        if (!GROUPS || !GROUPS.list[gi]) return null;
        var g = GROUPS.list[gi];
        try { buildHiEls(g); } catch (eB2) { }
        return (g.hiEls || []).map(function (x) {
          var d = '';
          try { d = (x.el.nextElementSibling || {}).textContent || ''; } catch (eD) { }
          return { dig: d, at: x.at, cx: Math.round(x.cx * 10) / 10 };
        });
      },
      // 当前播放位置（秒）与正在响的谱面音符下标（排查简谱高亮用）
      time: function () { return (ac && startTime) ? Math.max(0, ac.currentTime - startTime) : 0; },
      // 谱面滚动：时间轴计划 + 任意时刻该滚到哪（排查换行滚动用）
      scrollPlan: scPlan,
      scrollAt: scrollYAt,
      scrollNow: function () { var w = wrapEl(); return w ? (w.scrollTop || 0) : 0; },
      activeScores: function () {
        var out = [], i, si;
        for (i = 0; i < active.length; i++) {
          si = scoreMap[active[i].__mi];
          if (si !== undefined && si !== null && si >= 0) out.push(si);
        }
        return out;
      },
      info: buildNoteInfo
    };
  } catch (e) { }

  // 去掉「发声」「音量」：发声常开，音量锁 100%
  (function tidyHeader() {
    var sc = document.getElementById('soundChk');
    if (sc) { sc.checked = true; sc.parentNode.style.display = 'none'; }

    var v = document.getElementById('vol');
    if (v) {
      v.value = 100;
      v.style.display = 'none';
      try { v.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { }
      try { v.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { }
    }
  })();


  // 竖版：键盘高度按舞台宽度自动定（键太扁/太高都不好看）
  // 「琴键高」输入框 / window.KB_KEY_H_PX 存的是 **1080 宽版面下的像素**（也就是成片里量的高度），
  // 真正的高度 = 舞台宽 × (值 / 1080)：编辑页（约 540 宽）与录制页（1080 宽）自动等比，
  // 预览和成片里键盘占的画面比例完全一致。
  var KEY_H_REF_W = 1080;
  var KEY_H_FALLBACK = 260;     // 页面没写 window.KB_KEY_H_DEFAULT 时兜底（1080 宽下的 px）
  // 默认键高：在页面里改 window.KB_KEY_H_DEFAULT 就行（keyboard-platform-vertical.html 顶部有注释）
  function keyHDefault() {
    var v = parseFloat(window.KB_KEY_H_DEFAULT);
    if (isFinite(v) && v > 0) return Math.max(60, Math.min(460, Math.round(v)));
    return KEY_H_FALLBACK;
  }
  function keyHStoreKey() { return 'kb-key-h:' + headPageName(); }
  function fileKeyH() {
    var v = parseFloat(window.KB_KEY_H_PX);
    return (isFinite(v) && v > 0) ? Math.max(60, Math.min(460, Math.round(v))) : null;
  }
  // 当前生效的「1080 宽下的键高」：运行时调过 > 页面写死 > localStorage > 默认
  var keyHPx1080 = null;
  function keyHPref() {
    if (keyHPx1080 != null) return keyHPx1080;
    var f = fileKeyH();
    if (f != null) return f;
    try {
      var s = parseFloat(localStorage.getItem(keyHStoreKey()));
      if (isFinite(s) && s > 0) return Math.max(60, Math.min(460, Math.round(s)));
    } catch (e) { }
    return keyHDefault();
  }
  function keyHRatio() { return keyHPref() / KEY_H_REF_W; }
  // 把舞台宽换算成实际键高（px）
  function keyHForStage() {
    var st = document.querySelector('.stage');
    var w = st ? st.clientWidth : 0;
    if (!(w > 0)) w = KEY_H_REF_W;
    return Math.max(56, Math.round(w * keyHRatio()));
  }
  // 「琴键高」输入框走这里：值按 1080 宽版面记，页面上、成片里都一致
  // 传空（输入框清空）＝ 恢复默认：清掉记下的值，用页面里的 window.KB_KEY_H_DEFAULT
  function setKeyH(px) {
    var v = parseFloat(px);
    if (!isFinite(v)) {
      keyHPx1080 = null;
      try { localStorage.removeItem(keyHStoreKey()); } catch (eD) { }
      if (typeof window.applyBoardHeight === 'function') {
        try { window.applyBoardHeight(); } catch (eA) { }
      }
      return keyHPref();
    }
    v = Math.max(60, Math.min(460, Math.round(v)));
    keyHPx1080 = v;
    try { localStorage.setItem(keyHStoreKey(), String(v)); } catch (eS) { }
    if (typeof window.applyBoardHeight === 'function') {
      try { window.applyBoardHeight(); } catch (eA) { }
    }
    return v;
  }
  (function fitBoardHeight() {
    // 没设过「琴键高」、但页面里写了 window.KB_KEY_RATIO（键盘高 ÷ 舞台宽）就用它
    function ratio() {
      var f = fileKeyH();
      var s = null;
      try { s = parseFloat(localStorage.getItem(keyHStoreKey())); } catch (eS) { }
      if (f == null && keyHPx1080 == null && !(isFinite(s) && s > 0)) {
        var r = parseFloat(window.KB_KEY_RATIO);
        if (isFinite(r) && r > 0.05 && r < 0.5) return r;
      }
      return keyHRatio();
    }
    function apply() {
      var st = document.querySelector('.stage');
      var bd = document.getElementById('board');
      if (!st || !bd) return;
      var w = st.clientWidth;
      if (w <= 0) return;
      var h;
      if (HORIZ) {
        // 横版：键高按舞台高的比例算（0.20 = 五分之一），侧栏显示成当前舞台下的 px
        h = hKeyPx();
        if (!(h > 0)) return;
      } else {
        h = Math.round(w * ratio());
      }
      h = Math.max(56, h);
      // 走 CSS 变量而不是 inline height：buildFlow() 里的 applyPortraitWidth()
      // 会把 inline 高度清空，变量不会被清掉
      st.style.setProperty('--kb-key-h', h + 'px');
      bd.style.height = '';
      try { syncBoardLift(); } catch (eL) { }
      if (typeof window.refreshStepInputs === 'function') {
        try { window.refreshStepInputs(); } catch (eR) { }
      }
    }
    window.applyBoardHeight = apply;
    apply();
    window.addEventListener('resize', function () { requestAnimationFrame(apply); });

    // 舞台尺寸可能在布局稳定后才正确，补两次
    setTimeout(apply, 120);
    setTimeout(apply, 600);
  })();

  // 舞台宽变了（窗口缩放 / 进录制页）→ 抬头字号比例跟着重算
  (function wireUiScale() {
    syncUiScale();
    window.addEventListener('resize', function () { requestAnimationFrame(syncUiScale); });
    try {
      if (window.ResizeObserver) {
        var st = document.querySelector('.stage');
        if (st) new ResizeObserver(function () { syncUiScale(); }).observe(st);
      }
    } catch (eR) { }
  })();



  // ================= 数据导出 / 载入（给独立播放页复用） =================
  // 导出内容 = 「渲染好的数据」+「播放数据」：
  //   notes      播放用音符（MIDI 解析结果：音高 / 起播秒数 / 时长 / 力度 / 音轨颜色）
  //   score      MusicXML 解析结果（谱面音符 + 小节），用来把 MIDI 和谱面对齐
  //   svgPages   每页五线谱的 SVG 源码
  //   efData     简谱分节数据（原 efData.js 的内容）
  //   settings   影响渲染的开关（88 键 / 音名 / 配色 / 谱面缩放 / 起播小节）
  // keyboard-player.html 载入这份 .js 就能完整复现右侧舞台，
  // 不再需要原始 .mid / .musicxml / .svg / efData.js。

  var DATA_FORMAT = 'kb-vertical-song';
  var DATA_VERSION = 1;
  var dataBtn = document.getElementById('dataBtn');

  // 内联进 <script> 也不出事：转义掉 </script> 与行分隔符
  function jsonForScript(obj) {
    return JSON.stringify(obj)
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  // 导出数据里的键盘参数：优先用页面里写死的默认值（跟平台预设、侧栏滑块无关）
  function exportLiftPx(bdH) {
    var v = parseFloat(window.KB_EXPORT_LIFT_PX);
    if (isFinite(v) && v >= 0) return Math.round(v);
    return Math.round(liftTarget(bdH || 0));
  }
  function exportKeyH() {
    var v = parseFloat(window.KB_EXPORT_KEY_H);
    if (isFinite(v) && v > 0) return Math.round(v);
    return Math.round(keyHPref());
  }

  function collectSongData() {
    var pages = [], i, j;
    var bdEl = document.getElementById('board');
    var bdH = bdEl ? (bdEl.getBoundingClientRect().height || 0) : 0;

    for (i = 0; i < pendingPages.length; i++) {
      var pg = pendingPages[i];
      var text = pg.text || '';
      if (!text) {
        try { text = new XMLSerializer().serializeToString(pg.svg); } catch (eS) { text = ''; }
      }
      if (!text) continue;
      pages.push({
        name: pg.name || ('page-' + (i + 1) + '.svg'),
        vbW: pg.vbW,
        vbH: pg.vbH,
        text: text
      });
    }

    var ef = [], src = window.efData || [];
    for (j = 0; j < src.length; j++) {
      ef.push({
        label: src[j].label,
        localeLabel: src[j].localeLabel,
        height: src[j].height,
        padding: src[j].padding,
        breakAfter: src[j].breakAfter,
        element: src[j].element
      });
    }

    return {
      format: DATA_FORMAT,
      version: DATA_VERSION,
      createdAt: new Date().toISOString(),
      label: curLabel || '',
      title: (scoreMeta && scoreMeta.title) || (score && score.title) || '',
      total: total,
      legend: curLegend || [],
      notes: notes.map(function (n) {
        return {
          midi: n.midi,
          time: n.time,
          dur: n.dur,
          vel: n.vel,
          trackColor: n.trackColor
        };
      }),
      score: score ? {
        title: score.title || '',
        measures: score.measures || 0,
        parts: score.parts || 0,
        info: score.info || null,
        notes: score.notes.map(function (s) {
          return {
            halfTone: s.halfTone,
            ts: s.ts,
            measure: s.measure,
            part: s.part || 0,
            grace: !!s.grace,
            tie: !!s.tie
          };
        })
      } : null,
      scoreMeta: scoreMeta || null,
      align: alignInfo
        ? { matched: alignInfo.matched, total: alignInfo.total, offset: alignInfo.offset }
        : null,
      svgPages: pages,
      efData: ef,
      // jp2 简谱：导出原始 MusicXML，播放器用同一套 jp2 渲染器重建（efData 已不再使用）。
      musicxml: jp2SourceText || '',
      settings: {
        full88: !!fullChk.checked,
        labels: !!labelChk.checked,
        colorMode: COLOR_MODE,
        flowZoom: flowZoom,
        startMeasure: parseInt((startMeasSel && startMeasSel.value) || '1', 10) || 1,
        // 下面两个是「竖版」的键盘参数（横版不看）：
        //   keyboardLift   = 键盘整体上移多少像素（1080 宽版面；0 = 贴着谱面底部）
        //   keyboardHeight = 琴键高多少像素（1080 宽版面；越小键盘越扁）
        // 取页面里写的 window.KB_EXPORT_LIFT_PX / KB_EXPORT_KEY_H；
        // 页面没写才退回当前页面的实际值。
        keyboardLift: exportLiftPx(bdH),
        keyboardHeight: exportKeyH()
      }
    };
  }

  // 导出文件名：带曲名，避免同名文件被浏览器静默跳过
  // （固定叫 song.data.js 时，第二次导出常常"没反应"：下载目录里已有同名文件，
  //   浏览器既不覆盖也不另存为，文件就没落地）
  function songFileName(data) {
    var t = String((data && (data.title || data.label)) || '').replace(/\.[^.]+$/, '').trim();
    t = t.replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/^\.+/, '').slice(0, 60).trim();
    return (t ? t + '-' : '') + 'song.data.js';
  }

  function exportSongFile(opts) {
    opts = opts || {};
    if (!notes.length) return null;
    var data = collectSongData();
    var jpDesc = data.musicxml
      ? 'MusicXML ' + Math.round(data.musicxml.length / 1024) + 'KB（播放器据此重建简谱）'
      : data.efData.length + ' 节(efData)';
    var js = '/* 键盘播放器数据 —— 由 歌曲生成器.html 的「导出数据 JS」生成。\n' +
      '   用法：改名成 song.data.js 放进本页所在的目录（与本页同级），\n' +
      '   打开本页（静态播放嵌入版.html）即可播放。\n' +
        ' KB）：改名成 song.data.js 放进本页旁边的目录，打开「静态播放嵌入版」页即可；文件名带曲名，不会和上一次互相覆盖'
      '   键盘位置/高度：改 settings.keyboardLift（上移 px）/ settings.keyboardHeight（琴键高 px），\n' +
      '   都按 1080 宽版面算；竖版才生效，横版忽略。默认值在 歌曲生成器.html 的\n' +
      '   window.KB_EXPORT_LIFT_PX / window.KB_EXPORT_KEY_H 里改。\n' +
      '   曲目：' + String(data.title || data.label || '').replace(/\*\//g, '* /') +
      ' · 音符 ' + data.notes.length + ' · 谱面 ' + (data.score ? data.score.notes.length : 0) +
      ' · SVG ' + data.svgPages.length + ' 页 · 简谱 ' + jpDesc + ' */\n' +
      'window.KEYBOARD_DATA = ' + jsonForScript(data) + ';\n';
    return {
      data: data,
      js: js,
      name: opts.name || songFileName(data)
    };
  }

  function downloadSongFile() {
    var out = exportSongFile();
    if (!out) {
      if (statusEl) statusEl.textContent = '还没有音符可导出：先导入 MIDI（有谱面更好）';
      return null;
    }
    try {
      downloadBlob(new Blob([out.js], { type: 'application/javascript;charset=utf-8' }), out.name);
    } catch (eD) {
      if (statusEl) statusEl.textContent = '导出失败：' + (eD && eD.message ? eD.message : eD);
      return null;
    }
    if (statusEl) {
      statusEl.textContent = '已导出 ' + out.name + '（' + Math.round(out.js.length / 1024) +
        ' KB）：改名成 song.data.js 放进项目的 数据\ 目录，打开「静态播放」页即可；文件名带曲名，不会和上一次互相覆盖';
    }
    try {
      console.log('[导出数据] ' + out.name + '  ' + Math.round(out.js.length / 1024) + ' KB' +
        '（音符 ' + out.data.notes.length + '，谱面 ' + (out.data.score ? out.data.score.notes.length : 0) +
        '，SVG ' + out.data.svgPages.length + ' 页，简谱 ' + (out.data.musicxml ? 'MusicXML ' + Math.round(out.data.musicxml.length / 1024) + 'KB' : out.data.efData.length + ' 节(efData)') + '）');
    } catch (e) { }
    return out;
  }

  // 把导出数据里的开关写回页面控件
  function applySongSettings(st) {
    if (!st) return;
    try {
      if (typeof st.full88 === 'boolean') fullChk.checked = st.full88;
      if (typeof st.labels === 'boolean') labelChk.checked = st.labels;
      if (st.colorMode) {
        var has = false, i;
        for (i = 0; i < colorModeSel.options.length; i++) {
          if (colorModeSel.options[i].value === st.colorMode) { has = true; break; }
        }
        if (has) {
          colorModeSel.value = st.colorMode;
          COLOR_MODE = st.colorMode;
        }
      }
      var fz = parseFloat(st.flowZoom);
      if (isFinite(fz) && fz > 0) flowZoom = Math.max(0.25, Math.min(1.4, fz));
      // 页面可以强制谱面缩放（16:9 横向舞台用它把「一组谱 + 一行简谱」压进可视区）
      var forced = parseFloat(window.KB_FLOW_ZOOM);
      if (isFinite(forced) && forced > 0) flowZoom = Math.max(0.25, Math.min(1.4, forced));
    } catch (e) { }
    // 数据文件里的键盘参数（竖版）：上移像素 / 琴键高像素，都按 1080 宽版面记
    try {
      if (!HORIZ) {
        var kl = parseFloat(st.keyboardLift);
        if (isFinite(kl) && kl >= 0) setBoardLiftRatio(kl / 1080);
        var kh = parseFloat(st.keyboardHeight);
        if (isFinite(kh) && kh > 0) setKeyH(kh);
      }
    } catch (eK) { }
  }

  // 载入完成后：按数据里的小节号把起播点摆好（顺带把谱面/简谱高亮对到那）
  function applyStartMeasureFromData(st) {
    var sm = parseInt((st && st.startMeasure) || 1, 10) || 1;
    try {
      if (sm > 1 && startMeasSel && !startMeasSel.disabled &&
        sm <= startMeasSel.options.length) {
        startMeasSel.value = String(sm);
        applyStartMeasure();
        return;
      }
      previewAtTime(playFromTime || 0);
    } catch (e) { }
  }

  function resetForLoad() {
    playing = false;
    playBtn.textContent = '播放';
    try { document.body.classList.toggle('cleanplay', false); } catch (e0) { }
    try { if (ac) ac.suspend(); } catch (e1) { }
    stopAllNodes();
    startTime = 0;
    schedPtr = 0;
    visPtr = 0;
    lastStart = {};
    active = [];
    recentOn = [];
    playFromTime = 0;                                   // 换歌时别继承上一首的起播点
    try { if (startMeasSel) startMeasSel.value = '1'; } catch (eSM) { }
    try { clearHighlights(); } catch (e2) { }
    barfill.style.width = '0%';
    curMeasureNo = -1;
    try { clearSvgHi(); hideFlowCursor(); } catch (e3) { }
    flowReady = false;
    svgReady = false;
    blocks = [];
    svgFlat = [];
    scoreBitmaps = [];
    jpBitmaps = [];
    jpHiReset([]);
    try { if (hostEl()) hostEl().innerHTML = ''; } catch (e4) { }
    try { var w0 = wrapEl(); if (w0) w0.hidden = true; } catch (e5) { }
    curGroup = 0;
    sysNow = -1;
  }

  // data = 导出的 window.KEYBOARD_DATA
  function loadSongData(data, opts) {
    opts = opts || {};
    if (!data || !data.notes || !data.notes.length) {
      if (statusEl) statusEl.textContent = '数据无效：里面没有音符（notes 为空）';
      return false;
    }
    var i;

    resetForLoad();

    // 1) 简谱分节
    window.efData = [];
    if (data.efData && data.efData.length) {
      for (i = 0; i < data.efData.length; i++) window.efData.push(data.efData[i]);
    }
    // jp2 简谱：导出文件携带原始 MusicXML 时用同一套渲染器重建（优先于 efData）。
    try { jp2Prepare(data.musicxml || ''); } catch (eJp) { jp2Rich = null; }

    // 2) 谱面（MusicXML 解析结果）
    scoreMeta = data.scoreMeta || null;
    if (data.score && data.score.notes && data.score.notes.length) {
      score = {
        title: data.score.title || '',
        measures: data.score.measures || 0,
        parts: data.score.parts || 0,
        info: data.score.info || null,
        notes: data.score.notes.map(function (s) {
          return {
            halfTone: s.halfTone,
            ts: s.ts,
            measure: s.measure,
            part: s.part || 0,
            grace: !!s.grace,
            tie: !!s.tie
          };
        })
      };
    } else {
      score = null;
    scoreMap = null;
    alignInfo = null;
    }

    // 3) 五线谱页
    pendingPages = [];
    var pages = data.svgPages || [];
    for (i = 0; i < pages.length; i++) {
      var pg = parseSvgDoc(String(pages[i].text || ''));
      if (pg) {
        pg.idx = i;
        pg.name = pages[i].name || ('page-' + (i + 1) + '.svg');
        pendingPages.push(pg);
      } else {
        try { console.warn('[数据] 第 ' + (i + 1) + ' 页 SVG 解析失败，已跳过'); } catch (eW) { }
      }
    }

    // 4) 页面开关（要在建键盘之前写回，键盘按 88 键 / 音名决定画法）
    applySongSettings(data.settings);

    // 5) 音符（setNotes 内部会顺带做 MIDI ↔ 谱面对齐）
    var list = [];
    for (i = 0; i < data.notes.length; i++) {
      var n = data.notes[i];
      list.push({
        midi: n.midi,
        time: n.time,
        dur: n.dur,
        vel: (n.vel === null || n.vel === undefined) ? 0.8 : n.vel,
        trackColor: n.trackColor
      });
    }
    setNotes(list, data.label || data.title || '', data.legend || []);

    // 6) 谱面 + 简谱：等字体、等布局（量得到宽度）再排版
    if (pendingPages.length) {
      var tries = 0, built = false;
      var build = function () {
        if (built) return;
        var host = hostEl(), wrap = wrapEl();
        if (wrap) wrap.hidden = false;
        if ((!host || host.clientWidth < 120) && tries < 40) {
          tries++;
          requestAnimationFrame(build);          // 布局还没稳，下一帧再试
          return;
        }
        built = true;
        try { buildFlow(); }
        catch (eB) { try { console.error('[数据] 谱面渲染失败', eB); } catch (e0) { } }
        try { renderScoreInfo(); } catch (eR) { }
        try { renderScoreHead(); } catch (eH3) { }
        try { refreshLegend(); } catch (eL) { }
        updateStatus();
        applyStartMeasureFromData(data.settings);
      };
      if (fontsReady) requestAnimationFrame(build);
      else waitFonts(function () { requestAnimationFrame(build); });
    } else {
      try { renderScoreInfo(); } catch (eR2) { }
      try { renderScoreHead(); } catch (eH4) { }
      updateStatus();
      applyStartMeasureFromData(data.settings);
    }

    if (dataBtn) dataBtn.disabled = false;
    var infoBtnD = document.getElementById('infoBtn');
    if (infoBtnD) infoBtnD.disabled = false;
    groupsDirty();
    return true;
  }

  // 合并页切换平台后：按「当前页面名 + 平台后缀」重新读一遍存档与默认值，并立刻重排
  function reloadPerPage() {
    try { loadHeadEdits(); } catch (e1) { }
    try { loadHeadTop(); } catch (e2) { }
    try {
      loadCaption();
      applyCaptionStyle();
      captionLastIdx = -2;
      updateCaption(captionNow());
    } catch (e3) { }
    try { loadBoardLift(); syncBoardLift(); } catch (e4) { }
    try {
      var z = parseFloat(window.KB_FLOW_ZOOM);
      if (isFinite(z) && z > 0) {
        var nz = Math.max(0.25, Math.min(1.4, z));
        if (Math.abs(nz - flowZoom) > 0.001) {
          flowZoom = nz;
          if (pendingPages.length) buildFlow();
        }
      }
    } catch (e5) { }
    try { renderScoreHead(); } catch (e6) { }
    try { applyColStyle(); applyHeadSizes(); } catch (e6b) { }
    try { if (typeof window.refreshStepInputs === 'function') window.refreshStepInputs(); } catch (e7) { }
    try { console.log('[平台] 已切到 ' + headPageName() + '，谱面 ' + Math.round(flowZoom * 100) + '%'); } catch (e8) { }
  }

