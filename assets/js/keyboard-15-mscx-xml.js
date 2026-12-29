/* keyboard-15-mscx-xml.js —— .mscx → MusicXML（给引擎的简谱渲染器用）
   ------------------------------------------------------------------
   .mscz 是 zip，里面只有 MuseScore 自己的 .mscx，没有 MusicXML；
   而页面的简谱（jp2 渲染器）是按「MusicXML + SVG 坐标」画的。
   这里把 .mscx 翻译成一份 MusicXML：每个谱表一个 part（钢琴上下行 → 两行简谱），
   音符 / 休止 / 连音 / 三连音 / 装饰音 / 调号 / 拍号 / 速度都翻译过去，
   引擎的 parseMusicXML（score.notes）与 parseJpXml（简谱）就能直接用。
   由页面在 keyboard-14-mscz.js 之后引入。 */
(function () {
  'use strict';

  var STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  var TPC_NAMES = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];   // F C G D A E B（MuseScore tpc 顺序）
  var DUR_BASE = {                       // 以 1/4 音符为单位的拍数
    'breve': 8, 'whole': 4, 'half': 2, 'quarter': 1, 'eighth': 0.5,
    '16th': 0.25, '32nd': 0.125, '64th': 0.0625, '128th': 0.03125, 'long': 16
  };

  // MuseScore 的 tpc（音级拼写）→ step / alter
  function tpcToSp(tpc) {
    var i, alter;
    if (tpc >= 13 && tpc <= 19) { i = tpc - 13; alter = 0; }
    else if (tpc >= 6 && tpc <= 12) { i = tpc - 6; alter = -1; }
    else if (tpc >= 20 && tpc <= 26) { i = tpc - 20; alter = 1; }
    else if (tpc >= 27 && tpc <= 33) { i = tpc - 27; alter = 2; }
    else if (tpc >= -1 && tpc <= 5) { i = tpc + 1; alter = -2; }
    else return null;
    return { step: TPC_NAMES[i], alter: alter };
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function kids(el, tag) {
    var out = [], i;
    if (!el) return out;
    for (i = 0; i < el.children.length; i++) if (el.children[i].tagName === tag) out.push(el.children[i]);
    return out;
  }
  function kid(el, tag) { var a = kids(el, tag); return a.length ? a[0] : null; }
  function txt(el, tag) { var c = kid(el, tag); return c ? c.textContent.trim() : ''; }

  // 调号：MuseScore 4 写 <concertKey>-5</concertKey>（concertKey = 实际音高的调号），
  // MuseScore 2/3 写 <accidental>-5</accidental>。两种都认，认不出就当 C 大调。
  function keyFifths(el) {
    if (!el) return null;
    var v = parseInt(txt(el, 'concertKey'), 10);
    if (isNaN(v)) v = parseInt(txt(el, 'actualKey'), 10);
    if (isNaN(v)) v = parseInt(txt(el, 'accidental'), 10);
    if (isNaN(v)) v = parseInt(txt(el, 'subtype'), 10);
    return isNaN(v) ? null : v;
  }

  function keyAlterOf(fifths, step) {
    var map = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
    var sharp = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
    var flat = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
    var i;
    if (fifths > 0) for (i = 0; i < fifths && i < 7; i++) map[sharp[i]] = 1;
    else if (fifths < 0) for (i = 0; i < -fifths && i < 7; i++) map[flat[i]] = -1;
    return map[step] || 0;
  }

  function clefXml(sub) {
    sub = String(sub || '').toUpperCase();
    if (sub === 'F') return '<sign>F</sign><line>4</line>';
    if (sub === 'C') return '<sign>C</sign><line>3</line>';
    if (sub === 'G') return '<sign>G</sign><line>2</line>';
    return '';
  }

  // <location>（mscx 的跨位置）→ 绝对 tick
  // startPos：spanner 起点在当前小节内的偏移（tick）。
  // 少了它，同一小节内的连音线会算错目标位置 —— 起点在小节内的偏移被丢掉，
  // 终点音的 tick 对不上 → 简谱里 tie 弧线整条丢失（只有起点落在小节首位时才对）。
  function locTicks(locWrap, curMeasureStart, measureTicks, div, startPos) {
    var loc = kid(locWrap, 'location');
    if (!loc) return null;
    var ms = parseInt(txt(loc, 'measures'), 10) || 0;
    var fr = txt(loc, 'fractions');
    var add = 0;
    if (fr) {
      var m = /^(\d+)\s*\/\s*(\d+)$/.exec(fr);
      if (m) add = (parseInt(m[1], 10) / parseInt(m[2], 10)) * (div * 4);
    }
    return curMeasureStart + (startPos || 0) + ms * measureTicks + add;
  }

  /* MuseScore 4 的倚音标记是 <Chord> 的直接子元素（空元素），不在 <Note> 里：
       <acciaccatura/> 短倚音（带斜杠）、<appoggiatura/> 长倚音、
       <grace4/> <grace8/> <grace16/> <grace32/> … 按时值分的倚音。
     MuseScore 3 才是 <Note><grace>1</grace></Note>（readNote 里认）。
     认不出来的话，转出来的 MusicXML 没有 <grace/>，简谱渲染器会把倚音
     当成普通音符 → 简谱数字跟五线谱符头配不上（整行错位）。 */
  var GRACE_TAGS = ['acciaccatura', 'appoggiatura', 'appoggiaturabefore',
    'grace', 'grace4', 'grace8', 'grace16', 'grace32', 'grace64', 'grace128'];
  function graceTagOf(el) {
    for (var i = 0; i < GRACE_TAGS.length; i++) if (kid(el, GRACE_TAGS[i])) return GRACE_TAGS[i];
    return '';
  }

  /* <location>：声部内的位置偏移。
     MuseScore 用它把声部起点挪到小节中间（例如右手先空两拍半再进）。
     单位是全音符的分数（1/4 = 一个四分音符）——和 MuseScore 的
     Location::relTick() 一致（只看 fractions，不看 measures）。
     少了它，这一小节后面的拍位会整段错开
     （《光彩渐逝的故事》第 19 小节第二声部就有 1/4+1/4+1/8 的偏移）。 */
  function locOffset(el, div) {
    var fr = txt(el, 'fractions');
    if (!fr) return 0;
    var m = /^(\d+)\s*\/\s*(\d+)$/.exec(fr);
    if (!m) return 0;
    var num = parseInt(m[1], 10), den = parseInt(m[2], 10);
    if (!(den > 0)) return 0;
    return (num / den) * (div * 4);
  }

  /* ---------- 读一个 voice 的元素流 → 事件列表 ---------- */
  // 返回 { evs, off, end }：
  //   evs  事件列表
  //   off  本声部第一个音在小节里的起点（tick，可能被 <location> 挪过）
  //   end  本声部最后一个音结束后的位置（tick）
  function readVoice(voice, div, measureTicks) {
    var evs = [], pos = 0, firstPos = -1;
    walk(voice.children, null);

    function walk(list, tup) {
      var pendingStart = false, lastEv = null;
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (el.tagName === 'location') {
          // 声部内的位置偏移：后面所有音整体挪一段
          pos += locOffset(el, div);
          continue;
        }
        if (el.tagName === 'Tuplet') {
          var an = parseInt(txt(el, 'actualNotes'), 10) || 3;
          var nn = parseInt(txt(el, 'normalNotes'), 10) || 2;
          if (kids(el, 'Chord').length || kids(el, 'Rest').length) {
            // MuseScore 3：连音的音符嵌在 <Tuplet> 里
            var st0 = evs.length;
            walk(el.children, { actual: an, normal: nn });
            if (evs.length > st0) { evs[st0].tupletStart = true; evs[evs.length - 1].tupletStop = true; }
          } else {
            // MuseScore 4：<Tuplet> 只是个标记，后面的同级音符都属于它，直到 <endTuplet/>
            // （认不出来的话，每组连音都会多算时值 → 拍位逐小节漂移）
            tup = { actual: an, normal: nn };
            pendingStart = true;
          }
          continue;
        }
        if (el.tagName === 'endTuplet') {
          if (lastEv) lastEv.tupletStop = true;   // 结束标记在这组连音的最后一个音符之后
          tup = null;
          continue;
        }
        if (el.tagName === 'Chord') {
          var d = durOf(el, div, tup, measureTicks);
          var gtag = graceTagOf(el);        // MuseScore 4：倚音标在 <Chord> 上
          var notes = [], ns = kids(el, 'Note'), k;
          for (k = 0; k < ns.length; k++) {
            var nt = readNote(ns[k]);
            if (!nt) continue;
            if (gtag) { nt.grace = true; nt.graceSlash = (gtag === 'acciaccatura'); }
            notes.push(nt);
          }
          if (notes.length) {
            var cev = { kind: 'chord', pos: pos, dur: d.dur, type: d.type, dots: d.dots, notes: notes, tuplet: tup, grace: !!gtag };
            // 倚音的「有效时值」：MuseScore 4 在 <Chord> 里用 <duration> 写实际时值
            // （如 <duration>1/32</duration>，单位是全音符的分数）。播放时取它与
            // 记谱时值里的小者 —— 这正是 MuseScore 4 倚音时长的决定因素。
            if (gtag) {
              var gdt = graceDurTicks(el, d.dur, div);
              if (gdt > 0) cev.graceDur = Math.round(gdt * 480 / div);
            }
            // 琶音：<Arpeggio> 是 <Chord> 的直接子元素（subtype：0 普通 / 2 向下 / 5 向下直线）
            var arpEl = kid(el, 'Arpeggio');
            if (arpEl) {
              var at = parseInt(txt(arpEl, 'subtype'), 10);
              if (isNaN(at)) at = 0;
              cev.arp = { type: at };
            }
            if (firstPos < 0) firstPos = pos;
            if (pendingStart) { cev.tupletStart = true; pendingStart = false; }
            evs.push(cev);
            lastEv = cev;
          }
          if (!gtag) pos += d.dur;         // 倚音不占时值
          continue;
        }
        if (el.tagName === 'Rest') {
          var rd = durOf(el, div, tup, measureTicks);
          if (firstPos < 0) firstPos = pos;
          evs.push({ kind: 'rest', pos: pos, dur: rd.dur, type: rd.type, dots: rd.dots, notes: [], tuplet: tup, measureRest: rd.measureRest });
          pos += rd.dur;
          continue;
        }
        if (el.tagName === 'Slur') {
          // 连音弧起点（mscx 里是 voice 的直接子元素，带 <next> 指向终点）
          var nx = kid(el, 'next');
          if (nx) evs.push({ kind: 'slur', pos: pos, loc: nx });
          continue;
        }
      }
    }

    /* 倚音有效时值（tick）：<duration> 覆盖值与记谱时值里的小者。
       <duration>1/32</duration> = 1/32 全音符 = 60 tick（四分音符 = 480 tick）。 */
    function graceDurTicks(el, typeTicks, div) {
      var fr = txt(el, 'duration');
      if (!fr) return typeTicks;
      var m = /^(\d+)\s*\/\s*(\d+)$/.exec(fr);
      if (!m) return typeTicks;
      var den = parseInt(m[2], 10);
      if (!(den > 0)) return typeTicks;
      var t = Math.round((parseInt(m[1], 10) / den) * div * 4);
      if (!(t > 0)) return typeTicks;
      return Math.min(t, typeTicks);      // 记谱时值封顶
    }

    function durOf(el, div, tup, measureTicks) {
      var dt = txt(el, 'durationType');
      var base = DUR_BASE[dt];
      var measureRest = false;
      if (dt === 'measure') { measureRest = true; base = null; }
      if (base == null) base = (measureTicks / div);
      var dots = 0, ds = kids(el, 'dots');
      if (ds.length) dots = parseInt(ds[0].textContent, 10) || 0;
      var beats = base;
      for (var i = 0; i < dots; i++) beats += base / Math.pow(2, i + 1);
      var dur = Math.round(beats * div);
      if (tup) dur = Math.round(dur * tup.normal / tup.actual);
      return { dur: dur, type: (dt === 'measure' ? 'whole' : dt), dots: dots, measureRest: measureRest };
    }
    return { evs: evs, off: (firstPos < 0 ? 0 : firstPos), end: pos };
  }

  function readNote(nt) {
    var pitch = parseInt(txt(nt, 'pitch'), 10);
    var tpc = parseInt(txt(nt, 'tpc'), 10);
    if (isNaN(pitch)) return null;
    var sp = tpcToSp(tpc);
    var step = sp ? sp.step : 'C', alter = sp ? sp.alter : 0;
    var octave = Math.round((pitch - alter - (STEP_SEMI[step] || 0)) / 12) - 1;
    // MuseScore 3 的写法：<Note><grace>1</grace></Note>（1 = 带斜杠的短倚音）
    var gEl = kid(nt, 'Grace') || kid(nt, 'grace');
    var grace = !!gEl;
    var graceSlash = grace && (gEl.getAttribute('slash') === 'yes' || (gEl.textContent || '').trim() === '1');
    // 连音线：<Spanner type="Tie"> 带 <next>（起点）或 <prev>（终点）
    var tieStart = false, tieStop = false, tieEndLoc = null, tiePrevLoc = null;
    var sps = kids(nt, 'Spanner');
    for (var i = 0; i < sps.length; i++) {
      if (sps[i].getAttribute('type') !== 'Tie') continue;
      var nx = kid(sps[i], 'next'), pv = kid(sps[i], 'prev');
      // mscx 里连音线拆成两个 Spanner：起点带 <next>、终点带 <prev>。
      // 两者必须独立判定（原来写成 else if，同一个 Spanner 同时带 next/prev 时终点会被吞掉）。
      if (nx) { tieStart = true; tieEndLoc = nx; }
      if (pv) { tieStop = true; tiePrevLoc = pv; }
    }
    return {
      pitch: pitch, step: step, alter: alter, octave: octave,
      grace: grace, tieStart: tieStart, tieStop: tieStop,
      tieEndLoc: tieEndLoc, tiePrevLoc: tiePrevLoc
    };
  }

  /* ---------- 事件 → MusicXML ---------- */
  function evToXml(ev, vnum, div, fifths, measureStart, measureTicks, ctx) {
    var out = [], i, n;
    var absTick = measureStart + ev.pos;

    if (ev.kind === 'slur') {
      var et = locTicks(ev.loc, measureStart, measureTicks, div, ev.pos);
      if (et != null) ctx.pendingSlur.push({ tick: et, start: absTick });
      return '';
    }
    if (ev.kind === 'rest') {
      var rx = '<note><rest' + (ev.measureRest ? ' measure="yes"' : '') + '/>' +
        '<duration>' + ev.dur + '</duration>' +
        '<voice>' + vnum + '</voice>' +
        (ev.type ? '<type>' + ev.type + '</type>' : '') +
        dotsXml(ev.dots) +
        (ev.tuplet ? '<notations><tuplet type="start" number="1"/></notations>' : '') +
        '</note>';
      return rx;
    }

    var slurStartHere = false, slurStopHere = false;
    for (i = 0; i < ctx.pendingSlur.length; i++) {
      if (ctx.pendingSlur[i].start === absTick) { slurStartHere = true; break; }
    }
    // 连奏线终点：以前只写 start 不写 stop，简谱里 slur 弧线永远配不成对 → 整条不画。
    for (i = 0; i < ctx.pendingSlur.length; i++) {
      if (ctx.pendingSlur[i].tick === absTick) { slurStopHere = true; ctx.pendingSlur.splice(i, 1); break; }
    }

    for (i = 0; i < ev.notes.length; i++) {
      n = ev.notes[i];
      var isStart = (i === 0);
      // 连音终点：mscx 里带 <prev> 的音符就是终点（最可靠，直接用）；
      // 再用 tick 匹配补一条，覆盖只写 <next> 没写 <prev> 的情况。
      var tieStop = !!n.tieStop;
      for (var j = 0; j < ctx.pendingTie.length; j++) {
        if (ctx.pendingTie[j].tick === absTick && ctx.pendingTie[j].pitch === n.pitch) {
          tieStop = true; ctx.pendingTie.splice(j, 1); break;
        }
      }
      var x = '<note>';
      if (n.grace) x += '<grace' + (n.graceSlash ? ' slash="yes"' : '') + (ev.graceDur ? ' mdur="' + ev.graceDur + '"' : '') + '/>';
      if (!isStart) x += '<chord/>';
      x += '<pitch><step>' + n.step + '</step>';
      if (n.alter) x += '<alter>' + n.alter + '</alter>';
      x += '<octave>' + n.octave + '</octave></pitch>';
      // 倚音不占时值：MusicXML 里倚音没有 <duration>（引擎按 dur=0 处理，时间轴不推进）
      if (!n.grace) x += '<duration>' + ev.dur + '</duration>';
      if (isStart && n.tieStart) x += '<tie type="start"/>';
      if (isStart && tieStop) x += '<tie type="stop"/>';
      x += '<voice>' + vnum + '</voice>';
      x += '<type>' + (ev.type || 'quarter') + '</type>';
      x += dotsXml(ev.dots);
      // 临时记号：与调号不一致才写（引擎按它画 ♯♭♮）
      if (n.alter !== keyAlterOf(fifths, n.step)) {
        x += '<accidental>' + accName(n.alter) + '</accidental>';
      }
      if (ev.tuplet) {
        x += '<time-modification><actual-notes>' + ev.tuplet.actual + '</actual-notes><normal-notes>' + ev.tuplet.normal + '</normal-notes></time-modification>';
      }
      var not = '';
      if (isStart && n.tieStart) not += '<tied type="start"/>';
      if (isStart && tieStop) not += '<tied type="stop"/>';
      if (isStart && slurStartHere) not += '<slur number="1" type="start"/>';
      if (isStart && slurStopHere) not += '<slur number="1" type="stop"/>';
      // 连音标记成对：第一个音写 start、最后一个音写 stop（简谱据此画直角括号）
      if (isStart && ev.tuplet && ev.tupletStart) not += '<tuplet type="start" number="1"/>';
      if (isStart && ev.tuplet && ev.tupletStop) not += '<tuplet type="stop" number="1"/>';
      // 琶音：写在和弦的第一个音上（引擎据此把和弦的音依次铺开发声）
      if (isStart && ev.arp) {
        not += '<arpeggiate number="1" direction="' +
          ((ev.arp.type === 2 || ev.arp.type === 5) ? 'down' : 'up') + '"/>';
      }
      if (not) x += '<notations>' + not + '</notations>';
      x += '</note>';
      out.push(x);
      // 连音线起点：登记终点（同一谱表、同一音高）
      if (isStart && n.tieStart && n.tieEndLoc) {
        var et2 = locTicks(n.tieEndLoc, measureStart, measureTicks, div, ev.pos);
        if (et2 != null) ctx.pendingTie.push({ tick: et2, pitch: n.pitch });
      }
    }
    return out.join('');
  }

  function accName(alter) {
    if (alter === 0) return 'natural';
    if (alter === 1) return 'sharp';
    if (alter === -1) return 'flat';
    if (alter === 2) return 'double-sharp';
    if (alter === -2) return 'flat-flat';
    return 'natural';
  }
  function dotsXml(dots) {
    var s = '';
    for (var i = 0; i < (dots || 0); i++) s += '<dot/>';
    return s;
  }

  /* ---------- 一个谱表（part）→ MusicXML 片段 ---------- */
  function staffToXml(staffEl, clef, div, fifths0) {
    var measures = kids(staffEl, 'Measure');
    var out = [], mnum = 0;
    var measureStart = 0;
    var beats = 4, beatType = 4, fifths = fifths0;
    var ctx = { pendingTie: [], pendingSlur: [] };

    for (var mi = 0; mi < measures.length; mi++) {
      mnum++;
      var m = measures[mi];
      var attrs = [], body = [];
      var voices = kids(m, 'voice');
      var isFirst = (mi === 0);
      var sawKey = false, sawTime = false;

      // 先扫本小节的拍号，再算小节长度：
      // <TimeSig> 在 mscx 里排在 voice 的开头（有时排在 <Rest> 之前，有时排在其它元素之后），
      // 而整小节休止符（<durationType>measure</durationType>）的时长要按小节长度算。
      // 若先按「上一小节遗留的拍号」算 measureTicks，转换拍号的那一小节就会算错：
      //   整小节休止按旧拍号算（3/4 的曲子里写成 4 拍 = 1920 tick），
      //   后面每个小节都按多出来的 1 拍累积 → 该谱表的拍位整段后移，
      //   音频（刻版时间线）与谱面（MusicXML）对不上。
      // 《欢愉的源泉》就是这种：上行谱表第 1–7 小节是整小节休止，
      // 第 8 小节起的音比实际晚了整整 1 拍。
      for (var viS = 0; viS < voices.length; viS++) {
        var vS = voices[viS];
        for (var ciS = 0; ciS < vS.children.length; ciS++) {
          var elS = vS.children[ciS];
          if (elS.tagName !== 'TimeSig') continue;
          var snS = parseInt(txt(elS, 'sigN'), 10), sdS = parseInt(txt(elS, 'sigD'), 10);
          if (snS > 0 && sdS > 0) { beats = snS; beatType = sdS; }
        }
      }
      var measureTicks = Math.round(beats * (div * 4 / beatType));

      // 本小节里的调号 / 拍号 / 速度 / 谱号
      for (var vi = 0; vi < voices.length; vi++) {
        var v = voices[vi];
        for (var ci = 0; ci < v.children.length; ci++) {
          var el = v.children[ci];
          if (el.tagName === 'KeySig') {
            var acc = keyFifths(el);
            if (acc != null) { fifths = acc; attrs.push('<key><fifths>' + fifths + '</fifths></key>'); sawKey = true; }
          } else if (el.tagName === 'TimeSig') {
            var sn = parseInt(txt(el, 'sigN'), 10), sd = parseInt(txt(el, 'sigD'), 10);
            if (sn > 0 && sd > 0) {
              beats = sn; beatType = sd;
              attrs.push('<time><beats>' + beats + '</beats><beat-type>' + beatType + '</beat-type></time>');
              sawTime = true;
            }
          } else if (el.tagName === 'Tempo') {
            var tp = parseFloat(txt(el, 'tempo'));
            if (tp > 0) {
              var bpm = Math.round(tp * 60);
              body.push('<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>' +
                '<per-minute>' + bpm + '</per-minute></metronome></direction-type><sound tempo="' + bpm + '"/></direction>');
            }
          } else if (el.tagName === 'Clef') {
            var cc = clefXml(txt(el, 'concertClef') || txt(el, 'transposingClef') || txt(el, 'subtype'));
            if (cc) attrs.push('<clef>' + cc + '</clef>');
          }
        }
      }

      // 逐声部出音符。声部起点不一定是小节头（mscx 里用 <location> 挪过），
      // 所以按「上一声部结束位置 → 本声部起点」发 <backup>/<forward>；
      // 一律按整小节 backup，短了声部漏掉的那一截会顶进下一小节，
      // 后面所有小节的拍位整段错开（滚动框就跟着对不上音符）。
      var cursor = 0;
      for (var vi2 = 0; vi2 < voices.length; vi2++) {
        var rv = readVoice(voices[vi2], div, measureTicks);
        var evs = rv.evs;
        if (!evs.length) continue;
        var delta = rv.off - cursor;
        if (delta > 0) body.push('<forward><duration>' + delta + '</duration></forward>');
        else if (delta < 0) body.push('<backup><duration>' + (-delta) + '</duration></backup>');
        for (var ei = 0; ei < evs.length; ei++) {
          var s = evToXml(evs[ei], vi2 + 1, div, fifths, measureStart, measureTicks, ctx);
          if (s) body.push(s);
        }
        cursor = rv.end;
      }

      if (isFirst) {
        attrs.unshift('<divisions>' + div + '</divisions>');
        if (!sawKey) attrs.splice(1, 0, '<key><fifths>' + fifths + '</fifths></key>');
        if (!sawTime) attrs.splice(2, 0, '<time><beats>' + beats + '</beats><beat-type>' + beatType + '</beat-type></time>');
        attrs.push('<clef>' + (clefXml(clef) || '<sign>G</sign><line>2</line>') + '</clef>');
      }

      out.push('<measure number="' + mnum + '">' +
        (attrs.length ? '<attributes>' + attrs.join('') + '</attributes>' : '') +
        body.join('') + '</measure>');
      measureStart += measureTicks;
    }
    return { xml: out.join(''), measures: mnum };
  }

  /* ---------- 主入口：.mscx 文本 → MusicXML 文本 ---------- */
  function mscxToMusicXml(xmlText) {
    var doc;
    try { doc = new DOMParser().parseFromString(xmlText, 'text/xml'); } catch (e) { return ''; }
    if (!doc || doc.getElementsByTagName('parsererror').length) return '';
    var scoreEl = doc.getElementsByTagName('Score')[0];
    if (!scoreEl) return '';
    var div = parseInt(txt(scoreEl, 'Division'), 10) || 480;

    var staffEls = [], i;
    for (i = 0; i < scoreEl.children.length; i++) {
      var el = scoreEl.children[i];
      if (el.tagName === 'Staff' && el.getAttribute('id')) staffEls.push(el);
    }
    if (!staffEls.length) return '';

    var partEl = kid(scoreEl, 'Part');
    var partName = partEl ? txt(partEl, 'trackName') : '';
    var clefs = [];
    if (partEl) {
      var stEls = kids(partEl, 'Staff');
      for (i = 0; i < stEls.length; i++) clefs.push(txt(stEls[i], 'defaultClef'));
    }

    var fifths0 = 0;
    var ks = doc.getElementsByTagName('KeySig');
    if (ks.length) {
      var a0 = keyFifths(ks[0]);
      if (a0 != null) fifths0 = a0;
    }

    var list = '', body = '', maxM = 0;
    for (i = 0; i < staffEls.length; i++) {
      var r = staffToXml(staffEls[i], clefs[i] || '', div, fifths0);
      if (r.measures > maxM) maxM = r.measures;
      list += '<score-part id="P' + (i + 1) + '"><part-name>' + esc(partName || ('Part ' + (i + 1))) + '</part-name></score-part>';
      body += '<part id="P' + (i + 1) + '">' + r.xml + '</part>';
    }
    if (!maxM) return '';
    return '<?xml version="1.0" encoding="UTF-8"?>' +
      '<score-partwise version="4.0"><part-list>' + list + '</part-list>' + body + '</score-partwise>';
  }

  window.mscxToMusicXml = mscxToMusicXml;
})();
