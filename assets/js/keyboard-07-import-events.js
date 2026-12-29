/* keyboard 播放引擎拆分件：渲染 + 读文件/批量导入/IndexedDB 快照 + 装载数据 + 事件
   原文件 assets/keyboard-core.js 行 2400–3153（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ---------------- 渲染 + 每行小节数 ----------------
  var targetPerLine = 6;     // 0 = 交给 OSMD 自动断行

  function doRender() {
    /* 已移除 OSMD */
  }

  // OSMD 靠页面宽度断行，所以「每行小节数」只能通过改容器宽度来逼。
  // 先按比例估一次，再迭代校正（最多 3 轮，防止来回震荡）。
  function applyPerLine() {
    /* 已移除 OSMD：谱面排版由 SVG 决定 */
  }

  function renderScore() {
    /* 已移除 OSMD */
  }

  // ---------------- 竖向滚动框（自绘） ----------------
  // 之前用 osmd.cursor 踩了两次坑：一次是时间戳单位不一致（全音符 vs 小节），
  // 一次是缓存的 iterator 引用失效导致条件永不成立、一路推到谱末。
  // 现在改成自己在谱面 SVG 上叠一个 div —— 位置直接由 PositionAndShape 换算像素，
  // 和滚动共用同一套换算，不依赖 OSMD 的任何内部状态。
  var diagSeen = {};

  // 滚动只认框自己的像素位置，不做任何单位换算
  var scoreScrollLock = 0;
  // ---------------- 播放时高亮 ----------------
  // 原来这里挂着 OSMD 时代的 hitScore() / expireScore() / clearScoreHi() 三个空壳
  // （OSMD 去掉后里面就没内容了）。真正的高亮在 keyboard-11-jp-play.js 的
  // paintSvgAt() / jpHiReset() 里，这三个壳连同调用点一并删掉。

  // 让正在弹的音符保持在可视区内（长曲子需要滚动）。
  // OSMD 的坐标是它自己的单位，换算失败就算了，绝不能影响播放。
  var scoreScrollLock = 0;
  var scrollBadY = 0;     // 坐标明显不合理时累计次数，太多就彻底关掉自动滚动
  // ---------------- 读文件 ----------------
  function loadScoreFromText(text, name) {
    statusEl.textContent = '正在解析 MusicXML…';

    scoreMeta = null;
    try { scoreMeta = parseCredits(text); } catch (e) { }

    var res = null;
    try { res = parseMusicXML(text); } catch (e2) { res = null; }
    if (!res || !res.notes.length) {
      statusEl.textContent = 'MusicXML 解析失败（文件不是有效的 MusicXML？）';
      return;
    }

    score = {
      notes: res.notes,
      title: (scoreMeta && scoreMeta.title) || stripFileExt(name) || '',
      measures: res.measures,
      parts: res.parts,
      info: res.info || null
    };

    // jp2：保留原始 MusicXML 文本，供新简谱渲染器做富解析（音高/时值/装饰音/连音/多连音）。
    try { jp2Prepare(text); } catch (eJp) { }

    try {
      console.log('[MusicXML] 音符 ' + res.notes.length +
        '，小节 ' + res.measures + '，声部 ' + res.parts +
        '（已取代 OSMD 解析）');
      if (svgFlat.length) {
        console.log('[对齐] SVG 音符 ' + svgFlat.length + ' vs MusicXML ' + res.notes.length +
          (svgFlat.length === res.notes.length ? '  ✅ 数量一致' : '  ⚠️ 数量不一致，按比例映射'));
      }
    } catch (e3) { }

    alignScoreToMidi();
    renderScoreInfo();
    try { renderScoreHead(); } catch (eH) { }
    updateStatus();
    try { refreshMeasureOptions(); } catch (e6) { }
    // SVG 已就位时，XML 一到就重建流程，让 jp2 简谱立刻取代 efData。
    if (pendingPages.length) {
      try { waitFonts(function () { try { buildFlow(); } catch (eB) { } }); } catch (eW) { }
    }
  }

  function readXMLFile(f) {
    // 自研解析器只吃文本，所以这里必须先把文件读成字符串。
    // （OSMD 已移除，压缩包 .mxl 不再支持，请直接导入 .musicxml / .xml）
    if (!f) return;
    statusEl.textContent = '正在读取五线谱…';
    var fr = new FileReader();
    fr.onload = function () { loadScoreFromText(String(fr.result || ''), f.name); };
    fr.onerror = function () { statusEl.textContent = '读取五线谱失败'; };
    fr.readAsText(f);
  }

  function isXMLName(n) { return /\.(xml|musicxml|mxl)$/i.test(n); }

  // ---------------- 批量导入：文件夹 / 多文件自动识别 ----------------
  function fileKind(name) {
    var m = /\.([a-z0-9]+)\s*$/i.exec(String(name || ''));
    var ext = m ? m[1].toLowerCase() : '';
    if (ext === 'mid' || ext === 'midi') return 'midi';
    if (ext === 'musicxml' || ext === 'xml') return 'xml';
    if (ext === 'js') return 'jp';
    if (ext === 'svg') return 'svg';
    return '';
  }

  function relPathOf(f) {
    return String((f && (f.__rel || f.webkitRelativePath)) || (f && f.name) || '');
  }

  // ---- 导入文件快照（IndexedDB）-----------------------------------------
  // 页面导入的谱面存一份，导出视频时由录制页（同源）直接读这份快照，
  // 不再依赖服务端到 F:\钢琴曲谱 里按曲名猜目录。
  var KBF_DB = 'kb-import', KBF_ST = 'files';
  var KBF_KEEP = /\.(mid|midi|xml|musicxml|mscz|svg|js|json|txt)$/i;
  var KBF_MAX_FILES = 400, KBF_MAX_BYTES = 80 * 1024 * 1024;

  function kbfDb() {
    return new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('这个浏览器不支持 IndexedDB')); return; }
      var r = indexedDB.open(KBF_DB, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains(KBF_ST)) db.createObjectStore(KBF_ST);
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error || new Error('打不开 IndexedDB')); };
    });
  }

  function kbfFolderOf(files) {
    for (var i = 0; i < files.length; i++) {
      var rel = String(files[i].webkitRelativePath || files[i].__rel || '');
      if (rel.indexOf('/') > 0) return rel.split('/')[0];
    }
    return '';
  }

  /** 覆盖保存这批文件（只留谱面相关的，超量就截断） */
  function kbfSave(files) {
    var keep = [], bytes = 0, folder = kbfFolderOf(files), i;
    for (i = 0; i < files.length && keep.length < KBF_MAX_FILES; i++) {
      var f = files[i];
      if (!f || !KBF_KEEP.test(String(f.name || ''))) continue;
      bytes += f.size || 0;
      if (bytes > KBF_MAX_BYTES) break;
      keep.push(f);
    }
    if (!keep.length) return Promise.resolve(null);
    return kbfDb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(KBF_ST, 'readwrite');
        var st = tx.objectStore(KBF_ST);
        st.clear();
        for (var k = 0; k < keep.length; k++) {
          st.put({
            name: keep[k].name,
            rel: relPathOf(keep[k]),
            type: keep[k].type || '',
            order: k,
            blob: keep[k]
          }, 'f' + k);
        }
        st.put({ name: '@info', folder: folder, count: keep.length, bytes: bytes, at: Date.now() }, '@info');
        tx.oncomplete = function () { res({ count: keep.length, bytes: bytes, folder: folder }); };
        tx.onerror = function () { rej(tx.error); };
      });
    }).catch(function (e) {
      try { console.warn('[快照] 保存失败：' + (e && e.message)); } catch (x) { }
      return null;
    });
  }

  function kbfRows() {
    return kbfDb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(KBF_ST, 'readonly');
        var st = tx.objectStore(KBF_ST);
        var out = [];
        st.openCursor().onsuccess = function (ev) {
          var c = ev.target.result;
          if (!c) { res(out); return; }
          if (c.key !== '@info') out.push(c.value);
          c.continue();
        };
        tx.onerror = function () { rej(tx.error); };
      });
    }).then(function (rows) {
      rows.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
      return rows;
    }).catch(function () { return []; });
  }

  /** 快照里的文件，重新包成 File[]（fileKind 只看扩展名，够用） */
  function kbfFiles() {
    return kbfRows().then(function (rows) {
      var out = [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var f;
        try {
          f = new File([r.blob], r.name, { type: r.type || '' });
        } catch (e) {
          f = r.blob;
        }
        // 保留导入时的相对路径：谱面按路径排序（xxx-1.svg、xxx-2.svg…）
        try { f.__rel = r.rel || r.name; } catch (e) { }
        out.push(f);
      }
      return out;
    });
  }

  function kbfInfo() {
    return kbfDb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(KBF_ST, 'readonly');
        var g = tx.objectStore(KBF_ST).get('@info');
        g.onsuccess = function () { res(g.result || null); };
        g.onerror = function () { rej(g.error); };
      });
    }).then(function (info) {
      if (!info) return null;
      // 顺手把文件清单（名字 + 大小）带出去：浏览器拿不到文件夹的绝对路径，
      // 服务端只能靠这份清单到磁盘上反查那层目录
      return kbfRows().then(function (rows) {
        var list = [];
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i];
          if (!r || r.name === '@info') continue;
          list.push({ name: r.name, size: (r.blob && r.blob.size) || 0 });
        }
        info.list = list;
        return info;
      });
    }).catch(function () { return null; });
  }

  function kbfClear() {
    return kbfDb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(KBF_ST, 'readwrite');
        tx.objectStore(KBF_ST).clear();
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    }).catch(function () { return false; });
  }

  // 递归收集拖入的文件夹 / 文件（webkitGetAsEntry）
  function collectDropFiles(dt, done) {
    var out = [];
    function push(f, rel) {
      if (!f) return;
      try { f.__rel = rel || f.webkitRelativePath || f.name; } catch (e) { }
      out.push(f);
    }
    // 目录里的文件只能通过 entry.file() 拿（失败时记一条日志，不静默吞掉）
    function fileFromEntry(entry, cb) {
      try {
        entry.file(function (f) { push(f, entry.fullPath || f.name); cb(); },
          function (err) {
            try {
              console.warn('[导入] 读取失败：' + (entry.fullPath || entry.name) + ' ' + (err && err.name));
            } catch (e) { }
            cb();
          });
      } catch (e) { cb(); }
    }
    function walk(entry, cb) {
      if (!entry) { cb(); return; }
      if (entry.isFile) { fileFromEntry(entry, cb); return; }
      if (!entry.isDirectory) { cb(); return; }
      var reader;
      try { reader = entry.createReader(); } catch (e) { cb(); return; }
      (function next() {
        try {
          reader.readEntries(function (ents) {
            if (!ents || !ents.length) { cb(); return; }
            var left = ents.length;
            for (var i = 0; i < ents.length; i++) {
              walk(ents[i], function () { if (--left === 0) next(); });
            }
          }, function () { cb(); });
        } catch (e) { cb(); }
      })();
    }

    var items = (dt && dt.items) ? dt.items : null;
    var n = items ? items.length : 0;
    var dirs = [], needEntry = [];
    for (var i = 0; i < n; i++) {
      var it = items[i];
      if (!it || it.kind !== 'file') continue;
      var en = null;
      try { en = (it.webkitGetAsEntry && it.webkitGetAsEntry()) || null; } catch (e) { en = null; }
      if (en && en.isDirectory) { dirs.push(en); continue; }
      // 普通文件优先用 getAsFile()：直接给出可读的 File；
      // 某些环境（含 file:// 页面、部分拖放来源）entry.file() 会报 EncodingError。
      var f0 = null;
      try { f0 = (it.getAsFile && it.getAsFile()) || null; } catch (e) { f0 = null; }
      if (f0) { push(f0, f0.name); continue; }
      if (en && en.isFile) needEntry.push(en);
    }

    function finishAll() {
      if (!out.length) {
        var fl = (dt && dt.files) || [];
        for (var k = 0; k < fl.length; k++) {
          push(fl[k], fl[k].webkitRelativePath || fl[k].name);
        }
      }
      try {
        console.log('[导入] 收到拖放：条目 ' + n + ' 个（其中文件夹 ' + dirs.length +
          ' 个），读到文件 ' + out.length + ' 个');
      } catch (e) { }
      done(out, dirs.length);
    }
    var pending = dirs.length + needEntry.length;
    if (!pending) { finishAll(); return; }
    var one = function () { if (--pending === 0) finishAll(); };
    for (var d = 0; d < dirs.length; d++) walk(dirs[d], one);
    for (var e2 = 0; e2 < needEntry.length; e2++) fileFromEntry(needEntry[e2], one);
  }

  // 执行一段简谱数据脚本（window.efData = [...]）
  function loadJpText(txt, name) {
    txt = String(txt || '').replace(/document\.title\s*=\s*("[^"]*"|'[^']*')\s*;?/g, '');
    try {
      (new Function(txt))();
    } catch (err) {
      if (statusEl) statusEl.textContent = '简谱数据执行失败：' + (err && err.message ? err.message : err);
      return false;
    }
    var n = (window.efData && window.efData.length) || 0;
    if (!n) {
      if (statusEl) statusEl.textContent = '该文件里没有 efData';
      return false;
    }
    var lines = 0;
    for (var i = 0; i < window.efData.length; i++) {
      if (/^musicLine--/.test(String(window.efData[i].label || ''))) lines++;
    }
    if (statusEl) statusEl.textContent = '已载入简谱 ' + n + ' 节 / ' + lines + ' 行' +
      (name ? '（' + name + '）' : '');
    if (pendingPages.length) buildFlow();
    return true;
  }

  function readJpFile(f) {
    if (!f) return;
    var fr = new FileReader();
    fr.onload = function () { loadJpText(String(fr.result || ''), f.name); };
    fr.onerror = function () { if (statusEl) statusEl.textContent = '读取简谱数据失败'; };
    fr.readAsText(f);
  }

  // 一组 .js 里挑出简谱数据：先看文本里有没有 efData，避免执行无关脚本
  function tryJpFiles(list, idx, done) {
    if (!list || idx >= list.length) { if (done) done(false); return; }
    var f = list[idx];
    var fr = new FileReader();
    fr.onload = function () {
      var txt = String(fr.result || '');
      if (txt.indexOf('efData') < 0) { tryJpFiles(list, idx + 1, done); return; }
      loadJpText(txt, f.name);
      if (done) done(true);
    };
    fr.onerror = function () { tryJpFiles(list, idx + 1, done); };
    fr.readAsText(f);
  }

  // 一批文件按扩展名自动分派：SVG → 简谱 → MusicXML → MIDI
  function loadImportedFiles(files, opts) {
    if (!files || !files.length) return 0;
    // 记住这批文件（IndexedDB 快照）：导出视频时录制页直接从这里取，不再靠服务端猜磁盘目录
    if (!opts || opts.snapshot !== false) kbfSave(files);
    var svgs = [], jps = [], mids = [], xmls = [], other = 0, i;
    for (i = 0; i < files.length; i++) {
      var kind = fileKind(files[i].name);
      if (kind === 'svg') svgs.push(files[i]);
      else if (kind === 'jp') jps.push(files[i]);
      else if (kind === 'midi') mids.push(files[i]);
      else if (kind === 'xml') xmls.push(files[i]);
      else other++;
    }
    function byPath(a, b) {
      return relPathOf(a).localeCompare(relPathOf(b), undefined, { numeric: true });
    }
    svgs.sort(byPath); jps.sort(byPath); mids.sort(byPath); xmls.sort(byPath);

    var found = [];
    if (svgs.length) found.push(svgs.length + ' 个 SVG');
    if (jps.length) found.push(jps.length + ' 个 JS');
    if (xmls.length) found.push('MusicXML');
    if (mids.length) found.push('MIDI');
    if (!found.length) {
      if (statusEl) statusEl.textContent = '没识别到可用的文件（要 .svg / .js / .mid / .musicxml）';
      return 0;
    }
    try {
      console.log('[导入] 共 ' + files.length + ' 个文件，识别到 ' + found.join(' + ') +
        (other ? ('，忽略 ' + other + ' 个其它文件') : '') +
        (xmls.length > 1 ? ('，MusicXML 取第 1 个') : '') +
        (mids.length > 1 ? ('，MIDI 取第 1 个') : ''));
    } catch (e) { }
    if (statusEl) statusEl.textContent = '识别到 ' + found.join(' + ') + '，开始载入…';

    if (svgs.length) readSvgFiles(svgs);
    if (jps.length) tryJpFiles(jps, 0, function (ok) {
      if (!ok) { try { console.warn('[导入] 没有找到含 efData 的简谱 JS'); } catch (e) { } }
    });
    if (xmls.length) readXMLFile(xmls[0]);
    if (mids.length) readFile(mids[0]);
    return found.length;
  }

  function importFromDataTransfer(dt) {
    if (!dt) return;
    if (statusEl) statusEl.textContent = '正在读取拖入的文件…';
    try {
      collectDropFiles(dt, function (files, dirCount) {
        if (!files.length) {
          if (statusEl) {
            if (dirCount && location.protocol === 'file:') {
              // file:// 页面拿不到拖入文件夹里的文件内容（浏览器限制），引导用按钮
              statusEl.textContent = '本地页面（file://）读不到拖入文件夹里的文件：请点「导入文件夹」，' +
                '或把文件夹里的文件全选一起拖进来';
            } else if (dirCount) {
              statusEl.textContent = '文件夹里没读到可用的文件（可能为空或没有 .svg/.js/.mid/.musicxml）';
            } else {
              statusEl.textContent = '没读到文件：拖入文件夹或 .svg/.js/.mid/.musicxml 试试';
            }
          }
          return;
        }
        loadImportedFiles(files);
      });
    } catch (e) {
      if (statusEl) statusEl.textContent = '读取拖入内容失败：' + (e && e.message ? e.message : e);
    }
  }


  // ---------- 装载数据 ----------
  var curLabel = '';
  var curLegend = [];

  // 按开关决定键区：固定 88 键，或跟随曲子音域
  function applyRange() {
    var lo, hi, r;
    if (fullChk.checked || !notes.length) { lo = 21; hi = 108; }
    else { r = fitRange(notes); lo = r[0]; hi = r[1]; }
    buildKeyboard(lo, hi);
    clearHighlights();
  }

  function updateStatus() {
    if (!curLabel) { statusEl.textContent = '拖入 .mid 与 MusicXML 开始'; return; }
    var s = curLabel + ' · ' + notes.length + ' 个音符 · ' + fmt(total) +
      ' · 键区 ' + noteName(viewLow) + '–' + noteName(viewHigh);
    // 谱面对齐情况：对不上说明这份 MIDI 和这份谱不是同一首，或者调性不同
    if (score && alignInfo) {
      var pct = alignInfo.total ? Math.round(alignInfo.matched / alignInfo.total * 100) : 0;
      s += ' · 谱面对齐 ' + alignInfo.matched + '/' + alignInfo.total + '（' + pct + '%）';
      if (pct < 60) s += ' ⚠️ 谱与音频可能不是同一首';
      s += ' · ' + describeScore();
    }
    statusEl.textContent = s;
  }

  function setNotes(list, label, legend) {
    playing = false;
    playBtn.textContent = '播放';
    try { document.body.classList.toggle('cleanplay', !!playing); } catch (eCP) { }
    stopAllNodes();
    clearHighlights();
    if (ac) ac.suspend();

    notes = list.sort(function (a, b) { return a.time - b.time; });
    total = notes.reduce(function (mx, n) { return Math.max(mx, n.time + n.dur); }, 0);
    startTime = 0;
    schedPtr = 0;
    visPtr = 0;
    lastStart = {};
    active = [];
    recentOn = [];
    curLabel = label;

    applyRange();

    playBtn.disabled = false;
    restartBtn.disabled = false;
    expBtn.disabled = false;
    var dataBtnRef = document.getElementById('dataBtn');
    if (dataBtnRef) dataBtnRef.disabled = false;
    var infoBtnRef = document.getElementById('infoBtn');
    if (infoBtnRef) infoBtnRef.disabled = false;
    barfill.style.width = '0%';
    curMeasureNo = -1; try { clearSvgHi(); hideFlowCursor(); } catch (e) { } timeEl.textContent = '0:00 / ' + fmt(total);
    updateStatus();

    curLegend = legend || [];
    refreshLegend();

    // 有了 MIDI，就能把谱面和音符对起来了
    if (score) { alignScoreToMidi(); updateStatus(); }
    groupsDirty();                       // 曲目换了，音符组要重建
    try { refreshMeasureOptions(); } catch (e7) { }
  }

  // 底部图例随配色方案变化
  function refreshLegend() {
    if (!notes.length) { renderLegend([]); return; }
    if (COLOR_MODE === 'octave') {
      var used = {}, items = [], o, i;
      for (i = 0; i < notes.length; i++) used[Math.floor(notes[i].midi / 12) - 1] = 1;
      for (o = 0; o <= 8; o++) {
        if (used[o]) items.push({ name: '八度 ' + o, color: 'hsl(' + octaveHue(o) + ', 66%, 42%)' });
      }
      renderLegend(items);
      return;
    }
    if (COLOR_MODE === 'track') { renderLegend(curLegend); return; }
    if (COLOR_MODE === 'pitch') {
      renderLegend([
        { name: '低音区', color: pitchColor(33) },
        { name: '中音区', color: pitchColor(64) },
        { name: '高音区', color: pitchColor(96) }
      ]);
      return;
    }
    if (COLOR_MODE === 'keytype') {
      renderLegend([
        { name: '白键', color: '#2f81f7' },
        { name: '黑键', color: '#ffb86b' }
      ]);
      return;
    }
    renderLegend([{ name: '全部按键（单色）', color: '#2f81f7', count: notes.length }]);
  }

  // 底部那句提示：播放页可以在引入本文件前用 window.KB_LEGEND_HINT 换掉
  function legendHint() {
    var t = window.KB_LEGEND_HINT;
    if (typeof t === 'string' && t) return t;
    return '空格键 = 播放/暂停 · 拖入文件夹或 .mid/.musicxml/.svg/简谱 .js 自动识别';
  }

  function renderLegend(items) {
    legendEl.innerHTML = items.map(function (it) {
      var cnt = it.count ? ' <b>' + it.count + '</b>' : '';
      return '<span class="lg"><i style="background:' + it.color + '"></i>' +
        esc(it.name) + cnt + '</span>';
    }).join('') + '<span class="hint">' + esc(legendHint()) + '</span>';
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  var PALETTE = ['#2f81f7', '#ffb86b', '#7ee787', '#d2a8ff', '#ff7b72', '#79c0ff'];

  function parseMidi(buf, name) {
    var lib = window.Midi;
    var Ctor = lib && (lib.Midi || lib);
    if (!Ctor) {
      statusEl.textContent = 'MIDI 解析库没加载成功，请检查网络后刷新';
      return;
    }
    var midi = new Ctor(buf);
    var all = [], legend = [];

    // MIDI 头里的速度 / 拍号 / 调号，给顶部「谱面信息」兜底
    try {
      var hdr = midi.header || {};
      var tp = hdr.tempos && hdr.tempos[0];
      var ts = hdr.timeSignatures && hdr.timeSignatures[0];
      var ks = hdr.keySignatures && hdr.keySignatures[0];
      midiInfo = {
        tempo: tp ? Math.round(tp.bpm) : 0,
        beats: (ts && ts.timeSignature && ts.timeSignature[0]) || 0,
        beatType: (ts && ts.timeSignature && ts.timeSignature[1]) || 0,
        key: ks ? String(ks.key || '') : ''
      };
    } catch (eH) { midiInfo = { tempo: 0, beats: 0, beatType: 0, key: '' }; }

    midi.tracks.forEach(function (tr, idx) {
      if (tr.channel === 9) return;                  // 跳过打击乐
      if (!tr.notes || !tr.notes.length) return;
      var color = PALETTE[legend.length % PALETTE.length];
      legend.push({
        name: tr.name || ('轨道 ' + (idx + 1)),
        color: color,
        count: tr.notes.length
      });
      tr.notes.forEach(function (n) {
        all.push({
          midi: n.midi,
          time: n.time,
          dur: Math.max(0.06, n.duration),
          vel: n.velocity,
          trackColor: color
        });
      });
    });

    if (!all.length) {
      statusEl.textContent = '这个文件里没有可显示的音符';
      return;
    }
    setNotes(all, name, legend);
    try { renderScoreHead(); } catch (eH2) { }
  }

  function readFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        parseMidi(reader.result, file.name);
      } catch (e) {
        statusEl.textContent = '解析失败：' + (e && e.message ? e.message : e);
      }
    };
    reader.onerror = function () { statusEl.textContent = '读取文件失败'; };
    reader.readAsArrayBuffer(file);
  }

  // ---------- 事件 ----------
  playBtn.addEventListener('click', togglePlay);
  restartBtn.addEventListener('click', restart);
  if (startMeasSel) {
    startMeasSel.addEventListener('change', function () { try { applyStartMeasure(); } catch (e) { } });
  }

  fileInput.addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) readFile(f);
    e.target.value = '';           // 允许重复选择同一个文件
  });

  xmlInput.addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) readXMLFile(f);
    e.target.value = '';
  });

  volInput.addEventListener('input', function () {
    if (master) master.gain.value = (volInput.value / 100) * 0.9;
  });

  // 「导出视频」按钮由页面里的 wireExportService() 接管（弹服务弹窗）；
  // 真正开录走 recordStage()，所以这里不再挂任何监听。

  labelChk.addEventListener('change', function () {
    var show = labelChk.checked;
    Object.keys(keyEls).forEach(function (m) {
      keyEls[m].querySelector('.lab').style.visibility = show ? 'visible' : 'hidden';
    });
  });

  // 配色方案切换：清掉当前高亮，下一帧会用新颜色重新点亮
  colorModeSel.addEventListener('change', function () {
    COLOR_MODE = colorModeSel.value;
    clearHighlights();
    refreshLegend();
  });

  // 88 键 / 跟随音域
  fullChk.addEventListener('change', function () {
    applyRange();
    updateStatus();
  });

  // 每行小节数
  (function wirePerLine() {
    var sel = document.getElementById('perLineSel');
    // SVG 版排版由 SVG 决定，「每行小节数」已无作用，隐藏它
    if (sel && sel.parentNode) sel.parentNode.style.display = 'none';
    if (!sel) return;
    sel.addEventListener('change', function () {
      targetPerLine = parseInt(sel.value, 10) || 0;
      if (!score) return;
      if (!targetPerLine) {
        scoreEl.style.width = '';      // 回到跟随容器宽度
        doRender();
      } else {
        applyPerLine();
      }
      updateStatus();
    });
  })();

  // 黑键宽、长已固定成常量（宽度 0.75，长度 0.56），不再提供滑块。
  // 想调整比例直接改上面的 KW / KH 即可，页面键盘和视频导出会一起生效。

  // 窗口尺寸变化后按新宽度重排（字号也跟着变）
  var rzTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(function () {
      buildKeyboard(viewLow, viewHigh);
      clearHighlights();
      if (score) renderScore();     // 谱面按新宽度重新分行
    }, 160);
  });

  document.addEventListener('keydown', function (e) {
    if (window.KB_NO_SPACEKEY) return;   // 嵌入到网页里时别抢空格（页面要翻页）
    if (e.code === 'Space' && e.target.tagName !== 'INPUT') {
      e.preventDefault();
      togglePlay();
    }
  });

  // 拖放（演示页用来导入 .mid/.musicxml/.svg/简谱 js；
  // 播放页设了 window.KB_NO_IMPORT，整段跳过，只认页面自己处理的「数据 js」）
  //
  // 拖放指示框（虚线框）的显隐 —— 三手保证「释放文件后一定收掉」：
  //   .mscz 导入（keyboard-14-mscz.js）在 capture 阶段拦 drop 并 stopImmediatePropagation()，
  //   那个事件到不了 bubble 阶段 → 原本放在 bubble 阶段的清除逻辑收不到，
  //   结果就是「释放文件后虚线框留在页面上」。现在：
  //     ① 四个监听全部用 capture 阶段（本文件脚本顺序在 14 之前 → 抢在它前面跑）；
  //     ② 拖放深度计数：在子元素之间来回移动不会误收（原来会在子元素间闪一下）；
  //     ③ dragover 停了（释放 / 拖出窗口 / 浏览器吞掉 drop）→ 定时自动收，作为兜底；
  //     ④ 暴露 window.KB_DRAGBOX.off()，14-mscz 拦下 drop 时主动调用。
  //   嵌入版：虚线框画在播放器根节点 .kb-md 上（没有才退回 body）——与原来的站点化行为一致。
  var dragDepth = 0, dragBoxTimer = 0;
  function dragBoxEl() { return document.querySelector('.kb-md') || document.body; }
  function dragBoxOn() {
    var el = dragBoxEl();
    el.style.outline = '2px dashed #2f81f7';
    el.style.outlineOffset = '-6px';
    clearTimeout(dragBoxTimer);
    // 兜底：dragover 停了就收掉（释放文件后浏览器有时不再派发 drop/dragleave）
    dragBoxTimer = setTimeout(dragBoxOff, 800);
  }
  function dragBoxOff() {
    clearTimeout(dragBoxTimer);
    dragBoxTimer = 0;
    dragBoxEl().style.outline = 'none';
  }
  try { window.KB_DRAGBOX = { on: dragBoxOn, off: dragBoxOff }; } catch (eDB) { }
  if (!window.KB_NO_IMPORT) {
    document.addEventListener('dragenter', function (e) {
      e.preventDefault();
      dragDepth++;
      dragBoxOn();
    }, true);
    document.addEventListener('dragover', function (e) {
      e.preventDefault();
      dragBoxOn();
    }, true);
    document.addEventListener('dragleave', function (e) {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth <= 0) dragBoxOff();
    }, true);
    document.addEventListener('drop', function (e) {
      e.preventDefault();
      dragDepth = 0;
      dragBoxOff();
    }, true);
  }
  document.addEventListener('drop', function (e) {
    if (window.KB_NO_IMPORT) return;
    if (!e.dataTransfer) return;
    try {
      console.log('[导入] drop：items=' + (e.dataTransfer.items ? e.dataTransfer.items.length : 0) +
        ' files=' + (e.dataTransfer.files ? e.dataTransfer.files.length : 0));
    } catch (err) { }
    // 文件夹 / 多文件：递归收集后按扩展名自动分派
    importFromDataTransfer(e.dataTransfer);
  });

  // 收尾
  renderLegend([]);
