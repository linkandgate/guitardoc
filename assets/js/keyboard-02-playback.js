/* keyboard 播放引擎拆分件：音频 / 主循环 / 播放控制
   原文件 assets/keyboard-core.js 行 188–562（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ---------- 音频 ----------
  var ac = null, master = null, pianoWave = null;
  var capDest = null;    // 录音用：master → 这个节点 → MediaStream（期间断开扬声器）

  function ensureAudio() {
    if (!ac) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      try { ac = new Ctx({ latencyHint: 'playback' }); }   // 缓冲大一点，少爆音
      catch (e) { ac = new Ctx(); }
      master = ac.createGain();
      master.gain.value = (volInput.value / 100) * 0.9;
      master.connect(ac.destination);
      // 一次性生成的谐波波表：比每个音符叠两三个振荡器省得多
      try {
        pianoWave = ac.createPeriodicWave(
          new Float32Array([0, 1, 0.45, 0.22, 0.11, 0.05]),
          new Float32Array(6)
        );
      } catch (e) { pianoWave = null; }
    }
    if (ac.state === 'suspended') ac.resume();
    return true;
  }

  // 录音用音频出口：on=true 返回 MediaStream（同时断开扬声器，录的时候不出声）；
  // on=false 复原扬声器。外部录制脚本用它拿音轨，和画面合成一条片子。
  function audioTap(on) {
    if (!ensureAudio()) return null;
    if (!capDest) capDest = ac.createMediaStreamDestination();
    if (on) {
      try { master.disconnect(ac.destination); } catch (e) { }
      try { master.connect(capDest); } catch (e) { }
      return capDest.stream;
    }
    try { master.disconnect(capDest); } catch (e) { }
    try { master.connect(ac.destination); } catch (e) { }
    return null;
  }

  // 每个音符只建 2 个节点（振荡器 + 增益），减少音频图抖动
  function playNote(n, when) {
    if (!ac) return;
    var t = Math.max(when, ac.currentTime + 0.005);
    var f = 440 * Math.pow(2, (n.midi - 69) / 12);
    var dur = n.dur;
    var peak = 0.18 * Math.max(0.15, Math.min(1, n.vel || 0.8));

    var g = ac.createGain();
    g.connect(master);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(peak * 0.4, t + 0.12);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.35);

    var o = ac.createOscillator();
    if (pianoWave) o.setPeriodicWave(pianoWave);
    else o.type = 'triangle';
    o.frequency.value = f;
    o.connect(g);

    var end = t + dur + 0.4;
    o.start(t);
    o.stop(end);
    nodes.push(o);

    if (nodes.length > 900) nodes = nodes.slice(450); // 只留引用，已调度的节点由引擎回收
  }

  function stopAllNodes() {
    nodes.forEach(function (o) { try { o.stop(); } catch (e) { } });
    nodes = [];
  }

  // ---------- 高亮 ----------
  function clearHighlights() {
    for (var m in prevOn) {
      if (keyEls[m]) keyEls[m].classList.remove('on');
    }
    prevOn = {};
    for (var k in pressedStyle) {
      if (keyEls[k]) keyEls[k].style.transform = '';
    }
    pressedStyle = {};
    try { jpClearAll(); } catch (eCH) { }   // 简谱高亮也一并收掉（重播/换曲时别留着上一次的亮块）
    // 组指针 gPtr / gLastK 定义在 keyboard-11-jp-play.js 的闭包里，这里够不着；
    // 本文件是严格模式，直接赋值会抛 ReferenceError（把后面的重排也一起带崩）。
    try { gPtr = -1; } catch (eGP) { }
    try { gLastK = -1; } catch (eGK) { }
  }

  // ---------- 主循环 ----------
  function tick() {
    if (!playing) return;
    var t = ac.currentTime - startTime;
    var i, n, m, el;

    // 0) 谱面播放框 / 简谱高亮：按「音符组」推进（同一拍的和弦 / 琶音算一组，只挪一次）。
    //    这里用播放时间驱动，所以某一组在谱面上没配上时，也会照常切到下一组。
    //    没有 MusicXML（score 为空）时退回「按 MIDI 音符顺序推」的老办法。
    var gok = false;
    try { if (svgReady) gok = syncGroupCursor(t); } catch (eGrp) { }
    try { jpHiFollowActive(); } catch (eHiF) { }
    // 谱面滚动：按播放时间连续驱动，快到下一行时慢慢滚（见 scrollYAt）
    try { applyScrollAt(t); } catch (eScr) { }
    if (!gok) {
      try {
        if (svgReady && visPtr > 0) {
          var kFb = svgIndexForMidi(visPtr - 1);
          if (kFb >= 0 && kFb !== gLastK) {
            clearSvgHi();
            paintSvgAt(kFb);
            positionSvgCursorAt(kFb);
            gLastK = kFb;
          }
        }
      } catch (eSvgFb) { }
    }

    // 1) 提前 0.6 秒把音符排进音频图（留给主线程足够的余量）
    while (schedPtr < notes.length && notes[schedPtr].time <= t + 0.6) {
      n = notes[schedPtr++];
      if (soundChk.checked) playNote(n, startTime + n.time);
    }

    // 1.5) 新按下的音符：记录时刻，并塞进“正在响”的活动表
    //      （用下标推进 + 活动表，避免每帧扫描整首曲子的所有音符）
    while (visPtr < notes.length && notes[visPtr].time <= t) {
      n = notes[visPtr++];
      n.__mi = visPtr - 1;
      lastStart[n.midi] = n.time;
      active.push(n);
      recentOn.push(n);
    }

    // 1.6) 清理已经结束 / 已经过了弹跳窗口的
    for (i = active.length - 1; i >= 0; i--) {
      if (t >= active[i].time + active[i].dur) active.splice(i, 1);
    }
    for (i = recentOn.length - 1; i >= 0; i--) {
      if (t - recentOn[i].time > 0.2) recentOn.splice(i, 1);
    }

    // 2) 当前按下的键
    var cur = {}, curColor = {};
    for (i = 0; i < active.length; i++) {
      cur[active[i].midi] = 1;
      curColor[active[i].midi] = colorOf(active[i]);
    }

    // 3) 只对变化做 DOM 操作
    for (m in cur) {
      if (!prevOn[m]) {
        el = keyEls[m];
        if (el) {
          if (curColor[m]) el.style.setProperty('--c', curColor[m]);
          el.classList.add('on');
        }
      }
    }
    for (m in prevOn) {
      if (!cur[m]) {
        el = keyEls[m];
        if (el) el.classList.remove('on');
      }
    }
    prevOn = cur;

    // 3.5) 按压位移：按下 1px，新按下再叠一个 3px 的回弹
    //      直接在 rAF 里写 transform，不再用 WAAPI（每音符一个动画对象会很吃 CPU）
    var want = {}, e, d;
    for (m in cur) want[m] = 1;
    for (i = 0; i < recentOn.length; i++) {
      n = recentOn[i];
      e = t - n.time;
      if (e >= 0 && e < 0.14) {
        d = 1 + 3 * (1 - e / 0.14);
        if (!(n.midi in want) || want[n.midi] < d) want[n.midi] = d;
      }
    }
    for (m in want) {
      var tr = 'translateY(' + want[m].toFixed(2) + 'px)';
      if (pressedStyle[m] !== tr) {
        el = keyEls[m];
        if (el) { el.style.transform = tr; pressedStyle[m] = tr; }
      }
    }
    for (m in pressedStyle) {
      if (!(m in want)) {
        el = keyEls[m];
        if (el) el.style.transform = '';
        delete pressedStyle[m];
      }
    }

    // 4) 进度（10Hz 就够，不用每帧写 DOM）
    var nowMs = (window.performance && performance.now) ? performance.now() : Date.now();
    if (nowMs - lastUi > 90) {
      lastUi = nowMs;
      barfill.style.width = (total > 0 ? Math.max(0, Math.min(100, t / total * 100)) : 0) + '%';
      timeEl.textContent =
        (curMeasureNo >= 0 ? '第 ' + (curMeasureNo + 1) + ' 小节 · ' : '') +
        fmt(t) + ' / ' + fmt(total);
    }

    // 4.4) 底部字幕：按曲长平均分给每一行，播放到哪行显示哪行
    try { updateCaption(t); } catch (eCap) { }

    // 4.5) 导出中：每帧都要画（这个不能节流）
    if (STG && STG.on) {
      stgTick(t, cur, curColor);      // 舞台录制：canvas 重绘 + WebCodecs 编码
    }

    // 5) 结束
    if (t > total + 0.6) {
      playing = false;
      playBtn.textContent = '播放';
      try { document.body.classList.toggle('cleanplay', !!playing); } catch (eCP) { }
      startTime = 0; schedPtr = 0; visPtr = 0;
      lastStart = {};
      active = [];
      recentOn = [];
      clearHighlights();
      stopAllNodes();
      if (exporting) stopExport(true);
      return;
    }
    requestAnimationFrame(tick);
  }

  function fmt(s) {
    s = Math.max(0, s || 0);
    var m = Math.floor(s / 60), r = Math.floor(s % 60);
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  // ---------- 控制 ----------
  // ---------------- 从指定小节开始 ----------------
  var playFromTime = 0;

  // 第一个 time >= t 的音符下标
  function firstNoteIndexAtOrAfter(t) {
    var lo = 0, hi = notes.length - 1, ans = notes.length;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (notes[mid].time >= t - 1e-6) { ans = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    return ans;
  }

  // 第 m 小节（1 基）对应的播放时间
  function measureStartTime(m) {
    if (!notes.length) return 0;
    var mi = Math.max(0, (parseInt(m, 10) || 1) - 1);
    if (mi <= 0) return 0;                       // 第一小节：从头
    if (!score || !score.notes || !score.notes.length) return 0;
    if (!scoreMap) return 0;
    var i, best = -1;
    for (i = 0; i < notes.length; i++) {
      var si = scoreMap[i];
      if (si < 0) continue;
      var rec = score.notes[si];
      if (rec && rec.measure >= mi) { best = i; break; }
    }
    if (best < 0) return 0;
    var t0 = notes[best].time - 0.2;   // 提前一点点，别把第一个音切掉
    // 这一小节开头的装饰音（倚音）在主音之前发声，可能早到小节起点之前：
    // 把它们一起带上，否则「从第 N 小节开始」会漏掉开头的倚音。
    //（主音可能属于上一小节，所以遇到非装饰音不中断，只往前找 1.2 秒内的装饰音）
    var ref0 = notes[best].time;
    for (var gj = best - 1, gg = 0; gj >= 0 && gg < 8; gj--, gg++) {
      var pn = notes[gj];
      if (!pn || !pn.grace) continue;
      if (ref0 - pn.time > 1.2) break;
      if (pn.time - 0.05 < t0) t0 = pn.time - 0.05;
    }
    return Math.max(0, t0);
  }

  // 让五线谱框和简谱高亮立刻落到「起播位置」，两者用同一个音符下标
  function previewAtTime(t) {
    if (!notes.length || !flowReady) return;
    var idx = firstNoteIndexAtOrAfter(t);
    if (idx >= notes.length) idx = notes.length - 1;
    if (idx < 0) return;
    if (!scoreMap || scoreMap[idx] < 0) return;
    // 优先按「组」落位（和弦 / 琶音整组一起亮；后面播到下一组时也从这里接着走）
    try { if (seekGroupToScore(scoreMap[idx])) return; } catch (eG) { }
    var k = svgIndexOfScore(scoreMap[idx]);
    if (k < 0) return;
    try { clearSvgHi(); paintSvgAt(k); positionSvgCursorAt(k, scoreMap[idx]); } catch (e) { }
  }

  // 填小节下拉框
  function refreshMeasureOptions() {
    if (!startMeasSel) return;
    var n = (score && score.measures) ? score.measures : 0;
    var ok = n > 0 && notes.length > 0 && !!scoreMap;
    var cur = parseInt(startMeasSel.value, 10) || 1;
    startMeasSel.innerHTML = '';
    for (var i = 1; i <= Math.max(1, n); i++) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = String(i);
      startMeasSel.appendChild(o);
    }
    startMeasSel.disabled = !ok;
    if (ok && cur >= 1 && cur <= n) startMeasSel.value = String(cur);
    var row = document.getElementById('startMeasRow');
    if (row) row.title = ok ? '从指定小节开始播放' : '需要同时载入 MusicXML 与 MIDI 才能按小节定位';
    playFromTime = ok ? measureStartTime(parseInt(startMeasSel.value, 10) || 1) : 0;
  }

  // 选中小节后：停下来、把播放位置挪到该小节，并立刻让框/高亮对齐
  function applyStartMeasure() {
    var v = parseInt(startMeasSel && startMeasSel.value, 10) || 1;
    playFromTime = measureStartTime(v);
    playing = false;
    playBtn.textContent = '播放';
    try { document.body.classList.toggle('cleanplay', false); } catch (e) { }
    try { if (ac) ac.suspend(); } catch (e2) { }
    stopAllNodes();
    startTime = 0;
    schedPtr = firstNoteIndexAtOrAfter(playFromTime);
    visPtr = schedPtr;
    lastStart = {};
    active = [];
    recentOn = [];
    curMeasureNo = -1;
    try { clearHighlights(); } catch (e3) { }
    barfill.style.width = (total > 0 ? Math.min(100, playFromTime / total * 100) : 0) + '%';
    timeEl.textContent = fmt(playFromTime) + ' / ' + fmt(total);
    try { previewAtTime(playFromTime); } catch (e4) { }
    if (statusEl) statusEl.textContent = '将从第 ' + v + ' 小节开始（' + fmt(playFromTime) + '）';
  }

  function togglePlay() {
    if (!notes.length) return;
    if (playing) {
      playing = false;
      playBtn.textContent = '播放';
      try { document.body.classList.toggle('cleanplay', !!playing); } catch (eCP) { }
      if (ac) ac.suspend();
      return;
    }
    if (!ensureAudio()) {
      statusEl.textContent = '当前浏览器不支持 Web Audio';
      return;
    }
    if (startTime === 0) {
      var _from = playFromTime || 0;
      startTime = ac.currentTime + 0.15 - _from;
      schedPtr = firstNoteIndexAtOrAfter(_from);
      visPtr = schedPtr;
      active = [];
      recentOn = [];
      clearHighlights();
    }
    ac.resume();
    playing = true;
    playBtn.textContent = '暂停';
    try { document.body.classList.toggle('cleanplay', !!playing); } catch (eCP) { }
    requestAnimationFrame(tick);
  }

  function restart() {
    playing = false;
    playBtn.textContent = '播放';
    try { document.body.classList.toggle('cleanplay', !!playing); } catch (eCP) { }
    stopAllNodes();
    if (ac) ac.suspend();
    startTime = 0;
    schedPtr = firstNoteIndexAtOrAfter(playFromTime || 0);
    visPtr = schedPtr;
    lastStart = {};
    active = [];
    recentOn = [];
    clearHighlights();
    barfill.style.width = (total > 0 ? Math.min(100, (playFromTime || 0) / total * 100) : 0) + '%';
    curMeasureNo = -1; try { clearSvgHi(); hideFlowCursor(); } catch (e) { }
    timeEl.textContent = fmt(playFromTime || 0) + ' / ' + fmt(total);
    try { previewAtTime(playFromTime || 0); } catch (e5) { }
  }

