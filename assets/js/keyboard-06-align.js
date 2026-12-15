/* keyboard 播放引擎拆分件：MIDI ↔ 谱面对齐（贪心/分组/LCS/补洞/单调）
   原文件 assets/keyboard-core.js 行 1725–2399（外层 IIFE 包装已去掉，本件自带 use strict）。
   由页面按序号 <script> 直接引入；13 件之间存在加载期依赖，引入顺序不可调换。 */
'use strict';
  // ---------------- MIDI 与谱面的音符对齐 ----------------
  // 两边都是按时间排好序的音符序列，用「同音高、向后推进」的贪心匹配：
  //   · 起点允许回退 3 个，避免贪心提前跳过谱面音符后无法回补
  //   · 只有整体匹配率很低时才启用「同音名不同八度」
  function matchPass(midiList, sList, usePitchClass) {
    var map = new Array(midiList.length);
    var used = new Array(sList.length);
    var si = 0, matched = 0, mi, k;

    for (mi = 0; mi < midiList.length; mi++) {
      map[mi] = -1;
      var target = midiList[mi].midi;
      var from = Math.max(0, si - 3);
      var limit = Math.min(sList.length, si + 48);
      var found = -1;

      for (k = from; k < limit; k++) {
        if (!used[k] && sList[k].midi === target) { found = k; break; }
      }
      if (found < 0 && usePitchClass) {
        for (k = from; k < limit; k++) {
          if (!used[k] && (sList[k].midi % 12) === (target % 12)) { found = k; break; }
        }
      }
      if (found >= 0) {
        used[found] = true;
        map[mi] = sList[found].scoreIndex;
        if (found + 1 > si) si = found + 1;
        matched++;
      }
    }
    return { map: map, matched: matched };
  }

  // 顺序贪心一旦往前跳过头就再也回不来，后半程会全灭。
  // 这里补一个完全不依赖顺序的匹配：把两边时间都归一化到 [0,1]，
  // 按「时间接近 + 同音高」找最近的未使用音符。
  function matchByTime(midiList, sList) {
    var n = midiList.length, m = sList.length;
    var map = new Array(n), used = new Array(m);
    var i, k, matched = 0;
    for (i = 0; i < n; i++) map[i] = -1;
    if (!n || !m) return { map: map, matched: 0 };

    var tMax = 0, sMax = 0;
    for (i = 0; i < n; i++) if ((midiList[i].time || 0) > tMax) tMax = midiList[i].time;
    for (i = 0; i < m; i++) if ((sList[i].ts || 0) > sMax) sMax = sList[i].ts;
    if (!tMax || !sMax) return { map: map, matched: 0 };

    var tol = 0.10;   // 时间容差（占全曲比例）
    for (i = 0; i < n; i++) {
      var tn = (midiList[i].time || 0) / tMax;
      var best = -1, bestD = 1e9;
      for (k = 0; k < m; k++) {
        if (used[k]) continue;
        if (sList[k].midi !== midiList[i].midi) {
          if ((sList[k].midi % 12) !== (midiList[i].midi % 12)) continue;
        }
        var d = Math.abs((sList[k].ts || 0) / sMax - tn);
        if (d > tol) continue;
        if (d < bestD) { bestD = d; best = k; }
      }
      if (best >= 0) {
        used[best] = 1;
        map[i] = sList[best].scoreIndex;
        matched++;
      }
    }
    return { map: map, matched: matched };
  }

  // MIDI 和谱面里「同一时刻的和弦 / 双手音符」先后顺序可能不同，
  // 贪心匹配偶尔会把靠后的 MIDI 音符对到更靠前的谱面音符上，
  // 表现出来就是「光标回退一个音符」。这里强制映射单调不回退。
  // 强制映射「跨时间点」单调：光标只能往前走。
  // 同一时刻的和弦 / 双手音在 MIDI 和谱面里的先后顺序本来就可能不同（谱面 36 在前、
  // MIDI 76 在前都很正常），所以同一组的音不做限制，否则和弦的两个音会被压成同一个。
  function monotoneScoreMap(map, midiList) {
    var last = -1, prevT = -1e9, i, v, t, sameGroup;
    for (i = 0; i < map.length; i++) {
      v = map[i];
      if (v < 0) continue;
      t = (midiList && midiList[i]) ? (midiList[i].time || 0) : 0;
      sameGroup = Math.abs(t - prevT) <= 0.02;
      if (!sameGroup && v < last) map[i] = last;
      if (map[i] > last) last = map[i];
      prevT = t;
    }
  }

  // 按「起音时刻分组」对齐：两边各自把同一时刻的音符分到一组，组与组按时间
  // 顺序对应（允许相邻组复用，处理滚奏/拆开的和弦），组内再按音高（先同音高、
  // 再同音级）配对。这样天然按时间单调，不会出现「光标回退一个音符」。
  function matchGroups(midiList, sList) {
    var n = midiList.length, m = sList.length, i, q;
    var map = new Array(n);
    for (i = 0; i < n; i++) map[i] = -1;
    if (!n || !m) return { map: map, matched: 0, ordered: true };

    function groupsOf(list, isMidi, eps) {
      var gs = [], cur = null;
      for (var z = 0; z < list.length; z++) {
        var tv = isMidi ? (list[z].time || 0) : (list[z].ts || 0);
        if (!cur || Math.abs(tv - cur.t) > eps) { cur = { t: tv, idx: [] }; gs.push(cur); }
        cur.idx.push(z);
      }
      return gs;
    }
    var mg = groupsOf(midiList, true, 0.02);
    var sg = groupsOf(sList, false, 1e-6);

    var tMax = 0, sMax = 0;
    for (q = 0; q < n; q++) if ((midiList[q].time || 0) > tMax) tMax = midiList[q].time;
    for (q = 0; q < m; q++) if ((sList[q].ts || 0) > sMax) sMax = sList[q].ts;
    if (!tMax || !sMax) return { map: map, matched: 0, ordered: true };
    var ratio = sMax / tMax;

    var used = [], matched = 0, si = 0, gi, k, b, z;
    var hist = [];                 // 已匹配的锚点（时间 → 谱面 ts），用来估当前速度

    // 预测「这一组 MIDI 大概在谱面第几个 ts」。
    // 用最近几十个锚点做一次最小二乘：整首的速度会有起伏（这首 0.75 → 0.78 秒/拍），
    // 只拿全曲平均比例外推，几十秒之后就会偏一个多小节，组会挑错。
    function localModel() {
      var n = hist.length;
      if (n >= 6) {
        var i0 = Math.max(0, n - 40), cnt = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, q, h;
        for (q = i0; q < n; q++) {
          h = hist[q];
          sx += h.t; sy += h.ts; sxx += h.t * h.t; sxy += h.t * h.ts; cnt++;
        }
        var den = cnt * sxx - sx * sx;
        if (den > 1e-9) {
          var a = (cnt * sxy - sx * sy) / den;
          var bb = (sy - a * sx) / cnt;
          if (isFinite(a) && a > 0) return { a: a, b: bb, slack: 1.0 };
        }
      }
      return { a: ratio, b: 0, slack: 4.0 };   // 刚开始：只用全曲比例，窗口放宽
    }

    // 这个谱面组能对上这一组 MIDI 里几个音（同音高）
    function groupScore(k, g) {
      var grp = sg[k], cnt = 0, b2, z2, kk2, target;
      for (b2 = 0; b2 < g.idx.length; b2++) {
        target = midiList[g.idx[b2]].midi;
        for (z2 = 0; z2 < grp.idx.length; z2++) {
          kk2 = grp.idx[z2];
          if (!used[kk2] && sList[kk2].midi === target) { cnt++; break; }
        }
      }
      return cnt;
    }

    for (gi = 0; gi < mg.length; gi++) {
      var g = mg[gi];
      var model = localModel();
      var want = model.a * g.t + model.b;
      // 在指针附近找候选组：先看「能对上几个音」，再看时间离得近不近。
      // 只看时间的话，速度一飘就会挑到隔壁组，然后整条链都跟着偏。
      var best = -1, bestD = 1e9, bestCnt = -1;
      for (k = Math.max(0, si - 2); k <= Math.min(sg.length - 1, si + 8); k++) {
        var dd = Math.abs(sg[k].t - want);
        if (dd > model.slack) continue;
        var sc2 = groupScore(k, g);
        if (sc2 > bestCnt || (sc2 === bestCnt && dd < bestD)) {
          bestCnt = sc2; bestD = dd; best = k;
        }
      }
      if (best < 0) continue;

      function pickFrom(group, target) {
        for (z = 0; z < group.idx.length; z++) {
          var kk = group.idx[z];
          if (!used[kk] && sList[kk].midi === target) return kk;
        }
        for (z = 0; z < group.idx.length; z++) {
          var kc = group.idx[z];
          if (!used[kc] && (sList[kc].midi % 12) === (target % 12)) return kc;
        }
        return -1;
      }

      var anyMatch = false;
      for (b = 0; b < g.idx.length; b++) {
        var mi = g.idx[b], target = midiList[mi].midi;
        var pick = pickFrom(sg[best], target);
        if (pick < 0) {
          var nb = [best - 1, best + 1], w;
          for (w = 0; w < nb.length && pick < 0; w++) {
            if (nb[w] >= 0 && nb[w] < sg.length) pick = pickFrom(sg[nb[w]], target);
          }
        }
        if (pick >= 0) {
          used[pick] = 1;
          map[mi] = sList[pick].scoreIndex;
          matched++;
          anyMatch = true;
        }
      }
      if (anyMatch) {
        hist.push({ t: g.t, ts: sg[best].t });
        if (best + 1 > si) si = best + 1;
      }
    }
    // 第二轮：首轮没配上的音符，在「前后已匹配点」之间插值补配。
    // 后半程 MIDI 比谱面密的地方也能逐个跟上，不会卡在一个位置不动。
    var pairs = [];
    for (i = 0; i < n; i++) if (map[i] >= 0) pairs.push({ t: midiList[i].time || 0, ts: sList[map[i]].ts || 0 });
    var pi = 0;
    for (i = 0; i < n; i++) {
      if (map[i] >= 0) continue;
      var tt = midiList[i].time || 0;
      while (pi < pairs.length && pairs[pi].t <= tt + 1e-6) pi++;
      var lo = pi > 0 ? pairs[pi - 1] : null;
      var hi = pi < pairs.length ? pairs[pi] : null;
      var w2 = (lo && hi && hi.t > lo.t) ? (lo.ts + (tt - lo.t) * (hi.ts - lo.ts) / (hi.t - lo.t))
        : (lo ? (lo.ts + (tt - lo.t) * ratio) : (tt * ratio));
      var loTs = lo ? lo.ts : -1e9, hiTs = hi ? hi.ts : 1e9;
      var tgt = midiList[i].midi, sel = -1, bd2, mode, z2;
      for (mode = 0; mode < 3 && sel < 0; mode++) {
        bd2 = 1e9;
        for (z2 = 0; z2 < m; z2++) {
          if (used[z2]) continue;
          var ts2 = sList[z2].ts || 0;
          if (ts2 < loTs - 1e-9 || ts2 > hiTs + 1e-9) continue;
          if (mode === 0 && sList[z2].midi !== tgt) continue;
          if (mode === 1 && (sList[z2].midi % 12) !== (tgt % 12)) continue;
          var dd2 = Math.abs(ts2 - w2);
          if (dd2 > 2.5) continue;
          if (dd2 < bd2) { bd2 = dd2; sel = z2; }
        }
      }
      if (sel >= 0) {
        used[sel] = 1;
        map[i] = sList[sel].scoreIndex;
        matched++;
      }
    }
    return { map: map, matched: matched, ordered: true };
  }

  // ============ MIDI ↔ 谱面 对齐 ============
  // 先按音高/顺序试几套匹配，再统一补洞。
  // 补洞不能把没配上的音符全钉在「最后一个已匹配的音符」上：MIDI 比谱面长
  // （比如整首弹了两遍）时，那样会让后半程几十秒停在一个音上，光标和简谱都不动。

  // 谱面里有多少个不同的音符被对上了（0~1）：用来比较哪套对齐更靠谱
  function mapCoverage(map, scoreLen) {
    if (!scoreLen) return 0;
    var seen = {}, n = 0, i;
    for (i = 0; i < map.length; i++) {
      var v = map[i];
      if (v < 0 || seen[v]) continue;
      seen[v] = 1;
      n++;
    }
    return n / scoreLen;
  }

  // 补齐没配上的音符。
  // 要点：按「同一时刻的音」成组处理 —— 和弦各音在 MIDI 和谱面里的先后顺序不一样，
  // 组内下标本来就会来回跳，不能因为这个丢掉配对（丢了就会把整小节第一个和弦对错）；
  // 只有跨时间点才要求单调。
  function fillMapGaps(map, midiList, sList) {
    var n = map.length, i, k, j;
    if (!n) return;

    // 1) 按起音时刻分组（20ms 内算同一组）
    var groups = [], cur = null;
    for (i = 0; i < n; i++) {
      var t = (midiList[i] && midiList[i].time) || 0;
      if (!cur || Math.abs(t - cur.t) > 0.02) {
        cur = { t: t, idx: [] };
        groups.push(cur);
      }
      cur.idx.push(i);
    }

    // 2) 每组取一个代表值：组内已配对谱面下标的中位数
    var reps = [], vals;
    for (k = 0; k < groups.length; k++) {
      vals = [];
      for (i = 0; i < groups[k].idx.length; i++) {
        if (map[groups[k].idx[i]] >= 0) vals.push(map[groups[k].idx[i]]);
      }
      if (vals.length) {
        vals.sort(function (a, b) { return a - b; });
        reps.push(vals[vals.length >> 1]);
      } else {
        reps.push(-1);
      }
    }

    // 3) 跨组单调：代表值往回退的组，配对作废，整组交给插值
    var last = -1;
    for (k = 0; k < groups.length; k++) {
      if (reps[k] < 0) continue;
      if (reps[k] < last) {
        reps[k] = -1;
        for (i = 0; i < groups[k].idx.length; i++) map[groups[k].idx[i]] = -1;
        continue;
      }
      last = reps[k];
    }

    // 4) 没有代表值的组：在前后代表之间按组序号插值
    var prevK = -1, nextK = -1;
    for (k = 0; k < groups.length; k++) {
      if (reps[k] >= 0) { prevK = k; continue; }
      nextK = -1;
      for (j = k + 1; j < groups.length; j++) {
        if (reps[j] >= 0) { nextK = j; break; }
      }
      if (prevK >= 0 && nextK >= 0) {
        reps[k] = reps[prevK] +
          Math.round((reps[nextK] - reps[prevK]) * (k - prevK) / (nextK - prevK));
      } else if (prevK >= 0) {
        reps[k] = reps[prevK];
      } else if (nextK >= 0) {
        reps[k] = reps[nextK];
      } else {
        reps[k] = 0;
      }
    }

    // 5) 写回：组内没配上的音符用该组代表值（同一和弦的音落在同一处）
    for (k = 0; k < groups.length; k++) {
      for (i = 0; i < groups[k].idx.length; i++) {
        var q = groups[k].idx[i];
        if (map[q] < 0) map[q] = reps[k];
      }
    }
  }

  // MIDI 把整首曲子弹了两遍？（第二遍音符序列与第一遍完全一致）
  // 是的话返回第一遍的音符数，否则返回 0。
  function detectExactRepeat(list) {
    var n = list.length;
    if (n < 60) return 0;
    var mid = Math.round(n / 2), d, k;
    for (d = -3; d <= 3; d++) {
      var s = mid + d;
      if (s < 20 || n - s < s * 0.9 || n - s > s * 1.1) continue;
      var off = list[s].time - list[0].time, ok = true;
      for (k = 0; s + k < n; k++) {
        var a = list[k], b = list[s + k];
        if (!a || !b || a.midi !== b.midi) { ok = false; break; }
        if (Math.abs((b.time - a.time) - off) > 0.08) { ok = false; break; }
      }
      if (ok) return s;
    }
    return 0;
  }

  var alignSList = null;       // 最近一次对齐用的谱面列表（调试用）

  function scoreListForOffset(off) {
    var sList = [], i;
    for (i = 0; i < score.notes.length; i++) {
      sList.push({
        midi: score.notes[i].halfTone + off,
        scoreIndex: i,
        ts: score.notes[i].ts
      });
    }
    return sList;
  }

  // ---------- 按顺序的最长公共子序列（音高） ----------
  // 前面几套都是「先猜位置再配对」，一旦速度/节奏和谱面名义时值不一致（有人弹得赶、
  // 有 rubato、有华彩），预测就会偏，挑到隔壁拍，然后整条链跟着偏。
  // 这里换成最稳的做法：两边都按顺序、音高相同就配对，取最长的一串。
  // 时间只用来「在同样长的几种对法里挑最贴合的」（第二关键字），不再决定配对与否。
  function matchLCS(midiList, sList) {
    var n = midiList.length, m = sList.length;
    var map = new Array(n), i, k;
    for (i = 0; i < n; i++) map[i] = -1;
    if (!n || !m) return { map: map, matched: 0, ordered: true };

    var tMax = 0, sMax = 0;
    for (i = 0; i < n; i++) if ((midiList[i].time || 0) > tMax) tMax = midiList[i].time;
    for (k = 0; k < m; k++) if ((sList[k].ts || 0) > sMax) sMax = sList[k].ts;
    var secPerTs = (tMax > 0 && sMax > 0) ? (tMax / sMax) : 0;

    var BIG = 10000000, CAP = 4000;       // 1 个配对值 1e7，时间误差最多扣 4000
    var W = m + 1;
    // Float64：匹配数 × 1e7 会超过 Int32 上限（几百个音就溢出了）
    var dp = new Float64Array((n + 1) * W);
    var tsSec = [], pAt = [];
    for (k = 0; k < m; k++) {
      tsSec.push(secPerTs ? secPerTs * (sList[k].ts || 0) : 0);
      pAt.push(sList[k].midi | 0);
    }
    for (i = 1; i <= n; i++) {
      var mt = midiList[i - 1].time || 0, mm = midiList[i - 1].midi | 0;
      var row = i * W, prev = row - W;
      for (k = 1; k <= m; k++) {
        var up = dp[prev + k], left = dp[row + k - 1];
        var v = up > left ? up : left;
        if (pAt[k - 1] === mm) {
          var d = Math.abs(tsSec[k - 1] - mt) * 1000;
          if (d > CAP) d = CAP;
          var dg = dp[prev + k - 1] + BIG - (d | 0);
          if (dg > v) v = dg;
        }
        dp[row + k] = v;
      }
    }

    i = n; k = m;
    var matched = 0;
    while (i > 0 && k > 0) {
      var cur = dp[i * W + k];
      var mm2 = midiList[i - 1].midi | 0;
      if (pAt[k - 1] === mm2) {
        var d2 = Math.abs(tsSec[k - 1] - (midiList[i - 1].time || 0)) * 1000;
        if (d2 > CAP) d2 = CAP;
        if (cur === dp[(i - 1) * W + k - 1] + BIG - (d2 | 0)) {
          map[i - 1] = k - 1;
          matched++;
          i--; k--;
          continue;
        }
      }
      if (cur === dp[(i - 1) * W + k]) { i--; continue; }
      k--;
    }
    return { map: map, matched: matched, ordered: true };
  }

  // LCS 只按「顺序」配，遇到和弦里 MIDI 和谱面音高顺序不一致时会漏掉一两个音
  // （比如谱面写 36+76、MIDI 先 76 后 36）。这里补一刀：同一时刻的和弦，
  // 把 LCS 没配上的 MIDI 音按音高配到同一拍里还没被占用的谱面音符上。
  function augmentChords(map, midiList, sList) {
    var n = map.length, m = sList.length, i, k, j, g;
    var used = {};
    for (i = 0; i < n; i++) if (map[i] >= 0) used[map[i]] = 1;

    var gs = [], cur = null;
    for (i = 0; i < n; i++) {
      var t = midiList[i].time || 0;
      if (!cur || Math.abs(t - cur.t) > 0.02) { cur = { t: t, idx: [] }; gs.push(cur); }
      cur.idx.push(i);
    }

    var added = 0;
    for (g = 0; g < gs.length; g++) {
      var grp = gs[g], tsList = [];
      for (j = 0; j < grp.idx.length; j++) {
        k = map[grp.idx[j]];
        if (k >= 0) tsList.push(sList[k].ts || 0);
      }
      if (!tsList.length) continue;
      tsList.sort(function (a, b) { return a - b; });
      var tsRef = tsList[tsList.length >> 1];

      for (j = 0; j < grp.idx.length; j++) {
        var mi = grp.idx[j];
        if (map[mi] >= 0) continue;
        var target = midiList[mi].midi;
        for (k = 0; k < m; k++) {
          if (used[k]) continue;
          if (Math.abs((sList[k].ts || 0) - tsRef) > 0.01) continue;
          if (sList[k].midi !== target) continue;
          used[k] = 1;
          map[mi] = k;
          added++;
          break;
        }
      }
    }
    return added;
  }

  // 和弦里有一两个音会被 LCS 配到「下一个同音高的音」上：比如一小节里
  // 第 1 拍和第 2 拍都有 56，MIDI 把 56 弹在 84/94/96 后面，LCS 只能往后找，
  // 于是 56 被配到第 2 拍，高亮就比实际晚了半拍/一拍。
  // 这里按「同一时刻这一组音的 ts 中位数」把跑偏的音拉回来（同音高、还没被占用的才动）。
  function fixChordStrays(map, midiList, sList) {
    var n = map.length, m = sList.length, i, k, j, g;
    var used = {};
    for (i = 0; i < n; i++) if (map[i] >= 0) used[map[i]] = 1;

    var gs = [], cur = null;
    for (i = 0; i < n; i++) {
      var t = midiList[i].time || 0;
      if (!cur || Math.abs(t - cur.t) > 0.02) { cur = { t: t, idx: [] }; gs.push(cur); }
      cur.idx.push(i);
    }

    var moved = 0;
    for (g = 0; g < gs.length; g++) {
      var grp = gs[g], tsList = [];
      for (j = 0; j < grp.idx.length; j++) {
        k = map[grp.idx[j]];
        if (k >= 0) tsList.push(sList[k].ts || 0);
      }
      if (tsList.length < 2) continue;
      tsList.sort(function (a, b) { return a - b; });
      var tsRef = tsList[tsList.length >> 1];

      for (j = 0; j < grp.idx.length; j++) {
        var mi = grp.idx[j], k0 = map[mi];
        if (k0 < 0) continue;
        if (Math.abs((sList[k0].ts || 0) - tsRef) <= 0.5) continue;   // 没跑偏
        var target = midiList[mi].midi;
        for (k = 0; k < m; k++) {
          if (used[k]) continue;
          if (Math.abs((sList[k].ts || 0) - tsRef) > 0.01) continue;
          if (sList[k].midi !== target) continue;
          used[k0] = 0;
          used[k] = 1;
          map[mi] = k;
          moved++;
          break;
        }
      }
    }
    return moved;
  }

  // 把 midiList 对到 sList 上，返回 { map, matched }
  // 注意：和弦 / 双手同时按下的地方，前向逐个匹配（matchPass）匹配掉一个音就把
  // 指针推过去了，同一时刻剩下的音全都会漏掉 —— 表现就是「每小节第一个和弦对不上」。
  // 现在优先用按顺序的 LCS（最稳），再用和弦补配；贪心几套只在大曲目（LCS 太占内存）时兜底。
  function alignList(midiList, sList) {
    var minLen = Math.max(1, midiList.length);
    var pass = matchPass(midiList, sList, false);
    var grouped = null, lcs = null, chordAdd = 0;
    var cand = pass;

    if (midiList.length * sList.length <= 8e6) {
      lcs = matchLCS(midiList, sList);
      if (lcs.matched >= pass.matched) {
        chordAdd = augmentChords(lcs.map, midiList, sList);
        fixChordStrays(lcs.map, midiList, sList);
        chordAdd += augmentChords(lcs.map, midiList, sList);   // 修完跑偏的音会空出位置，再补一遍
        lcs.matched += chordAdd;
        cand = lcs;
      }
    }
    if (cand === pass) {
      grouped = matchGroups(midiList, sList);
      if (grouped && grouped.matched > pass.matched) cand = grouped;
    }
    var byTime = null, byPitch = null;
    if (!cand.ordered && cand.matched / minLen < 0.9) {
      byTime = matchByTime(midiList, sList);
      if (byTime.matched > cand.matched) cand = byTime;
    }
    if (!cand.ordered && cand.matched / minLen < 0.7) {
      byPitch = matchPass(midiList, sList, true);
      if (byPitch.matched > cand.matched) cand = byPitch;
    }
    return {
      map: cand.map.slice(),
      matched: cand.matched,
      dbg: {
        pass: pass.matched,
        lcs: lcs ? lcs.matched : -1,
        chord: chordAdd,
        grouped: grouped ? grouped.matched : -1,
        byTime: byTime ? byTime.matched : -1,
        byPitch: byPitch ? byPitch.matched : -1,
        picked: cand === pass ? 'pass' : (cand === lcs ? 'lcs' : (cand === grouped ? 'grouped'
          : (cand === byTime ? 'byTime' : 'byPitch')))
      }
    };
  }

  function alignScoreToMidi() {
    scoreMap = null;
    alignInfo = null;
    if (!score || !score.notes.length || !notes.length) return;

    // 1) 先确定音高偏移（谱面和 MIDI 可能差一个八度）。
    //    两阶段：严格同音高先试，实在不行再按时间挑。
    var offsets = [0, 12, -12];
    var oi, off, probe, i;
    var bestOff = 0, bestExact = -1;
    var repeatLen = 0;
    try { repeatLen = detectExactRepeat(notes); } catch (eRep) { repeatLen = 0; }
    var probeList = repeatLen ? notes.slice(0, repeatLen) : notes;
    var minLen = Math.max(1, probeList.length);

    for (oi = 0; oi < offsets.length; oi++) {
      off = offsets[oi];
      probe = matchPass(probeList, scoreListForOffset(off), false).matched;
      if (probe > bestExact ||
        (probe === bestExact && Math.abs(off) < Math.abs(bestOff))) {
        bestExact = probe;
        bestOff = off;
      }
    }
    if (bestExact / minLen < 0.5) {
      var bestByTime = -1;
      for (oi = 0; oi < offsets.length; oi++) {
        off = offsets[oi];
        probe = matchByTime(probeList, scoreListForOffset(off)).matched;
        if (probe > bestByTime ||
          (probe === bestByTime && Math.abs(off) < Math.abs(bestOff))) {
          bestByTime = probe;
          bestOff = off;
        }
      }
    }
    off = bestOff;
    var sList = scoreListForOffset(off);
    alignSList = sList;             // 调试用（__dbg.rawAlign）

    // 2) 整首对一次（贪心几套 + 单调 LCS，取配得多的那套）
    var full = alignList(notes, sList);
    var covFull = mapCoverage(full.map, score.notes.length);
    var chosen = full, chosenList = notes;

    // 3) MIDI 把整首弹了两遍时，只拿第一遍对齐，第二遍照抄第一遍的下标。
    //    不这样做的话第二遍会被硬塞进谱面末尾，后半程光标卡住不动。
    //    判据：第一遍就能覆盖掉大半谱面（否则说明谱面本身也包含两遍，不能循环）。
    var covFirst = 0;
    if (repeatLen) {
      var first = alignList(notes.slice(0, repeatLen), sList);
      covFirst = mapCoverage(first.map, score.notes.length);
      if (covFirst >= 0.55 && covFirst >= covFull - 0.15) {
        chosen = first;
        chosenList = notes.slice(0, repeatLen);
      }
    }

    scoreMap = chosen.map;
    svgScoreMap = null;
    fillMapGaps(scoreMap, chosenList, sList);
    // 最后一关：强制单调（光标只能往前走）。
    // 贪心/补洞都可能在同音高重复的地方把某个音对到更靠前的谱面音符上，
    // 表现就是「光标突然回退一格，简谱高亮也跟着跳回去」。
    monotoneScoreMap(scoreMap, chosenList);

    if (chosen !== full) {
      // 展开到整首：第二遍与第一遍逐音对应
      var looped = new Array(notes.length);
      for (i = 0; i < notes.length; i++) looped[i] = -1;
      for (i = 0; i < chosenList.length && i < notes.length; i++) looped[i] = scoreMap[i];
      for (i = repeatLen; i < notes.length; i++) {
        looped[i] = looped[i - repeatLen];
      }
      scoreMap = looped;
    }
    // 简谱按 scoreFrom/scoreTo 取音：谱面先到就先算，SVG 之后到了会在建谱处再算一次
    try { buildSvgScoreMap(); } catch (eB) { }
    // 记下每个谱面音符「真正开始发声」的时刻（秒）：MIDI 里同一次和弦常被弹成琶音，
    // 各音差几十毫秒，简谱高亮要按这个时刻逐个点亮。没配上的留 null，用组时间兜底。
    scoreTime = new Array(score.notes.length);
    for (i = 0; i < scoreTime.length; i++) scoreTime[i] = null;
    for (i = 0; i < scoreMap.length; i++) {
      var siT = scoreMap[i];
      if (siT < 0 || siT >= scoreTime.length) continue;
      var tT = (notes[i] && typeof notes[i].time === 'number') ? notes[i].time : null;
      if (tT === null) continue;
      if (scoreTime[siT] === null || tT < scoreTime[siT]) scoreTime[siT] = tT;
    }

    alignInfo = {
      matched: Math.min(notes.length, chosen !== full ? chosen.matched * 2 : chosen.matched),
      total: notes.length,
      scoreNotes: score.notes.length,
      offset: off,
      repeat: repeatLen || 0,
      covFull: Math.round(covFull * 100) / 100,
      covFirst: Math.round(covFirst * 100) / 100,
      dbgFull: full.dbg,
      dbgFirst: chosen !== full ? chosen.dbg : null,
      looped: chosen !== full
    };
  }

