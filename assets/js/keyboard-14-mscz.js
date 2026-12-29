/* keyboard-14-mscz.js —— .mscz 导入（MuseEncore 刻版引擎）
   ---------------------------------------------------------------------------
   页面以前是「导入文件夹 → svg（五线谱）/ musicxml（简谱）/ mid（播放）」三份文件拼出来的。
   现在改成只吃一个 MuseScore 文件（.mscz）：

     .mscz ──MuseEncore 刻版──▶ 五线谱 SVG（MuseScore 4 导出风格，页面解析器认）
                └──读谱──────▶ 音符事件（midi / 起始秒 / 时长 / 小节 / 声部）

   简谱暂时不显示（没有 MusicXML 就没有简谱数据，页面里也不会出现简谱块）。

   MuseEncore 的浏览器包（assets/js/muse-bridge.js，4MB）按需加载：
   第一次导入 .mscz 时才下载，不拖慢页面打开。
   刻版字体在 assets/fonts/muse-encore/（MuseEncore 的 fonts/ 目录）。
   -------------------------------------------------------------------------- */
(function () {
  'use strict';

  var FONT_BASE = 'assets/fonts/muse-encore/';
  var BRIDGE_SRC = 'assets/js/muse-bridge.js';

  var bridgePromise = null;      // 加载 MuseBridge 的 promise
  var busy = false;              // 正在导入，防止重复点

  /* 去掉刻版 SVG 里的整页白色背景：MuseEncore 刻版会输出一条铺满整页的白底 path
     （<path fill="#ffffff" d="M0 0L…L…Z">），叠在纸面上就是一块突兀的白纸卡片。
     页面要的是「谱面透明、纸面透出来」，这里把它删掉。只删白色且 d 全是直线段
     （M/L/Z，无曲线）的 path——空心符头等带曲线的白色 glyph 一律保留。 */
  function stripWhiteBg(svg) {
    return String(svg).replace(/<path\b[^>]*?(?:\/>|>\s*<\/path>)/gi, function (tag) {
      if (!/fill\s*=\s*["']\s*#?(?:ffffff|fff|white)\s*["']/i.test(tag)) return tag;
      var dm = tag.match(/\bd\s*=\s*["']([^"']*)["']/i);
      if (!dm) return tag;
      var d = dm[1].trim();
      if (/^M/.test(d) && /^[MLZmlz0-9\s,.\-]+$/.test(d)) return '';
      return tag;
    });
  }

  /* ---------- 首页页眉（标题 / 副标题 / 制谱行）必须留在画面里 ----------
     引擎 buildFlow 里有一段判断：首页第一行谱表上方若带刻版标题（.Text 等），
     就把这一行的裁剪窗扩到页顶（cropTop=0），标题、副标题、制谱行都会显示出来。
     但它只认「带 d 属性的文字元素」，而 MuseEncore 的文字是 <use class="Text">（没有 d），
     判定永远不成立 → 页眉被整块裁掉，画面上只剩谱表。
     这里给页眉文字补一个 d（<use> 上的 d 不参与渲染，只是让引擎的判定成立）。 */
  function markHeaderInk(svg) {
    var doc;
    try { doc = new DOMParser().parseFromString(svg, 'image/svg+xml'); } catch (e) { return svg; }
    var root = doc && doc.documentElement;
    if (!root || root.tagName === 'parsererror') return svg;

    // 第一行谱表的上沿：引擎按 StaffLines 的 y 分组成谱表，每两个谱表一个系统，
    // 系统顶 = 谱表顶 - 130（那 130 是小节号的余量）
    var ys = [], ls = root.querySelectorAll('.StaffLines'), i;
    for (i = 0; i < ls.length; i++) {
      var nums = (ls[i].getAttribute('points') || '').match(/-?\d+(?:\.\d+)?/g) || [];
      if (nums.length >= 2) {
        var ya = parseFloat(nums[1]);
        if (!isNaN(ya)) ys.push(ya);
      }
    }
    if (!ys.length) return svg;
    ys.sort(function (a, b) { return a - b; });
    var limit = (ys[0] - 130) + 40;      // 与引擎判定一致：文字底边 < 系统顶 + 40

    var sel = 'use.Text, use.Title, use.Subtitle, use.Composer, use.Lyricist, use.Creator, ' +
      'text.Text, text.Title, text.Subtitle, text.Composer, text.Lyricist, text.Creator';
    var els = root.querySelectorAll(sel), n = 0;
    for (i = 0; i < els.length; i++) {
      var el = els[i], y = null;
      if (el.tagName === 'use') {
        var m = /matrix\(\s*([^)]+)\)/.exec(el.getAttribute('transform') || '');
        if (m) { var v = m[1].split(','); y = parseFloat(v[5]); }
        else {
          var mt = /translate\(\s*([^)]+)\)/.exec(el.getAttribute('transform') || '');
          if (mt) { var tv = mt[1].split(/[\s,]+/); y = parseFloat(tv[1]); }
        }
      } else {
        y = parseFloat(el.getAttribute('y'));
      }
      if (y == null || isNaN(y) || y >= limit) continue;
      el.setAttribute('d', 'M0 ' + y + 'L0 ' + y + 'L0 ' + y + 'L0 ' + y);
      n++;
    }
    if (!n) return svg;
    try { return new XMLSerializer().serializeToString(root); } catch (e2) { return svg; }
  }

  /* ---------- 读 .mscz 里的标题信息（.mscz 是 zip，里面是 .mscx）---------- */
  function zipFindMscx(buf) {
    var dv = new DataView(buf), n = buf.byteLength, i, p;
    if (n < 22) return null;
    var eocd = -1;
    for (i = n - 22; i >= 0 && i > n - 66000; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    var count = dv.getUint16(eocd + 10, true);
    p = dv.getUint32(eocd + 16, true);
    for (i = 0; i < count; i++) {
      if (p + 46 > n || dv.getUint32(p, true) !== 0x02014b50) return null;
      var method = dv.getUint16(p + 10, true);
      var csize = dv.getUint32(p + 20, true);
      var nlen = dv.getUint16(p + 28, true);
      var elen = dv.getUint16(p + 30, true);
      var clen = dv.getUint16(p + 32, true);
      var loff = dv.getUint32(p + 42, true);
      var name = '', q;
      for (q = 0; q < nlen; q++) name += String.fromCharCode(dv.getUint8(p + 46 + q));
      if (/\.mscx$/i.test(name)) {
        if (loff + 30 > n) return null;
        var lnlen = dv.getUint16(loff + 26, true);
        var lelen = dv.getUint16(loff + 28, true);
        var ds = loff + 30 + lnlen + lelen;
        if (ds + csize > n) return null;
        return { method: method, data: new Uint8Array(buf, ds, csize) };
      }
      p += 46 + nlen + elen + clen;
    }
    return null;
  }

  function inflateZip(bytes) {
    if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('浏览器不支持 DecompressionStream'));
    var ds;
    try { ds = new DecompressionStream('deflate-raw'); }
    catch (e) { ds = new DecompressionStream('deflate'); }
    var st = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(st).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  function xmlEnt(s) {
    return String(s == null ? '' : s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  /* .mscx 里的标题信息：
       - metaTag：workTitle / composer / lyricist …（MuseScore 的元数据标签）
       - 文件头的竖框里的 Text：style=title 的标题、style=subtitle 的副标题、
         style=composer 的作曲、style=instrument_excerpt 的制谱信息
       - Part：trackName / longName / shortName（分谱名） */
  function parseMscxMeta(xml) {
    var out = { title: '', subtitle: '', composer: '', credit: '', parts: [], texts: [], meta: {} };
    var m, re = /<metaTag\s+name="([^"]*)"\s*>([\s\S]*?)<\/metaTag>/g;
    while ((m = re.exec(xml))) out.meta[m[1]] = xmlEnt(m[2]).trim();

    var head = String(xml).split(/<Measure\b/)[0] || '';
    var tre = /<Text>([\s\S]*?)<\/Text>/g, t;
    while ((t = tre.exec(head))) {
      var blk = t[1];
      var st = (/<style>([^<]*)<\/style>/.exec(blk) || ['', ''])[1];
      var tx = (/<text>([\s\S]*?)<\/text>/.exec(blk) || ['', ''])[1];
      tx = xmlEnt(tx).trim();
      if (!tx) continue;
      out.texts.push({ style: String(st || '').trim(), text: tx });
      if (st === 'title' && !out.title) out.title = tx;
      else if (st === 'subtitle' && !out.subtitle) out.subtitle = tx;
      else if (st === 'composer' && !out.composer) out.composer = tx;
      else if (st === 'lyricist' && !out.lyricist) out.lyricist = tx;
      else if (st === 'instrument_excerpt' && !out.credit) out.credit = tx;
    }
    if (!out.title) out.title = out.meta.workTitle || out.meta.movementTitle || '';
    if (!out.composer) out.composer = out.meta.composer || '';
    if (!out.subtitle) out.subtitle = out.meta.movementTitle || '';

    var pre = /<Part\b[^>]*>([\s\S]*?)<\/Part>/g, pm;
    while ((pm = pre.exec(xml))) {
      var pb = pm[1];
      var tn = (/<trackName>([\s\S]*?)<\/trackName>/.exec(pb) || ['', ''])[1];
      var ln = (/<longName>([\s\S]*?)<\/longName>/.exec(pb) || ['', ''])[1];
      var sn = (/<shortName>([\s\S]*?)<\/shortName>/.exec(pb) || ['', ''])[1];
      out.parts.push({
        track: xmlEnt(tn).trim(),
        long: xmlEnt(ln).trim(),
        short: xmlEnt(sn).trim()
      });
    }
    return out;
  }

  function readMsczMeta(buf) {
    var ent;
    try { ent = zipFindMscx(buf); } catch (e) { ent = null; }
    if (!ent) return Promise.resolve(null);
    var p = ent.method === 0 ? Promise.resolve(ent.data) : inflateZip(ent.data);
    return p.then(function (bytes) {
      var xml;
      try { xml = new TextDecoder('utf-8').decode(bytes); } catch (e) { return null; }
      var meta = parseMscxMeta(xml);
      meta.mscx = xml;                 // .mscx 原文：转 MusicXML（简谱）用
      return meta;
    }).catch(function () { return null; });
  }

  /* 分谱名（乐器名）：按用户要求不再往谱面上写。
     之前是补在每页第一行谱表左上角、和速度标记同一带，但那个位置离「♩=104」很近，
     字号被压到 26，看着像一团噪点；现在整行去掉，谱面里只留刻版原有的内容。
     .mscx 里的分谱名仍然解析出来（meta.parts），需要时随时能再用。 */

  function status(t) {
    try { if (statusEl) statusEl.textContent = t; } catch (e) { }
  }

  /* ---- 加载 MuseEncore 浏览器包 ---- */
  function loadBridge() {
    if (bridgePromise) return bridgePromise;
    bridgePromise = new Promise(function (resolve, reject) {
      if (window.MuseBridge && window.MuseBridge.loadMscz) {
        resolve(window.MuseBridge);
        return;
      }
      var s = document.createElement('script');
      s.src = BRIDGE_SRC;
      s.onload = function () {
        if (window.MuseBridge && window.MuseBridge.loadMscz) resolve(window.MuseBridge);
        else reject(new Error('muse-bridge.js 加载了但没有 MuseBridge'));
      };
      s.onerror = function () { reject(new Error('muse-bridge.js 加载失败')); };
      document.head.appendChild(s);
    });
    return bridgePromise;
  }

  /* ---- 读一个 .mscz 并把结果交给引擎 ---- */
  function importMsczFile(file) {
    if (!file) return;
    if (!/\.mscz$/i.test(file.name)) {
      status('只支持 .mscz（MuseScore 文件）');
      return;
    }
    if (busy) { status('正在处理上一个文件…'); return; }
    busy = true;
    status('正在准备刻版引擎…');

    loadBridge().then(function (B) {
      status('正在加载刻版字体…');
      B.setFontLoader(function (p) {
        return fetch(FONT_BASE + p).then(function (r) {
          if (!r.ok) throw new Error('刻版字体缺失：' + p);
          return r.arrayBuffer();
        });
      });
      status('正在解析 ' + file.name + '（刻版 + 读谱）…');
      return readArrayBuffer(file).then(function (buf) {
        return Promise.all([
          B.loadMscz(new Uint8Array(buf), file.name),
          readMsczMeta(buf)            // 标题 / 副标题 / 制谱信息 / 分谱名
        ]).then(function (r) { return { res: r[0], meta: r[1] }; });
      });
    }).then(function (r) {
      applyMscz(r.res, file.name, r.meta);
      // 记下这次导入的 .mscz：导出视频时录制页要靠它载入同一份谱面
      // （同源走 IndexedDB 快照；跨源则随任务把文件本体带过去）
      try {
        window.__kbLastImport = { kind: 'mscz', name: file.name, file: file, at: Date.now() };
      } catch (e0) { }
      try {
        if (window.KeyboardPlayer && window.KeyboardPlayer.rememberFiles) {
          window.KeyboardPlayer.rememberFiles([file]);
        }
      } catch (e1) { }
    }).catch(function (e) {
      status('导入失败：' + (e && e.message ? e.message : e));
      try { console.error('[mscz]', e); } catch (x) { }
    }).then(function () {
      busy = false;
    });
  }

  function readArrayBuffer(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(new Error('读取文件失败')); };
      fr.readAsArrayBuffer(file);
    });
  }

  /* ---- 结果 → 页面引擎 ---- */
  function applyMscz(res, fileName, meta) {
    var i, j;
    var mt = meta || {};

    // 1) 五线谱：SVG 文本 → pendingPages（页面里 buildFlow 用的那批页）
    var pages = [];
    for (i = 0; i < res.pages.length; i++) {
      var s = stripWhiteBg(res.pages[i]);        // 透明背景：去掉刻版自带的整页白底
      if (i === 0) s = markHeaderInk(s);         // 首页：让引擎把页眉（标题/副标题/制谱行）裁进画面
      var pg = parseSvgDoc(s);
      if (pg) { pg.idx = i; pg.name = fileName; pages.push(pg); }
    }
    if (!pages.length) {
      status('这份 .mscz 里没有可显示的谱面');
      return;
    }
    pendingPages = pages;

    // 2) 谱面音符表（页面里 score.notes 的结构：音高 / 四分音符时值 / 小节 / 声部）
    var sn = [];
    for (j = 0; j < res.notes.length; j++) {
      var n = res.notes[j];
      sn.push({
        halfTone: n.midi, ts: n.ts, measure: n.measure,
        part: n.part, grace: n.grace, tie: n.tie
      });
    }
    // 2.5) 标题信息：mscz 里的标题 / 副标题 / 制谱信息（顶部抬头与「作品信息」要用）
    var title = String(mt.title || res.title || fileName || '').trim();
    var subtitle = String(mt.subtitle || '').trim();
    var composer = String(mt.composer || mt.credit || '').trim();

    score = {
      notes: sn,
      title: title,
      measures: res.measures,
      parts: res.parts,
      info: { tempo: res.tempo, beats: 0, beatType: 0, fifths: null }
    };
    scoreMeta = { title: title, subtitle: subtitle, composer: composer, raw: mt.texts || [] };

    // 2.6) 简谱：.mscx → MusicXML → 引擎的 score.notes + jp2 简谱
    // （.mscz 里没有 MusicXML，简谱渲染器只吃 MusicXML + SVG 坐标；
    //   转出来的 MusicXML 每个谱表一个 part，钢琴上下行就是两行简谱）
    var mxml = '';
    try {
      if (mt.mscx && typeof window.mscxToMusicXml === 'function') mxml = window.mscxToMusicXml(mt.mscx);
    } catch (eXml) { mxml = ''; }
    if (mxml) {
      try {
        var xr = parseMusicXML(mxml);
        if (xr && xr.notes.length) {
          score.notes = xr.notes;                 // 与简谱同一份音符（part/ts 对得上）
          score.measures = xr.measures || score.measures;
          score.parts = xr.parts || score.parts;
          if (xr.info) {
            score.info = {
              tempo: xr.info.tempo || score.info.tempo,
              beats: xr.info.beats || 0,
              beatType: xr.info.beatType || 0,
              fifths: (xr.info.fifths == null ? null : xr.info.fifths)
            };
          }
          jp2Prepare(mxml);                      // jp2 富解析（简谱数据源）
        }
      } catch (eJp) {
        try { console.warn('[mscz] 简谱 MusicXML 解析失败', eJp); } catch (e0) { }
      }
    }

    // 2.7) 时间刻度：MuseScore 的播放引擎内部用 tick（四分音符 = 480 tick），
    //      换算成秒要用速度。下面几处（音符收声提前 1 tick、倚音时值）都要用。
    var GRACE_TICK = 480;                       // MuseScore：四分音符 = 480 tick
    var GRACE_TYPE_TICKS = {                    // 记谱时值 → tick（倚音没有 <duration> 时的兜底）
      'breve': 3840, 'whole': 1920, 'half': 960, 'quarter': 480,
      'eighth': 240, '16th': 120, '32nd': 60, '64th': 30, '128th': 15
    };
    var gBpm = (score && score.info && score.info.tempo) ? score.info.tempo : (res.tempo || 120);
    var gSecPerTick = (60 / gBpm) / GRACE_TICK; // 一个 tick 多少秒

    // 3) 播放音符：连音线的后半段不重新发声（音没断）
    var PALETTE = ['#2f81f7', '#ffb86b', '#7ee787', '#d2a8ff', '#ff7b72', '#79c0ff'];
    var partColor = {}, legend = [], play = [];
    var playIdx = [];               // res.notes 下标 → play 下标（连音线续音不发声，-1）
    for (j = 0; j < res.notes.length; j++) {
      var m = res.notes[j];
      if (m.tie) { playIdx[j] = -1; continue; }
      var c = partColor[m.part];
      if (!c) {
        c = partColor[m.part] = PALETTE[legend.length % PALETTE.length];
        legend.push({
          name: (res.partNames && res.partNames[m.part]) || ('声部 ' + (m.part + 1)),
          color: c, count: 0, part: m.part
        });
      }
      for (i = 0; i < legend.length; i++) if (legend[i].part === m.part) legend[i].count++;
      // part 带上：音源按声部分声道（左右手各一个通道，同音高不互相打断）
      playIdx[j] = play.length;
      // MuseScore 的播放引擎把每个音符的收声时刻减 1 tick（noteOff 提前一点点），
      // 这里照做 —— 播放时长就与 muse-encore-viewer 完全一致了。
      var mDur = (m.dur > gSecPerTick) ? (m.dur - gSecPerTick) : m.dur;
      play.push({ midi: m.midi, time: m.time, dur: mDur, vel: m.vel, part: m.part, trackColor: c });
    }
    // 3.5) 装饰音（倚音）也要发声。
    //   MuseScore 把倚音挂在主和弦的 graceNotesBefore() 上，不是独立的 segment 元素，
    //   刻版引擎按 segment 遍历时取不到它们 → res.notes 里没有倚音（453 个 vs 谱面 479 个）。
    //   这里从简谱用的 MusicXML（jp2Rich / score.notes）里把倚音取回来：
    //   倚音与主音同 ts（不占时值），时长按记谱时值算，起音比主音早一点点（短倚音的感觉）。
    var graceList = [];
    try {
      var gsrc = (typeof jp2Rich !== 'undefined' && jp2Rich && jp2Rich.notes && jp2Rich.notes.length)
        ? jp2Rich.notes : ((score && score.notes) ? score.notes : null);
      if (gsrc) for (j = 0; j < gsrc.length; j++) if (gsrc[j] && gsrc[j].grace) graceList.push(gsrc[j]);
    } catch (eGr) { graceList = []; }
    // 谱表 → 声部对应表：MusicXML 里一个谱表一个 part，刻版那边的 part 是 MuseScore 声部号，
    // 两者不是一回事（钢琴上下行在刻版里算两个声部）。按 (ts, 音高) 逐谱表比对反推。
    var staffPart = {};
    try {
      var sCnt = {}, mCnt = {}, sAll = (score && score.notes) ? score.notes : [];
      for (j = 0; j < sAll.length; j++) {
        var sn2 = sAll[j];
        if (!sn2 || sn2.grace) continue;
        var sk2 = sn2.ts.toFixed(4) + '|' + sn2.halfTone;
        if (!sCnt[sn2.part]) sCnt[sn2.part] = {};
        sCnt[sn2.part][sk2] = (sCnt[sn2.part][sk2] || 0) + 1;
      }
      for (j = 0; j < res.notes.length; j++) {
        var mn2 = res.notes[j];
        if (mn2.tie) continue;
        var mk2 = mn2.ts.toFixed(4) + '|' + mn2.midi;
        if (!mCnt[mn2.part]) mCnt[mn2.part] = {};
        mCnt[mn2.part][mk2] = (mCnt[mn2.part][mk2] || 0) + 1;
      }
      for (var sp2 in sCnt) {
        var bp = -1, bc = -1;
        for (var mp2 in mCnt) {
          var cc = 0;
          for (var k2 in sCnt[sp2]) {
            var q2 = mCnt[mp2][k2];
            if (q2) cc += Math.min(q2, sCnt[sp2][k2]);
          }
          if (cc > bc) { bc = cc; bp = parseInt(mp2, 10); }
        }
        if (bp >= 0 && bc > 0) staffPart[sp2] = bp;
      }
    } catch (eSP) { staffPart = {}; }

    // 倚音（装饰音）按 MuseScore 4 的规则排时序。
    //   规则来自 muse-encore-viewer（http://127.0.0.1:8080/）的实测：
    //   《欢愉的源泉》全曲 9 组倚音逐组比对，参数与 viewer 完全一致：
    //     · 倚音组挂在「下一个主音」上，组内按谱面书写顺序依次弹出（不按音高重排）；
    //     · 每个倚音有「有效时值」t（tick）：mscx <duration> 覆盖值（如 1/32）与
    //       记谱时值里的小者（缺 <duration> 时就是记谱时值）；四分音符 = 480 tick；
    //     · m = 主音时值 + 组内各倚音时值之和；整组占用 W = min(t, m/2)（tick）——
    //       倚音最多吃掉主音一半的时值，且一定紧贴主音起点之前；
    //     · 组内 N 个倚音把 W 均分：第 i 个从「主音起点 − W + i×W/N」开始，
    //       比自己的槽位早 1 tick 收声（MuseScore 的 noteOff 减 1 tick）；
    //     · 主音时值不变，仍从记谱起点开始；被占用的时间从前一个音的尾巴上挪。
    //   实测（88 BPM，1 tick = 1.42 ms）：
    //     m19（两个十六分倚音 + 八分主音）→ 每音 60 tick = 0.085 s；
    //     m25（<duration>1/32 的十六分倚音）→ 每音 30 tick = 0.043 s；
    //     m36（<duration>1/8 的十六分倚音 + 四分主音）→ 每音 60 tick = 0.085 s。
    //   （旧做法：整组时长 = 前一个主音的一半、每音再减 0.0016 s —— 对八分主音来说
    //     倚音长达 0.51 s，比 viewer 长 12 倍，而且抢的是「前一个音」而不是紧贴主音。）

    // 1) 按「同拍 + 同声部」分组。
    //    组内保持 graceList 的来源顺序 —— 那是 MusicXML 的书写顺序 = 谱面顺序 =
    //    官方发声顺序，不再按音高重排（按音高排会把组内顺序反过来）。
    var gGroups = {}, gOrder = [];
    for (j = 0; j < graceList.length; j++) {
      var gn = graceList[j];
      var gts = (typeof gn.ts === 'number') ? gn.ts : 0;
      // 这个倚音属于哪个声部：谱表号 → 刻版声部号
      var gPart = (gn.part != null && staffPart[gn.part] != null) ? staffPart[gn.part]
        : (res.notes[0] ? res.notes[0].part : 0);
      var gk = gPart + '|' + gts.toFixed(4);
      if (!gGroups[gk]) { gGroups[gk] = { part: gPart, ts: gts, items: [] }; gOrder.push(gk); }
      gGroups[gk].items.push({
        midi: gn.halfTone,
        // 倚音有效时值（tick）：mscx <duration> 覆盖值（mdur）+ 记谱时值（兜底）
        graceDur: (typeof gn.graceDur === 'number' && gn.graceDur > 0) ? gn.graceDur : 0,
        type: gn.type || ''
      });
    }

    // 2) 每组排时间：偷前一个主音的一半时值，组内均分，紧贴本组主音之前
    var graceAdded = 0;
    for (var gki = 0; gki < gOrder.length; gki++) {
      var ggrp = gGroups[gOrder[gki]];
      var gi = ggrp.items, gcN = gi.length, k;
      // 本组主音 M：同一谱表、同一 ts 的主音
      // 前一个主音 P：同一谱表里 ts 小于本组的那一个（位置紧挨着主音之前）
      var gM = null, gP = null, pTs = -Infinity;
      for (i = 0; i < res.notes.length; i++) {
        var rn3 = res.notes[i];
        if (rn3.part !== ggrp.part) continue;
        if (Math.abs(rn3.ts - ggrp.ts) <= 1e-3) { if (!gM) gM = rn3; continue; }
        if (rn3.ts < ggrp.ts && rn3.ts > pTs) { pTs = rn3.ts; gP = rn3; }
      }
      if (!gM) continue;
      // 每个倚音的有效时值（tick）：mscx <duration> 覆盖值优先，没有就用记谱时值
      var tSum = 0, tFirst = 0;
      for (k = 0; k < gcN; k++) {
        var gdk = gi[k].graceDur > 0 ? gi[k].graceDur : (GRACE_TYPE_TICKS[gi[k].type] || 0);
        if (!(gdk > 0)) gdk = Math.round((gM.dur / gSecPerTick) / 4);   // 兜底：主音时值的 1/4
        if (!tFirst) tFirst = gdk;
        tSum += gdk;
      }
      // m = 主音时值 + 组内各倚音时值；整组占用 W = min(t, m/2)（tick）
      var mTicks = Math.round(gM.dur / gSecPerTick) + tSum;
      var wTicks = Math.min(tFirst, mTicks / 2);
      if (!(wTicks > 0)) continue;           // 没有可排的时值，这组就不排了
      var wSec = wTicks * gSecPerTick;
      var each = wSec / gcN;                 // 组内每个倚音的槽位
      var gTime = gM.time - wSec;            // 整组紧贴主音起点之前
      if (!(gTime >= 0)) gTime = 0;
      var gc = partColor[ggrp.part];
      if (!gc) {
        gc = partColor[ggrp.part] = PALETTE[legend.length % PALETTE.length];
        legend.push({
          name: (res.partNames && res.partNames[ggrp.part]) || ('声部 ' + (ggrp.part + 1)),
          color: gc, count: 0, part: ggrp.part
        });
      }
      var gVel = (typeof gM.vel === 'number' && gM.vel > 0) ? gM.vel : 0.7;
      for (k = 0; k < gcN; k++) {
        for (i = 0; i < legend.length; i++) if (legend[i].part === ggrp.part) legend[i].count++;
        var gDur = each - gSecPerTick;       // MuseScore：收声比自己的槽位早 1 tick
        if (!(gDur > 0.001)) gDur = each;
        play.push({ midi: gi[k].midi, time: gTime, dur: gDur, vel: gVel, part: ggrp.part, trackColor: gc, grace: true });
        gTime += each;
        graceAdded++;
      }
      // 被占用的时间从前一个音的尾巴上挪：那个音缩短 W（和 viewer 一致）。
      // 前面有休止符隔开（前一个音的结束时间和主音起点对不上）就不能挪 ——
      // viewer 在那种情况下挪的是休止符（如 m25：挪的是 m24 的整小节休止）。
      if (gP) {
        var pEnd = gP.time + gP.dur;
        if (Math.abs(pEnd - gM.time) <= Math.max(0.01, gSecPerTick * 3)) {
          var newDur = gP.dur - wSec - gSecPerTick;   // 和主音一样，收声提前 1 tick
          if (!(newDur > 0.001)) newDur = 0.001;
          for (i = 0; i < res.notes.length; i++) {
            var rp = res.notes[i];
            if (rp.part !== ggrp.part) continue;
            if (Math.abs(rp.ts - pTs) > 1e-3) continue;
            var pIdx = playIdx[i];
            if (pIdx != null && pIdx >= 0 && play[pIdx]) play[pIdx].dur = newDur;
          }
        }
      }
    }
    if (!play.length) {
      status('这份 .mscz 里没有音符');
      return;
    }

    /* 3.8) 琶音：把和弦里的音依次铺开发声。
       算法照抄 MuseScore 4 Web（muse-encore-viewer 里的 renderArpeggio）：
         r = 和弦音数
         i = 64，每轮 i = trunc(2i/3)，直到 i*r ≤ 和弦时值（tick）
         方向：DOWN(2) / DOWN_STRAIGHT(5) 从高音往下，其余从低音往上
         第 l 个音的起点 = trunc(trunc(i*l*1000/playTicks) * 速度倍率) ‰
             速度倍率 = 该处速度 / 默认速度(120)
         时长 = 1000 - 起点（‰），也就是每个音都一直响到和弦结束
       谱面（MusicXML）里带 <arpeggiate> 的和弦，用（声部, 拍位, 音高）
       找到刻版那边对应的音，再改它的起止时间。 */
    var arpChordNum = 0;
    try {
      var sAll3 = (score && score.notes) ? score.notes : [];
      var arpChords = {};
      var jj;
      for (jj = 0; jj < sAll3.length; jj++) {
        var sn4 = sAll3[jj];
        if (!sn4 || !sn4.arp || sn4.grace) continue;
        var ep4 = (sn4.part != null && staffPart[sn4.part] != null) ? staffPart[sn4.part] : sn4.part;
        var ck4 = ep4 + '|' + sn4.ts.toFixed(4);
        var ac4 = arpChords[ck4];
        if (!ac4) { ac4 = arpChords[ck4] = { dir: sn4.arp, members: [] }; }
        ac4.members.push({ ep: ep4, ts: sn4.ts, ht: sn4.halfTone });
      }
      // 刻版音按（声部, 音高）建索引，取拍位最近的那个
      var engBy = {};
      for (jj = 0; jj < res.notes.length; jj++) {
        var en4 = res.notes[jj];
        if (!en4 || en4.tie) continue;
        var ek4 = en4.part + '|' + en4.midi;
        if (!engBy[ek4]) engBy[ek4] = [];
        engBy[ek4].push(jj);
      }
      var bpm4 = (score && score.info && score.info.tempo) ? score.info.tempo : (res.tempo || 120);
      var spb4 = 60 / bpm4;          // 一拍（四分音符）多少秒
      for (var ck5 in arpChords) {
        var ac5 = arpChords[ck5];
        // 琶音顺序：向上按音高从低到高，向下从高到低
        var mem5 = ac5.members.slice();
        mem5.sort(function (a, b) { return ac5.dir === 'down' ? b.ht - a.ht : a.ht - b.ht; });
        var items5 = [], used5 = {}, mi5;
        for (mi5 = 0; mi5 < mem5.length; mi5++) {
          var lst5 = engBy[mem5[mi5].ep + '|' + mem5[mi5].ht];
          if (!lst5) continue;
          var best5 = -1, bd5 = 1e9, q5;
          for (q5 = 0; q5 < lst5.length; q5++) {
            var ei5 = lst5[q5];
            if (used5[ei5]) continue;
            var d5 = Math.abs((res.notes[ei5].ts != null ? res.notes[ei5].ts : 0) - mem5[mi5].ts);
            if (d5 < bd5) { bd5 = d5; best5 = ei5; }
          }
          if (best5 < 0 || bd5 > 0.05) continue;    // 拍位对不上就放弃（宁可不铺也别错位）
          used5[best5] = 1;
          var pi5 = playIdx[best5];
          if (pi5 == null || pi5 < 0) continue;      // 连音续音不发声
          items5.push(pi5);
        }
        var r5 = items5.length;
        if (r5 < 2) continue;
        var dur5 = 0, base5 = Infinity, k5;
        for (k5 = 0; k5 < r5; k5++) {
          var pn5 = play[items5[k5]];
          if (pn5.dur > dur5) dur5 = pn5.dur;
          if (pn5.time < base5) base5 = pn5.time;
        }
        var pt5 = Math.round(dur5 / spb4 * 480);      // 和弦时值（tick）
        if (!(pt5 > 0)) continue;
        var i5 = 64;
        while (i5 && i5 * r5 > pt5) i5 = Math.trunc(2 * i5 / 3);
        if (!i5) continue;
        var tm5 = (bpm4 / 60) / 2;                    // 速度倍率 = 该处速度 / 默认速度(120)
        for (k5 = 0; k5 < r5; k5++) {
          var l5 = k5;
          var s5 = Math.trunc(Math.trunc(i5 * l5 * 1000 / pt5) * tm5);
          if (s5 < 0) s5 = 0; else if (s5 > 1000) s5 = 1000;
          var pn6 = play[items5[k5]];
          pn6.time = base5 + s5 / 1000 * dur5;
          pn6.dur = (1000 - s5) / 1000 * dur5;
        }
        arpChordNum++;
      }
    } catch (eArp) {
      try { console.warn('[mscz] 琶音铺开失败', eArp); } catch (e0) { }
    }

    // 4) 交给引擎：先装音符（键盘 / 播放），再画五线谱
    setNotes(play, title, legend);
    try { buildFlow(); } catch (eFlow) { try { console.warn('[mscz] 谱面排版失败', eFlow); } catch (e0) { } }
    try { renderScoreInfo(); } catch (e1) { }
    try { renderScoreHead(); } catch (e2) { }
    try { updateStatus(); } catch (e3) { }
    try { refreshMeasureOptions(); } catch (e4) { }

    var base = String(fileName || '').replace(/\.[^.]+$/, '');
    var shown = (title && title !== base) ? ('《' + title + '》') : '';
    status('已载入 ' + fileName + (shown ? (' ' + shown) : '') + '：' + play.length + ' 个音符'
      + (graceAdded ? ('（含 ' + graceAdded + ' 个装饰音）') : '') + ' · ' + res.measures + ' 小节 · '
      + res.pages.length + ' 页五线谱' + (res.tempo ? (' · ' + res.tempo + ' BPM') : ''));
  }

  /* ---- 给调试 / 其它页面用的小口子（导出视频的录制页、命令行测试都能调） ---- */
  window.KB_MSCZ = {
    load: loadBridge,
    importFile: importMsczFile,
    apply: applyMscz,
    fontBase: FONT_BASE
  };

  /* ---- 入口：按钮 + 拖放 ---- */
  (function wire() {
    var inp = document.getElementById('msczFile');
    if (inp) {
      inp.addEventListener('change', function (e) {
        var f = e.target.files && e.target.files[0];
        if (f) importMsczFile(f);
        e.target.value = '';            // 允许重复选同一个文件
      });
    }

    /* 拖放：只收 .mscz。
       生成器页（有 #msczFile 输入框）：capture 阶段拦下所有拖放，避免引擎自带的
       「文件夹 / svg / mid / musicxml」识别把 .mscz 当成别的东西。
       播放器页（没有 #msczFile）：不能吞掉所有拖放——播放器靠引擎的 importFromDataTransfer
       接收拖进来的数据 .js，所以只有真的拖了 .mscz 才拦，其余文件一律放行给引擎。 */
    var hasMsczInput = !!document.getElementById('msczFile');
    document.addEventListener('drop', function (e) {
      // 拖放指示框（keyboard-07-import-events.js 画的整页虚线框）：本监听在 capture 阶段
      // stopImmediatePropagation()，bubble 阶段那个收不到 → 这里主动收一次
      try { if (window.KB_DRAGBOX && window.KB_DRAGBOX.off) window.KB_DRAGBOX.off(); } catch (eDB) { }
      if (!e.dataTransfer) return;
      var files = e.dataTransfer.files;
      var f = null, i;
      for (i = 0; i < files.length; i++) {
        if (/\.mscz$/i.test(files[i].name)) { f = files[i]; break; }
      }
      if (!f) {
        if (hasMsczInput) {          // 生成器页：照旧拦下并提示
          e.preventDefault();
          e.stopImmediatePropagation();
          status('只支持 .mscz（MuseScore 文件）');
        }
        return;                      // 播放器页：不是 .mscz 就放行给引擎
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      importMsczFile(f);
    }, true);

    document.addEventListener('dragover', function (e) {
      // 生成器页要吞掉 dragover（否则浏览器会直接打开拖进来的文件）；
      // 播放器页不能吞——引擎的 dragenter/dragover 还要 preventDefault 让浏览器允许放置。
      if (!hasMsczInput) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  })();
})();
