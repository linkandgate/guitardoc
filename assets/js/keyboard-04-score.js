/* keyboard 播放引擎拆分件：五线谱渲染 + 自研 MusicXML 解析
   原文件 assets/keyboard-core.js 行 1017–1240（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ================= 五线谱：OpenSheetMusicDisplay 渲染 + 与 MIDI 对齐 =================
  // 渲染交给 OSMD（内部是 VexFlow），我们只做三件事：
  //   1) 把 XML 交给 osmd.load()
  //   2) 从它的图形对象里摊平出「每个音符的音高 + 绝对时间」
  //   3) 按音高序列和 MIDI 对齐，播放时用 GraphicalNote.setColor() 逐个点亮
  var scoreWrap = document.getElementById('scoreWrap');
  var scoreEl = document.getElementById('score');
  var xmlInput = ui('xmlFile');   // 播放页没有这个控件，用空元素顶替

  var NOTE_ON_COLOR = '#d92b25';   // 正在弹
  var NOTE_OFF_COLOR = '#1c1c1c';   // 常态

  var osmdBusy = false;
  var score = null;         // { title, notes:[{gn, halfTone, ts}], measureCount, staffCount }
  var scoreMap = null;      // MIDI 音符下标 → score.notes 下标
  var scoreTime = null;     // score.notes 下标 → 真正发声的时刻（秒，琶音各音不同）
  var scoreOn = [];         // 正在高亮的 { gn, until }
  var alignInfo = null;     // 对齐统计

  // ---------------- 曲名 / 制谱者 ----------------
  var scoreMeta = null;

  var CREDIT_ROLE_RE = /制谱|记谱|扒谱|作曲|编曲|编配|打谱|transcri|arrang|compos/i;

  function xmlEsc(t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ---------------- 自研 MusicXML 解析（替代 OSMD） ----------------
  var STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

  function stepToMidi(step, octave, alter) {
    var base = STEP_SEMI[String(step || 'C').toUpperCase()];
    if (base === undefined) base = 0;
    return (octave + 1) * 12 + base + (alter || 0);
  }

  // 返回 { notes: [{halfTone(midi), ts(四分音符), measure, part, grace}], measures, parts }
  // notes 已按 (时间, 音高) 排序 —— 和谱面的阅读顺序一致。
  function parseMusicXML(text) {
    var doc;
    try { doc = new DOMParser().parseFromString(text, 'text/xml'); } catch (e) { return null; }
    if (!doc || doc.getElementsByTagName('parsererror').length) return null;
    var root = doc.documentElement;
    if (!root) return null;

    var parts = root.getElementsByTagName('part');
    if (!parts.length) return null;

    var notes = [], measures = 0, pi, tiedOpen = {};
    for (pi = 0; pi < parts.length; pi++) {
      var ms = parts[pi].getElementsByTagName('measure');
      if (ms.length > measures) measures = ms.length;

      var divisions = 1, t = 0, mi, lastArp = null;
      for (mi = 0; mi < ms.length; mi++) {
        var meas = ms[mi];
        var lastOnset = t;
        var kids = meas.childNodes;

        for (var ci = 0; ci < kids.length; ci++) {
          var node = kids[ci];
          if (node.nodeType !== 1) continue;
          var tag = node.tagName;

          if (tag === 'attributes') {
            var dv = node.getElementsByTagName('divisions')[0];
            if (dv && parseFloat(dv.textContent)) divisions = parseFloat(dv.textContent);
          } else if (tag === 'backup') {
            var bd = node.getElementsByTagName('duration')[0];
            if (bd) t -= (parseFloat(bd.textContent) || 0) / divisions;
          } else if (tag === 'forward') {
            var fd = node.getElementsByTagName('duration')[0];
            if (fd) t += (parseFloat(fd.textContent) || 0) / divisions;
          } else if (tag === 'note') {
            var isChord = !!node.getElementsByTagName('chord')[0];
            var graceEl = node.getElementsByTagName('grace')[0];
            var isGrace = !!graceEl;
            var isRest = !!node.getElementsByTagName('rest')[0];
            var durEl = node.getElementsByTagName('duration')[0];
            var dur = durEl ? (parseFloat(durEl.textContent) || 0) / divisions : 0;

            var onset = isChord ? lastOnset : t;
            if (!isChord) lastOnset = t;

            // 琶音：<arpeggiate> 写在和弦的第一个音上，和弦的其余音跟着一起算琶音
            var arpEl = node.getElementsByTagName('arpeggiate')[0];
            var arp = null;
            if (arpEl) {
              var aDir = String(arpEl.getAttribute('direction') || 'up').toLowerCase();
              arp = (aDir === 'down') ? 'down' : 'up';
            }
            if (isChord) arp = lastArp; else lastArp = arp;

            if (!isRest) {
              var pt = node.getElementsByTagName('pitch')[0];
              if (pt) {
                var st = pt.getElementsByTagName('step')[0];
                var oc = pt.getElementsByTagName('octave')[0];
                var al = pt.getElementsByTagName('alter')[0];
                var midi = stepToMidi(
                  st ? st.textContent : 'C',
                  oc ? parseInt(oc.textContent, 10) : 4,
                  al ? parseFloat(al.textContent) : 0);
                var voiceEl = node.getElementsByTagName('voice')[0];
                var vk = pi + '|' + midi + '|' + (voiceEl ? voiceEl.textContent : '1');

                // 连音线：跨小节的延音在 MIDI 里不会重新触发，谱面上却会再画一个符头。
                // 这里标成 tie=true —— 仍然留在 notes 里（和 SVG 符头一一对应），
                // 但不算「这一拍新起的音」（简谱高亮按小节配对时要跳过它们）。
                var tieStop = false, tieStart = false, ti;
                var tieEls = node.getElementsByTagName('tie');
                if (!tieEls.length) tieEls = node.getElementsByTagName('tied');
                for (ti = 0; ti < tieEls.length; ti++) {
                  var ty = tieEls[ti].getAttribute('type');
                  if (ty === 'stop') tieStop = true;
                  if (ty === 'start') tieStart = true;
                }
                var isTieCont = tieStop && !!tiedOpen[vk];

                var rec = {
                  halfTone: midi,
                  ts: onset,
                  measure: mi,
                  part: pi,
                  grace: isGrace,
                  tie: isTieCont
                };
                // 倚音的有效时值（MuseScore tick，四分音符 = 480）：
                // mscx 的 <duration> 覆盖值（如 1/32）决定倚音实际占多长
                if (isGrace && graceEl) {
                  var gmd = parseFloat(graceEl.getAttribute('mdur'));
                  if (gmd > 0) rec.graceDur = gmd;
                }
                if (arp) rec.arp = arp;    // 琶音和弦（只有带琶音标记的音才有这个字段）
                notes.push(rec);

                if (isTieCont && !tieStart) delete tiedOpen[vk];
                if (tieStart) tiedOpen[vk] = 1;
              }
            }
            if (!isChord) t += dur;
          }
        }
      }
    }

    if (!notes.length) return null;
    // 同一时间点：装饰音排在主音符之前（谱面上装饰音画在左边）。
    // 否则按音高排序会把两者位置交换，导致高亮在该处回跳一格。
    notes.sort(function (a, b) {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.grace !== b.grace) return a.grace ? -1 : 1;
      // 同一拍里的多个倚音：保留 MusicXML 的书写顺序。
      // 书写顺序 = 谱面顺序 = MuseEncore 的发声顺序（组内依次弹出）；
      // 按音高重排会把组内顺序反过来，和官方不一致，播放表也会跟谱面对齐表错位。
      if (a.grace) { if (a.part !== b.part) return a.part - b.part; return 0; }
      return a.halfTone - b.halfTone;
    });
    return { notes: notes, measures: measures, parts: parts.length, info: readScoreInfo(root) };
  }

  // MusicXML 里的 调号 / 拍号 / 速度（给顶部「谱面信息」用）
  function readScoreInfo(root) {
    var info = { tempo: 0, beats: 0, beatType: 0, fifths: null };
    try {
      var sounds = root.getElementsByTagName('sound');
      for (var i = 0; i < sounds.length; i++) {
        var v = parseFloat(sounds[i].getAttribute('tempo'));
        if (v > 0) { info.tempo = v; break; }
      }
      if (!info.tempo) {
        var per = root.getElementsByTagName('per-minute')[0];
        if (per) info.tempo = parseFloat(per.textContent) || 0;
      }
      var t = root.getElementsByTagName('time')[0];
      if (t) {
        var b = t.getElementsByTagName('beats')[0];
        var bt = t.getElementsByTagName('beat-type')[0];
        info.beats = b ? (parseInt(b.textContent, 10) || 0) : 0;
        info.beatType = bt ? (parseInt(bt.textContent, 10) || 0) : 0;
      }
      var k = root.getElementsByTagName('key')[0];
      if (k) {
        var f = k.getElementsByTagName('fifths')[0];
        if (f) {
          var n = parseInt(f.textContent, 10);
          if (isFinite(n)) info.fifths = n;
        }
      }
    } catch (e) { }
    return info;
  }

  // 从 <credit> 里挖出文字，字号最大的当标题
  function parseCredits(xml) {
    var out = { title: '', subtitle: '', composer: '', raw: [] };
    try {
      var credits = xml.match(/<credit\b[^>]*>[\s\S]*?<\/credit>/g) || [];
      for (var i = 0; i < credits.length; i++) {
        var ws = credits[i].match(/<credit-words\b[^>]*>[\s\S]*?<\/credit-words>/g) || [];
        for (var j = 0; j < ws.length; j++) {
          var t = ws[j].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          if (!t) continue;
          var mSize = ws[j].match(/font-size="([\d.]+)"/);
          out.raw.push({ text: t, size: mSize ? parseFloat(mSize[1]) : 0 });
        }
      }

      var bySize = out.raw.slice().sort(function (a, b) { return b.size - a.size; });
      if (bySize.length) out.title = bySize[0].text;

      for (var k = 0; k < out.raw.length; k++) {
        if (CREDIT_ROLE_RE.test(out.raw[k].text)) { out.composer = out.raw[k].text; break; }
      }

      var rest = [];
      for (var q = 0; q < out.raw.length; q++) {
        var r = out.raw[q];
        if (r.text === out.title) continue;
        if (r.text === out.composer) continue;
        if (CREDIT_ROLE_RE.test(r.text)) continue;
        rest.push(r);
      }
      rest.sort(function (a, b) { return b.size - a.size; });
      if (rest.length) out.subtitle = rest[0].text;
    } catch (e) { }
    return out;
  }

  function renderScoreInfo() {
    var el = document.getElementById('scoreInfo');
    if (!el) return;
    var meta = scoreMeta;
    if (!meta || (!meta.title && !meta.composer && !meta.subtitle)) {
      el.hidden = true;
      return;
    }
    var html = [];
    if (meta.title) html.push('<b>《' + xmlEsc(meta.title) + '》</b>');
    if (meta.subtitle) html.push('<span>· ' + xmlEsc(meta.subtitle) + '</span>');
    if (meta.composer) html.push('<span>· ' + xmlEsc(meta.composer) + '</span>');
    el.innerHTML = html.join('&nbsp;&nbsp;');
    el.hidden = false;
  }

