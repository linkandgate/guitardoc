/* keyboard 播放引擎拆分件：舞台录制（量版面/画/主流程）+ 离线逐帧渲染 + 编码
   原文件 assets/keyboard-core.js 行 8460–10004（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ================= 无屏幕共享的「舞台录制」 =================
  // 目的：不碰 CDP 的 Page.startScreencast，也不要 getDisplayMedia 的「分享当前标签页」，
  // 而是把舞台上真实渲染出来的东西（曲名/进度条/谱面/光标/简谱高亮/键盘/字幕）
  // 按 DOM 实测几何逐帧重画到画布，再用 WebCodecs 编成 MP4。
  // 好处：分辨率就是成片分辨率；换台机器只要窗口够大就不用担心抓不到像素。
  var STG = null;                       // 当前录制会话
  var STG_FONT = 'system-ui, "Microsoft YaHei", sans-serif';

  function stgStageEl() { return document.querySelector('.stage'); }

  // 相对基准矩形的 CSS 像素矩形（基准缺省是舞台）
  function stgBox(el, base) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) return null;
    var b = base || stgStageEl().getBoundingClientRect();
    return { x: r.left - b.left, y: r.top - b.top, w: r.width, h: r.height };
  }

  function stgCss(el) { try { return getComputedStyle(el); } catch (e) { return null; } }

  function stgFontOf(cs, size) {
    if (!cs) return '400 16px ' + STG_FONT;
    return (cs.fontStyle && cs.fontStyle !== 'normal' ? cs.fontStyle + ' ' : '') +
      (cs.fontWeight || '400') + ' ' + (size || 16).toFixed(1) + 'px ' +
      (cs.fontFamily || STG_FONT);
  }

  // 一段文字的快照：盒子、字体、颜色、换行宽度
  function stgTextSnap(el) {
    if (!el) return null;
    var cs = stgCss(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return null;
    var txt = String(el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!txt) return null;
    var b = stgBox(el);
    if (!b) return null;
    var fs = parseFloat(cs.fontSize) || 16;
    var lh0 = parseFloat(cs.lineHeight) || fs * 1.4;
    return {
      x: b.x, y: b.y, w: b.w, h: b.h, text: txt,
      font: stgFontOf(cs, fs), color: cs.color || '#111827',
      size: fs, ls: parseFloat(cs.letterSpacing) || 0,
      lh: lh0,
      // 页面里本来就不折行的（曲名、键下音名）重画时也别折行：字体度量有细微差别，
      // 按盒子宽度硬折会把它折成两行
      // 盒子的高度只有一行时同样不折行（横版曲名在 flex 里，宽度就是文字宽度）
      nowrap: cs.whiteSpace === 'nowrap' || cs.whiteSpace === 'pre' || cs.display === 'inline' ||
        (b.h > 0 && b.h <= lh0 * 1.35)
    };
  }

  // 简谱位图覆盖的是哪一帧（和 shootJianpu 里量法一致）
  function stgJpFrame(b) {
    if (!b || !b.jpEl) return null;
    var inner = b.jpEl.querySelector('div');
    if (!inner) return null;
    return inner.parentElement || inner;
  }

  // 元素相对 stage 的「布局原点」（offset* 链，不含任何 transform）：样式A 投影要用
  function stgLayoutOrigin(el, stopEl) {
    var x = 0, y = 0, n = el;
    while (n && n !== stopEl && n.offsetParent !== null) {
      x += n.offsetLeft; y += n.offsetTop;
      n = n.offsetParent;
    }
    return { x: x, y: y };
  }

  // 键下音名标签的局部快照（键内 offset* 坐标；样式A 用矩阵投影）
  function stgLabLocal(keyEl) {
    var lab = keyEl.querySelector('.lab');
    if (!lab) return null;
    var lcs = stgCss(lab);
    // 键上音名被隐藏（「音名」复选框关掉）时不进成片：键上不再出现音名
    if (lcs && (lcs.visibility || 'visible') === 'hidden') return null;
    var lw = lab.offsetWidth, lh = lab.offsetHeight;
    if (!lcs || !lw || !lh) return null;
    var lfs = parseFloat(lcs.fontSize) || 12;
    return {
      x: lab.offsetLeft, y: lab.offsetTop, w: lw, h: lh,
      text: String(lab.textContent || '').replace(/\s+/g, ''),
      font: stgFontOf(lcs, lfs),
      size: lfs,
      lh: parseFloat(lcs.lineHeight) || lfs,
      pad: parseFloat(lcs.paddingBottom) || 0,
      color: lcs.color || '#3a2b3f'
    };
  }

  // ---------------- 量一遍版面（只在开录时做一次） ----------------
  function stgMeasure(W, H, fps) {
    var stage = stgStageEl();
    if (!stage) return null;
    var sb = stage.getBoundingClientRect();
    if (!sb.width || !sb.height) return null;

    var scene = {
      W: W, H: H, fps: fps, k: W / sb.width, dur: total, scrollTop: 0,
      head: [], bar: null, wrap: null, hostX0: 0, hostY0: 0,
      parts: [], board: null, keys: [], caption: null
    };

    // 1) 谱面抬头（曲名 / 副标题 / 调号 / 谱面信息）
    var headEl = document.getElementById('scoreHead');
    if (headEl) {
      var hs = headEl.querySelectorAll('.sh-name,.sh-sub,.sh-col,.sh-meta');
      for (var i = 0; i < hs.length; i++) {
        var one = stgTextSnap(hs[i]);
        if (one) scene.head.push(one);
      }
    }

    // 2) 进度条
    var barEl = document.getElementById('bar');
    if (barEl) {
      var bb = stgBox(barEl);
      var bcs = stgCss(barEl);
      if (bb) {
        scene.bar = {
          x: bb.x, y: bb.y, w: bb.w, h: bb.h,
          track: (bcs && bcs.backgroundColor) || '#e5e7eb'
        };
      }
    }

    // 3) 谱面窗口 + 每一组（五线谱块 / 简谱块）在内容坐标里的位置
    var wrap = wrapEl();
    var host = document.getElementById('svgHost');
    if (wrap && host) {
      var wb = stgBox(wrap);
      var hb = host.getBoundingClientRect();
      var st0 = wrap.scrollTop || 0;
      scene.wrap = wb;
      scene.hostX0 = hb.left - sb.left;
      scene.hostY0 = hb.top - sb.top + st0;      // 内容 y=0 在舞台里的位置
      scene.scrollTop = st0;
      for (var bi = 0; bi < blocks.length; bi++) {
        var b = blocks[bi];
        var part = { staff: null, jp: null };
        var svg = b.el ? b.el.querySelector('svg') : null;
        if (svg) {
          var sr = svg.getBoundingClientRect();
          if (sr.width > 1) {
            part.staff = {
              x: sr.left - hb.left, y: sr.top - hb.top,
              w: sr.width, h: sr.height
            };
          }
        }
        var jf = stgJpFrame(b);
        if (jf) {
          var jr = jf.getBoundingClientRect();
          if (jr.width > 1) {
            part.jp = {
              x: jr.left - hb.left, y: jr.top - hb.top,
              w: jr.width, h: jr.height
            };
          }
        }
        scene.parts.push(part);
      }
    }

    // 4) 键盘底板：页面里 `.stage #board` 是深色面板（#12161d + 顶部 1px #232833），
    //    白键是浮在这块深色底上的。少了它，白键在白底上会「消失」、黑键像悬空。
    var boardEl = document.getElementById('board');
    if (boardEl) {
      var bdB = stgBox(boardEl);
      var bdCss = stgCss(boardEl);
      if (bdB) {
        var bdTop2 = bdCss ? (parseFloat(bdCss.borderTopWidth) || 0) : 0;
        scene.board = {
          x: bdB.x, y: bdB.y, w: bdB.w, h: bdB.h,
          bg: (bdCss && bdCss.backgroundColor) || '#12161d',
          bdTop: bdTop2,
          bdColor: (bdCss && bdCss.borderTopColor) || '#232833'
        };
      }
    }

    // 4b) 音高行（键盘上方一行音名，仅带 #pitchRow 的页面有）：量一遍每个键的横向中心
    //     和字号/颜色；播放时按 cur 把正在响的音名画到键盘上方（见 stgDrawPitchRow）。
    var prEl0 = document.getElementById('pitchRow');
    if (prEl0 && prEl0.children.length) {
      var prcs = stgCss(prEl0);
      var items0 = [];
      var sps0 = prEl0.querySelectorAll('.pr');
      for (var i0 = 0; i0 < sps0.length; i0++) {
        var m0 = parseInt(sps0[i0].getAttribute('data-midi'), 10);
        if (!(m0 === m0)) continue;
        var spR0 = sps0[i0].getBoundingClientRect();
        items0.push({ m: m0, cx: spR0.left + spR0.width / 2 - sb.left });
      }
      if (items0.length && prcs) {
        // 页面音高行视觉 10px（不随 --kb-ui-scale 放大；浏览器最小字号抬到 12 时页面用
        // --pr-scale 缩回 10，画布文字不受最小字号限制）；录制舞台是 2 倍版面，
        // 这里按 10 × 舞台宽/540 取字号，视频里才和键面文字成比例
        // 成片里音高行比页面放大 1.4 倍并加粗（页面保持 10px 常规体不动）：
        // 字号仍按 10 × 舞台宽/540 的比例体系换算，只是基数 10→14
        var prFs0 = 14 * (sb.w > 0 ? sb.w / 540 : 1);
        // 颜色取 .pr 自己的计算颜色，不能取 #pitchRow 的：行本身没设 color，继承下来
        // 是页面主题的浅灰（rgb(230,232,238)），画到纸面上等于没画；页面 .pr 是深紫
        var prOneCs = sps0.length ? stgCss(sps0[0]) : null;
        var prFam = (prOneCs && prOneCs.fontFamily) || (prcs && prcs.fontFamily) || STG_FONT;
        scene.pitchRow = {
          font: '700 ' + prFs0.toFixed(1) + 'px ' + prFam,
          color: (prOneCs && prOneCs.color) || prcs.color || '#3a2b3f',
          size: prFs0,
          items: items0
        };
      }
    }

    // 5) 键盘：每个键按实测矩形画（左右位置、黑白、音名都照抄页面）
    //    注意：按下的键会被 transform 下压 1~4px，用 getBoundingClientRect 量会把这段位移
    //    也算进去（重测时正好有键按着 → 整块键盘上下抖 1~4px）。所以这里改成读 offset*（布局盒，
    //    不受 transform 影响），#keys 的盒子仍然用实测矩形。
    var keysRoot = document.getElementById('keys');
    var kr = keysRoot ? stgBox(keysRoot) : null;
    for (var m = viewLow; m <= viewHigh; m++) {
      var keyEl = keyEls[m];
      if (!keyEl) continue;
      var kb = kr
        ? { x: kr.x + keyEl.offsetLeft, y: kr.y + keyEl.offsetTop, w: keyEl.offsetWidth, h: keyEl.offsetHeight }
        : stgBox(keyEl);
      if (!kb || !kb.w || !kb.h) continue;
      var lab = keyEl.querySelector('.lab');
      if (lab) {   // 音名被隐藏时不量、不进成片（与 stgLabLocal 同一规则）
        var labCsH = stgCss(lab);
        if (labCsH && (labCsH.visibility || 'visible') === 'hidden') lab = null;
      }
      var lb = null;
      if (lab && kr) {
        var lw = lab.offsetWidth, lh = lab.offsetHeight;
        if (lw) lb = { x: kb.x + lab.offsetLeft, y: kb.y + lab.offsetTop, w: lw, h: lh };
      }
      if (lab && !lb) lb = stgBox(lab);
      var lcs = lab ? stgCss(lab) : null;
      scene.keys.push({
        m: m, black: !isWhite(m),
        x: kb.x, y: kb.y, w: kb.w, h: kb.h,
        lab: (lb && lcs) ? {
          x: lb.x, y: lb.y, w: lb.w, h: lb.h,
          text: String(lab.textContent || '').replace(/\s+/g, ''),
          font: stgFontOf(lcs, parseFloat(lcs.fontSize) || 12),
          color: lcs.color || '#3c3c3c'
        } : null
      });
    }

    // 5b) 键盘样式A（卡通马卡龙）：页面键排是 #keys 上的 3D 变换（rotateY+skewX+rotateX，
    //     无 perspective = 正交投影），第 5 段那套 offset 矩形照抄会对不上；这里抓变换矩阵
    //     和 #keys 的布局原点，绘制时用矩阵把每个键面/侧壁投影到画布（见 stgDrawKeysA）。
    scene.kbA = null;
    var keysRootA = document.getElementById('keys');
    if (boardEl && boardEl.classList.contains('kb-a') && keysRootA) {
      var kcsA = stgCss(keysRootA);
      var trA = kcsA ? kcsA.transform : 'none';
      var MA = null;
      try { if (trA && trA !== 'none') MA = new DOMMatrix(trA); } catch (eMA) { MA = null; }
      if (MA) {
        var orgA = stgLayoutOrigin(keysRootA, stage);
        var klistA = [];
        for (var m3 = viewLow; m3 <= viewHigh; m3++) {
          var ke3 = keyEls[m3];
          if (!ke3 || !ke3.offsetWidth || !ke3.offsetHeight) continue;
          var koA = stgLayoutOrigin(ke3, stage);
          klistA.push({
            m: m3, black: !isWhite(m3),
            x: koA.x - orgA.x, y: koA.y - orgA.y,
            w: ke3.offsetWidth, h: ke3.offsetHeight,
            oct: ke3.dataset.oct || '',
            lab: stgLabLocal(ke3)
          });
        }
        if (klistA.length) {
          scene.kbA = {
            ox: orgA.x, oy: orgA.y,
            cw: keysRootA.offsetWidth, ch: keysRootA.offsetHeight,
            xx: MA.m11, xy: MA.m21,   // 局部 x 轴的屏幕方向
            yx: MA.m12, yy: MA.m22,   // 局部 y 轴的屏幕方向
            zx: MA.m31, zy: MA.m32,   // 局部 z 轴（深度）的屏幕方向（矩阵第三列）
            keys: klistA
          };
        }
      }
    }

    // 6) 底部字幕
    var capEl = document.getElementById('kbCaption');
    if (capEl) {
      var ccs = stgCss(capEl);
      var cb = stgBox(capEl);
      if (cb && ccs && ccs.display !== 'none') {
        var cfs = parseFloat(ccs.fontSize) || 22;
        scene.caption = {
          x: cb.x, y: cb.y, w: cb.w, h: cb.h, text: '',
          font: stgFontOf(ccs, cfs), color: ccs.color || '#111827',
          size: cfs, ls: parseFloat(ccs.letterSpacing) || 0,
          lh: parseFloat(ccs.lineHeight) || cfs * 1.5
        };
      }
    }

    return scene;
  }

  // 每帧只需要更新滚动位置和字幕文字
  function stgSceneDyn(scene) {
    var w = wrapEl();
    scene.scrollTop = w ? (w.scrollTop || 0) : 0;
    if (scene.caption) {
      var cap = document.getElementById('kbCaption');
      scene.caption.text = cap
        ? String(cap.innerText || cap.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+$/, '')
        : '';
    }
  }

  // ---------------- 画 ----------------
  function stgRound(c, x, y, w, h, rt, rb) {
    rt = Math.max(0, Math.min(rt, w / 2, h / 2));
    rb = Math.max(0, Math.min(rb, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + rt, y);
    c.lineTo(x + w - rt, y);
    if (rt) c.quadraticCurveTo(x + w, y, x + w, y + rt); else c.lineTo(x + w, y);
    c.lineTo(x + w, y + h - rb);
    if (rb) c.quadraticCurveTo(x + w, y + h, x + w - rb, y + h); else c.lineTo(x + w, y + h);
    c.lineTo(x + rb, y + h);
    if (rb) c.quadraticCurveTo(x, y + h, x, y + h - rb); else c.lineTo(x, y + h);
    c.lineTo(x, y + rt);
    if (rt) c.quadraticCurveTo(x, y, x + rt, y); else c.lineTo(x, y);
    c.closePath();
  }

  // clip-path 多边形（0~1 相对点）→ 路径，用于简谱「按字」高亮
  function stgPolyPath(c, x, y, w, h, pts) {
    c.beginPath();
    for (var i = 0; i < pts.length; i++) {
      var px = x + pts[i][0] * w, py = y + pts[i][1] * h;
      if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
    }
    c.closePath();
  }

  // 按盒子宽度折行（中文逐字断，和 CSS 的折行结果基本一致）
  function stgWrapLines(c, text, maxW) {
    var out = [], paras = String(text).split('\n');
    for (var p = 0; p < paras.length; p++) {
      var s = paras[p], line = '';
      for (var i = 0; i < s.length; i++) {
        var ch = s.charAt(i);
        if (line && c.measureText(line + ch).width > maxW) { out.push(line); line = ch; }
        else line += ch;
      }
      out.push(line);
    }
    return out;
  }

  function stgDrawText(c, s, text) {
    if (!s || !text) return;
    var txt = String(text);
    c.save();
    try {
      c.font = s.font;
      c.fillStyle = s.color;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      if (s.ls) c.letterSpacing = s.ls + 'px';
    } catch (eF) { }
    var lines = s.nowrap ? txt.split('\n') : stgWrapLines(c, txt, Math.max(8, s.w - 2));
    var lh = s.lh || s.size * 1.4;
    var cx = s.x + s.w / 2;
    // 行数 × 行高超出盒子时整体缩小，避免第一行被画到画布上方（导出的标题被裁就是这个）
    var blockH = lines.length * lh;
    if (s.h > 0 && blockH > s.h * 1.02) {
      var kFit = s.h / blockH;
      var cy = s.y + s.h / 2;
      c.translate(cx, cy);
      c.scale(kFit, kFit);
      c.translate(-cx, -cy);
      lh = lh;
    }
    var y0 = s.y + (s.h - lines.length * lh) / 2 + lh / 2;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i]) c.fillText(lines[i], cx, y0 + i * lh);
    }
    c.restore();
  }

  // 简谱高亮：照抄「页面这一帧点亮了哪些块」。
  // 页面 tick 里已经调用过 jpHighlightAt()，jpHiNow 就是当前点亮的那几块；
  // 导出时直接画它们，位置/时机就与页面完全一致（自己再算一遍会差一帧）。
  var stgHlCache = (typeof WeakMap === 'function') ? new WeakMap() : null;

  // 页面给点亮块加了 filter:saturate(1.4) + opacity:.9，
  // canvas 没有滤镜，这里把颜色按同样规则调一遍，看起来才一样。
  function stgLitColor(src) {
    var m = /rgba?\(([^)]+)\)/.exec(String(src || ''));
    var r = 232, g = 160, b = 160;
    if (m) {
      var p = m[1].split(',');
      r = parseFloat(p[0]); g = parseFloat(p[1]); b = parseFloat(p[2]);
      if (!isFinite(r) || !isFinite(g) || !isFinite(b)) { r = 232; g = 160; b = 160; }
    }
    r /= 255; g /= 255; b /= 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), h = 0, s = 0, l = (mx + mn) / 2;
    if (mx !== mn) {
      var d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    s = Math.min(1, s * 1.4);
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, pp = 2 * l - q;
    function hue(t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return pp + (q - pp) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return pp + (q - pp) * (2 / 3 - t) * 6;
      return pp;
    }
    var rr = Math.round(hue(h + 1 / 3) * 255), gg = Math.round(hue(h) * 255), bb = Math.round(hue(h - 1 / 3) * 255);
    // 成片里的高亮要和页面一样「实」：原来 0.9 叠在白谱面上偏淡
    return 'rgba(' + rr + ',' + gg + ',' + bb + ',1)';
  }

  function stgHlOf(el, ir) {
    var rec = stgHlCache ? stgHlCache.get(el) : null;
    if (rec && rec.key === ir.width + 'x' + ir.height) return rec;
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    var col = '#e8a0a0';
    try { col = getComputedStyle(el).backgroundColor || col; } catch (eC) { }
    rec = {
      key: ir.width + 'x' + ir.height,
      x0: (r.left - ir.left) / ir.width,
      x1: (r.right - ir.left) / ir.width,
      y0: (r.top - ir.top) / ir.height,
      y1: (r.bottom - ir.top) / ir.height,
      c: stgLitColor(col),
      p: expPolyOf(el)
    };
    if (stgHlCache) stgHlCache.set(el, rec);
    return rec;
  }

  // 切组时把「此刻点亮的简谱块」抓成快照，供录制画布逐帧复用：
  // 只取当前这一行里的块，坐标归一化到该行框 —— 这样画布永远不会画到别行/别组去。
  function stgTakeHl(g) {
    if (!STG || !STG.on) return;
    var rowEl = null, items = [], i;
    for (i = 0; i < jpHiNow.length; i++) {
      var el0 = jpHiNow[i] && jpHiNow[i].el;
      if (!el0) continue;
      for (var bi = 0; bi < blocks.length; bi++) {
        if (blocks[bi].jpEl && blocks[bi].jpEl.contains(el0)) { rowEl = blocks[bi].jpEl; break; }
      }
      if (rowEl) break;
    }
    if (rowEl) {
      var frame = rowEl.querySelector('div') || rowEl;
      if (frame && frame.parentElement) frame = frame.parentElement;
      var ir = null;
      try { ir = frame.getBoundingClientRect(); } catch (eIR) { ir = null; }
      if (ir && ir.width) {
        for (i = 0; i < jpHiNow.length; i++) {
          var el1 = jpHiNow[i] && jpHiNow[i].el;
          if (!el1 || !rowEl.contains(el1)) continue;
          var rec = null;
          try { rec = stgHlOf(el1, ir); } catch (eR) { rec = null; }
          if (rec) items.push(rec);
        }
      }
    }
    STG.hl = { rowEl: rowEl, items: items };
  }

  // 谱面窗口：把每一组的位图贴回它自己的盒子里，再叠光标框 / 简谱高亮
  function stgDrawScore(c, scene, t, cur, curColor) {
    var wrap = scene.wrap;
    if (!wrap || !scene.parts.length) return;

    var ox = scene.hostX0 - (HORIZ ? (wrap.scrollLeft || 0) : 0);
    if (HORIZ) {
      // 录制时按滚动的 rAF 可能没跑到，直接按「当前这一列居中」算镜头位置，成片才会随播放推进
      var cbH = (typeof curGroup === 'number' && blocks[curGroup]) ? blocks[curGroup] : null;
      var colH = cbH && cbH.el ? cbH.el.parentNode : null;
      if (colH && scene.wrap) {
        var cxH = colH.offsetLeft + colH.offsetWidth / 2;
        // 换行：按「光标在本行里的横向进度」推进镜头。
        // 前 50% 不动（这一行还接近中间），后 50% 匀速把下一列挪到中间，行尾正好到位。
        // 用进度而不用小节号，避免不同行小节数不同时有的行只滑一小段、看起来像直接切。
        var nxH = colH.nextElementSibling;
        if (curNoteGeo && curNoteGeo.blk === curGroup && nxH &&
          nxH.classList && nxH.classList.contains('flowCol') && cbH && cbH.vbW > 0) {
          // 用「本行第几个音 / 本行总音数」当进度：最后一个音时正好 100%，
          // 这样换行那一刻镜头刚好到位，不会在换行时再跳一下。
          var sFromH = (typeof cbH.scoreFrom === 'number') ? cbH.scoreFrom : 0;
          var sToH = (typeof cbH.scoreTo === 'number') ? cbH.scoreTo : 0;
          // 进度 = 本行的时间进度（第一个小节开始 → 下一行第一个小节开始）：
          // 前 50% 镜头不动，后 50% 匀速把下一列推到中间，换行那一刻正好到位。
          var fH = 0;
          if (typeof cbH.mFrom === 'number' && typeof cbH.mTo === 'number') {
            var t0H = measureStartTime(cbH.mFrom + 1);
            var t1H = measureStartTime(cbH.mTo + 2);
            if (t1H > t0H) {
              fH = (t - t0H) / (t1H - t0H);
              if (fH < 0) fH = 0; if (fH > 1) fH = 1;
            }
          }
          var pH = (fH - 0.5) / 0.5;
          if (pH < 0) pH = 0; if (pH > 1) pH = 1;
          pH = pH * pH * (3 - 2 * pH);
          cxH = cxH + (nxH.offsetLeft + nxH.offsetWidth / 2 - cxH) * pH;
          try { window.__panDbg = { t: Math.round(t * 100) / 100, f: Math.round(fH * 1000) / 1000, p: Math.round(pH * 1000) / 1000, mF: cbH.mFrom, mT: cbH.mTo, g: curGroup, tg: Math.round(cxH - scene.wrap.w / 2), ww: Math.round(scene.wrap.w), hx: Math.round(scene.hostX0), co: Math.round(colH.offsetLeft), cw: Math.round(colH.offsetWidth), sw: Math.round(colH.parentNode ? colH.parentNode.scrollWidth : 0) }; } catch (ePD) { }
        }
        var tgH = cxH - scene.wrap.w / 2;
        var mxH = Math.max(0, (colH.parentNode ? colH.parentNode.scrollWidth : 0) - scene.wrap.w);
        if (tgH < 0) tgH = 0;
        if (tgH > mxH) tgH = mxH;
        ox = scene.hostX0 - tgH;
      }
    }
    var oy = scene.hostY0 - scene.scrollTop;

    c.save();
    c.beginPath();
    c.rect(wrap.x, wrap.y, wrap.w, wrap.h);
    c.clip();

    var cg = (typeof curGroup === 'number') ? curGroup : 0;

    for (var i = 0; i < scene.parts.length; i++) {
      var p = scene.parts[i];
      if (!p.staff) continue;
      var sy = oy + p.staff.y;
      if (sy > wrap.y + wrap.h || sy + p.staff.h < wrap.y) continue;
      var sbmp = scoreBitmaps[i];
      if (sbmp) {
        c.drawImage(sbmp, 0, 0, sbmp.width, sbmp.height,
          ox + p.staff.x, sy, p.staff.w, p.staff.h);
      } else {
        if (sheetPaper()) sheetFill(c, ox + p.staff.x, sy, p.staff.w, p.staff.h);
        else {
          c.fillStyle = '#fff';
          c.fillRect(ox + p.staff.x, sy, p.staff.w, p.staff.h);
        }
      }
    }

    // 简谱当前高亮：直接镜像「页面这一帧真正可见的方块」。
    // 不再读 jpHiNow / 快照 —— 它们会带进别组、别行的残留，成片里就成了整行彩块。
    // 判定标准与页面一致：computed visibility 可见、opacity > 0.5。
    var hiRow2 = (typeof cg === 'number' && cg >= 0 && blocks[cg]) ? cg : -1;
    var pj2 = hiRow2 >= 0 ? scene.parts[hiRow2] : null;
    var bc2 = hiRow2 >= 0 ? blocks[hiRow2] : null;
    if (pj2 && pj2.jp && bc2 && bc2.jpEl) {
      var jy3 = oy + pj2.jp.y;
      var jir2 = null;
      try {
        var jinner2 = bc2.jpEl.querySelector('div');
        var jframe2 = jinner2 ? jinner2.parentElement : bc2.jpEl;
        jir2 = jframe2 ? jframe2.getBoundingClientRect() : null;
      } catch (eJR2) { jir2 = null; }
      if (jir2 && jir2.width > 0) {
        var cand2 = bc2.jpEl.querySelectorAll('.SparksNMN-notehl');
        for (var li2 = 0; li2 < cand2.length; li2++) {
          var el2 = cand2[li2], cs2 = null;
          try { cs2 = getComputedStyle(el2); } catch (eCS) { cs2 = null; }
          if (!cs2) continue;
          if (cs2.visibility === 'hidden' || cs2.display === 'none') continue;
          // 页面「这一刻点亮了哪一块」的唯一可靠标记是 .jpHit 这个类
          // （jpHiReset 给它点亮的那几个加类、把旧的去掉）。方块自带的背景色是
          // 谱面自带的调色板，任何时候都有，不能拿它判断高亮。
          if (!el2.classList || !el2.classList.contains('jpHit')) continue;
          var rec2 = null;
          try { rec2 = stgHlOf(el2, jir2); } catch (eG2) { rec2 = null; }
          if (!rec2) continue;
          var rx2 = ox + pj2.jp.x + rec2.x0 * pj2.jp.w;
          var rw2 = Math.max(2, (rec2.x1 - rec2.x0) * pj2.jp.w);
          var ry2 = jy3 + rec2.y0 * pj2.jp.h;
          var rh2 = Math.max(2, (rec2.y1 - rec2.y0) * pj2.jp.h);
          c.save();
          c.fillStyle = rec2.c;
          if (rec2.p) stgPolyPath(c, rx2, ry2, rw2, rh2, rec2.p);
          else stgRound(c, rx2, ry2, rw2, rh2, 2, 2);
          c.fill();
          c.restore();
        }
      }
    }

    // 简谱位图统一以 multiply 叠到色块上（没有高亮的块下方是纯白，乘完不变）
    for (var ij = 0; ij < scene.parts.length; ij++) {
      var pjp = scene.parts[ij];
      if (!pjp.jp) continue;
      var jy = oy + pjp.jp.y;
      if (jy > wrap.y + wrap.h || jy + pjp.jp.h < wrap.y) continue;
      var jbmp = jpBitmaps[ij];
      if (!jbmp) continue;
      c.save();
      try { c.globalCompositeOperation = 'multiply'; } catch (eMul) { }
      c.drawImage(jbmp, 0, 0, jbmp.width, jbmp.height,
        ox + pjp.jp.x, jy, pjp.jp.w, pjp.jp.h);
      c.restore();
    }

    // 五线谱当前音符的红框
    var ps = scene.parts[cg];
    var sbmp2 = scoreBitmaps[cg];
    var blk = blocks[cg];
    if (ps && ps.staff && sbmp2 && blk && curNoteGeo && curNoteGeo.blk === cg) {
      var sx = ps.staff.w / sbmp2.width;             // 位图 px → 舞台 px
      var sc = sbmp2.width / (blk.vbW || 1);         // SVG 单位 → 位图 px
      var bx = (curNoteGeo.x + 16 - (blk.vbLeft || 0)) * sc;
      var byTop = (blk.staffTop - blk.vbTop) * sc;
      var byBot = (blk.staffBottom - blk.vbTop) * sc;
      var px = ox + ps.staff.x + bx * sx;
      var py = oy + ps.staff.y + byTop * sx;
      var ph = Math.max(6, (byBot - byTop) * sx);
      var pw = Math.max(8, 70 * sc * sx);
      // 五线谱红框（只覆盖五线谱，不再延长）
      c.beginPath();
      stgRound(c, px - pw / 2, py, pw, ph, 4, 4);
      c.fillStyle = 'rgba(217, 43, 37, .18)';
      c.fill();
      c.lineWidth = Math.max(1.5, pw * 0.14);
      c.strokeStyle = 'rgba(217, 43, 37, .88)';
      c.stroke();
      // 简谱蓝框：与五线谱框切分开、颜色区分；高度 = 当前小节在所有声部内的内容高度（用户要求 m01232 / m01431 / m01475）
      if (blk.jp2 && ps.jp) {
        var jpy = oy + ps.jp.y;
        var jph = Math.max(6, ps.jp.h);
        try {
          var ancRec = blk.jp2.bySi ? blk.jp2.bySi[scoreOfSvg(curNoteGeo.idx)] : null;
          var recMnum = null;
          if (ancRec && ancRec.col && ancRec.col.members) {
            for (var rmi = 0; rmi < ancRec.col.members.length; rmi++) {
              if (ancRec.col.members[rmi].mnum != null) { recMnum = ancRec.col.members[rmi].mnum; break; }
            }
          }
          if (recMnum != null && blk.jp2.anchors && blk.jpEl) {
            var jrR = blk.jpEl.getBoundingClientRect();
            var jpScY = ps.jp.h / (blk.jpEl.offsetHeight || ps.jp.h);
            var rmTop = Infinity, rmBot = -Infinity;
            for (var rai = 0; rai < blk.jp2.anchors.length; rai++) {
              var ran = blk.jp2.anchors[rai];
              if (!ran.col || !ran.col.members || !ran.el) continue;
              var rIn = false;
              for (var rmj = 0; rmj < ran.col.members.length; rmj++) {
                if (ran.col.members[rmj].mnum === recMnum) { rIn = true; break; }
              }
              if (!rIn) continue;
              var rar = ran.el.getBoundingClientRect();
              if (rar.top < rmTop) rmTop = rar.top;
              if (rar.bottom > rmBot) rmBot = rar.bottom;
            }
            if (isFinite(rmTop) && isFinite(rmBot)) {
              jpy = oy + ps.jp.y + (rmTop - jrR.top) * jpScY;
              jph = Math.max(6, (rmBot - rmTop) * jpScY);
            }
          }
        } catch (eJpRec) { }
        c.beginPath();
        stgRound(c, px - pw / 2, jpy, pw, jph, 4, 4);
        c.fillStyle = 'rgba(47, 129, 247, .18)';
        c.fill();
        c.strokeStyle = 'rgba(47, 129, 247, .88)';
        c.stroke();
      }
    }

    c.restore();
  }

  // ---------------- 键盘样式A（卡通马卡龙）画布还原 ----------------
  // 页面是 CSS 3D：.kb-a #keys 上有 rotateY(16deg) skewX(-13.1deg) rotateX(56deg)，
  // 没有 perspective = 正交投影。键面/左侧壁/前壁/黑键右壁各是同一矩阵下的平面，
  // 用 2D 仿射变换逐面贴到画布；z 只决定遮挡（黑键侧壁被白键床裁掉 z<0 的部分）。
  var KBA_OCT = ['#a8b6e8', '#a3c6e8', '#a9d8cf', '#bcd9a8', '#ecd3a6', '#f2b7a1', '#e8a6c0', '#d3aede', '#b7b0ec'];

  // 页面按键过渡 cubic-bezier(.34,1.56,.64,1) 0.14s（y 过冲 → Q 弹）
  function kbAEase(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    var x1 = 0.34, y1 = 1.56, x2 = 0.64, y2 = 1;
    var lo = 0, hi = 1, i, mid;
    for (i = 0; i < 26; i++) {
      mid = (lo + hi) / 2;
      var xm = 3 * (1 - mid) * (1 - mid) * mid * x1 + 3 * (1 - mid) * mid * mid * x2 + mid * mid * mid;
      if (xm < u) lo = mid; else hi = mid;
    }
    var tt = (lo + hi) / 2;
    return 3 * (1 - tt) * (1 - tt) * tt * y1 + 3 * (1 - tt) * tt * tt * y2 + tt * tt * tt;
  }

  // 按压/回弹状态：按页面 transition 时长从切换时刻开始过渡，过冲交给缓动曲线
  function stgKbAPress(row, on, t) {
    if (row._on === undefined) { row._on = on; row._t = t - 1; }   // 首次出现按已稳定状态算，避免整排键一开录就“按下”
    else if (row._on !== on) { row._on = on; row._t = t; }
    var u = (t - row._t) / 0.14;
    if (on) return u <= 0 ? 0 : (u >= 1 ? 1 : kbAEase(u));
    return u <= 0 ? 1 : (u >= 1 ? 0 : 1 - kbAEase(u));
  }

  // 局部点 (x, y, z) → 屏幕（stage 局部）坐标，M 为 #keys 矩阵、原点为 #keys 中心
  function kbAProj(kb, x, y, z) {
    var hw = kb.cw / 2, hh = kb.ch / 2;
    return {
      x: kb.ox + hw + kb.xx * (x - hw) + kb.xy * (y - hh) + kb.zx * z,
      y: kb.oy + hh + kb.yx * (x - hw) + kb.yy * (y - hh) + kb.zy * z
    };
  }

  function kbAOctColor(kk) {
    var o = parseInt(kk.oct, 10);
    if (!(o >= 0 && o < KBA_OCT.length)) o = 0;
    return KBA_OCT[o];
  }

  // 当前平面坐标里的一堵侧壁：a 向右、b 向下；vertical=true 表示渐变沿 b 轴
  function kbAWall(c, W, H, rb, base, stops, vertical, borderColor, lw) {
    stgRound(c, 0, 0, W, H, 0, rb);
    c.fillStyle = base;
    c.fill();
    var g = vertical ? c.createLinearGradient(0, 0, 0, H) : c.createLinearGradient(0, 0, W, 0);
    for (var s = 0; s < stops.length; s++) g.addColorStop(stops[s][0], stops[s][1]);
    c.fillStyle = g;
    c.fill();
    if (borderColor) {
      stgRound(c, lw / 2, lw / 2, W - lw, H - lw, 0, Math.max(0, rb - lw / 2));
      c.lineWidth = lw;
      c.strokeStyle = borderColor;
      c.stroke();
    }
  }

  function kbADrawLabel(c, kk, on) {
    var lab = kk.lab;
    if (!lab || !lab.text) return;
    var pad = lab.pad || 0;
    var fs = lab.size || 12;
    // 标签局部坐标以键的 padding box 为原点，键面坐标系以 border box 为原点 → +2
    stgDrawText(c, {
      x: 2 + lab.x, y: 2 + lab.y, w: lab.w, h: Math.max(fs, lab.h - pad),
      font: lab.font, color: on ? '#ffffff' : lab.color,
      size: fs, lh: lab.lh || fs, nowrap: true
    }, lab.text);
  }

  // 白键侧壁（左 + 前）：按 CSS 盒模型：左壁 19×(h-2)，前壁 w×20（content-box 16+上下 border）
  function kbAWhiteWalls(c, kb, kk, e) {
    var w = kk.w, h = kk.h, s = 1 - 0.02 * e, dy = 4 * e;
    var ox0 = kk.x + w / 2 - s * w / 2;
    var oy0 = kk.y + h / 2 - s * h / 2 + dy;
    var base = kbAOctColor(kk);
    var oL = kbAProj(kb, ox0, oy0 + s * 2, 0);
    c.save();
    c.transform(-kb.zx, -kb.zy, kb.xy * s, kb.yy * s, oL.x, oL.y);
    kbAWall(c, 19, h - 2, 0, base,
      [[0, 'rgba(58,43,63,.30)'], [1, 'rgba(58,43,63,.48)']], false, '#3a2b3f', 2);
    c.restore();
    var oF = kbAProj(kb, ox0, oy0 + s * h, 0);
    c.save();
    c.transform(kb.xx * s, kb.yx * s, -kb.zx, -kb.zy, oF.x, oF.y);
    kbAWall(c, w, 20, 4, base,
      [[0, 'rgba(58,43,63,.10)'], [1, 'rgba(58,43,63,.38)']], true, '#3a2b3f', 2);
    c.restore();
  }

  function kbAWhiteFace(c, kb, kk, e, on) {
    var w = kk.w, h = kk.h, s = 1 - 0.02 * e, dy = 4 * e;
    var ox0 = kk.x + w / 2 - s * w / 2;
    var oy0 = kk.y + h / 2 - s * h / 2 + dy;
    var base = kbAOctColor(kk);
    var oT = kbAProj(kb, ox0, oy0, 0);
    c.save();
    c.transform(kb.xx * s, kb.yx * s, kb.xy * s, kb.yy * s, oT.x, oT.y);
    stgRound(c, 0, 0, w, h, 0, 10);
    c.fillStyle = base;
    c.fill();
    var g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, 'rgba(255,255,255,.85)');
    g.addColorStop(0.22, 'rgba(255,255,255,.85)');
    g.addColorStop(0.46, 'rgba(255,255,255,0)');
    g.addColorStop(0.78, 'rgba(58,43,63,.08)');
    g.addColorStop(1, 'rgba(58,43,63,.16)');
    c.fillStyle = g;
    c.fill();
    // border 2px（底边无 border，前壁顶边会接上）
    stgRound(c, 1, 1, w - 2, h - 1, 0, 9);
    c.lineWidth = 2;
    c.strokeStyle = '#3a2b3f';
    c.stroke();
    kbADrawLabel(c, kk, on);
    c.restore();
  }

  // 黑键床影（按下时平移 z=8，绝对 z=0.4，盖住白键床缝）
  // 几何与页面 CSS .sk 同步：上边只伸出 8px（页面以前 top:-35%，按下时黑键上方会露出一大块黑框）
  function kbADrawSk(c, kb, kk, e) {
    var w = kk.w, h = kk.h, zoff = 12 - 4 * e;
    var cw = w - 4, ch = h - 2;
    var left = 2 - 0.25 * cw, top = 2 - 8;
    var o = kbAProj(kb, kk.x + left, kk.y + top, zoff - 7.6);
    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, e));
    c.transform(kb.xx, kb.yx, kb.xy, kb.yy, o.x, o.y);
    stgRound(c, 0, 0, cw * 1.5, ch * 1.10 + 8, 4, 4);
    c.fillStyle = '#241a28';
    c.fill();
    c.restore();
  }

  // 黑键侧壁：左 16×(h-2)、右 18×(h-2)、前 w×19；裁掉伸到白键床下方（z<0）的部分
  function kbABlackWalls(c, kb, kk, e) {
    var w = kk.w, h = kk.h, zoff = 12 - 4 * e;
    var oL = kbAProj(kb, kk.x, kk.y + 2, zoff);
    c.save();
    c.transform(-kb.zx, -kb.zy, kb.xy, kb.yy, oL.x, oL.y);
    c.beginPath(); c.rect(0, 0, Math.max(0, Math.min(16, zoff)), h - 2); c.clip();
    kbAWall(c, 16, h - 2, 0, '#241a28',
      [[0, '#3a2b3f'], [1, '#241a28']], false, '#241a19', 2);
    c.restore();
    var oR = kbAProj(kb, kk.x + w, kk.y + 2, zoff - 18);
    c.save();
    c.transform(kb.zx, kb.zy, kb.xy, kb.yy, oR.x, oR.y);
    var cutA = Math.max(0, 18 - zoff);
    c.beginPath(); c.rect(cutA, 0, 18 - cutA, h - 2); c.clip();
    kbAWall(c, 18, h - 2, 0, '#241a28',
      [[0, '#241a28'], [1, '#3a2b3f']], false, '#241a19', 2);
    c.restore();
    var oF = kbAProj(kb, kk.x, kk.y + h, zoff);
    c.save();
    c.transform(kb.xx, kb.yx, -kb.zx, -kb.zy, oF.x, oF.y);
    c.beginPath(); c.rect(0, 0, w, Math.max(0, Math.min(19, zoff))); c.clip();
    kbAWall(c, w, 19, 0, '#241a28',
      [[0, '#3a2b3f'], [1, '#1c1420']], true, '#241a19', 2);
    c.restore();
  }

  function kbABlackFace(c, kb, kk, e, on) {
    var w = kk.w, h = kk.h, zoff = 12 - 4 * e;
    var oT = kbAProj(kb, kk.x, kk.y, zoff);
    c.save();
    c.transform(kb.xx, kb.yx, kb.xy, kb.yy, oT.x, oT.y);
    if (on) {
      // 按下：外阴影 0 8px 8px rgba(58,43,63,.40)（阴影在画布空间，按 y 轴投影折成屏幕位移）
      c.shadowColor = 'rgba(58,43,63,.40)';
      c.shadowBlur = 8;
      c.shadowOffsetX = kb.yx * 8;
      c.shadowOffsetY = kb.yy * 8;
    }
    stgRound(c, 0, 0, w, h, 5, 8);
    var g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#5a4034');
    g.addColorStop(0.45, '#3a2b3f');
    g.addColorStop(1, '#241a28');
    c.fillStyle = g;
    c.fill();
    c.shadowColor = 'transparent';
    c.shadowBlur = 0;
    c.shadowOffsetX = 0;
    c.shadowOffsetY = 0;
    // 内部高光 / 按下内阴影
    c.save();
    stgRound(c, 0, 0, w, h, 5, 8);
    c.clip();
    if (on) {
      var gs = c.createLinearGradient(0, 2, 0, 16);
      gs.addColorStop(0, 'rgba(36,24,19,.38)');
      gs.addColorStop(1, 'rgba(36,24,19,0)');
      c.fillStyle = gs;
      c.fillRect(2, 2, w - 4, 14);
      c.fillStyle = 'rgba(0,0,0,.22)';
      c.fillRect(2, h - 7, w - 4, 5);
    } else {
      c.fillStyle = 'rgba(255,233,168,.28)';
      c.fillRect(2, 2, w - 4, 3);
    }
    c.restore();
    stgRound(c, 1, 1, w - 2, h - 1, 4, 7);
    c.lineWidth = 2;
    c.strokeStyle = '#241a19';
    c.stroke();
    kbADrawLabel(c, kk, on);
    c.restore();
  }

  // 样式A 主绘制：同一 z 层的面放一起（侧壁在后、键面在上），避免邻键侧壁压到前键键面
  function stgDrawKeysA(c, scene, t, cur, curColor) {
    var kb = scene.kbA, i, kk, on, e;
    c.save();
    for (i = 0; i < kb.keys.length; i++) {
      kk = kb.keys[i];
      if (kk.black) continue;
      on = !!(cur && cur[kk.m]);
      e = stgKbAPress(kk, on, t);
      kbAWhiteWalls(c, kb, kk, e);
    }
    for (i = 0; i < kb.keys.length; i++) {
      kk = kb.keys[i];
      if (kk.black) continue;
      on = !!(cur && cur[kk.m]);
      e = stgKbAPress(kk, on, t);
      kbAWhiteFace(c, kb, kk, e, on);
    }
    for (i = 0; i < kb.keys.length; i++) {
      kk = kb.keys[i];
      if (!kk.black) continue;
      on = !!(cur && cur[kk.m]);
      e = stgKbAPress(kk, on, t);
      if (e > 0.001) kbADrawSk(c, kb, kk, e);
    }
    for (i = 0; i < kb.keys.length; i++) {
      kk = kb.keys[i];
      if (!kk.black) continue;
      on = !!(cur && cur[kk.m]);
      e = stgKbAPress(kk, on, t);
      kbABlackWalls(c, kb, kk, e);
    }
    for (i = 0; i < kb.keys.length; i++) {
      kk = kb.keys[i];
      if (!kk.black) continue;
      on = !!(cur && cur[kk.m]);
      e = stgKbAPress(kk, on, t);
      kbABlackFace(c, kb, kk, e, on);
    }
    c.restore();
  }

  // 键盘：白键先铺、黑键压在上面，按下色和页面同一套
  function stgDrawKeys(c, scene, t, cur, curColor) {
    if (scene && scene.kbA && scene.kbA.keys && scene.kbA.keys.length) {
      stgDrawKeysA(c, scene, t, cur, curColor);
      return;
    }
    var i, kk;
    c.save();
    for (i = 0; i < scene.keys.length; i++) {
      kk = scene.keys[i];
      if (kk.black) continue;
      var on = !!(cur && cur[kk.m]);
      var dip = dipOf(kk.m, t, kk.h, on);
      c.fillStyle = on ? (curColor[kk.m] || '#2f81f7') : '#ffffff';
      stgRound(c, kk.x, kk.y + dip, kk.w, kk.h - dip, 0, 3);
      c.fill();
      if (kk.lab && kk.lab.text) {
        stgDrawText(c, {
          x: kk.lab.x, y: kk.lab.y, w: kk.lab.w, h: kk.lab.h,
          font: kk.lab.font, color: on ? '#ffffff' : kk.lab.color,
          size: 12, lh: kk.lab.h, nowrap: true
        }, kk.lab.text);
      }
    }
    // 白键分隔线单独一遍、放在所有白键铺完之后：
    // ① 以前是「铺一个键顺带画一条线」，右边那个键的白色圆角会把上一条线的两端压掉一截，
    //    看着就像那条线短了/淡了；② 1.5px 落在小数坐标上，抗锯齿后时粗时细 —— 成片里
    //    就会出现「某一条线跟别的不一样」。这里把 x 取整、宽度固定 2px，每条都一样。
    for (i = 0; i < scene.keys.length; i++) {
      kk = scene.keys[i];
      if (kk.black) continue;
      var onB = !!(cur && cur[kk.m]);
      var dipB = dipOf(kk.m, t, kk.h, onB);
      var sxB = Math.round(kk.x + kk.w) - 2;
      c.fillStyle = '#6f7987';
      c.fillRect(sxB, kk.y + dipB, 2, kk.h - dipB);
    }
    for (i = 0; i < scene.keys.length; i++) {
      kk = scene.keys[i];
      if (!kk.black) continue;
      var on2 = !!(cur && cur[kk.m]);
      var dip2 = dipOf(kk.m, t, kk.h, on2);
      var y2 = kk.y + dip2, h2 = kk.h - dip2;
      stgRound(c, kk.x, y2, kk.w, h2, 3, 3);
      // 页面：黑键 box-shadow 0 2px 3px rgba(0,0,0,.45)（按下时 0 1px 2px .4）
      c.shadowColor = on2 ? 'rgba(0,0,0,.40)' : 'rgba(0,0,0,.45)';
      c.shadowBlur = on2 ? 2 : 3;
      c.shadowOffsetY = on2 ? 1 : 2;
      if (on2) {
        c.fillStyle = curColor[kk.m] || '#2f81f7';
      } else {
        var g = c.createLinearGradient(0, y2, 0, y2 + h2);
        g.addColorStop(0, '#3b3b3b');
        g.addColorStop(0.14, '#1d1d1d');
        g.addColorStop(0.7, '#101010');
        g.addColorStop(1, '#060606');
        c.fillStyle = g;
      }
      c.fill();
      c.shadowColor = 'transparent';
      c.shadowBlur = 0;
      c.shadowOffsetY = 0;
      if (kk.lab && kk.lab.text) {
        stgDrawText(c, {
          x: kk.lab.x, y: kk.lab.y, w: kk.lab.w, h: kk.lab.h,
          font: kk.lab.font, color: on2 ? '#ffffff' : kk.lab.color,
          size: 12, lh: kk.lab.h, nowrap: true
        }, kk.lab.text);
      }
    }
    c.restore();
  }

  // 音高行：键盘上方的音名，只画正在响的（cur 里有才画），时机与音符一致
  var PR_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  function prNoteName(m) { return PR_NAMES[m % 12] + (Math.floor(m / 12) - 1); }
  function stgDrawPitchRow(c, scene, cur) {
    var pr = scene && scene.pitchRow;
    if (!pr || !pr.items || !pr.items.length || !scene.board) return;
    var fs = pr.size || 12;
    var boxH = Math.max(8, Math.round(fs * 1.25));
    var y = scene.board.y - 4 - boxH;   // 贴在键盘底板上沿上方，和页面行位置一致
    var wBox = fs * 3;
    for (var i = 0; i < pr.items.length; i++) {
      var it = pr.items[i];
      if (!cur || !cur[it.m]) continue;
      stgDrawText(c, {
        x: it.cx - wBox / 2, y: y, w: wBox, h: boxH,
        font: pr.font, color: pr.color, size: fs, lh: boxH, nowrap: true
      }, prNoteName(it.m));
    }
  }

  function stgRenderFrame(c, scene, t, cur, curColor) {
    var k = scene.k || 1;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    if (sheetPaper()) sheetFill(c, 0, 0, scene.W, scene.H);   // 页面选了纸面：整画布铺一张连续纸面（与页面 .stage 同源同 cover）
    else {
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, scene.W, scene.H);
    }
    c.save();
    c.scale(k, k);

    var i;
    for (i = 0; i < scene.head.length; i++) stgDrawText(c, scene.head[i], scene.head[i].text);

    if (scene.bar) {
      var bb = scene.bar;
      c.fillStyle = bb.track;
      c.fillRect(bb.x, bb.y, bb.w, bb.h);
      var ratio = scene.dur > 0 ? Math.max(0, Math.min(1, t / scene.dur)) : 0;
      if (ratio > 0.001) {
        var g = c.createLinearGradient(bb.x, 0, bb.x + bb.w, 0);
        g.addColorStop(0, '#2f81f7');
        g.addColorStop(1, '#7ee787');
        c.fillStyle = g;
        c.fillRect(bb.x, bb.y, Math.max(1, bb.w * ratio), bb.h);
      }
    }

    stgDrawScore(c, scene, t, cur || {}, curColor || {});
    // 键盘底板（深色面板）：白键要浮在深色底上，页面就是这样的
    if (scene.board) {
      var bdb = scene.board;
      if (bdb.bdTop > 0) {
        c.fillStyle = bdb.bdColor;
        c.fillRect(bdb.x, bdb.y, bdb.w, bdb.bdTop);
      }
      c.fillStyle = bdb.bg;
      c.fillRect(bdb.x, bdb.y + bdb.bdTop, bdb.w, Math.max(0, bdb.h - bdb.bdTop));
    }
    stgDrawKeys(c, scene, t, cur || {}, curColor || {});
    stgDrawPitchRow(c, scene, cur || {});
    if (scene.caption && scene.caption.text) stgDrawText(c, scene.caption, scene.caption.text);

    c.restore();
  }

  // ---------------- 录制主流程 ----------------
  // 每帧：先重画舞台，再按「播放时间 / 1fps」刻度把画布帧喂给编码器（CFR，
  // 掉帧只会让画面重复，不会让成片变短，也和实时录下来的音频天然对齐）
  // 重测出来的版面是否可信：录制中途重测时页面可能正处在「换行/重排」的瞬间，
  // 那一下量到的行高会塌、甚至几行量成同一个位置（成片里表现为多行谱面叠在一起）。
  // 不可信就保留旧版面，宁可差 1~2px 也不要画花。

  function stgSceneOk(sc) {
    if (!sc || !sc.parts || !sc.parts.length || !sc.keys || !sc.keys.length) return false;
    if (!(sc.wrap && sc.wrap.h > 200)) return false;
    var prev = -1e9;
    for (var i = 0; i < sc.parts.length; i++) {
      var p = sc.parts[i];
      if (!p || !p.staff || !p.jp) return false;
      if (!(p.staff.h > 20) || !(p.jp.w > 100) || !(p.jp.h > 12)) return false;
      if (!(p.jp.y > prev)) return false;   // 每行位置必须递增，重复说明量歪了
      prev = p.jp.y;
    }
    return true;
  }

  function stgTick(t, cur, curColor) {
    var st = STG;
    if (!st || !st.on) return;

    if (document.hidden || document.visibilityState === 'hidden') {
      // 后台标签页会被浏览器节流（rAF 停掉），画面和声音都会断——直接判失败，
      // 别上传一个「半截」的成片
      st.abort = '录制页被切到后台了（浏览器会暂停动画帧），请把录制页放在最前面重试';
      stgFinish(false, st.abort);
      return;
    }

    if (st.startT === null) st.startT = Math.min(0, t);
    st.lastT = t;

    // 版面在「曲目载入完成 / 字体就绪 / 切平台 / 抬头长高」之后还会再变（谱面抬头从 1 行长到
    // 4 行时，下面的谱面窗口与键盘会整体下移 40px）。用 ResizeObserver 盯着抬头、键盘底板和
    // 舞台，一有尺寸变化就重测一次，保证成片里的键盘位置/高度跟播放页面完全一致。
    if (st.frames === 0 || st.frames === 5) {
      st.geomDirty = false;
      st.lastGeomAt = st.frames;
      try {
        var sc2 = stgMeasure(st.W, st.H, st.fps);
        if (stgSceneOk(sc2)) st.scene = sc2;
      } catch (eRM) { }
    }

    stgSceneDyn(st.scene);
    stgRenderFrame(st.ctx, st.scene, t, cur, curColor);

    var ts = t - st.startT;
    var step = 1 / st.fps;
    var guard = 0;
    while (st.nextT <= ts + 1e-4 && guard++ < 6) {
      try {
        var frame = new VideoFrame(st.canvas, {
          timestamp: Math.round(st.nextT * 1e6),
          duration: Math.round(step * 1e6)
        });
        mp4.venc.encode(frame, { keyFrame: (st.frames % Math.max(1, st.fps * 2) === 0) });
        frame.close();
        st.frames++;
      } catch (e) {
        st.encodeErr = '编码失败：' + (e && e.message ? e.message : e);
        break;
      }
      st.nextT += step;
    }

    if (st.onProgress && (st.frames % 5 === 0)) {
      try { st.onProgress(t, st.scene.dur || total, st.frames); } catch (eP) { }
    }
  }

  function stgFinish(keep, reason) {
    var st = STG;
    if (!st || !st.on) return;
    st.on = false;
    if (st.ro) { try { st.ro.disconnect(); } catch (eRO2) { } st.ro = null; }
    stopPcmCapture();
    if (playing) { try { togglePlay(); } catch (ePl) { } }
    try { jpClearAll(); } catch (eJC3) { }   // 成片收尾时别让最后一组简谱一直亮着
    try { stgJpMask(false); } catch (eJM) { } // 录制结束，把简谱高亮方块还给页面

    var done = function (blob, err) {
      mp4.on = false;
      mp4.muxer = null; mp4.venc = null; mp4.aenc = null;
      exporting = false;
      if (STG === st) STG = null;
      var msg = err ? (err.message || String(err)) : '';
      if (msg) { try { console.warn('[录制] ' + msg); } catch (eW) { } }
      if (st.resolve) {
        if (err) st.reject(err); else st.resolve(blob);
      }
    };

    if (!keep) { done(null, new Error(reason || '录制已取消')); return; }

    var fin = function () {
      try {
        mp4.muxer.finalize();
        var buf = mp4.muxer.target.buffer;
        if (!buf || !buf.byteLength) {
          throw new Error(reason || ('没有录到画面' + (mp4.err ? ('：' + mp4.err) : '')));
        }
        done(new Blob([buf], { type: 'video/mp4' }));
      } catch (e) {
        done(null, new Error(reason || ('封装 MP4 失败：' + (e && e.message ? e.message : e) + (mp4.err ? ('（' + mp4.err + '）') : '') + (mp4.vencErr ? ('[venc ' + mp4.vencErr + ']') : '') + (mp4.encErr ? ('[enc ' + mp4.encErr + ']') : '') + (mp4.meta0 ? ('[meta0 ' + mp4.meta0 + ']') : ''))));
      }
    };

    var f1 = mp4.venc ? mp4.venc.flush().catch(function () { }) : Promise.resolve();
    f1.then(function () { return encodeCapturedAudio(); })
      .then(function () { return mp4.aenc ? mp4.aenc.flush().catch(function () { }) : null; })
      .then(fin)
      .catch(function (e2) { done(null, e2); });
  }

  // 录制期间把页面自带的简谱高亮方块整批藏起来：
  // ① 栅格化（shootJianpu）时它们只要还亮着就会被当成「本来就有颜色」烤进位图，
  //    成片里就会永远留着一堆彩块；② 画布上的高亮由 stgDrawScore 自己画，不需要它们显形。
  // visibility:hidden 不改布局，getBoundingClientRect / offsetTop 仍然可量。
  function stgJpMask(on) {
    var id = 'kb-jp-mask';
    var el = document.getElementById(id);
    if (on) {
      if (el) return;
      el = document.createElement('style');
      el.id = id;
      el.textContent = '#svgHost .SparksNMN-notehl{visibility:hidden !important;opacity:0 !important;filter:none !important}';
      document.head.appendChild(el);
    } else if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }

  // 开始录制：opt = { W, H, fps, audio, onProgress }，返回 Promise<Blob(MP4)>
  function recordStage(opt) {
    opt = opt || {};
    return new Promise(function (resolve, reject) {
      if (STG && STG.on) { reject(new Error('已经在录制了')); return; }
      if (!notes.length) { reject(new Error('还没有载入曲目')); return; }
      if (!window.VideoEncoder || !window.VideoFrame || !window.Mp4Muxer) {
        reject(new Error('当前浏览器不支持 WebCodecs，请用 Chrome / Edge 94 以上'));
        return;
      }
      var W = ((opt.W | 0) || 1080) & ~1;
      var H = ((opt.H | 0) || 1920) & ~1;
      var fps = Math.max(1, Math.min(60, (opt.fps | 0) || 30));
      // Chrome 的 WebCodecs H.264 编码器最高只吃 30fps（1080p60 一律 init 失败），
      // 所以这里按 30 编码，60fps 由服务端用 ffmpeg 重新计时成片
      // 60fps 走 VP9 编码（H.264 编码器不支持 60fps）

      ensureAudio();
      var go = function () {
        // 注意：录制期间不要遮罩简谱高亮方块 —— 画布是按「页面可见」镜像的，藏了就等于没高亮。
        shootScore(function () {
          var scene;
          try { scene = stgMeasure(W, H, fps); }
          catch (eM) { reject(new Error('量版面失败：' + (eM && eM.message ? eM.message : eM))); return; }
          if (!scene) { reject(new Error('舞台尺寸为 0，无法录制')); return; }
          if (!scene.parts.length) { reject(new Error('谱面还没渲染出来，无法录制')); return; }
          // 舞台必须就是 W×H（录制页用 body.rec-mode 把 .stage 钉成 1080×1920）。
          // 在普通标签页里「就地录制」时舞台只有窗口那么大，位图会被放大成模糊，
          // 版面比例也不对，所以宁可报错让用户改用新页面录制。
          if (Math.abs(scene.k - 1) > 0.02) {
            reject(new Error('录制舞台宽 ' + Math.round(W / scene.k) + 'px，不是 ' + W + '×' + H +
              ' 的版面；请点「导出视频」让浏览器新开一个录制页来录'));
            return;
          }

          var s = { W: W, H: H, fps: fps };
          if (!mp4InitFor(s, !!opt.audio)) {
            var err = mp4.err || '编码器初始化失败';
            mp4.on = false;
            reject(new Error(err));
            return;
          }

          var cv = document.createElement('canvas');
          cv.width = W;
          cv.height = H;
          var ctx = cv.getContext('2d', { alpha: false });

          var st = {
            on: true, fps: fps, canvas: cv, ctx: ctx, scene: scene,
            nextT: 0, frames: 0, startT: null, lastT: 0,
            geomDirty: false, ro: null,
            onProgress: opt.onProgress || null,
            resolve: resolve, reject: reject, abort: '', encodeErr: ''
          };
          STG = st;
          exporting = true;

          try {
            if (window.ResizeObserver) {
              st.ro = new ResizeObserver(function () { st.geomDirty = true; });
              var stgEl = stgStageEl();
              if (stgEl) st.ro.observe(stgEl);
              var hdEl = document.getElementById('scoreHead');
              if (hdEl) st.ro.observe(hdEl);
              var bdEl = document.getElementById('board');
              if (bdEl) st.ro.observe(bdEl);
              var wrEl = wrapEl();
              if (wrEl) st.ro.observe(wrEl);
            }
          } catch (eRO) { st.ro = null; }

          try { renderScoreHead(); } catch (eH) { }
          try { restart(); } catch (eR) { }

          stgRenderFrame(ctx, scene, 0, {}, {});
          startPcmCapture(0);
          togglePlay();
        });
      };

      if (ac && ac.state === 'suspended') {
        ac.resume().then(go).catch(go);
      } else {
        go();
      }
    });
  }

  // 页面暴露给「导出数据 JS」按钮 / 独立播放页用
  // ============ 离线逐帧渲染 + 编码（方案 C） ============
  // 与「实时播放」解耦：t 由 i/fps 算出，逐帧把 1080×1920 画到 canvas 再编码；
  // 音频用 OfflineAudioContext 一次性合成。好处：
  //   · 帧数精确（N = round(总时长 × fps)），不会掉帧
  //   · 不受标签页后台节流影响，不再有「切到后台就失败」
  //   · 时间戳直接由 i 算出，音画严格对齐
  // 代价：必须把「按播放时间推进的可视状态」自己跑一遍（stgOfflineStep）。

  // 把 tick() 里与时间相关的可视状态推进抄一份（指针单调，结果确定）：
  // 谱面框/简谱高亮 → 新按下的音符 → 活动表 → 键盘按下色/位移 → 进度条/时间 → 字幕
  function stgOfflineStep(t) {
    var i, n, m, el;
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
      } catch (eFb) { }
    }
    while (visPtr < notes.length && notes[visPtr].time <= t) {
      n = notes[visPtr++];
      n.__mi = visPtr - 1;
      lastStart[n.midi] = n.time;
      active.push(n);
      recentOn.push(n);
    }
    for (i = active.length - 1; i >= 0; i--) {
      if (t >= active[i].time + active[i].dur) active.splice(i, 1);
    }
    for (i = recentOn.length - 1; i >= 0; i--) {
      if (t - recentOn[i].time > 0.2) recentOn.splice(i, 1);
    }
    var cur = {}, curColor = {};
    for (i = 0; i < active.length; i++) {
      cur[active[i].midi] = 1;
      curColor[active[i].midi] = colorOf(active[i]);
    }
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
    try {
      var pg = total > 0 ? Math.min(1, Math.max(0, t / total)) : 0;
      if (barfill) barfill.style.width = (pg * 100).toFixed(2) + '%';
      if (timeEl) timeEl.textContent = fmt(Math.min(t, total)) + ' / ' + fmt(total);
    } catch (ePg) { }
    try { if (typeof updateCaption === 'function') updateCaption(t); } catch (eCp) { }
    return { cur: cur, curColor: curColor };
  }

  // 用 OfflineAudioContext 把整首曲子离线合成成 PCM，塞给 mp4.chunks（encodeCapturedAudio 认这个格式）
  function stgOfflineAudio(durSec) {
    return new Promise(function (resolve) {
      var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OAC || !notes.length) { resolve(false); return; }
      var sr = 48000;
      var totalFrames = Math.max(1, Math.ceil((durSec + 0.8) * sr));
      var oac = null;
      try { oac = new OAC(2, totalFrames, sr); } catch (eOac) { resolve(false); return; }
      var oldAc = ac, oldMaster = master, oldWave = pianoWave, oldNodes = nodes;
      var restore = function () {
        ac = oldAc; master = oldMaster; pianoWave = oldWave; nodes = oldNodes;
      };
      var ok = true;
      try {
        ac = oac;
        master = oac.createGain();
        master.connect(oac.destination);
        pianoWave = null;
        try {
          pianoWave = oac.createPeriodicWave(
            new Float32Array([0, 1, 0.45, 0.22, 0.11, 0.05]), new Float32Array(6));
        } catch (eW) { pianoWave = null; }
        nodes = [];
        for (var i = 0; i < notes.length; i++) playNote(notes[i], 0.15 + notes[i].time);
      } catch (eSch) { ok = false; }
      var pr = null;
      try { pr = ok ? oac.startRendering() : null; } catch (eStart) { pr = null; }
      if (!pr) { restore(); resolve(false); return; }
      pr.then(function (buf) {
        restore();
        try {
          var L = buf.getChannelData(0);
          var R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
          mp4.chunks = [new Float32Array(L), new Float32Array(R)];
          mp4.frames = L.length;
          resolve(true);
        } catch (eBuf) { resolve(false); }
      })['catch'](function () { restore(); resolve(false); });
    });
  }

  // 离线录制主流程（替代 recordStage 的实时版本）
  function recordStageOffline(opt) {
    opt = opt || {};
    return new Promise(function (resolve, reject) {
      if (STG && STG.on) { reject(new Error('已经在录制了')); return; }
      if (!notes.length) { reject(new Error('还没有载入曲目')); return; }
      if (!window.VideoEncoder || !window.VideoFrame || !window.Mp4Muxer) {
        reject(new Error('当前浏览器不支持 WebCodecs，请用 Chrome / Edge 94 以上'));
        return;
      }
      var W = ((opt.W | 0) || 1080) & ~1;
      var H = ((opt.H | 0) || 1920) & ~1;
      var fps = Math.max(1, Math.min(60, (opt.fps | 0) || 30));
      // Chrome 的 WebCodecs H.264 编码器最高只吃 30fps（1080p60 一律 init 失败），
      // 所以这里按 30 编码，60fps 由服务端用 ffmpeg 重新计时成片
      // 60fps 走 VP9 编码（H.264 编码器不支持 60fps）
      try { ensureAudio(); } catch (eAu) { }
      shootScore(function () {
        var scene = null;
        try { scene = stgMeasure(W, H, fps); } catch (eM) {
          reject(new Error('量版面失败：' + ((eM && eM.message) || eM))); return;
        }
        if (!scene) { reject(new Error('舞台尺寸为 0，无法录制')); return; }
        if (!scene.parts.length) { reject(new Error('谱面还没渲染出来，无法录制')); return; }
        if (Math.abs(scene.k - 1) > 0.02) {
          reject(new Error('录制舞台宽 ' + Math.round(W / scene.k) + 'px，不是 ' + W + '×' + H +
            ' 的版面；请点「导出视频」让浏览器新开一个录制页来录'));
          return;
        }
        if (!mp4InitFor({ W: W, H: H, fps: fps }, !!opt.audio)) {
          var er0 = mp4.err || '编码器初始化失败';
          mp4.on = false;
          reject(new Error(er0));
          return;
        }
        var cv = document.createElement('canvas');
        cv.width = W; cv.height = H;
        var ctx = cv.getContext('2d', { alpha: false });

        var dur = Math.max(0.1, Number(total) || 0);
        var N = Math.max(1, Math.round(dur * fps));
        var stepUs = 1e6 / fps;

        // 复位播放/高亮/按键状态，保证从 t=0 开始、指针从 0 走
        try { if (playing) togglePlay(); } catch (eTp) { }
        try { restart(); } catch (eRs) { }
        try { clearHighlights(); } catch (eCh) { }
        visPtr = 0; schedPtr = 0; active = []; recentOn = []; prevOn = {};

        var st = {
          on: true, offline: true, fps: fps, W: W, H: H,
          canvas: cv, ctx: ctx, scene: scene, frames: 0, lastT: 0,
          offCancel: false, offFinishNow: false, resolve: resolve, reject: reject
        };
        STG = st;
        exporting = true;

        var prep = opt.audio ? stgOfflineAudio(dur) : Promise.resolve(false);
        prep.then(function (audioOk) {
          var i = 0;
          var finish = function (canceled) {
            if (st.settled) return;
            st.settled = true;
            var st2 = STG;
            if (st2 !== st) return;
            var trace = [];
            var chain = Promise.resolve();
            chain = chain.then(function () {
              trace.push('venc-flush-start:' + (mp4.venc ? mp4.venc.encodeQueueSize : '-'));
              return mp4.venc.flush();
            })['catch'](function (e) { trace.push('venc-flush-err:' + ((e && e.message) || e)); });
            if (audioOk && !canceled) {
              chain = chain.then(function () {
                trace.push('audio-start:' + mp4.frames);
                return encodeCapturedAudio();
              })['catch'](function (e) { trace.push('audio-err:' + ((e && e.message) || e)); });
            }
            var guard = new Promise(function (res) { setTimeout(function () { trace.push('timeout'); res(); }, 120000); });
            Promise.race([chain, guard]).then(function () {
              var blob = null, err = null;
              try {
                if (canceled) { err = new Error('录制已取消'); }
                else {
                  mp4.muxer.finalize();
                  var buf = mp4.muxer.target.buffer;
                  if (!buf || !buf.byteLength) {
                    err = new Error('没有录到画面' + (mp4.err ? ('：' + mp4.err) : ''));
                  } else {
                    blob = new Blob([buf], { type: 'video/mp4' });
                  }
                }
              } catch (eFin) {
                err = new Error('封装 MP4 失败：' + ((eFin && eFin.message) || eFin) + (mp4.err ? ('（' + mp4.err + '）') : '') + (mp4.vencErr ? ('[venc ' + mp4.vencErr + ']') : '') + (mp4.encErr ? ('[enc ' + mp4.encErr + ']') : '') + (mp4.meta0 ? ('[meta0 ' + mp4.meta0 + ']') : '') + (trace.length ? ('[trace ' + trace.join('|') + ']') : ''));
              }
              mp4.on = false;
              mp4.muxer = null; mp4.venc = null; mp4.aenc = null;
              exporting = false;
              if (STG === st2) STG = null;
              if (err) { st.reject(err); return; }
              try { blob.__info = { frames: i, dur: dur, fps: fps, audio: !!audioOk, offline: true }; } catch (eBI) { }
              st.resolve(blob);
            });
          };

          var now = function () { return (window.performance && performance.now) ? performance.now() : Date.now(); };
          // 等编码器消化队列（关键：不等就会把 2885 帧全塞进队列，最后 flush() 永远等不到）
          var waitQueue = function (maxQ) {
            return new Promise(function (res) {
              var spin = function () {
                if (st.settled) { res(false); return; }
                if (STG !== st || !st.on) { res(false); return; }
                var q = 0;
                try { q = mp4.venc ? (mp4.venc.encodeQueueSize || 0) : 0; } catch (eQ0) { q = 0; }
                if (q <= maxQ) { res(true); return; }
                setTimeout(spin, 6);
              };
              spin();
            });
          };

          var slice = function () {
            if (st.settled) return;
            try {
              if (STG !== st) {
                st.settled = true; st.reject(new Error('录制会话被替换')); return;
              }
              if (!st.on) return;
              if (st.offCancel) { st.on = false; finish(true); return; }
              var t0 = now();
              while (i < N) {
                var t = i / fps;
                var cc = stgOfflineStep(t);
                try { stgSceneDyn(scene); } catch (eDyn) { }
                stgRenderFrame(ctx, scene, t, cc.cur, cc.curColor);
                try {
                  var frame = new VideoFrame(cv, {
                    timestamp: Math.round(i * stepUs),
                    duration: Math.round(stepUs)
                  });
                  mp4.venc.encode(frame, { keyFrame: (i % Math.max(1, fps * 2) === 0) });
                  frame.close();
                } catch (eEnc) {
                  if (!mp4.encErr) mp4.encErr = '编码失败：' + ((eEnc && eEnc.message) || eEnc);
                }
                st.frames = i + 1;
                st.lastT = t;
                i++;
                if (opt.onProgress && (i % 12 === 0)) {
                  try { opt.onProgress(t, dur, i); } catch (eCb) { }
                }
                var qn = 0;
                try { qn = mp4.venc.encodeQueueSize || 0; } catch (eQ1) { qn = 0; }
                if (qn > 20) break;
                if (now() - t0 > 40) break;
              }
              if (st.offFinishNow && i < N) { st.on = false; finish(false); return; }
              if (i >= N) { st.on = false; finish(false); return; }
              waitQueue(6).then(function (alive) {
                if (!alive || st.settled) return;
                setTimeout(slice, 0);
              });
            } catch (eLoop) {
              st.settled = true;
              st.on = false;
              try { mp4.on = false; mp4.muxer = null; mp4.venc = null; mp4.aenc = null; } catch (eQ9) { }
              exporting = false;
              if (STG === st) STG = null;
              st.reject(new Error('渲染循环异常：' + ((eLoop && eLoop.message) || eLoop)));
            }
          };
          slice();
        });
      });
    });
  }

  window.KeyboardPlayer = {
    format: DATA_FORMAT,
    version: DATA_VERSION,
    hasSong: function () { return notes.length > 0; },
    collect: collectSongData,
    exportData: function (opts) {
      var out = exportSongFile(opts);
      return out ? out.data : null;
    },
    exportDataString: function (opts) {
      var out = exportSongFile(opts);
      return out ? out.js : null;
    },
    download: downloadSongFile,
    loadData: loadSongData,
    // 谱面缩放：getZoom() 拿当前比例（0.25~1.4），setZoom(±0.08) 调一档
    getZoom: function () { return flowZoom; },
    setZoom: changeZoom,
    // 作品信息（显示在标题下面那行，例如「原神 · 璃月」）；留空就隐藏
    setWork: function (v) { setWorkLabel(v); },
    getWork: function () { return headEdits.sub || ''; },
    // 手动改标题 / 副标题 / 谱面信息（和左侧「作品信息」按钮的弹窗同一套存储）
    openHeadEditor: openHeadEditor,
    // 键盘上下位置（本页面单独记）：setBoardLift(px) 直接定，nudgeBoardLift(±px) 微调
    setBoardLift: setBoardLift,
    // 合并页（一个文件多个平台）：换存储命名空间，并重新读该平台的存档与默认值
    setPageNamespace: function (ns) {
      window.KB_PAGE_NS = String(ns == null ? '' : ns).trim();
      reloadPerPage();
    },
    reloadPerPage: reloadPerPage,
    // 曲名（没被「作品信息」改过的自动标题），给导出服务找歌曲文件夹用
    songTitle: autoHeadTitle,
    // 导出视频：stopExport(true) = 立刻结束并保存，stopExport(false) = 放弃
    stopExport: stopExport,
    // 录音：audioTap(true) 拿 MediaStream（期间静音），audioTap(false) 复原
    audioTap: audioTap,
    getBoardLift: function () {
      var bd = document.getElementById('board');
      var h = bd ? (bd.getBoundingClientRect().height || 0) : 0;
      return Math.round(liftTarget(h));
    },
    nudgeBoardLift: nudgeBoardLift,
    // 外部把歌曲文件发过来时用：files = File[]（.mid/.xml/.svg/简谱 .js 混合也行）
    // 录制页走这里：不再覆盖页面已经记住的快照
    loadFiles: function (files) { return loadImportedFiles(files, { snapshot: false }); },
    // 页面记住的导入文件（IndexedDB 快照）：录制页据此加载同一批谱面
    importedFiles: function () { return kbfFiles(); },
    importedInfo: function () { return kbfInfo(); },
    forgetImported: function () { return kbfClear(); },
    // 把一批文件记进浏览器快照（导入文件夹时会自动记；这个给外部/调试手动补一次）
    rememberFiles: function (files) { return kbfSave(files || []); },
    // 舞台录制（不需要屏幕共享）：recordStage({W,H,fps,audio,onProgress}) → Promise<Blob>；
    // 录的是舞台上真实渲染的内容，逐帧重画到指定分辨率的画布，再编成 MP4
    recordStage: recordStage,
    recordStageOffline: recordStageOffline,
    recordStop: function (keep) {
      if (!STG || !STG.on) return;
      // 离线录制：不是「立刻收尾」，只是打个标记，让渲染循环自己收（否则会拆掉正在用的编码器）
      if (STG.offline) { if (keep) STG.offFinishNow = true; else STG.offCancel = true; return; }
      stgFinish(!!keep);
    },
    recordState: function () {
      if (!STG || !STG.on) return null;
      return { t: STG.lastT || 0, dur: total, frames: STG.frames, fps: STG.fps };
    },
    // 音频上下文状态：'running' 表示已经解除「必须点一下才出声」的限制
    audioState: function () { return ac ? String(ac.state || '') : ''; },
    // 点击谱面定位 / 程序化定位（暂停态）：si = MusicXML 音符下标（0 基）；g = 组号。
    // 定位后点「播放」即从该处续播。
    seekToNote: seekToScoreIndex,
    seekToGroup: function (g) { return seekToGroup(g); },
    seekState: function () {
      var midis = [];
      if (gPtr >= 0 && GROUPS && GROUPS.list[gPtr] && score && score.notes) {
        var ms = GROUPS.list[gPtr].members, seen = {};
        for (var i = 0; i < ms.length; i++) {
          var r = score.notes[ms[i]];
          if (r && typeof r.halfTone === 'number' && !seen[r.halfTone]) { seen[r.halfTone] = 1; midis.push(r.halfTone); }
        }
      }
      return {
        playing: playing,
        time: (playing && ac && startTime > 0) ? Math.max(0, ac.currentTime - startTime) : playFromTime,
        from: playFromTime,
        group: gPtr,
        groups: GROUPS ? GROUPS.list.length : 0,
        measure: (gPtr >= 0 && GROUPS && GROUPS.list[gPtr]) ? GROUPS.list[gPtr].measure + 1 : 0,
        total: total,
        groupMidis: midis.sort(function (a, b) { return a - b; })
      };
    },
    // 供外部校验：取某音符的屏幕位置（五线谱符头中心 / 简谱锚点块中心），用于模拟点击
    noteRect: function (si) {
      var k = svgIndexOfScore(si);
      var out = { si: si, k: k, svg: null, jp: null };
      if (k >= 0 && svgFlat[k] && svgFlat[k].el) {
        var r = svgFlat[k].el.getBoundingClientRect();
        out.svg = { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      }
      var b = blockOfScore(si);
      if (b >= 0 && blocks[b] && blocks[b].jp2 && blocks[b].jp2.bySi) {
        var an = blocks[b].jp2.bySi[si];
        if (an && an.el) {
          var r2 = an.el.getBoundingClientRect();
          out.jp = { x: r2.left + r2.width / 2, y: r2.top + r2.height / 2, w: r2.width, h: r2.height };
        }
      }
      return out;
    },
    // 把「作品信息」的抬头原样导出一份：导出时随请求发给服务端，录制页拿到后再套上去。
    // （编辑页和录制页可能不同源 —— 比如页面是 file:// 打开的、录制页是 http://127.0.0.1:8227/ ——
    //   localStorage 不互通，光靠存档录制页看不到集合/副标题/字号）
    headPayload: function () {
      var e = headEdits.songs[headSongKey()] || {};
      return {
        title: String(e.title || ''),
        sub: String(headEdits.sub || ''),
        col: String(e.col || ''),
        meta: String(e.meta || ''),
        sizeTitle: headSizes.title || 0,
        sizeSub: headSizes.sub || 0
      };
    },
    applyHeadPayload: function (p) {
      p = p || {};
      if (p.title !== undefined || p.meta !== undefined || p.col !== undefined || p.sub !== undefined) {
        KeyboardPlayer.setHead({ title: p.title, meta: p.meta, col: p.col, sub: p.sub });
      }
      setHeadSizes(p.sizeTitle, p.sizeSub);
      saveHeadEdits();
      try { renderScoreHead(); } catch (eHP) { }
    },
    // 版面上的可调项（琴键高 / 键盘上移 / 谱面缩放）：
    // 编辑页（多半 540 宽）和录制页（1080 宽）不是同一块画布，所以只传「跟版面成比例」的值 ——
    // 琴键高按 1080 宽的 px 记（本来就是这个口径），上移传「占舞台宽的比例」，缩传倍数。
    uiPayload: function () {
      var st = document.querySelector('.stage');
      var w = (st && st.clientWidth) || 540;
      var lift = 0;
      try {
        lift = parseFloat(getComputedStyle(st).getPropertyValue('--kb-lift')) || 0;
      } catch (eU1) { }
      return {
        keyH: Math.round(keyHPref()),
        liftRatio: Math.round((lift / w) * 100000) / 100000,
        zoom: Math.round(flowZoom * 1000) / 1000
      };
    },
    applyUiPayload: function (p) {
      if (!p) return;
      var st = document.querySelector('.stage');
      var w = (st && st.clientWidth) || 0;
      if (p.keyH) { try { setKeyH(p.keyH); } catch (eU2) { } }
      if (p.liftRatio != null) {
        try { setBoardLiftRatio(p.liftRatio); } catch (eU3) { }
      }
      if (p.zoom) {
        var d = p.zoom - flowZoom;
        if (Math.abs(d) > 0.005) { try { changeZoom(d); } catch (eU4) { } }
      }
      // 舞台可能还没切成 rec-mode 的 1080 宽，宽了一点点之后再同步一次（按比例算，不会漂）
      setTimeout(function () { try { syncBoardLift(); } catch (eU5) { } }, 150);
    },
    // 底部字幕（文字 + 距底边）也跟着导出走：编辑页可能是 file:// 打开的，录制页读不到它的
    // localStorage，不传就会录成「没有字幕」或者平台默认词
    captionPayload: function () {
      return {
        text: captionLines.join('\n'),
        offset: (captionOffset == null) ? null : captionOffset
      };
    },
    applyCaptionPayload: function (p) {
      if (!p) return;
      // 只铺到内存里，不写 localStorage：录制页不该改掉编辑页存的那一份
      captionLines = normalizeCaptionLines(p.text || '');
      var off = p.offset;
      if (off === '' || off == null) captionOffset = null;
      else if (isFinite(parseFloat(off))) captionOffset = Math.max(0, Math.min(400, parseFloat(off)));
      captionLastIdx = -2;
      applyCaptionStyle();
      updateCaption(captionNow());
    },
    setHead: function (o) {
      o = o || {};
      if (o.sub !== undefined) headEdits.sub = String(o.sub || '').trim();
      var key = headSongKey(), cur = headEdits.songs[key] || {};
      if (o.title !== undefined) { if (String(o.title || '').trim()) cur.title = String(o.title).trim(); else delete cur.title; }
      if (o.meta !== undefined) { if (String(o.meta || '').trim()) cur.meta = String(o.meta).trim(); else delete cur.meta; }
      if (o.col !== undefined) { if (String(o.col || '').trim()) cur.col = String(o.col).trim(); else delete cur.col; }
      if (cur.title || cur.meta || cur.col) headEdits.songs[key] = cur; else delete headEdits.songs[key];
      saveHeadEdits();
      renderScoreHead();
    }
  };

  if (dataBtn) {
    dataBtn.addEventListener('click', function () { downloadSongFile(); });
    dataBtn.disabled = !notes.length;
  }

  // 谱面信息：载入上次填的 + 左侧栏按钮打开编辑弹窗（标题 / 副标题 / 谱面信息）
  loadHeadEdits();
  loadHeadTop();
  loadCaption();
  try { renderScoreHead(); } catch (eW) { }
  (function wireWorkBtn() {
    var btn = document.getElementById('workBtn');
    if (!btn) return;
    btn.addEventListener('click', function () { openHeadEditor(); });
  })();

  // 底部字幕按钮
  (function wireCaptionBtn() {
    var btn = document.getElementById('captionBtn');
    if (!btn || !btn.addEventListener) return;
    btn.addEventListener('click', function () { openCaptionEditor(); });
  })();

  // 标题与顶部的距离：左侧「标题距顶」按钮，填 px
  (function wireHeadTopBtn() {
    var btn = document.getElementById('headTopBtn');
    if (!btn || !btn.addEventListener) return;
    btn.addEventListener('click', function () {
      var v = window.prompt('标题与顶部的距离（px，0 ~ 300；默认 10）', String(headTopPx()));
      if (v === null) return;
      setHeadTop(v);
      try { console.log('[标题] 距顶 ' + headTopPx() + 'px'); } catch (e) { }
    });
  })();

  function openHeadEditor() {
    var m = ensureHeadModal();
    var e = headEdits.songs[headSongKey()] || {};
    var tIn = document.getElementById('headTitleIn');
    var cIn = document.getElementById('headColIn');
    var sIn = document.getElementById('headSubIn');
    var mIn = document.getElementById('headMetaIn');
    if (!tIn || !cIn || !sIn || !mIn) return;
    tIn.value = String(e.title || autoHeadTitle() || '');
    cIn.value = colTextForPlatform(e.col);   // 按当前平台显示「期 / 集」，和抬头一致
    sIn.value = String(headEdits.sub || '');
    mIn.value = String(e.meta || autoHeadMeta() || '');
    var tsIn = document.getElementById('headTitleSizeIn');
    var ssIn = document.getElementById('headSubSizeIn');
    if (tsIn) tsIn.value = headSizes.title ? String(headSizes.title) : '';
    if (ssIn) ssIn.value = headSizes.sub ? String(headSizes.sub) : '';
    m.hidden = false;
    try { tIn.focus(); tIn.select(); } catch (eF) { }
  }

  function closeHeadEditor() {
    var m = document.getElementById('headModal');
    if (m) m.hidden = true;
  }

  function applyHeadEditor() {
    var tIn = document.getElementById('headTitleIn');
    var cIn = document.getElementById('headColIn');
    var sIn = document.getElementById('headSubIn');
    var mIn = document.getElementById('headMetaIn');
    if (!tIn || !cIn || !sIn || !mIn) return;
    var key = headSongKey();
    var title = String(tIn.value || '').trim();
    var col = String(cIn.value || '').trim();
    var meta = String(mIn.value || '').trim();
    var sub = String(sIn.value || '').trim();
    var autoT = String(autoHeadTitle() || '').trim();
    var autoM = String(autoHeadMeta() || '').trim();
    var cur = headEdits.songs[key] || {};
    // 和自动值一样就当没改，免得换曲子还锁着上一首的标题
    if (title && title !== autoT) cur.title = title; else delete cur.title;
    if (col) cur.col = col; else delete cur.col;
    if (meta && meta !== autoM) cur.meta = meta; else delete cur.meta;
    if (cur.title || cur.meta || cur.col) headEdits.songs[key] = cur; else delete headEdits.songs[key];
    headEdits.sub = sub;
    // 字号（留空 = 默认）
    var tsIn = document.getElementById('headTitleSizeIn');
    var ssIn = document.getElementById('headSubSizeIn');
    setHeadSizes(tsIn ? tsIn.value : '', ssIn ? ssIn.value : '');
    saveHeadEdits();
    renderScoreHead();
    closeHeadEditor();
  }

  function clearHeadEdits() {
    var key = headSongKey();
    delete headEdits.songs[key];
    headEdits.sub = '';
    saveHeadEdits();
    renderScoreHead();
    closeHeadEditor();
  }

  function ensureHeadModal() {
    var m = document.getElementById('headModal');
    if (m) return m;
    m = document.createElement('div');
    m.className = 'modal';
    m.id = 'headModal';
    m.hidden = true;
    // 弹窗里提示的「留空 = N」用页面文件里的默认值（没写就用 25 / 13）
    var defTitleSize = headSizeFallback('title') || 25;
    var defSubSize = headSizeFallback('sub') || 13;
    m.innerHTML =
      '<div class="modal-card">' +
      '<h3>谱面信息</h3>' +
      '<label class="head-field"><span>标题</span>' +
      '<input type="text" id="headTitleIn" placeholder="留空 = 自动（MusicXML / 简谱）"></label>' +
      '<label class="head-field"><span>标题字号（px，留空 = ' + defTitleSize + '）</span>' +
      '<input type="number" id="headTitleSizeIn" min="8" max="120" step="1" placeholder="' + defTitleSize + '"></label>' +
      '<label class="head-field"><span>集合</span>' +
      '<input type="text" id="headColIn" placeholder="例如：原神谱 · 4' + colUnit() + '（与副标题同一行，靠左）"></label>' +
      '<label class="head-field"><span>副标题</span>' +
      '<input type="text" id="headSubIn" placeholder="例如：原神 · 璃月"></label>' +
      '<label class="head-field"><span>副标题字号（px，留空 = ' + defSubSize + '）</span>' +
      '<input type="number" id="headSubSizeIn" min="6" max="80" step="1" placeholder="' + defSubSize + '"></label>' +
      '<label class="head-field"><span>谱面信息</span>' +
      '<input type="text" id="headMetaIn" placeholder="例如：1=D | 93 BPM | 6/8"></label>' +
      '<div class="tip">集合和副标题同一行（集合靠左 30px，副标题居中，标题单独一行居中）；副标题、字号按页面记住；标题、集合、谱面信息按曲目记住。清空某一项 = 用自动值 / 默认字号。回车保存，Esc 取消。</div>' +
      '<div class="row">' +
      '<button class="btn" id="headClear">恢复自动</button>' +
      '<button class="btn" id="headCancel">取消</button>' +
      '<button class="btn primary" id="headSave">保存</button>' +
      '</div></div>';
    (document.querySelector('.kb-md') || document.body).appendChild(m);
    var saveBtn = document.getElementById('headSave');
    var cancelBtn = document.getElementById('headCancel');
    var clearBtn = document.getElementById('headClear');
    if (saveBtn) saveBtn.addEventListener('click', applyHeadEditor);
    if (cancelBtn) cancelBtn.addEventListener('click', closeHeadEditor);
    if (clearBtn) clearBtn.addEventListener('click', clearHeadEdits);
    m.addEventListener('click', function (ev) { if (ev.target === m) closeHeadEditor(); });
    m.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { closeHeadEditor(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); applyHeadEditor(); }
    });
    return m;
  }
