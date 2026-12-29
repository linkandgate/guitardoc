/* keyboard 播放引擎拆分件：简谱播放交互：播放框/行列布局/滚动/音符组/点击定位
   原文件 assets/keyboard-core.js 行 5946–7591（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ================= 简谱播放框：跟着音符走 =================
  // efData 里每个音符除了数字本身，还有一个隐藏的 SparksNMN-notehl-<uuid> 方块
  // （demo 播放时点亮的也是它）。这些方块就是音符在简谱行里的锚点：
  // 拿它定位，播放框能一个音符一个音符地走，而不必按小节均分
  // （小节线检测失败时，均分会让整行的框都错位）。
  var jpAnchorsCache = { blk: null, w: 0, list: [] };
  var jpHiNow = [];               // 当前点亮的简谱音符方块
  var flowScrollToken = 0;        // 滚动动画令牌：新的一次滚动会作废上一次

  function jpInner(blk) {
    if (!blk || !blk.jpEl) return null;
    // efData 经常把一条简谱线拆成好几个 DomPaint 根 div（第二段的和弦层就在另一个 div 里），
    // 只取第一个 div 会漏掉整段锚点。这里统一用整块的容器当参照，
    // 收集方块、算横向比例都用同一个矩形，坐标才自洽。
    return blk.jpEl;
  }

  // 收集一组简谱行里的音符锚点，按横向位置排序
  function jpNoteAnchors(blk) {
    var inner = jpInner(blk);
    if (!inner) return [];
    var ir = inner.getBoundingClientRect();
    if (!ir.width) return [];
    if (jpAnchorsCache.blk === blk && Math.abs(jpAnchorsCache.w - ir.width) < 0.5) {
      return jpAnchorsCache.list;
    }
    var els = inner.querySelectorAll('.SparksNMN-notehl');
    var list = [], i;
    for (i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      var vis = '', snd = true;
      try {
        var csA = getComputedStyle(els[i]);
        vis = (csA.visibility === 'hidden') ? 'hidden' : '';
        // 发声音符的高亮块是彩色（rgb(r,g,b)）；休止 0、延长 - 是灰色，不能算进音高对应里
        var mbg = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(csA.backgroundColor || '');
        if (mbg) {
          var cr = +mbg[1], cg = +mbg[2], cb = +mbg[3];
          if (Math.abs(cr - cg) < 2 && Math.abs(cg - cb) < 2) snd = false;
        }
      } catch (e) { }
      list.push({
        el: els[i],
        cx: (r.left - ir.left) + r.width / 2,
        top: r.top,
        row: (function (cn) { var m0 = /notehl-(\d+)-/.exec(cn || ''); return m0 ? m0[1] : ''; })(els[i].className),
        w: r.width,
        vis: vis,
        snd: snd,
        op0: els[i].style.opacity,
        flt0: els[i].style.filter
      });
    }
    // 同一列（和弦）里简谱是从上往下画：高音在上、低音在下，所以同 cx 时按 top 升序。
    list.sort(function (a, b) { return (a.cx - b.cx) || (a.top - b.top); });
    // 相邻音符列的间距（取中位数）：用来把播放高亮限制在「当前这一列」
    var gaps = [], gi;
    for (gi = 1; gi < list.length; gi++) {
      var gd = list[gi].cx - list[gi - 1].cx;
      if (gd > 0.5) gaps.push(gd);
    }
    gaps.sort(function (a, b) { return a - b; });
    var gap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
    var sndList = [];
    for (i = 0; i < list.length; i++) {
      if (list[i].snd) sndList.push(list[i]);
    }
    if (!sndList.length) sndList = list.slice();
    jpAnchorsCache = { blk: blk, w: ir.width, list: list, snd: sndList, gap: gap };
    return list;
  }

  // 当前音符在本组简谱行里的横向范围（占行宽的比例）
  function jpBoxFrac(blk, k) {
    var a = jpAnchorFor(blk, k);
    var inner = jpInner(blk);
    var ir = inner ? inner.getBoundingClientRect() : null;
    if (a && ir && ir.width > 0) {
      var w = Math.max(a.w, ir.width * 0.022);
      return [
        Math.max(0, (a.cx - w / 2) / ir.width),
        Math.min(1, (a.cx + w / 2) / ir.width)
      ];
    }
    // 旧版 efData 没有高亮方块：退回按组内时间比例，框宽取一个音符的估计值
    var fr = groupFrac(blk, k);
    var rng0 = blkScoreRange(blk);
    var cnt = rng0[1] - rng0[0];
    if (!(cnt > 0)) cnt = blk.noteCount || 1;
    var half = 0.42 / Math.max(1, cnt);
    return [Math.max(0, fr - half), Math.min(1, fr + half)];
  }

  // 简谱播放高亮统一用一种颜色：efData 给每个音级配了不同底色（7 粉 / 2 橙 / 6 紫 …），
  // 一屏十几块同时亮时花花绿绿、反而看不清「现在弹的是哪一格」。
  // 现在所有音符都用这一个色，只靠位置表示「正在响」。
  // 白字压在这个蓝上对比度 ≈4.6:1，缩到成片里也还看得清。
  var JP_HI_COLOR = '#2f81f7';

  // 点亮 / 熄灭当前音符（demo 的播放高亮用的就是这些 notehl 方块）
  function jpHiReset(keep) {
    var i;
    for (i = 0; i < jpHiNow.length; i++) {
      var old = jpHiNow[i];
      if (keep && keep.indexOf(old) >= 0) continue;
      try {
        // 熄灭用「规范态」而不是回放当初记下的值：锚点缓存有可能是在
        // 这一块正亮着的时候建立的，那记下来的「原值」本身就是亮（visible/0.9），
        // 回放它等于永远熄灭不了 —— 成片里就会越积越多块高亮。
        old.el.style.visibility = 'hidden';
        old.el.style.opacity = '';
        old.el.style.filter = '';
        // 底色也要还原成 efData 自带的那份（点亮时被换成了高饱和版）
        if (old.el.dataset && old.el.dataset.jpBase) {
          old.el.style.backgroundColor = old.el.dataset.jpBase;
          old.el.dataset.jpBase = '';
        }
        old.el.classList.remove('jpHit');
      } catch (e) { }
    }
    jpHiNow = keep ? keep.slice() : [];
    for (i = 0; i < jpHiNow.length; i++) {
      try {
        var elH = jpHiNow[i].el;
        elH.style.visibility = 'visible';
        // 高亮要「一眼看见」：不透明 + 统一的强调色（原来每级一个淡粉/淡橙，
        // 在浅色谱面上几乎和数字融在一起，而且花花绿绿）。
        // 只在这一块第一次点亮时换色，之后每帧只切 visibility，避免反复写样式。
        if (elH.dataset && !elH.dataset.jpBase) {
          elH.dataset.jpBase = elH.style.backgroundColor || '';
          elH.style.backgroundColor = JP_HI_COLOR;
        }
        elH.style.opacity = '1';
        elH.style.filter = 'saturate(1.1)';
        // 同一列连续两下时也要重新触发脉动
        if (elH.classList.contains('jpHit')) {
          elH.classList.remove('jpHit');
          void elH.offsetWidth;
        }
        elH.classList.add('jpHit');
      } catch (e2) { }
    }
  }

  // 相邻音符列的间距（中位数），播放框宽度与高亮容差都用它
  function jpGap(blk) {
    jpNoteAnchors(blk);
    return (jpAnchorsCache.blk === blk && jpAnchorsCache.gap) ? jpAnchorsCache.gap : 0;
  }

  // 只取「发声音符」的锚点：休止 0 / 延长 - 的灰色块不参与音高对应，
  // 否则第一小节开头几个 0 会让整行的高亮整体后移（五线谱对不上简谱）。
  function jpSounding(blk) {
    var all = jpNoteAnchors(blk);
    if (!all.length) return [];
    var snd = (jpAnchorsCache.blk === blk) ? jpAnchorsCache.snd : null;
    return (snd && snd.length) ? snd : all;
  }

  // 简谱里的「声部带」：把发声方块按纵向 y 聚成带，自上而下就是声部顺序。
  // 简谱里一个声部可能被拆成好几段 DomPaint（类名里的行号 A 会变），
  // 但每段内部仍是「上下两行」：上=右手、下=左手。所以：
  //   1) 先按行号 A 分「行」；
  //   2) 把 x 范围相接的行归成同一段；
  //   3) 段内按纵向 y 排序 → 第 1 行是 part0、第 2 行是 part1；
  //   4) 同名次的行跨段拼接，段内按 x 排 = 这个声部整行的时顺序。
  var jpPartCache = { blk: null, w: 0, parts: null };
  function jpPartAnchors(blk) {
    var inner = jpInner(blk), ir = inner ? inner.getBoundingClientRect() : null;
    if (!ir || !ir.width) return [];
    if (jpPartCache.blk === blk && Math.abs(jpPartCache.w - ir.width) < 0.5 && jpPartCache.parts) {
      return jpPartCache.parts;
    }
    var list = jpSounding(blk), byRow = {}, i, a, rid;
    for (i = 0; i < list.length; i++) {
      a = list[i];
      rid = a.row || 'x';
      if (!byRow[rid]) byRow[rid] = { id: rid, list: [], top: 0 };
      byRow[rid].list.push(a);
    }
    var rows = [], k;
    for (rid in byRow) {
      if (!byRow.hasOwnProperty(rid)) continue;
      var rr = byRow[rid], sum = 0;
      rr.list.sort(function (p, q) { return p.cx - q.cx; });
      for (i = 0; i < rr.list.length; i++) sum += rr.list[i].top;
      rr.top = sum / Math.max(1, rr.list.length);
      rr.x0 = rr.list[0].cx;
      rr.x1 = rr.list[rr.list.length - 1].cx;
      rows.push(rr);
    }
    rows.sort(function (p, q) { return p.x0 - q.x0; });
    var segs = [], cur = null;
    for (i = 0; i < rows.length; i++) {
      if (!cur || rows[i].x0 - cur.x1 > 20) { cur = { x0: rows[i].x0, x1: rows[i].x1, rows: [] }; segs.push(cur); }
      cur.rows.push(rows[i]);
      if (rows[i].x1 > cur.x1) cur.x1 = rows[i].x1;
    }
    var parts = [], s;
    for (s = 0; s < segs.length; s++) {
      segs[s].rows.sort(function (p, q) { return p.top - q.top; });
      for (k = 0; k < segs[s].rows.length; k++) {
        if (!parts[k]) parts[k] = { top: segs[s].rows[k].top, list: [] };
        parts[k].list = parts[k].list.concat(segs[s].rows[k].list);
      }
    }
    for (k = 0; k < parts.length; k++) {
      parts[k].list.sort(function (p, q) { return p.cx - q.cx; });
      for (i = 0; i < parts[k].list.length; i++) parts[k].list[i]._partList = parts[k].list;
    }
    try {
      window.__jpRows = rows.map(function (r) {
        return { id: r.id, n: r.list.length, x0: Math.round(r.x0), x1: Math.round(r.x1), top: Math.round(r.top) };
      });
      window.__jpParts = parts.map(function (p) { return p.list.length; });
    } catch (eRows) { }
    jpPartCache = { blk: blk, w: ir.width, parts: parts };
    return parts;
  }

  // 按「声部内第几个音」对齐：同一组简谱行里，每个声部的发声方块是按时间顺序排的，
  // 数量与五线谱该声部在本组的音符数一致时，直接一一对应（最稳，不受拆行/小节号影响）。
  function jpAnchorByOrder(blk, k) {
    if (!score || !score.notes || !blk) return null;
    var rng = blkScoreRange(blk);
    if (!(k >= rng[0] && k < rng[1])) return null;
    var parts = jpPartAnchors(blk);
    if (!parts.length) return null;
    var rec = score.notes[k];
    if (!rec) return null;
    var pids = [], seen = {}, i;
    for (i = rng[0]; i < rng[1]; i++) {
      var r0 = score.notes[i];
      if (!r0) continue;
      if (!seen[r0.part]) { seen[r0.part] = 1; pids.push(r0.part); }
    }
    pids.sort(function (p, q) { return p - q; });
    var pi = pids.indexOf(rec.part);
    if (pi < 0) pi = 0;
    if (pi >= parts.length) return null;
    var part = parts[pi];
    var mine = [];
    for (i = rng[0]; i < rng[1]; i++) {
      var rr = score.notes[i];
      if (!rr || rr.part !== rec.part) continue;
      if (rr.grace) continue;          // 装饰音不占简谱的格子，序号也不能算进去
      mine.push(i);
    }
    // 和弦（同一 ts 的多个音）在简谱里是从上往下画：高音在前、低音在后，
    // 所以同 ts 时按 halfTone 降序，才能和 jp 里的顺序对上。
    mine.sort(function (p, q) {
      return (score.notes[p].ts - score.notes[q].ts) ||
        (score.notes[q].halfTone - score.notes[p].halfTone) || (p - q);
    });
    var pos = mine.indexOf(k);
    if (pos < 0) {
      // k 本身是装饰音：挂到下一个起播音符（没有就挂上一个非装饰音）
      for (i = 0; i < mine.length; i++) if (mine[i] > k) { pos = i; break; }
      if (pos < 0) pos = mine.length - 1;
    }
    if (pos < 0) return null;
    var idx;
    if (mine.length === part.list.length) {
      idx = pos;                                  // 数量一致：一一对应
    } else if (part.list.length > 1 && mine.length > 1) {
      idx = Math.round(pos * (part.list.length - 1) / (mine.length - 1));
    } else {
      return null;                                // 数量差太多：交给小节/时间那条路
    }
    idx = Math.max(0, Math.min(part.list.length - 1, idx));
    return part.list[idx];
  }

  // 每个小节的起止 ts（四分音符）：起点 = 该小节最早的 ts，终点 = 下一小节起点。
  // 简谱高亮要在小节内按「时间比例」定位；只按整行序号比例会越走越偏（一行能差 2~3 个音）。
  var measureTsCache = null, measureTsOwner = null;

  function measureTsBounds() {
    if (!score || !score.notes || !score.notes.length) return null;
    if (measureTsCache && measureTsOwner === score) return measureTsCache;

    var n = score.measures || 0, i;
    if (n <= 0) {
      for (i = 0; i < score.notes.length; i++) {
        if (score.notes[i].measure + 1 > n) n = score.notes[i].measure + 1;
      }
    }
    var start = [], last = [], end = [];
    for (i = 0; i < n; i++) { start.push(Infinity); last.push(-Infinity); }

    for (i = 0; i < score.notes.length; i++) {
      var r = score.notes[i], m = r.measure, ts = r.ts || 0;
      if (!(m >= 0 && m < n)) continue;
      if (ts < start[m]) start[m] = ts;
      if (ts > last[m]) last[m] = ts;
    }
    for (i = 0; i < n; i++) {
      if (!isFinite(start[i])) {
        start[i] = (i > 0 && isFinite(end[i - 1])) ? end[i - 1]
          : (i > 0 ? start[i - 1] + 4 : 0);
        last[i] = start[i];
      }
    }
    for (i = 0; i < n; i++) {
      var next = Infinity, j;
      for (j = i + 1; j < n; j++) {
        if (isFinite(start[j])) { next = start[j]; break; }
      }
      end[i] = isFinite(next) ? next : (last[i] + 4);
      if (!(end[i] > start[i])) end[i] = start[i] + 4;
    }

    measureTsCache = { start: start, end: end, count: n };
    measureTsOwner = score;
    return measureTsCache;
  }

  // 本块（一行谱）里每个小节的音符下标
  function blockNotesByMeasure(blk) {
    if (blk._byMeas) return blk._byMeas;
    var out = {}, i;
    var rng = blkScoreRange(blk);
    for (i = rng[0]; i < rng[1]; i++) {
      var rec = score && score.notes ? score.notes[i] : null;
      if (!rec) continue;
      // 连音线的延续符头在简谱里也有对应的「-」块，所以这里仍然算进去
      (out[rec.measure] = out[rec.measure] || []).push(i);
    }
    blk._byMeas = out;
    return out;
  }

  // 本小节在简谱行里的锚点（按横向位置排序；和弦同 x 也各自算一列）
  function jpMeasureAnchors(blk, span) {
    var list = jpSounding(blk);
    var inner = jpInner(blk), ir = inner ? inner.getBoundingClientRect() : null;
    var out = [];
    if (!ir || !ir.width) return out;
    var lo = span[0] - 0.012, hi = span[1] + 0.012, i;
    for (i = 0; i < list.length; i++) {
      var f = list[i].cx / ir.width;
      if (f < lo || f > hi) continue;
      out.push({ a: list[i], frac: f });
    }
    out.sort(function (p, q) { return p.frac - q.frac; });
    return out;
  }

  // 音符 k 在简谱行里的目标横向比例（0~1）
  function jpNoteFrac(blk, k) {
    var rng = blkScoreRange(blk);
    var n = rng[1] - rng[0];
    var fallback = n > 0 ? Math.max(0, Math.min(1, (k - rng[0] + 0.5) / n)) : 0.5;
    if (!score || !score.notes || !blk) return fallback;
    if (k < rng[0] || k >= rng[1]) return fallback;
    var rec = score.notes[k];
    if (!rec) return fallback;

    var sp = measureSpan(blk, k);
    if (!sp || !(sp[1] > sp[0])) return fallback;

    // ① 本小节「音符数 == 简谱锚点数」→ 按顺序一一对应。
    //    每行开头都有「1=F」之类的前缀，按比例算会整体偏左，这种情况必须一一对应。
    var list = blockNotesByMeasure(blk)[rec.measure] || [];
    var cols = jpMeasureAnchors(blk, sp);
    var pos = list.indexOf(k);
    if (pos >= 0 && list.length > 0 && cols.length === list.length) {
      return cols[pos].frac;
    }

    // ② 数量不一致 → 用音符在「本小节谱面里的相对位置」换到简谱这一小节。
    //    谱面排版本身带音值间距，按它换算比按序号/纯时间更贴合眼睛看到的位置。
    var cols2 = cols;
    if (cols2.length && list.length > 1) {
      var p = list.indexOf(k);
      if (p >= 0) {
        // 这里的 list / k 都是 score 下标，svgFlat 要的是 SVG 下标 → 先换算。
        var a0 = svgFlat[svgIndexOfScore(list[0])];
        var a1 = svgFlat[svgIndexOfScore(list[list.length - 1])];
        var ac = svgFlat[svgIndexOfScore(k)];
        if (a0 && a1 && ac && a1.x > a0.x + 1) {
          var fx = (ac.x - a0.x) / (a1.x - a0.x);
          fx = Math.max(0, Math.min(1, fx));
          return cols2[0].frac + (cols2[cols2.length - 1].frac - cols2[0].frac) * fx;
        }
      }
    }

    // ③ 再不行就按小节内时间(ts)比例
    var bound = measureTsBounds();
    if (!bound) return fallback;
    var ts0 = bound.start[rec.measure], ts1 = bound.end[rec.measure];
    if (!isFinite(ts0) || !isFinite(ts1) || ts1 <= ts0) return fallback;

    var f = (rec.ts - ts0) / (ts1 - ts0);
    f = Math.max(0, Math.min(1, f));
    return sp[0] + (sp[1] - sp[0]) * f;
  }

  // ===== 简谱「行 / 列」结构化布局：让每个音符精确落进自己那一格 =====
  // efData 里每个音符方块的类名是 SparksNMN-notehl-<A>-<B>-<C>：
  //   A = 简谱的哪一行（一个声部一行，同一组里唯一，不重复）
  //   B = 该行内第几小节（0..3）
  //   C = 该行该小节里的第几格（数字、延音 - 、休止 0 各占自己的格号）
  // 以前把两行的方块混在一个池子里按 x 排序、再用容差去凑，双手同拍时会被对方顶掉；
  // 这里改成：按 A 分行 → 声部序号对应行 → 在「本行本小节」里用非灰色格依次对齐音符。
  var jpLayoutCache = { blk: null, w: 0, data: null };

  function jpLayoutReset() { jpLayoutCache = { blk: null, w: 0, data: null }; }

  function jpLayout(blk) {
    if (!blk || !blk.jpEl) return null;
    var inner = jpInner(blk);
    if (!inner) return null;
    var ir = inner.getBoundingClientRect();
    if (!ir.width || !ir.height) return null;
    if (jpLayoutCache.blk === blk && Math.abs(jpLayoutCache.w - ir.width) < 0.5) return jpLayoutCache.data;

    // 锚点可能散在多个 DomPaint 根 div 里（和弦层常常单独一层），所以扫整个 jpEl
    var els = blk.jpEl.querySelectorAll('.SparksNMN-notehl');
    var rows = {}, i, j, key;
    for (i = 0; i < els.length; i++) {
      var el = els[i];
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      var m = /notehl-(\d+)-(\d+)-(\d+)/.exec(String(el.className || ''));
      if (!m) continue;
      var rid = m[1], sys = +m[2], seq = +m[3];
      // 数字就在方块的下一个兄弟节点上（efData 按「方块 + 数字」成对输出）
      var dig = '';
      try {
        var nx = el.nextElementSibling;
        if (nx && nx.tagName === 'SPAN') {
          var tx = String(nx.textContent || '').replace(/\s+/g, '');
          if (/^[0-9]$/.test(tx)) dig = tx;
        }
      } catch (eD) { }
      // 背景色是音级配色；灰色（r≈g≈b）= 休止 0 / 延音 - ，不是新的发声点
      var gray = true;
      try {
        var mbg = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(getComputedStyle(el).backgroundColor || '');
        if (mbg) gray = Math.abs(+mbg[1] - +mbg[2]) < 2 && Math.abs(+mbg[2] - +mbg[3]) < 2;
      } catch (eG) { }
      var row = rows[rid] || (rows[rid] = { id: rid, top: 1e9, cols: {} });
      if (r.top < row.top) row.top = r.top;
      var col = {
        el: el, rowId: rid, sys: sys, seq: seq, dig: dig, gray: gray,
        cx: (r.left - ir.left) + r.width / 2, w: r.width, snd: !gray
      };
      (row.cols[sys] = row.cols[sys] || []).push(col);
    }

    var rowList = [];
    for (key in rows) rowList.push(rows[key]);
    if (!rowList.length) { jpLayoutCache = { blk: blk, w: ir.width, data: null }; return null; }
    rowList.sort(function (a, b) { return a.top - b.top; });
    for (i = 0; i < rowList.length; i++) {
      for (j in rowList[i].cols) {
        rowList[i].cols[j].sort(function (a, b) { return a.seq - b.seq; });
      }
    }

    // 声部 → 行：简谱行自上而下 = 声部按编号从小到大
    var partIds = [], seenP = {};
    var base = Infinity;
    var lr = blkScoreRange(blk);
    for (i = lr[0]; i < lr[1]; i++) {
      var rec = score && score.notes ? score.notes[i] : null;
      if (!rec) continue;
      if (!seenP[rec.part]) { seenP[rec.part] = 1; partIds.push(rec.part); }
      if (rec.measure < base) base = rec.measure;
    }
    partIds.sort(function (a, b) { return a - b; });
    var partRow = {};
    for (i = 0; i < partIds.length; i++) {
      partRow[partIds[i]] = Math.min(i, rowList.length - 1);
    }
    // 本行范围内的音符，按 (声部|小节) 归组并保持时间顺序（装饰音留在原位，取列时避开）
    var partNotes = {};
    for (i = lr[0]; i < lr[1]; i++) {
      var rn = score && score.notes ? score.notes[i] : null;
      if (!rn) continue;
      var pk = rn.part + '|' + rn.measure;
      (partNotes[pk] = partNotes[pk] || []).push(i);
    }
    for (key in partNotes) {
      partNotes[key].sort(function (a, b) {
        var ra = score.notes[a], rb = score.notes[b];
        return (ra.ts - rb.ts) || (a - b);
      });
    }

    var data = { w: ir.width, base: base, rows: rowList, partRow: partRow, partNotes: partNotes };
    jpLayoutCache = { blk: blk, w: ir.width, data: data };
    return data;
  }

  // 某个音符在简谱里的那一格：本声部这一行、本小节的第几格
  function jpAnchorOf(blk, k) {
    var lay = jpLayout(blk);
    if (!lay || !score || !score.notes) return null;
    var rec = score.notes[k];
    if (!rec) return null;
    var ri = lay.partRow[rec.part];
    var row = (ri === undefined) ? null : lay.rows[ri];
    if (!row) return null;
    var cols = row.cols[rec.measure - lay.base];
    if (!cols || !cols.length) return null;
    // 只有非灰色格才是真正的音符（灰色是延音 - / 休止 0 的占位）
    var pool = [], i;
    for (i = 0; i < cols.length; i++) if (!cols[i].gray) pool.push(cols[i]);
    if (!pool.length) pool = cols;

    var list = lay.partNotes[rec.part + '|' + rec.measure] || [];
    var atk = [], pos = -1;
    for (i = 0; i < list.length; i++) {
      var rr = score.notes[list[i]];
      if (!rr || rr.grace) continue;       // 装饰音不占简谱的格子
      atk.push(list[i]);
      if (list[i] === k) pos = atk.length - 1;
    }
    if (pos < 0) {
      // 装饰音：挂到下一个起播音符的格子（没有就挂上一个）
      for (i = 0; i < atk.length; i++) if (atk[i] > k) { pos = i; break; }
      if (pos < 0) pos = atk.length - 1;
    }
    if (pos < 0) pos = 0;
    var ci;
    if (atk.length === pool.length) {
      ci = pos;                             // 音符数与格子数一致：一一对应
    } else if (atk.length > 1 && pool.length > 1) {
      // 谱面把颤音/重复音并成一格，或者多出装饰音：按序号等距摊到这些格子上
      ci = Math.round(pos * (pool.length - 1) / (atk.length - 1));
    } else {
      ci = 0;
    }
    ci = Math.max(0, Math.min(pool.length - 1, ci));
    return pool[ci];
  }

  // 第 k 个音符对应的简谱锚点：先在本小节里找最接近目标比例的一列，
  // 本小节没有锚点时才退回整行（和弦 / 多声部的锚点 x 相同，jpHighlightAt 统一点亮）
  function jpAnchorFor(blk, k) {
    // jp2 行有精确的 si→列 锚点，直接走它，绕开 efData 的声部/比例启发式。
    if (blk && blk.jp2) return jp2AnchorFor(blk, k);
    // 先走「声部内按顺序」这条路：本曲有两条简谱线各少 2 个音，
    // 靠小节号/比例都会偏，按声部顺序反而最准。
    var byOrder = null;
    try { byOrder = jpAnchorByOrder(blk, k); } catch (eOr) { byOrder = null; }
    if (byOrder) return byOrder;
    var exact = null;
    try { exact = jpAnchorOf(blk, k); } catch (eEx) { exact = null; }
    if (exact) return exact;
    var list = jpSounding(blk);
    if (!list.length) return null;
    var inner = jpInner(blk), ir = inner ? inner.getBoundingClientRect() : null;
    if (!ir || !ir.width) return list[0];
    var frac = jpNoteFrac(blk, k);

    var pool = list, i;
    var sp = (score && score.notes) ? measureSpan(blk, k) : null;
    if (sp && sp[1] > sp[0]) {
      var cols = jpMeasureAnchors(blk, sp);
      if (cols.length) {
        pool = [];
        for (i = 0; i < cols.length; i++) pool.push(cols[i].a);
      }
    }

    var best = null, bestD = Infinity;
    for (i = 0; i < pool.length; i++) {
      var d = Math.abs(pool[i].cx / ir.width - frac);
      if (d < bestD) { bestD = d; best = pool[i]; }
    }
    return best || list[0];
  }

  // 同一个 x、同一行上的所有方块 = 这一拍竖排的和弦，应当一起点亮；
  // 另一只手哪怕拍点相同也在别的行里，不参与。
  function jpColumnAt(blk, a) {
    var out = [];
    if (!a) return out;
    out.push(a);
    var lay = null, i, j, cols;
    try { lay = (jpLayoutCache.blk === blk) ? jpLayoutCache.data : jpLayout(blk); } catch (eC) { lay = null; }
    if (!lay || !a.rowId) return out;
    for (i = 0; i < lay.rows.length; i++) {
      if (lay.rows[i].id !== a.rowId) continue;
      cols = lay.rows[i].cols[a.sys];
      if (!cols) continue;
      for (j = 0; j < cols.length; j++) {
        if (Math.abs(cols[j].cx - a.cx) <= 2 && out.indexOf(cols[j]) < 0) out.push(cols[j]);
      }
    }
    return out;
  }

  function jpHighlightAt(blk, k, siLead) {
    // 传进来的 k 是 SVG 音符下标；简谱这边全都按 score.notes 取音。
    // 播放时优先用外面给的原始 score 下标（siLead）：SVG 下标经反查数组会落到
    // 重复映射的另一个音上（本曲 map 有 4 处重号），差一个音就会点错格子。
    var sk = (typeof siLead === 'number' && siLead >= 0) ? siLead : scoreOfSvg(k);
    if (sk < 0) { jpHiReset([]); return; }
    var a = jpAnchorFor(blk, sk);
    if (!a) { jpHiReset([]); return; }
    try {
      window.__jpLast = {
        k: k, sk: sk, cx: Math.round(a.cx), top: Math.round(a.top),
        band: Math.round(a.top),
        dig: a.el && a.el.nextElementSibling ? String(a.el.nextElementSibling.textContent || '').trim() : ''
      };
    } catch (eJL) { }
    var group = [a];
    var list = a._partList || null;
    if (list && list.length) {
      group = [];
      for (var i = 0; i < list.length; i++) {
        if (Math.abs(list[i].cx - a.cx) <= 2) group.push(list[i]);
      }
      if (!group.length) group = [a];
    }
    jpHiReset(group);
  }

  // 熄灭简谱高亮（换曲 / 重播 / 出错时用）
  function clearJpHi() {
    try { jpHiReset([]); } catch (e) { }
  }

  // 让当前这一组（五线谱 + 简谱）留在可视区：只有跑出视野才滚，并且带缓动
  function smoothScrollWrap(target) {
    var wrap = wrapEl();
    if (!wrap) return;
    var max = Math.max(0, wrap.scrollHeight - wrap.clientHeight);
    var top = Math.max(0, Math.min(max, Math.round(target)));
    if (Math.abs(top - wrap.scrollTop) < 2) return;

    var nowT = function () {
      return (window.performance && window.performance.now) ? window.performance.now() : (+new Date());
    };
    var token = ++flowScrollToken;
    var from = wrap.scrollTop;
    var t0 = nowT();
    var dur = 260;
    try { wrap.style.scrollBehavior = 'auto'; } catch (e) { }

    var step = function () {
      if (token !== flowScrollToken) return;
      var now = nowT();
      var p = Math.min(1, (now - t0) / dur);
      var eased = 1 - Math.pow(1 - p, 3);
      wrap.scrollTop = from + (top - from) * eased;
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // 简谱行被隐藏（display:none，如 hide-jp 模式）时 offsetHeight/getBoundingClientRect 全 0，
  // 行框会算成负高度、滚动目标全错；隐藏模式下按「只有五线谱」计算行框。
  function flowJpShown(jpEl) {
    return !!(jpEl && jpEl.offsetHeight > 0);
  }

  function ensureBlockVisible(blk) {
    var wrap = wrapEl();
    if (!wrap || !blk || !blk.el) return;
    var viewH = wrap.clientHeight;
    if (viewH <= 0) return;
    var pad = 10;
    var top = blk.el.offsetTop;
    var jpShown = flowJpShown(blk.jpEl) ? blk.jpEl : null;
    var bot = jpShown ? (jpShown.offsetTop + jpShown.offsetHeight)
      : (top + blk.el.offsetHeight);
    var viewTop = wrap.scrollTop;
    // 已经完整看得见就不动，避免每换一行都晃
    if (top >= viewTop + pad && bot <= viewTop + viewH - pad) return;
    var pairH = bot - top;
    var target;
    if (pairH + pad * 2 <= viewH) {
      target = top - (viewH - pairH) / 2;      // 一整组装得下：居中
    } else if (window.KB_SCROLL_SYSTEM) {
      target = top - pad;                      // 装不下且要跟谱面：从五线谱顶部开始
    } else {
      target = bot - viewH + pad;              // 装不下：优先保证简谱行可见
    }
    smoothScrollWrap(target);
  }

  // ---------------- 播放时的谱面滚动（按时间连续驱动） ----------------
  // 以前是「当前这一组跑出视野了 → 260ms 内滚过去」，扫到行尾时会突然一窜，很硬。
  // 现在把「每行该停在哪」算成一条时间轴，提前一点开始缓动：快到下一行时慢慢往上滚，
  // 到下一行的第一个音正好滚到位。第一行不动（保持 scrollTop=0），最后一行之后也不动。
  var scPlanCache = null;
  // 布局「脏」标记：只有谱面重建 / 视口尺寸变了才需要重算滚动时间轴。
  // 以前每帧都要读 wrap.clientHeight / wrap.scrollHeight 来拼缓存 key ——
  // 这两个属性一读就强制浏览器同步重排（谱面是好几页大 SVG，代价不小）。
  // 现在改成「脏标记 + 兜底复查」：平时一帧都不读布局属性，每 0.25 秒才复查一次。
  var scPlanDirty = true;
  var scPlanCheckedAt = 0;
  var SC_PLAN_RECHECK_MS = 250;
  var scRO = null, scROWrap = null;

  // 视口尺寸变了（窗口缩放、隐藏简谱等）→ 滚动时间轴作废
  function scObserveWrap() {
    var w = wrapEl();
    if (!w || w === scROWrap) return;
    try {
      if (typeof ResizeObserver !== 'function') return;
      if (!scRO) scRO = new ResizeObserver(function () { scPlanDirty = true; });
      if (scROWrap) { try { scRO.unobserve(scROWrap); } catch (eU) { } }
      scRO.observe(w);
      scROWrap = w;
    } catch (e) { }
  }

  function scPairBox(b) {
    if (!b || !b.el) return null;
    var wrap = wrapEl();
    if (!wrap) return null;
    var st = wrap.scrollTop || 0;
    var wr = wrap.getBoundingClientRect();
    var er = b.el.getBoundingClientRect();
    var jp = flowJpShown(b.jpEl) ? b.jpEl : null;
    var br = (jp || b.el).getBoundingClientRect();
    return { top: (er.top - wr.top) + st, bot: (br.bottom - wr.top) + st };
  }

  // 某一行（五线谱 + 简谱）停住时希望 scrollTop 是多少
  function scTargetFor(b) {
    var wrap = wrapEl();
    var box = scPairBox(b);
    if (!wrap || !box) return 0;
    var viewH = wrap.clientHeight || 0;
    if (viewH <= 0) return 0;
    var max = Math.max(0, wrap.scrollHeight - viewH);
    var pad = 10;
    var pairH = Math.max(1, box.bot - box.top);
    var target;
    if (pairH + pad * 2 <= viewH) target = box.top - (viewH - pairH) / 2;   // 一整行装得下：居中
    else if (window.KB_SCROLL_SYSTEM) target = box.top - pad;               // 装不下：从五线谱顶开始
    else target = box.bot - viewH + pad;                                    // 装不下：优先露简谱
    return Math.max(0, Math.min(max, Math.round(target)));
  }

  // 时间轴：每一行的「第一个音的时刻」→「该行停住的 scrollTop」
  function scPlan() {
    if (!flowReady || !blocks.length || !GROUPS || !GROUPS.list) return null;
    var wrap = wrapEl();
    if (!wrap) return null;
    var now = (window.performance && window.performance.now) ? window.performance.now() : (+new Date());
    if (!scPlanDirty && scPlanCache) {
      // 平时直接用缓存：不碰任何布局属性，避免每帧强制重排
      if (now - scPlanCheckedAt < SC_PLAN_RECHECK_MS) return scPlanCache.plan;
      scPlanCheckedAt = now;
      scObserveWrap();
    }
    var key = blocks.length + '|' + (wrap.clientHeight || 0) + '|' +
      (wrap.scrollHeight || 0) + '|' + Math.round((total || 0) * 10);
    if (scPlanCache && scPlanCache.key === key) { scPlanDirty = false; scPlanCheckedAt = now; return scPlanCache.plan; }

    var tb = [], bt = [], i, gi, k, b;
    for (i = 0; i < blocks.length; i++) { tb.push(-1); bt.push([]); }
    for (gi = 0; gi < GROUPS.list.length; gi++) {
      k = svgIndexOfScore(GROUPS.list[gi].lead);
      if (k < 0 || k >= svgFlat.length) continue;
      b = svgFlat[k].blk | 0;
      if (b < 0 || b >= blocks.length) continue;
      if (tb[b] < 0 || GROUPS.t[gi] < tb[b]) tb[b] = GROUPS.t[gi];
      bt[b].push(GROUPS.t[gi]);
    }
    var plan = [];
    for (i = 0; i < blocks.length; i++) {
      if (tb[i] < 0) continue;
      // 第一行不处理：从谱面抬头开始看，不要一开播就往下滚一下
      plan.push({ t: tb[i], y: (plan.length === 0 ? 0 : scTargetFor(blocks[i])), s0: 0 });
    }
    for (i = 1; i < plan.length; i++) {
      if (plan[i].t <= plan[i - 1].t) plan[i].t = plan[i - 1].t + 0.01;
    }
    // 每段滚动的起点：上一行「最后两个音符里的第一个」开始发声的时刻 ——
    // 也就是刚弹到本行倒数第二个音就开始慢慢往下一行滚，弹到最后一个音时正好到位。
    // 最后两个音挨得太近（或这行只有一个音）时，至少给 0.5 秒，别变成瞬移。
    for (i = 1; i < plan.length; i++) {
      var prevIdx = -1, lastTwo = -1, tt;
      // 找上一行：plan[i-1] 对应的块
      for (b = 0; b < blocks.length; b++) {
        if (tb[b] < 0) continue;
        if (Math.abs(tb[b] - plan[i - 1].t) < 1e-6) { prevIdx = b; break; }
      }
      if (prevIdx >= 0 && bt[prevIdx].length) {
        tt = bt[prevIdx].slice().sort(function (a, b2) { return a - b2; });
        lastTwo = tt.length >= 2 ? tt[tt.length - 2] : tt[0];
      }
      var st = (lastTwo >= 0) ? lastTwo : (plan[i].t - 0.9);
      st = Math.min(st, plan[i].t - 0.5);           // 至少 0.5 秒的滚动窗口
      if (st < plan[i - 1].t) st = plan[i - 1].t;   // 不早于上一行的起点
      plan[i].s0 = st;
    }
    scPlanCache = { key: key, plan: plan };
    scPlanDirty = false;
    scPlanCheckedAt = now;
    return plan;
  }

  // 播放到 t 时 scrollTop 该是多少（纯函数：页面预览和离线录制共用，成片才和预览一致）
  function scrollYAt(t) {
    var plan = scPlan();
    if (!plan || !plan.length) return null;
    var i = 0, n = plan.length;
    while (i + 1 < n && plan[i + 1].t <= t) i++;
    var cur = plan[i], nxt = plan[i + 1];
    if (!nxt) return cur.y;                       // 最后一行：滚到这就停
    var T = Math.max(0.25, nxt.t - (nxt.s0 || (nxt.t - 0.9)));
    var st = nxt.t - T;
    if (t <= st) return cur.y;
    var p = (t - st) / T;
    var e = p * p * (3 - 2 * p);                  // smoothstep：起步和收尾都不生硬
    return cur.y + (nxt.y - cur.y) * e;
  }

  /* 谱面滚动跟随。
     原来每帧都读 scrollTop / scrollHeight / clientHeight —— 读这三个属性会强制浏览器
     同步重算布局，等于每帧把整页布局重做一遍（谱面是好几页大 SVG，代价不小）。
     现在改成：自己记住上次写下去的 scrollTop；超出范围的值浏览器自己会夹到合法位置，
     不用再读 scrollHeight/clientHeight；只有跟上次写的不一样才真的写。
     用户手动滚过谱面（滚轮/触摸/拖动/方向键）就把这个记号作废 ——
     否则自动跟随会以为「已经在那儿了」而不再动。 */
  var scLastY = -1;

  function applyScrollAt(t) {
    if (HORIZ) return;              // 横版镜头由 horizFollow 按 scrollLeft 跟随
    var wrap = wrapEl();
    if (!wrap) return;
    var y = scrollYAt(t);
    if (y == null) return;
    if (y < 0) y = 0;
    if (Math.abs(y - scLastY) < 0.5) return;
    try { wrap.style.scrollBehavior = 'auto'; } catch (e) { }
    wrap.scrollTop = y;             // 超界的值浏览器自己夹到 [0, 最大可滚]
    scLastY = y;
  }

  // 用户手动滚谱面时，作废「上次写下去的 scrollTop」这个记号
  (function () {
    var mark = function (e) {
      var wrap = wrapEl();
      if (!wrap) return;
      try { if (wrap.contains(e.target)) { scLastY = -1; hCamCur = -1; } } catch (e2) { }
    };
    var opt = { passive: true, capture: true };
    try {
      document.addEventListener('wheel', mark, opt);
      document.addEventListener('touchmove', mark, opt);
      document.addEventListener('pointerdown', mark, opt);
      document.addEventListener('keydown', mark, opt);
    } catch (e3) { }
  })();

  // 版面/缩放变了就重算（块数、视口高、内容高任一变化都算）
  function resetScrollPlan() {
    scPlanCache = null; scPlanDirty = true; scPlanCheckedAt = 0; scLastY = -1;
    hCamCur = -1;          // 谱面重建：横版镜头重置过 scrollLeft，记号作废（下一帧重新读真值）
  }

  // MIDI 音符下标 → SVG 音符下标
  // 有 MusicXML：走对齐表，对不上的音符就不显示（免得框乱跳）
  // 没有 MusicXML：按全曲进度比例落到 SVG 音符上，至少能跟着走
  function svgIndexForMidi(mi) {
    if (!flowReady || !svgFlat.length) return -1;
    if (scoreMap && scoreMap[mi] >= 0) {
      var k = svgIndexOfScore(scoreMap[mi]);
      if (k >= 0) return k;
    }
    if (score && score.notes && score.notes.length) return -1;
    if (!notes.length) return -1;
    var f = (mi + 0.5) / notes.length;
    return Math.max(0, Math.min(svgFlat.length - 1, Math.floor(f * svgFlat.length)));
  }

  function paintSvgAt(k) {
    if (k >= 0 && svgFlat[k] && svgFlat[k].el) svgFlat[k].el.classList.add('svghl');
  }

  function hideFlowCursor() {
    var a = cursorEl();
    if (a) a.style.display = 'none';
    try { clearJpHi(); } catch (e) { }
    sysNow = -1;
    jpAnchorsCache = { blk: null, w: 0, list: [] };
    try { jpLayoutReset(); } catch (eL0) { }
  }

  // 横版镜头：把播放框尽量放在可视区中间；
  // 第一小节贴左边、最后一小节贴右边（滚不动了自然如此），中间小节始终居中。
  // 换到下一行（下一列）时目标改成「整列居中」，并用更慢的缓动滑过去；
  // 行内跟随时则贴着播放框走，看起来就是从左往右平滑滚动。
  var hCamRaf = 0, hCamTgt = 0, hCamSlow = 0, hCamCol = null;
  // 自己记的 scrollLeft：读 wrap.scrollLeft 会强制同步重排，动画期间每一帧都读太贵。
  // 每次换目标时读一次真实值校准（见 hCamTo），动画中只用自己的记号；用户手动滚过就作废。
  var hCamCur = -1;
  function hCamStep() {
    var wrap = wrapEl();
    if (!wrap) { hCamRaf = 0; return; }
    var cur = (hCamCur >= 0) ? hCamCur : (wrap.scrollLeft || 0);
    var d = hCamTgt - cur;
    var ad = Math.abs(d);
    if (ad < 0.7) {
      wrap.scrollLeft = hCamTgt;
      hCamCur = hCamTgt;
      hCamRaf = 0;
      return;
    }
    // 离得远（换行）时限速，约 720px/秒，慢慢滑过去；离得近时按比例收敛
    var maxStep = hCamSlow ? 6 : 26;
    var step = Math.min(ad, Math.max(1.2, ad * 0.22), maxStep);
    var next = cur + (d > 0 ? step : -step);
    wrap.scrollLeft = next;
    hCamCur = next;
    hCamRaf = requestAnimationFrame(hCamStep);
  }
  function hCamTo(target, slow) {
    var wrap = wrapEl();
    if (!wrap) return;
    var max = Math.max(0, wrap.scrollWidth - (wrap.clientWidth || 0));
    if (target < 0) target = 0;
    if (target > max) target = max;
    hCamTgt = target;
    // 换目标时读一次真实 scrollLeft 校准（每组一次，代价可忽略），之后动画只用自己的记号
    var curSL = wrap.scrollLeft || 0;
    hCamCur = curSL;
    // 距离远就按「慢速换行」走，不管调用方怎么说，避免一屏一屏地跳过去
    hCamSlow = (slow || Math.abs(target - curSL) > 150) ? 1 : 0;
    // 录制页（rec-mode）逐帧抓画面，rAF 跟不上：直接到位，画面才不会一直停在开头
    if (document.body && document.body.classList && document.body.classList.contains('rec-mode')) {
      if (hCamRaf) { try { cancelAnimationFrame(hCamRaf); } catch (eC0) { } hCamRaf = 0; }
      wrap.scrollLeft = target;
      hCamCur = target;
      return;
    }
    // 手动跳很远（比如从第 1 小节直接跳到第 30 小节）就不要慢慢滑了，直接到位
    if (Math.abs(target - curSL) > (wrap.clientWidth || 0) * 1.6) {
      if (hCamRaf) { try { cancelAnimationFrame(hCamRaf); } catch (eC) { } hCamRaf = 0; }
      wrap.scrollLeft = target;
      hCamCur = target;
      return;
    }
    if (!hCamRaf) hCamRaf = requestAnimationFrame(hCamStep);
  }
  function horizFollow(box, isLastOfLine, nextBlk) {
    var wrap = wrapEl();
    if (!wrap || !box || box.style.display === 'none') return;
    var viewW = wrap.clientWidth || 0;
    if (viewW <= 0) return;
    // 一行一屏：镜头只负责把「当前这一列」整列摆到中间，播放框在列内自己从左往右走，
    // 镜头不再跟着播放框移动（首列会被夹到最左、末列夹到最右）。
    var curBlk = curGroup >= 0 ? blocks[curGroup] : null;
    var curCol = curBlk && curBlk.el ? curBlk.el.parentNode : null;
    if (!curCol) return;
    var target = curCol.offsetLeft + curCol.offsetWidth / 2 - viewW / 2;
    var slow = false;
    // 本行最后一小节：提前用慢速把下一列挪到中间，等它开始时正好是居中的
    if (isLastOfLine) {
      var nCol = curCol.nextElementSibling;
      if (nCol && nCol.offsetLeft > 0) {
        target = nCol.offsetLeft + nCol.offsetWidth / 2 - viewW / 2;
        slow = true;
      }
    }
    hCamTo(target, slow);
  }

  function positionSvgCursorAt(k, siLead) {
    var box = cursorEl();
    var jpBox = cursorJpEl();
    if (!flowReady || k < 0 || k >= svgFlat.length) {
      if (box) box.style.display = 'none';
      if (jpBox) jpBox.style.display = 'none';
      clearJpHi();
      return;
    }
    var it = svgFlat[k];
    var blk = blocks[it.blk];
    if (!blk) {
      if (box) box.style.display = 'none';
      if (jpBox) jpBox.style.display = 'none';
      clearJpHi();
      return;
    }

    var prevLine = curGroup;
    curGroup = it.blk;
    curNoteGeo = { x: it.x, y: it.y, blk: it.blk, idx: k };

    if (it.blk !== sysNow) {
      sysNow = it.blk;
      // 播放/录制时滚动交给 scrollYAt 连续驱动（提前缓动），这里只在暂停状态下手动换行时兜底
      if (!playing && !exporting && !HORIZ) {
        try { ensureBlockVisible(blk); } catch (eS) { }
      }
    }

    // 简谱：只点亮当前音符（不再画播放框；和五线谱各自独立，一边失败不影响另一边）
    try {
      jpHighlightAt(blk, k, siLead);
    } catch (eJp) {
      try { clearJpHi(); } catch (e2) { }
    }

    if (!box) return;
    var host = hostEl();
    var svgEl = blk.svg || blk.el.querySelector('svg');
    if (!host || !svgEl) { box.style.display = 'none'; if (jpBox) jpBox.style.display = 'none'; return; }
    var hr = host.getBoundingClientRect();
    var sr = svgEl.getBoundingClientRect();
    if (!sr.width || !sr.height) { box.style.display = 'none'; if (jpBox) jpBox.style.display = 'none'; return; }

    var kk = sr.width / blk.vbW;
    var leftC = (sr.left - hr.left) + (it.x + 16 - (blk.vbLeft || 0)) * kk;   // +16：符头中心
    var topC = (sr.top - hr.top) + (blk.staffTop - blk.vbTop) * kk;
    var botC = (sr.top - hr.top) + (blk.staffBottom - blk.vbTop) * kk;   // 五线谱框底（不再延长到简谱）
    // 简谱独立播放框：高度 = 当前小节在「所有声部」内的内容高度（跨 P1/P2 多声部，取该小节各列内容的纵向范围），
    // 每个小节各自的高度，不是整个 .flowJp 总高度；与五线谱框做颜色区分（用户要求 m01232 / m01431 / m01475）
    var jpTopC = NaN, jpBotC = NaN;
    if (blk.jp2 && blk.jpEl) {
      try {
        var siJp = (siLead != null && siLead >= 0) ? siLead : scoreOfSvg(k);
        var ancJp = (blk.jp2.bySi && siJp >= 0) ? blk.jp2.bySi[siJp] : null;
        var curMnum = null;
        if (ancJp && ancJp.col && ancJp.col.members) {
          for (var mi = 0; mi < ancJp.col.members.length; mi++) {
            if (ancJp.col.members[mi].mnum != null) { curMnum = ancJp.col.members[mi].mnum; break; }
          }
        }
        if (curMnum != null && blk.jp2.anchors) {
          var mTop = Infinity, mBot = -Infinity;
          for (var ai = 0; ai < blk.jp2.anchors.length; ai++) {
            var an = blk.jp2.anchors[ai];
            if (!an.col || !an.col.members || !an.el) continue;
            var inM = false;
            for (var mj = 0; mj < an.col.members.length; mj++) {
              if (an.col.members[mj].mnum === curMnum) { inM = true; break; }
            }
            if (!inM) continue;
            var ar = an.el.getBoundingClientRect();
            if (ar.top < mTop) mTop = ar.top;
            if (ar.bottom > mBot) mBot = ar.bottom;
          }
          if (isFinite(mTop) && isFinite(mBot)) { jpTopC = mTop - hr.top; jpBotC = mBot - hr.top; }
        }
        if (!isFinite(jpTopC) || !isFinite(jpBotC)) {
          var jrC = blk.jpEl.getBoundingClientRect();
          jpTopC = jrC.top - hr.top;
          jpBotC = jrC.bottom - hr.top;
        }
      } catch (eJpC) { }
    }
    if (!isFinite(leftC) || !isFinite(topC) || botC - topC < 4) {
      box.style.display = 'none';
      if (jpBox) jpBox.style.display = 'none';
      return;
    }

    // 框宽按谱面缩放走：70 个 viewBox 单位 ≈ 两个符头宽
    var bw = Math.max(8, Math.round(70 * kk));
    box.style.display = 'block';
    box.style.left = Math.round(leftC - bw / 2) + 'px';
    box.style.top = Math.round(topC) + 'px';
    box.style.width = bw + 'px';
    box.style.height = Math.round(botC - topC) + 'px';
    if (jpBox) {
      if (isFinite(jpTopC) && isFinite(jpBotC) && jpBotC - jpTopC >= 4) {
        jpBox.style.display = 'block';
        jpBox.style.left = Math.round(leftC - bw / 2) + 'px';
        jpBox.style.top = Math.round(jpTopC) + 'px';
        jpBox.style.width = bw + 'px';
        jpBox.style.height = Math.round(jpBotC - jpTopC) + 'px';
      } else {
        jpBox.style.display = 'none';
      }
    }
    if (HORIZ) {
      var nb = (k + 1 < svgFlat.length) ? svgFlat[k + 1].blk : -1;
      var bk = blocks[it.blk];
      var lastMeas = !!(bk && bk.mTo != null && bk.mTo >= 0 && (function () {
        var sk2 = scoreOfSvg(k);
        var nt = (sk2 >= 0 && score.notes[sk2]) ? score.notes[sk2] : null;
        return nt && nt.measure >= bk.mTo - 1;
      })());
      horizFollow(box, lastMeas, nb);
    }
  }

  // ================= 音符组：小节内同一拍的和弦 / 琶音算一组 =================
  // 播放框、滚动、简谱高亮都按「组」走：一组只挪一次，和弦 / 琶音的音一起亮。
  // 组的先后完全由 MusicXML 的 (小节, 时间) 决定；MIDI 只负责给每组配一个起播时刻，
  // 所以某一组没配准谱面时，到点也会照常切到下一组 —— 光标不会卡在上一组。
  var GROUPS = null;
  var gPtr = -1;        // 当前组（只前进）
  var gLastK = -1;      // 上一次播放框落在哪个 svgFlat 下标（保证不倒退）

  function groupsDirty() { GROUPS = null; gPtr = -1; gLastK = -1; }

  function buildGroups() {
    GROUPS = null; gPtr = -1; gLastK = -1;
    if (!score || !score.notes || !score.notes.length) return;

    // 1) 按 (小节, 起拍) 分组。1/32 拍以内的差别算同一组 —— 谱面上的琶音常被写成
    //    几个音略微错开（MIDI 里也会差几十毫秒），合并成一组后播放框只挪一次，
    //    整组按和弦的方式一起亮（用户要求：琶音不逐个亮）。
    var EPS = 0.13;
    var list = [], cur = null, i, m;
    for (i = 0; i < score.notes.length; i++) {
      var r = score.notes[i];
      if (!r) continue;
      if (cur && cur.measure === r.measure && Math.abs(r.ts - cur.ts) <= EPS) {
        cur.members.push(i);
        if (r.ts < cur.ts) cur.ts = r.ts;
      } else {
        cur = { measure: r.measure, ts: r.ts, members: [i], lead: i };
        list.push(cur);
      }
    }
    if (!list.length) return;

    // 2) lead = 组里第一个非装饰音（播放框对齐到它；装饰音只是画在左边的小音符）
    for (i = 0; i < list.length; i++) {
      var g = list[i];
      g.lead = g.members[0];
      for (m = 0; m < g.members.length; m++) {
        var rr = score.notes[g.members[m]];
        if (rr && !rr.grace) { g.lead = g.members[m]; break; }
      }
    }

    // 3) score 下标 → MIDI 时刻（同一个谱面音符被弹多次时取最早的一次）
    var tOf = new Array(score.notes.length), n;
    for (n = 0; n < tOf.length; n++) tOf[n] = -1;
    if (scoreMap) {
      var lim = Math.min(notes.length, scoreMap.length);
      for (n = 0; n < lim; n++) {
        var si = scoreMap[n];
        if (si >= 0 && si < tOf.length && tOf[si] < 0) tOf[si] = notes[n].time;
      }
    }

    // 4) 每组的起播时刻：取组内各音 MIDI 时刻的**中位数**。
    //    原来取最小值，琶音/和弦里只要有一个音被对齐表配错（配到前一拍），
    //    整组就被拽早一整拍；中位数对一两个错配不敏感，琶音的滚奏又天然只差几十毫秒。
    var t = new Array(list.length), gi, gm, v;
    for (gi = 0; gi < list.length; gi++) {
      var arrT = [];
      for (gm = 0; gm < list[gi].members.length; gm++) {
        v = tOf[list[gi].members[gm]];
        if (v >= 0) arrT.push(v);
      }
      if (!arrT.length) { t[gi] = -1; continue; }
      arrT.sort(function (a, b) { return a - b; });
      var midT = arrT.length >> 1;
      t[gi] = (arrT.length % 2) ? arrT[midT] : (arrT[midT - 1] + arrT[midT]) / 2;
    }
    // 3.5) 插值用的位置 = 绝对拍号 ts（MusicXML 的 onset，整首连续）。
    //      以前用「小节序号 + 小节内比例」，小节最后一个音和下一小节第一个音会撞成同一个值，
    //      跨小节插值就会把中间那组算错；直接用 ts 就没有这个问题。
    var pos = new Array(list.length);
    for (gi = 0; gi < list.length; gi++) {
      pos[gi] = list[gi].ts;
      if (gi && !(pos[gi] > pos[gi - 1])) pos[gi] = pos[gi - 1] + 1e-4;
    }
    // 4.5) 剔除「抢跑」的组时刻：琶音附近的音符在 MIDI 对齐表里会配错音高，
    //      于是这一组拿到的是**前一个**琶音音的发声时刻（比按 ts 该在的位置早 0.3 秒以上），
    //      播放时表现为同一个琶音上播放框连着挪两次。这里拿前后都可信的组做线性插值，
    //      比插值早 0.3 秒以上的就当配错，置 -1 交给下面的插值补回来。
    (function dropEarly() {
      for (var dg = 0; dg < t.length; dg++) {
        if (!(t[dg] >= 0)) continue;
        var dp = -1, dq = -1, dk;
        for (dk = dg - 1; dk >= 0; dk--) if (t[dk] >= 0) { dp = dk; break; }
        for (dk = dg + 1; dk < t.length; dk++) if (t[dk] >= 0) { dq = dk; break; }
        if (dp < 0 || dq < 0 || !(pos[dq] > pos[dp])) continue;
        if (!(pos[dg] > pos[dp])) continue;
        var spanT = t[dq] - t[dp];
        if (spanT < 0.6) continue;          // 太密的相邻组，插值不可靠，不动
        var expT = t[dp] + (pos[dg] - pos[dp]) * spanT / (pos[dq] - pos[dp]);
        if (expT - t[dg] > 0.3) t[dg] = -1;
      }
    })();
    for (gi = 0; gi < list.length; gi++) {
      if (t[gi] >= 0) continue;
      var p = -1, q = -1, k;
      for (k = gi - 1; k >= 0; k--) if (t[k] >= 0) { p = k; break; }
      for (k = gi + 1; k < list.length; k++) if (t[k] >= 0) { q = k; break; }
      if (p >= 0 && q >= 0 && pos[q] > pos[p]) {
        t[gi] = t[p] + (pos[gi] - pos[p]) * (t[q] - t[p]) / (pos[q] - pos[p]);
      } else if (p >= 0) {
        t[gi] = t[p] + 0.25;
      } else if (q >= 0) {
        t[gi] = Math.max(0, t[q] - 0.25);
      } else {
        t[gi] = gi * 0.25;
      }
    }
    for (gi = 1; gi < t.length; gi++) if (t[gi] < t[gi - 1]) t[gi] = t[gi - 1];

    // 5) score 下标 → 组号
    var ofScore = new Array(score.notes.length), m2;
    for (gi = 0; gi < ofScore.length; gi++) ofScore[gi] = -1;
    for (gi = 0; gi < list.length; gi++) {
      for (m2 = 0; m2 < list[gi].members.length; m2++) ofScore[list[gi].members[m2]] = gi;
    }

    // 5) 每组的高亮元素**延迟到首帧再算**：buildGroups() 常在谱面刚建好、
    //    .flowJp 各层还没排版完的时候跑，那时所有方块挤在同一 y，只能分出 1 个带，
    //    于是 hEls 只有 1 个元素 → 每帧只亮一个方块（和弦层永远不亮）。
    for (gi = 0; gi < list.length; gi++) list[gi].hiEls = null;
    GROUPS = { list: list, t: t, ofScore: ofScore, tOf: tOf };
  }

  // 播放到 t 时该在第几组（只前进；gPtr 为 -1 时二分查找定位）
  function groupAt(t) {
    if (!GROUPS || !GROUPS.t.length) return -1;
    var L = GROUPS.t, n = L.length, g, mid;
    if (gPtr < 0) {
      var lo = 0, hi = n - 1, ans = 0;
      while (lo <= hi) {
        mid = (lo + hi) >> 1;
        if (L[mid] <= t + 1e-3) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans;
    }
    g = gPtr;
    while (g + 1 < n && L[g + 1] <= t + 1e-3) g++;
    return g;
  }

  // 这一组在 svgFlat 里的下标（lead 的符头）；绝不比上一组更靠前
  function groupLeadK(g) {
    if (!GROUPS || g < 0 || g >= GROUPS.list.length) return -1;
    var k = svgIndexOfScore(GROUPS.list[g].lead);
    if (k < 0) return -1;
    // 只防止「框往回退」。同一列（同一小节同 x）的琶音/和弦不许被顶到下一个音：
    // 用户要求滚动框停在琶音的第一个音上。
    if (gLastK >= 0 && k <= gLastK && gLastK + 1 < svgFlat.length) {
      var a1 = svgFlat[k], b1 = svgFlat[gLastK];
      var sameCol = a1 && b1 && a1.blk === b1.blk && Math.abs((a1.x || 0) - (b1.x || 0)) < 24;
      if (!sameCol) k = gLastK + 1;
    }
    return k;
  }

  // 画出某一组：整组符头染色 + 播放框 + 简谱高亮（同组只挪一次）
  function paintGroup(g) {
    var box = cursorEl();
    if (!GROUPS || g < 0 || g >= GROUPS.list.length) return;
    var grp = GROUPS.list[g], k = groupLeadK(g), i, kk;
    if (k < 0) {
      // 这一组在谱面上找不到：清掉高亮，别停在上组
      try { clearSvgHi(); } catch (e1) { }
      if (box) box.style.display = 'none';
      return;
    }
    try { clearSvgHi(); } catch (e2) { }
    for (i = 0; i < grp.members.length; i++) {
      kk = svgIndexOfScore(grp.members[i]);
      if (kk >= 0 && kk !== k) { try { paintSvgAt(kk); } catch (e3) { } }
    }
    try { paintSvgAt(k); } catch (e4) { }
    if (gLastK < k) gLastK = k;
    positionSvgCursorAt(k, grp.lead);      // 内部还会做简谱高亮 + 滚动到可见
    // 把「这一组此刻点亮的简谱块」就地快照给录制画布用（见 stgTakeHl）：
    // 录制侧不再每帧去读 jpHiNow，避免读到别组/别行的残留。
    try { stgTakeHl(g); } catch (eH5) { }
  }

  // 按「正在响的音符」点亮简谱：每个音符从 time 亮到 time+dur，重叠时一起亮。
  // 以前是「切组时点亮一次、撑到下一组」，琶音/长音会和实际发声对不上。
  // 现算一组要点亮的简谱方块。
  // 每个方块都带三段编号 SparksNMN-notehl-<A>-<B>-<C>（A=行、B=行内小节、C=格号），
  // 但**不能**用「音符在本小节里的全局序号」去拼后缀：左右手两个声部在 score.notes 里
  // 是交错的，序号会被对方声部顶掉一两位（长音/和弦更明显），格号对不上就整段错位。
  // 这里直接按「声部 → 行」+「本行非灰色格顺序」把音符落到自己的格子上。
  function buildHiEls(g) {
    if (!g) return;
    var elsH = [], gmH, kH, blkH, aH, eH, colH, jH, posH, qH, ntH, rnH;
    // 这一组的起播时刻存在 GROUPS.t 里（list 里没有 t 字段）
    var gtH = 0, ixH = -1;
    try {
      ixH = (GROUPS && GROUPS.list) ? GROUPS.list.indexOf(g) : -1;
      if (ixH >= 0 && GROUPS.t && typeof GROUPS.t[ixH] === 'number') gtH = GROUPS.t[ixH];
    } catch (eGT) { }
    for (gmH = 0; gmH < g.members.length; gmH++) {
      var siH = g.members[gmH];
      // 同 jpHiSounding：块按 score 下标查，避免边界音映射到相邻块。
      blkH = blockOfScore(siH);
      if (blkH < 0 || !blocks[blkH] || !blocks[blkH].jpEl) continue;
      aH = null;
      // 用 jpAnchorFor（优先「声部带内按顺序」），不要用 jpAnchorOf：
      // jpAnchorOf 依赖类名里的行号/小节号，本曲简谱被拆段后会整段错位。
      try { aH = jpAnchorFor(blocks[blkH], siH); } catch (eAH) { aH = null; }
      if (!aH || !aH.el) continue;
      // 琶音/滚奏一律按和弦处理：进组就把这一列一起点亮，不按各音在 MIDI 里错开的
      // 几十毫秒去逐个亮（用户要求：标了 arpeggiate 的、以及没标的滚奏，都按和弦走）。
      ntH = gtH;
      colH = [];
      if (aH._partList) {
        for (jH = 0; jH < aH._partList.length; jH++) {
          if (Math.abs(aH._partList[jH].cx - aH.cx) <= 2) colH.push(aH._partList[jH]);
        }
      }
      if (!colH.length) colH = [aH];
      for (jH = 0; jH < colH.length; jH++) {
        eH = colH[jH].el;
        if (!eH) continue;
        posH = -1;
        for (qH = 0; qH < elsH.length; qH++) { if (elsH[qH].el === eH) { posH = qH; break; } }
        if (posH < 0) {
          elsH.push({ el: eH, cx: colH[jH].cx, w: colH[jH].w, at: ntH });
        } else if (ntH < elsH[posH].at) {
          elsH[posH].at = ntH;     // 同一列有好几个音（和弦/琶音）：按最早那个的时刻亮
        }
      }
    }
    g.hiEls = elsH;
  }
  // 这个谱面音符「真正开始发声」的时刻（秒）。
  // 直接按音高在 MIDI 里找同一拍附近的那一个：对齐表（scoreMap）在琶音上会给好几个音
  // 配上同一个下标，靠它取时间会把整列压平。现在整组一起亮，这个函数暂时没被调用，
  // 留着备用（要按音分别亮时可以直接接回 buildHiEls）。
  function scoreOnsetT(si, gt) {
    var sp = null;
    try { sp = (score && score.notes) ? score.notes[si] : null; } catch (eSp) { }
    if (!sp || typeof sp.halfTone !== 'number' || !notes || !notes.length) return null;
    var best = null, bd = 1e9, i, n, nt, d, ad, df, adf;
    for (i = 0; i < notes.length; i++) {
      n = notes[i];
      if (!n || typeof n.time !== 'number') continue;
      df = Math.abs(n.midi - sp.halfTone);
      if (df > 12) continue;                       // 允许一个八度的移调
      nt = n.time;
      d = nt - gt;
      if (d < -0.12 || d > 1.2) continue;          // 只看这一拍附近，避免同音高的重复音串到别处
      ad = Math.abs(d) + df * 0.5;                 // 音高差优先，其次时间贴近
      if (ad < bd) { bd = ad; best = nt; }
    }
    return best;
  }
  // 按「当前播放到的那一组」点亮该组预算好的方块（旋律 + 和弦 / 琶音一起亮）。
  // 这里必须跟 gPtr（播放框/五线谱光标用的组指针）走，而不是跟「最早开始发声的音符」走：
  // 长音会挂过好及格，按最早发声取组会让简谱高亮一直停在旧的一拍上，和光标同步。
  // 琶音与和弦同样处理：进组整列一起亮，不按 MIDI 里的先后逐个亮。
  function jpHiFollowActive() {
    if (!active || !active.length) { try { jpHiReset([]); } catch (eH0) { } return; }
    if (!GROUPS) { try { buildGroups(); } catch (eH1) { } }
    if (!GROUPS || !GROUPS.list) return;
    var gi = (typeof gPtr === 'number') ? gPtr : -1;
    if (gi < 0 || !GROUPS.list[gi]) return;
    var gg = GROUPS.list[gi];
    if (!gg.hiEls) { try { buildHiEls(gg); } catch (eHB) { } }
    var els = gg.hiEls || [];
    if (!els.length) return;
    // 整组一起亮（和弦、琶音、滚奏都按和弦的方式处理）。
    try { jpHiReset(els); } catch (eH2) { }
  }
  function jpHiSounding() {
    if (!active || !active.length) { try { jpHiReset([]); } catch (e0) { } return; }
    if (!GROUPS) { try { buildGroups(); } catch (eb) { } }
    if (!GROUPS || !GROUPS.list) return;
    var out = [], i, mi, si, blk, a, kk;
    for (i = 0; i < active.length; i++) {
      mi = active[i].__mi;
      if (mi === undefined || mi === null || mi < 0) continue;
      si = scoreMap[mi];
      if (si === undefined || si === null || si < 0) continue;
      // 行 = 这个谱面音符（score 下标）所在的五线谱块。
      // 不能用 svgIndexOfScore：边界音可能被映射到前一块的重复格，导致点错行/不亮。
      var bj = blockOfScore(si);
      if (bj < 0 || !blocks[bj]) continue;
      try { a = jpAnchorFor(blocks[bj], si); } catch (eA) { a = null; }
      if (!a) continue;
      // 只点亮这个音自己那条声部带上的那一格；同列（同一和弦）一起亮。
      // 不再「每层都找最近的一个」——那样左手音会顺手点亮右手那一格，看着就是错的。
      var col = [], band = a._partList, q;
      if (band) {
        for (q = 0; q < band.length; q++) {
          if (Math.abs(band[q].cx - a.cx) <= 2) col.push(band[q]);
        }
      }
      if (!col.length) col = [a];
      for (q = 0; q < col.length; q++) {
        if (out.indexOf(col[q]) < 0) out.push(col[q]);
      }
    }
    // 兜底：有音符在响但一列都没配上（MIDI 与 MusicXML 没对齐的段落），
    // 就保留 paintGroup() 已经点亮的那一组，别把高亮全掐掉。
    if (!out.length && active.length) return;
    try {
      window.__jpSnd = out.map(function (o) {
        return {
          cx: Math.round(o.cx), top: Math.round(o.top),
          dig: o.el && o.el.nextElementSibling ? String(o.el.nextElementSibling.textContent || '').trim() : ''
        };
      });
    } catch (eJS) { }
    try { jpHiReset(out); } catch (e1) { }
  }
  // 每帧调用：时间到了就切组（没有 MIDI 音符的组也会照常前进）
  function syncGroupCursor(t) {
    if (!GROUPS) buildGroups();
    if (!GROUPS || !GROUPS.list.length) return false;
    var g = groupAt(t);
    if (g < 0) return false;
    if (g === gPtr) return true;
    gPtr = g;
    paintGroup(g);
    return true;
  }

  // 从某个 score 下标（起播位置）直接落到它所在的那一组
  function seekGroupToScore(si) {
    if (!GROUPS) buildGroups();
    if (!GROUPS || si < 0 || si >= GROUPS.ofScore.length) return false;
    var g = GROUPS.ofScore[si];
    if (g < 0) return false;
    gPtr = g;
    gLastK = -1;
    paintGroup(g);
    return true;
  }

  // ================= 点击谱面定位（暂停态） =================
  // 暂停时点击五线谱或简谱的音符区域 → 播放滚动框移到该位置、键盘点亮该组音符，
  // 再点「播放」即从该处续播（togglePlay 的 startTime===0 分支天然支持）。
  // 命中优先级：点击点正下方的 .Note 元素 → 所在块内最近符头 → 简谱锚点几何。

  // 一组的「起播时刻」：以 GROUPS.t[g] 为基准，尽量提前到组内最早发声音
  //（不切掉琶音首音）；只允许提前 0.3s 以内，避免被错配音拽早。
  function groupSeekTime(g) {
    var t0 = GROUPS.t[g];
    if (!(t0 >= 0)) return 0;
    var grp = GROUPS.list[g], earliest = t0;
    for (var i = 0; i < grp.members.length; i++) {
      var v = GROUPS.tOf[grp.members[i]];
      if (v >= 0 && v < earliest && t0 - v <= 0.3) earliest = v;
    }
    return Math.max(0, earliest - 0.05);   // 留 50ms 引入，音头不被切
  }

  // 暂停态键盘预览：点亮该组音符对应的键。播放时由 tick 按 active 亮键，
  // 暂停时没有 tick，这里手动亮一次，并登记进 prevOn/pressedStyle 供 clearHighlights 统一收。
  function previewKeysForGroup(g, t) {
    if (!GROUPS || g < 0 || g >= GROUPS.list.length) return;
    var grp = GROUPS.list[g];
    var memberSet = {}, i, si;
    for (i = 0; i < grp.members.length; i++) memberSet[grp.members[i]] = 1;
    var lit = {}, list = [];
    if (scoreMap) {
      var lo = firstNoteIndexAtOrAfter(Math.max(0, t - 0.35));
      for (i = lo; i < notes.length && notes[i].time <= t + 0.8; i++) {
        si = scoreMap[i];
        if (si >= 0 && memberSet[si] && !lit[notes[i].midi]) {
          lit[notes[i].midi] = 1;
          list.push(notes[i]);
        }
      }
    }
    if (!list.length) {   // 兜底：对齐表没给这组配上 MIDI 音时，按谱面音高亮键
      for (i = 0; i < grp.members.length; i++) {
        var r = score && score.notes[grp.members[i]];
        if (r && typeof r.halfTone === 'number' && !lit[r.halfTone]) {
          lit[r.halfTone] = 1;
          list.push({ midi: r.halfTone });
        }
      }
    }
    for (i = 0; i < list.length; i++) {
      var n = list[i], el = keyEls[n.midi];
      if (!el) continue;
      el.style.setProperty('--c', colorOf(n));
      el.classList.add('on');
      el.style.transform = 'translateY(1px)';
      prevOn[n.midi] = 1;
      pressedStyle[n.midi] = 'translateY(1px)';
    }
  }

  // 定位到一组：暂停 → 挪播放位置 → 滚动框/简谱高亮 → 键盘预览。
  function seekToGroup(g, srcLabel) {
    if (!notes.length || !GROUPS || g < 0 || g >= GROUPS.list.length) return false;
    var t = groupSeekTime(g);
    playing = false;
    playBtn.textContent = '播放';
    try { document.body.classList.toggle('cleanplay', false); } catch (e1) { }
    try { if (ac) ac.suspend(); } catch (e2) { }
    stopAllNodes();
    startTime = 0;
    playFromTime = t;
    schedPtr = firstNoteIndexAtOrAfter(t);
    visPtr = schedPtr;
    lastStart = {};
    active = [];
    recentOn = [];
    curMeasureNo = -1;
    try { clearHighlights(); } catch (e3) { }
    barfill.style.width = (total > 0 ? Math.min(100, t / total * 100) : 0) + '%';
    timeEl.textContent = fmt(t) + ' / ' + fmt(total);
    // 滚动框/简谱：整组落位（positionSvgCursorAt 内部会 ensureBlockVisible 滚动到该行）
    var ok = false;
    try { ok = seekGroupToScore(GROUPS.list[g].lead); } catch (e4) { }
    if (!ok) { try { previewAtTime(t); } catch (e5) { } }
    // 键盘：点亮该组音符
    try { previewKeysForGroup(g, t); } catch (e6) { }
    // 同步「从第 N 小节开始」下拉（不触发 change，避免把 playFromTime 覆写成小节起点）
    var meas = GROUPS.list[g].measure;
    if (startMeasSel && meas >= 0) {
      try { startMeasSel.value = String(meas + 1); } catch (e7) { }
    }
    if (statusEl) {
      statusEl.textContent = '已定位到第 ' + (meas + 1) + ' 小节' + (srcLabel ? '（' + srcLabel + '）' : '') +
        ' ' + fmt(t) + '，点「播放」从这里继续';
    }
    return true;
  }

  function seekToScoreIndex(si) {
    if (!GROUPS) { try { buildGroups(); } catch (e) { } }
    if (!GROUPS || si < 0 || si >= GROUPS.ofScore.length) return false;
    var g = GROUPS.ofScore[si];
    if (g < 0) return false;
    return seekToGroup(g);
  }

  // 点击点 → 谱面音符下标。返回 { si, k, src } 或 null。
  function scoreHitFromPoint(cx, cy, target) {
    if (!flowReady || !svgFlat.length) return null;
    var i, blk, sr, kk, vx, vy;
    // 1) 五线谱：直接命中 .Note 元素（符头 path）
    var noteEl = null;
    try { if (target && target.closest) noteEl = target.closest('.Note'); } catch (eN) { }
    if (noteEl) {
      for (i = 0; i < svgFlat.length; i++) {
        if (svgFlat[i].el === noteEl) {
          var si0 = scoreOfSvg(i);
          if (si0 >= 0) return { si: si0, k: i, src: '五线谱' };
          break;
        }
      }
    }
    // 2) 五线谱：点击点所在块 → 换算 viewBox 坐标 → 最近符头 (x+16, y)
    for (i = 0; i < blocks.length; i++) {
      blk = blocks[i];
      var svgEl = blk.svg || (blk.el && blk.el.querySelector('svg'));
      if (!svgEl) continue;
      sr = svgEl.getBoundingClientRect();
      if (!sr.width || !sr.height) continue;
      if (cx < sr.left - 4 || cx > sr.right + 4 || cy < sr.top - 4 || cy > sr.bottom + 4) continue;
      kk = sr.width / blk.vbW;
      vx = (cx - sr.left) / kk + (blk.vbLeft || 0);
      vy = (cy - sr.top) / kk + blk.vbTop;
      var best = -1, bestD = Infinity;
      for (var q = blk.noteFrom || 0; q < (blk.noteTo || 0); q++) {
        var it = svgFlat[q];
        var dx = (it.x + 16) - vx, dy = it.y - vy;
        var d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = q; }
      }
      if (best >= 0) {
        var si1 = scoreOfSvg(best);
        if (si1 >= 0) return { si: si1, k: best, src: '五线谱' };
      }
      return null;
    }
    // 3) 简谱：点击点所在 .flowJp → 锚点块几何（包含优先，否则最近中心）
    for (i = 0; i < blocks.length; i++) {
      blk = blocks[i];
      if (!blk.jpEl || !blk.jp2 || !blk.jp2.anchors || !blk.jp2.anchors.length) continue;
      var jr = blk.jpEl.getBoundingClientRect();
      if (!jr.width || cx < jr.left || cx > jr.right || cy < jr.top || cy > jr.bottom) continue;
      var bestA = null, bestAD = Infinity, inside = null, insideD = Infinity;
      for (var a = 0; a < blk.jp2.anchors.length; a++) {
        var an = blk.jp2.anchors[a];
        if (!an.el || an.si < 0) continue;
        var ar = an.el.getBoundingClientRect();
        if (!ar.width) continue;
        var adx = cx - (ar.left + ar.right) / 2, ady = cy - (ar.top + ar.bottom) / 2;
        var ad = adx * adx + ady * ady;
        if (cx >= ar.left - 4 && cx <= ar.right + 4 && cy >= ar.top - 4 && cy <= ar.bottom + 4) {
          if (ad < insideD) { insideD = ad; inside = an; }
        }
        if (ad < bestAD) { bestAD = ad; bestA = an; }
      }
      var hitA = inside || bestA;
      if (hitA) return { si: hitA.si, k: svgIndexOfScore(hitA.si), src: '简谱' };
      return null;
    }
    return null;
  }

  // 事件接线：委托在 #svgHost 上（host 元素不重建、只换子内容，一次绑定长期有效）。
  (function wireScoreSeek() {
    var host = hostEl();
    if (!host || !host.addEventListener) return;
    host.addEventListener('click', function (ev) {
      try {
        if (window.KB_NO_SCORE_SEEK) return;              // 外部页面可禁用
        if (playing || exporting) return;                 // 仅暂停态允许定位
        if (STG && STG.on) return;                        // 录制中不打扰
        if (document.body.classList.contains('rec-mode')) return;
        if (!notes.length || !flowReady) return;
        var hit = scoreHitFromPoint(ev.clientX, ev.clientY, ev.target);
        if (!hit) return;
        if (seekToScoreIndex(hit.si)) {
          try { ev.preventDefault(); } catch (eP) { }
        }
      } catch (eW) { try { console.warn('[定位] 点击处理失败', eW); } catch (eL) { } }
    });
  })();

  function readSvgFiles(files) {
    if (!files || !files.length) return;
    var host = hostEl();
    if (!host) return;
    var wrap = wrapEl();
    if (wrap) wrap.hidden = false;
    if (statusEl) statusEl.textContent = '正在读取 ' + files.length + ' 个 SVG…';

    var list = Array.prototype.slice.call(files);
    list.sort(function (a, b) { return relPathOf(a).localeCompare(relPathOf(b), undefined, { numeric: true }); });

    pendingPages = [];
    // 先收齐再统一交给 buildFlow，避免批量导入时画出「只加载了一半」的中间态
    var pagesTmp = [];
    var pending = list.length;
    list.forEach(function (f, idx) {
      var fr = new FileReader();
      fr.onload = function () {
        var pg = parseSvgDoc(String(fr.result || ''));
        if (pg) { pg.idx = idx; pg.name = f.name; pagesTmp.push(pg); }
        else { try { console.warn('[SVG] 解析失败:', f.name); } catch (e) { } }
        if (--pending === 0) finish();
      };
      fr.onerror = function () { if (--pending === 0) finish(); };
      fr.readAsText(f);
    });

    function finish() {
      pagesTmp.sort(function (a, b) { return a.idx - b.idx; });
      pendingPages = pagesTmp;
      if (fontsReady) buildFlow();
      else waitFonts(function () { buildFlow(); });
    }
  }

  (function wireSvg() {
    var inp = document.getElementById('svgFile');
    if (inp) {
      inp.addEventListener('change', function (e) {
        var fs = e.target.files;
        if (fs && fs.length) readSvgFiles(fs);
        e.target.value = '';
      });
    }
    var sel = document.getElementById('flowScaleSel');
    if (sel) {
      flowZoom = parseFloat(sel.value) || 0.55;
      sel.addEventListener('change', function () {
        flowZoom = parseFloat(sel.value) || 0.55;
        if (pendingPages.length) buildFlow();
      });
    }
    injectFonts();
  })();

  // 运行时导入另一首歌的简谱数据（.js，内容是 window.efData = [...]）
  (function wireJpFile() {
    var inp = document.getElementById('jpFile');
    if (!inp) return;
    inp.addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) readJpFile(f);
      e.target.value = '';
    });
  })();

  // 导入文件夹：webkitdirectory 选中目录里的所有文件，走和拖放同一套识别
  (function wireDirFile() {
    var inp = document.getElementById('dirFile');
    if (!inp) return;
    inp.addEventListener('change', function (e) {
      var fs = inp.files ? Array.prototype.slice.call(inp.files) : [];
      if (fs.length) loadImportedFiles(fs);
      inp.value = '';
    });
  })();

  // 竖屏开关
  (function wirePortrait() {
    var btn = document.getElementById('portraitBtn');
    if (!btn) return;
    var apply = function () {
      btn.classList.toggle('primary', portraitMode);
      btn.textContent = portraitMode ? '竖屏 ✓' : '竖屏';
    };
    apply();
    btn.addEventListener('click', function () {
      portraitMode = !portraitMode;
      apply();
      if (pendingPages.length) buildFlow();
      else try { applyPortraitWidth(lastGroupW); } catch (e) { }
    });
    // 转屏 / 改窗口大小时重排
    window.addEventListener('resize', function () {
      if (pendingPages.length && portraitMode) buildFlow();
    });
  })();

