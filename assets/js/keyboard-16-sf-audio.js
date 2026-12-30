/* keyboard 播放引擎拆分件：sf 音源（SpessaSynth + MS Basic.sf3）
   ------------------------------------------------------------------
   播放的音色改用 muse-encore-viewer 里的那一套：SpessaSynth 采样合成器
   + sound/MS Basic.sf3（MuseScore_General 音源，51 MB），跟 MuseEncore
   Viewer 是同一个合成器、同一份采样。

   怎么接进来的：
   · 引擎的音频出口是 playNote(n, when)（keyboard-02 定义；实时播放和
     离线合成都走它）。本件把 playNote 接管过来：音源就绪时走采样合成，
     没就绪 / 出错时退回原来的振荡器（原来的声音不会丢）。
   · SpessaSynthesizer 自己会 new 一个 AudioContext。这里把它的 m_context
     换成页面引擎的 ac —— 两边共用一个上下文，引擎给的 when（引擎
     AudioContext 的绝对时间）可以原样交给合成器，不用换算。
   · 音源的输出接到页面的 master 上：音量滑杆、录音抽头都还照旧管得到。

   SpessaSynthesizer 的包里把 AudioWorklet 处理器写成了站点根路径
   （/assets/spessasynth_processor.min-C_PheX60.js），那是 viewer 自己的
   站点根；本页面在 /app/ 下面，那个路径取不到。解决办法：把脚本读回来，
   把这两处路径改成页面的实际地址，再用 blob: 导入（不动 viewer 的文件）。

   首次使用要下载并解析 51 MB 音源：载入曲谱后自动在后台开始准备，
   点播放时若还没就绪会先等它（状态栏提示），失败则自动退回原振荡器。

   file:// 直接双击打开本地文件时：Chromium 把 origin 置为 null，并封死
   fetch / XHR / ES module / Worker / AudioWorklet —— 采样音源这五样全要用到，
   所以那条路在 file:// 下走不通。此时不去试采样器（省掉一次必然失败的 51 MB
   下载和控制台报错），直接用引擎自带的振荡器音色（keyboard-02-playback.js 的
   pianoWave）发声，播放照常。运行模式见 KB_SF.mode()：'sample' / 'osc'。
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  /* 音源资源目录：整套 muse-encore-viewer（SpessaSynth + MS Basic.sf3）随 assets/ 一起走。
     —— 基址优先用页面显式给的 window.KB_SF_BASE（独立嵌入页用 'assets/'）；
     —— 没给时按「本脚本自己的地址」推算：.../assets/js/keyboard-16-sf-audio.js → .../assets/
        （这样本件被原样拷到 mkdocs 站点里也能用：站点页面在深层路径，assets/ 在站点根下，
          相对「页面所在目录」解析必然 404，而按脚本自身地址推算与页面深度、挂载位置都无关）。 */
  var BASE_REL = (typeof window.KB_SF_BASE === 'string') ? window.KB_SF_BASE : '';
  if (!BASE_REL) {
    var selfSrc = (document.currentScript && document.currentScript.src) || '';
    if (!selfSrc) {
      var sScripts = document.getElementsByTagName('script');
      for (var si = 0; si < sScripts.length; si++) {
        if (/keyboard-16-sf-audio\.js(\?|$)/.test(sScripts[si].src)) { selfSrc = sScripts[si].src; break; }
      }
    }
    if (selfSrc) BASE_REL = selfSrc.replace(/[^/]*\/[^/]*$/, '');   // .../assets/js/x.js → .../assets/
  }
  var SYNTH_REL = BASE_REL + 'muse-encore-viewer/spessasynth-DcRuasn2.js';
  var PROC_REL = BASE_REL + 'muse-encore-viewer/spessasynth_processor.min-C_PheX60.js';
  var WORKER_REL = BASE_REL + 'muse-encore-viewer/spessasynthworker-B-jimFox.js';
  /* 音色文件（MS Basic）的取法，按优先级：
     1. 页面里设 window.KB_SF_URL → 直接用这个地址（绝对 URL 原样交给 fetch：
        跨域时对方服务器要发 Access-Control-Allow-Origin，否则浏览器拒绝读取，
        音源加载失败并自动回退到引擎振荡器；相对路径按页面所在目录解析）；
     2. 没设 → 用下面这个外链默认地址：
        jsDelivr 上的 @codename/jean-sounds —— 它是同一个 MS Basic 音色（MuseScore 的
        share/sound/MS Basic.sf3，MIT 许可）按乐器组切分后的「钢琴组」文件，
        8.8 MB vs 整包 51 MB，小 6 倍；jsDelivr 带 CORS 头、走全球 CDN + 不可变缓存，
        所以跨域可用、加载快得多（原来整包 51 MB 走 GitHub Pages 公网传输，慢到不能忍）。
        想换别的音色组（电钢琴 0.27 MB / 颤音琴 0.11 MB …）或换回整包，改这一行即可。
     3. 想用本地随站点发布的那份（离线可用、但慢）：
        设 window.KB_SF_URL = '/assets/muse-encore-viewer/sound/MS Basic.sf3'。 */
  var SF_URL_DEFAULT = 'https://cdn.jsdelivr.net/npm/@codename/jean-sounds@1.0.0/grand-piano.917fd8452785.sf3';
  var FONT_REL = (typeof window.KB_SF_URL === 'string' && window.KB_SF_URL)
    ? window.KB_SF_URL
    : SF_URL_DEFAULT;

  var synth = null;          // SpessaSynthesizer 实例
  var ready = false;         // 音源已就绪
  var loading = null;        // 加载中的 promise
  var loadError = '';        // 加载失败的原因（空 = 没失败）
  var mode = 'osc';           // 运行模式：'sample' = 采样音源；'osc' = 引擎振荡器
  // file:// 下采样音源不可用（见文件头说明），一律走引擎振荡器。
  var IS_FILE = (location.protocol === 'file:');
  var origPlayNote = null;   // 引擎原来的振荡器合成
  var origStopAll = null;    // 引擎原来的 stopAllNodes
  var origToggle = null;     // 引擎原来的 togglePlay
  var origSetNotes = null;   // 引擎原来的 setNotes
  var origStgOfflineAudio = null;   // 引擎原来的离线合成（导出视频的音轨）
  var startPending = false;    // 正等着音源就绪（期间再点播放 = 取消等待）

  /* 页面里所有相对路径都相对 /app/（页面在 /app/歌曲生成器.html） */
  function baseUrl() { return new URL('.', location.href).href; }
  function absUrl(rel) { return new URL(rel, baseUrl()).href; }

  function say(t) {
    try { if (statusEl) statusEl.textContent = t; } catch (e) { }
  }

  /* SpessaSynthesizer 的包里有一处 import：从 viewer 主包里借一个「下载音源文件」
     的小函数。主包 5 MB、整个 viewer 应用都在里面，不能整个引进来。
     那个函数做的事很简单：fetch + 存 Cache，返回 ArrayBuffer（SF2/SF3 的解析
     在合成器内部做，跟这里无关）。所以这里换成自己的一份，其余代码不动。 */
  var LOCAL_LOADER = [
    'var l = async function (u, onProg) {',
    '  try {',
    "    if (typeof caches !== 'undefined') {",
    "      var cc = await caches.open('musescoreweb-sound-v1');",
    '      var hit = await cc.match(u);',
    '      if (hit) { var ab = await hit.arrayBuffer(); if (onProg) onProg({ loaded: ab.byteLength, total: ab.byteLength }); return ab; }',
    '    }',
    '  } catch (e) { }',
    '  var res = await fetch(u);',
    "  if (!res.ok) throw new Error('音源下载失败 HTTP ' + res.status);",
    '  var buf = await res.arrayBuffer();',
    '  try {',
    "    if (typeof caches !== 'undefined') {",
    "      var c2 = await caches.open('musescoreweb-sound-v1');",
    "      await c2.put(u, new Response(buf, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(buf.byteLength) } }));",
    '    }',
    '  } catch (e2) { }',
    '  if (onProg) onProg({ loaded: buf.byteLength, total: buf.byteLength });',
    '  return buf;',
    '};'
  ].join('\n');

  /* ---------- 载入 SpessaSynth（把包里的站点根路径改成本页面的地址） ---------- */
  function importSynthModule() {
    return fetch(absUrl(SYNTH_REL)).then(function (r) {
      if (!r.ok) throw new Error('音源脚本加载失败（HTTP ' + r.status + '）');
      return r.text();
    }).then(function (txt) {
      // 去掉对 viewer 主包的依赖，换成上面那份本地下载器
      txt = txt.replace(/import\{n as l\}from"\.\/index-DXPQcfzO\.js";/, function () { return LOCAL_LOADER; });
      txt = txt.replace(/\x60\/assets\/spessasynth_processor[^\x60]*\x60/,
        '\x60' + absUrl(PROC_REL) + '\x60');
      txt = txt.replace(/\x60\/assets\/spessasynthworker[^\x60]*\x60/,
        '\x60' + absUrl(WORKER_REL) + '\x60');
      var url = URL.createObjectURL(new Blob([txt], { type: 'text/javascript' }));
      return import(url).then(function (mod) {
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { } }, 60000);
        if (!mod || !mod.SpessaSynthesizer) throw new Error('音源脚本里没有 SpessaSynthesizer');
        return mod;
      }, function (e) {
        try { URL.revokeObjectURL(url); } catch (e2) { }
        throw e;
      });
    });
  }

  /* ---------- 准备音源 ---------- */
  function sfPrepare() {
    if (loading) return loading;
    if (IS_FILE) {
      // file://：采样音源加载不了，直接用引擎振荡器，不做无谓的尝试。
      loading = Promise.resolve(null);
      mode = 'osc';
      return loading;
    }
    loading = importSynthModule().then(function (mod) {
      try { ensureAudio(); } catch (e) { }
      if (!ac) throw new Error('浏览器不支持 Web Audio');
      var s = new mod.SpessaSynthesizer(absUrl(FONT_REL));
      // 复用页面的 AudioContext：时间轴一致（when 不用换算）
      try { s.m_context = ac; } catch (e2) { }
      return s.load().then(function () { return s; });
    }).then(function (s) {
      synth = s;
      // 输出接到页面的 master：音量滑杆 / 录音抽头都照旧
      try {
        if (s.m_gain) { s.m_gain.disconnect(); s.m_gain.connect(master); }
      } catch (e3) { }
      ready = true;
      loadError = '';
      mode = 'sample';
      return s;
    });
    loading['catch'](function (e) {
      ready = false;
      loadError = (e && e.message) ? e.message : String(e);
      try { console.warn('[sf] 音源加载失败，继续用原振荡器：', e); } catch (e4) { }
    });
    return loading;
  }

  /* ---------- 力度：0-1 或 MIDI 的 0-127 都认 ---------- */
  function sfVel(n) {
    var v = (n && typeof n.vel === 'number') ? n.vel : 0.8;
    if (v > 1.001) v = v / 127;
    if (!(v > 0)) v = 0.8;
    v = Math.max(0.08, Math.min(1, v));
    return Math.round(v * 127);
  }

  /* ---------- 声道分配：所有音符（主音与倚音）共用 0-7 ----------
     倚音若用独立声道（如 8-15），这些通道从未被 setupChannel 初始化
     （无 program、无 volume），且 sendChannelMessage 的 channelOffset 计算
     会导致消息被错误路由，倚音完全无声。MuseScore 播放时倚音与主音共用
     通道，靠极短的 dur 和 velocity 区分；SF 的同音高重触发会让主音自然
     覆盖倚音，正是期望效果。 */
  function sfChannel(n) {
    var p = (n && typeof n.part === 'number') ? n.part : 0;
    if (p < 0) p = -p;
    p = p % 8;
    return p;
  }

  /* 引擎把全局 ac 临时换成 OfflineAudioContext 时（老的那条离线合成路径），
     实时合成器发到的是实时上下文、离线渲染听不到 → 那条路走原振荡器。
     新的离线合成（sfOfflineAudio）另起一个绑在离线上下文上的合成器。 */
  function isOfflineCtx(c) {
    try { return !!(c && typeof c.startRendering === 'function'); } catch (e) { return false; }
  }

  /* ---------- 接管 playNote / stopAllNodes ---------- */
  function playNote(n, when) {
    if (ready && synth && ac && !isOfflineCtx(ac)) {
      try {
        var t = Math.max(when, ac.currentTime + 0.005);
        var ch = sfChannel(n);
        var dur = (n && n.dur > 0) ? n.dur : 0.25;
        synth.noteOn(ch, n.midi, sfVel(n), t);
        synth.noteOff(ch, n.midi, t + dur);
        return;
      } catch (e) { }
    }
    if (origPlayNote) origPlayNote(n, when);
  }

  function stopAllNodes() {
    if (ready && synth) { try { synth.stopAll(true); } catch (e) { } }
    if (origStopAll) origStopAll();
  }

  /* ---------- 离线合成（导出视频的音轨）：也用同一套采样音源 ----------
     引擎原来的 stgOfflineAudio 用 OfflineAudioContext + 振荡器合成整首曲子。
     这里换成一个绑在同一个 OfflineAudioContext 上的采样合成器：
     worklet 的消息能在离线渲染开始前送到，音色和实时播放一致。
     万一（合成器起不来 / 渲染出来是静音）就退回引擎原来的做法。 */
  function sfOfflineAudio(durSec) {
    var fallback = function () {
      return origStgOfflineAudio ? origStgOfflineAudio(durSec) : Promise.resolve(false);
    };
    var Ctor = null;
    try { Ctor = synth && synth.constructor; } catch (e) { Ctor = null; }
    var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!ready || !Ctor || !OAC || !notes.length) return fallback();
    var sr = 48000;
    var totalFrames = Math.max(1, Math.ceil((durSec + 0.8) * sr));
    var oac = null;
    try { oac = new OAC(2, totalFrames, sr); } catch (e2) { return fallback(); }
    var s = null;
    return (async function () {
      s = new Ctor(absUrl(FONT_REL));
      try { s.m_context = oac; } catch (e3) { }
      await s.load();
      for (var i = 0; i < notes.length; i++) {
        var n = notes[i];
        var t = 0.15 + n.time;
        var ch = sfChannel(n);
        s.noteOn(ch, n.midi, sfVel(n), t);
        s.noteOff(ch, n.midi, t + ((n.dur > 0) ? n.dur : 0.25));
      }
      var buf = await oac.startRendering();
      var L = buf.getChannelData(0);
      var R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
      // 抽看有没有真声音（worklet 的消息要是没赶上渲染位置，就会是静音）
      var peak = 0;
      for (var k = 0; k < L.length; k += 97) { var v = Math.abs(L[k]); if (v > peak) peak = v; }
      if (!(peak > 0.0005)) throw new Error('离线合成没有声音');
      mp4.chunks = [new Float32Array(L), new Float32Array(R)];
      mp4.frames = L.length;
      return true;
    })().then(function (ok) { return ok; }, function (err) {
      try { console.warn('[sf] 离线合成失败，改用原来的振荡器：', err); } catch (e4) { }
      return fallback();
    });
  }

  /* ---------- 接线 ---------- */
  origPlayNote = window.playNote;
  origStopAll = window.stopAllNodes;
  origToggle = window.togglePlay;
  origSetNotes = window.setNotes;
  origStgOfflineAudio = window.stgOfflineAudio;
  window.playNote = playNote;
  window.stopAllNodes = stopAllNodes;
  if (origStgOfflineAudio) window.stgOfflineAudio = sfOfflineAudio;

  /* 载入曲谱后就在后台准备音源（51 MB：下载 + 解析要几秒） */
  if (origSetNotes) {
    window.setNotes = function () {
      var r = origSetNotes.apply(this, arguments);
      if (!ready && !loadError && !IS_FILE) { try { sfPrepare(); } catch (e) { } }
      return r;
    };
  }

  /* 播放按钮：音源还没就绪时先等它（引擎原来是用 addEventListener 绑的
     togglePlay，改 window.togglePlay 不起作用，这里把原来那个监听摘掉重绑） */
  var btn = document.getElementById('playBtn');
  if (btn && origToggle) {
    try { btn.removeEventListener('click', origToggle); } catch (e) { }
    btn.addEventListener('click', function () {
      if (playing) { origToggle(); return; }                 // 暂停：原样
      if (IS_FILE) {
        // file://：采样音源用不了，走引擎振荡器。先把音频上下文建好并唤醒，
        // 再开播（浏览器要求 AudioContext 在用户手势里启动）。
        if (!window.__kbFileHint) {
          window.__kbFileHint = 1;
          say('直开（file://）：浏览器安全限制禁止加载采样音源，当前为内置振荡器音色；要采样钢琴请双击同目录「一键播放带音效.bat」');
        }
        try { ensureAudio(); if (ac) ac.resume(); } catch (e8) { }
        origToggle();
        return;
      }
      if (ready || loadError) { origToggle(); return; }     // 已就绪 / 加载失败：直接播
      if (startPending) { startPending = false; return; }    // 等音源时又点了一下 = 取消
      try { ensureAudio(); if (ac) ac.resume(); } catch (e2) { }   // 趁这次点击把音频上下文唤醒
      var keep = '';
      try { keep = statusEl ? statusEl.textContent : ''; } catch (e5) { }
      say('正在加载音源（MS Basic.sf3，51 MB）…');
      startPending = true;
      var go = function () {
        if (!startPending) return;                          // 期间被取消了
        startPending = false;
        try {
          if (statusEl) {
            statusEl.textContent = loadError
              ? ('音源加载失败（' + loadError + '），已改用原来的合成器')
              : keep;
          }
        } catch (e6) { }
        try { origToggle(); } catch (e3) { }
      };
      sfPrepare().then(go, go);
    });
  }

  /* ---------- 给外部（调试 / 别的页面）用的小口子 ---------- */
  window.KB_SF = {
    prepare: sfPrepare,
    isReady: function () { return ready; },
    error: function () { return loadError; },
    mode: function () { return mode; },
    synth: function () { return synth; },
    font: absUrl(FONT_REL)
  };
})();
