// 百人一首クイズ（書き取り・3択・入力）— 出題ロジック。
//
// どのモードも上の句は常に表示され、答えるのは下の句のみ。
//   - 書き取り : 下の句を見て覚え、隠してから入力する
//   - 3択      : 上の句に続く下の句を3つの選択肢から選ぶ
//   - 入力     : 下の句を見せずに出題し、記憶だけで入力する
// 1ラウンドは perRound 首（重複なしランダム）。
//
// モードごとに**別プラグイン**として登録する（VARIANTS 参照）。
//
// 基盤層（Kansho）へ registerQuiz で登録する。採点（正規化・diff）は
// この形式固有のドメインロジックなので、プラグインとして自己完結する
// ようここに閉じている（koten には依存しない。フォーク運用で
// quizzes/koten を消しても動く）。
//   ctx.onComplete : 全問クリア時に基盤が渡すコールバック（クリア後画面を描画）
//   ctx.options    : { poems } — 出題する首を固定したい場合（省略時ランダム）
(function () {
  "use strict";

  var K = window.Kansho;
  var ui = K.ui;
  var el = ui.el;

  var BADGE = "百";
  var CHOICES = 3; // 3択モードの選択肢の数（正解を含む）

  // モードごとのプラグイン定義。perRound は1ラウンドの出題数。
  var VARIANTS = [
    { id: "hyakunin",        title: "百人一首(書き取り)", mode: "copy",   perRound: 3 },
    { id: "hyakunin-choice", title: "百人一首(3択)",      mode: "choice", perRound: 3 },
    { id: "hyakunin-input",  title: "百人一首(入力)",     mode: "recall", perRound: 3 }
  ];

  // ---- 文字の正規化（koten と同仕様） --------------------------------
  // 句読点・記号・空白は "" になる（＝比較で無視）。
  // 全角/半角(NFKC)・英字の大小も吸収する。
  function normChar(c) {
    var s = c;
    if (s.normalize) s = s.normalize("NFKC");
    s = s.toLowerCase();
    if (/\s/.test(s)) return "";
    try {
      s = s.replace(/[\p{P}\p{S}]/gu, "");
    } catch (e) {
      s = s.replace(/[、。，．,.・!?！？；;：:「」『』（）()"'’‘“”\-—…]/g, "");
    }
    return s;
  }

  function normalize(s) {
    s = String(s);
    var out = "";
    for (var i = 0; i < s.length; i++) out += normChar(s[i]);
    return out;
  }

  function isCorrect(expected, input) {
    return normalize(expected) === normalize(input);
  }

  function buildNorm(orig) {
    var norm = [], map = [];
    for (var i = 0; i < orig.length; i++) {
      var nc = normChar(orig[i]);
      for (var k = 0; k < nc.length; k++) { norm.push(nc[k]); map.push(i); }
    }
    return { norm: norm, map: map, orig: orig };
  }

  // ---- diff（正規化空間でアラインメントし、元の文字で描画する） ----------
  // 返り値: [{type:'eq'|'del'|'ins', ch}]
  //   del = 正解にあるのに入力に無い（抜け） / ins = 入力にあるのに正解に無い（余分・誤り）
  function alignedDiff(expected, input) {
    var E = buildNorm(expected), U = buildNorm(input);
    var e = E.norm, u = U.norm, n = e.length, m = u.length;

    var dp = [];
    for (var i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
    for (var i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        dp[i][j] = e[i] === u[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    var out = [], expPos = 0, inpPos = 0, p = 0, q = 0;

    function emitExp(origIdx, type) {
      for (var i = expPos; i < origIdx; i++) out.push({ type: "eq", ch: E.orig[i] });
      out.push({ type: type, ch: E.orig[origIdx] });
      expPos = origIdx + 1;
    }
    function emitIns(origIdx) {
      for (var i = inpPos; i <= origIdx; i++) out.push({ type: "ins", ch: U.orig[i] });
      inpPos = origIdx + 1;
    }

    while (p < n && q < m) {
      if (e[p] === u[q]) { emitExp(E.map[p], "eq"); inpPos = U.map[q] + 1; p++; q++; }
      else if (dp[p + 1][q] >= dp[p][q + 1]) { emitExp(E.map[p], "del"); p++; }
      else { emitIns(U.map[q]); q++; }
    }
    while (p < n) { emitExp(E.map[p], "del"); p++; }
    while (q < m) { emitIns(U.map[q]); q++; }
    for (var i = expPos; i < E.orig.length; i++) out.push({ type: "eq", ch: E.orig[i] });
    return out;
  }

  // ---- よみ（「漢字《かな》」記法。poems.js の shimo に付いている） --------
  var RUBY_RE = /([々一-鿿]+)《([^》]+)》/g;

  // よみを取り除いた本文（表示用）
  function stripRuby(text) {
    return String(text).replace(RUBY_RE, "$1");
  }

  // 正解として認める表記の一覧。よみの付いた箇所ごとに漢字/かなの両方を展開する
  // （多くて5箇所程度＝数十通り）。先頭は本文どおり（すべて漢字）の表記。
  function expandRuby(text) {
    text = String(text);
    var list = [""], last = 0, m;
    function append(alts) {
      var next = [];
      list.forEach(function (head) {
        alts.forEach(function (a) { next.push(head + a); });
      });
      list = next;
    }
    RUBY_RE.lastIndex = 0;
    while ((m = RUBY_RE.exec(text))) {
      append([text.slice(last, m.index)]);
      append([m[1], m[2]]);
      last = RUBY_RE.lastIndex;
    }
    append([text.slice(last)]);
    return list;
  }

  // 不正解時の diff 用に、入力に最も近い表記（一致文字数が最大のもの）を選ぶ。
  // 同点なら先に並ぶ漢字寄りの表記を優先する（空欄なら本文どおりになる）。
  function closestAnswer(answers, input) {
    var best = answers[0], bestEq = -1;
    answers.forEach(function (a) {
      var eq = alignedDiff(a, input).filter(function (d) { return d.type === "eq"; }).length;
      if (eq > bestEq) { best = a; bestEq = eq; }
    });
    return best;
  }

  // ---- 出題する首の選択（重複なしランダム） ------------------------------
  function pickPoems(all, count) {
    var pool = all.slice();
    var picked = [];
    while (picked.length < count && pool.length) {
      picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    }
    return picked;
  }

  // 3択の選択肢（下の句の配列）。正解に他の首の下の句を混ぜ、並びをランダムにする。
  function pickChoices(all, answer) {
    var others = all.filter(function (p) { return p.no !== answer.no; });
    var list = pickPoems(others, CHOICES - 1).concat([answer]);
    return pickPoems(list, list.length).map(function (p) { return stripRuby(p.shimo); });
  }

  // ---- 1ラウンド（cfg.perRound 首）の構築 ----------------------------------
  function startQuiz(cfg, container, ctx) {
    ctx = ctx || {};
    var opts = ctx.options || {};
    var all = K.data.hyakuninPoems || [];
    var poems = (opts.poems && opts.poems.length)
      ? opts.poems
      : pickPoems(all, Math.min(cfg.perRound, all.length));
    var state = { index: 0 };

    container.innerHTML = "";
    var header = el("div", "ytg-header");
    var body = el("div", "ytg-body");
    container.appendChild(header);
    container.appendChild(body);

    function poem() { return poems[state.index]; }
    function shimo() { return stripRuby(poem().shimo); }

    // 現在の首を出題する（モードごとの最初の画面）
    function ask() {
      renderHeader();
      if (cfg.mode === "choice") showChoice();
      else if (cfg.mode === "recall") showInput();
      else showDisplay();
    }

    function renderHeader() {
      ui.renderHeader(header, {
        badge: BADGE, title: cfg.title,
        total: poems.length, index: state.index
      });
    }

    // 歌番号と作者の署名（表示欄・入力欄の両方の下に出す）。
    function buildCite() {
      var cite = el("div", "ytg-cite");
      cite.appendChild(el("span", "ytg-cite-title", "第" + poem().no + "首"));
      cite.appendChild(el("span", "ytg-cite-author", poem().author));
      return cite;
    }

    // 上の句の表示欄（全画面で常に出す）。ラベル付き・コピー不可。
    function buildKami() {
      var wrap = el("div", "hy-kami-wrap");
      wrap.appendChild(el("div", "hy-label", "上の句"));
      var box = el("div", "ytg-text ytg-noselect hy-kami");
      box.textContent = poem().kami;
      ui.forbidCopy(box);
      wrap.appendChild(box);
      return wrap;
    }

    // ---- Ctrl+Enter で「現在画面の主ボタン」を押す（koten と同じ方式）
    var enterAction = null;
    function setEnter(fn) { enterAction = fn; }
    function onKey(ev) {
      if (ev.key !== "Enter" || !(ev.ctrlKey || ev.metaKey)) return;
      if (!container.isConnected) {
        document.removeEventListener("keydown", onKey, true);
        return;
      }
      if (typeof enterAction === "function") {
        ev.preventDefault();
        ev.stopPropagation();
        enterAction();
      }
    }
    if (container._ytgKey) document.removeEventListener("keydown", container._ytgKey, true);
    container._ytgKey = onKey;
    document.addEventListener("keydown", onKey, true);

    // 下の句の表示欄。ラベル付き・コピー不可。
    function buildShimo(label, text, cls) {
      var wrap = el("div", "hy-shimo-wrap");
      wrap.appendChild(el("div", "hy-label", label));
      var box = el("div", "ytg-text ytg-noselect hy-shimo" + (cls ? " " + cls : ""));
      box.textContent = text;
      ui.forbidCopy(box);
      wrap.appendChild(box);
      return wrap;
    }

    // ---- 3択モード ---------------------------------------------------------
    // 選択肢は表示のたびに作り直す（やり直しで位置だけ覚えて通るのを防ぐ）。
    function showChoice() {
      body.innerHTML = "";
      body.appendChild(el("div", "ytg-hint", "続く下の句を選んでください"));

      body.appendChild(buildKami());

      var list = el("div", "hy-choices");
      pickChoices(all, poem()).forEach(function (text) {
        var btn = el("button", "hy-choice ytg-noselect", text);
        btn.addEventListener("click", function () { checkChoice(text); });
        list.appendChild(btn);
      });
      ui.forbidCopy(list);
      body.appendChild(list);

      body.appendChild(buildCite());

      setEnter(null); // 選ぶまで主ボタンは無い
    }

    function checkChoice(text) {
      if (text === shimo()) next();
      else showWrongChoice(text);
    }

    // 不正解 → 正しい下の句と選んだ下の句を並べて見せる → やり直す
    function showWrongChoice(text) {
      body.innerHTML = "";
      body.appendChild(el("div", "ytg-result ytg-ng", "違います"));

      body.appendChild(buildKami());
      body.appendChild(buildShimo("正しい下の句", shimo()));
      body.appendChild(buildShimo("選んだ下の句", text, "hy-picked"));
      body.appendChild(buildCite());

      var btn = el("button", "ytg-btn ytg-btn-primary", "やり直す");
      btn.addEventListener("click", ask);
      body.appendChild(btn);

      setEnter(ask);
    }

    // ---- 書き取り・入力モード ----------------------------------------------
    // 覚える画面（下の句を覚える。「覚えた」は待機なしで即押せる）。
    // 入力モードでは「答えを見る」を押したときだけ出る。
    function showDisplay() {
      body.innerHTML = "";
      body.appendChild(el("div", "ytg-hint", "下の句を覚えてください"));

      body.appendChild(buildKami());
      body.appendChild(buildShimo("下の句", shimo()));

      body.appendChild(buildCite());

      var btn = el("button", "ytg-btn ytg-btn-primary", "覚えた");
      btn.addEventListener("click", showInput);
      body.appendChild(btn);

      setEnter(showInput);
    }

    // 入力画面（上の句は見えたまま、下の句を入力する）
    function showInput() {
      body.innerHTML = "";
      body.appendChild(el("div", "ytg-hint", cfg.mode === "recall"
        ? "下の句を思い出して入力してください（漢字はひらがなで書いてもかまいません）"
        : "下の句を入力してください"));

      body.appendChild(buildKami());

      // ヒント: ぼかした下の句。初期は非表示。
      // ボタンを押すたびに表示→1pxずつ薄くなる（最低 BLUR_MIN px）。
      // 押した後は5秒のクールダウンで無効化され、経過すると再び押せる。
      var hintBox = el("div", "ytg-text ytg-noselect ytg-blur hy-shimo");
      hintBox.textContent = shimo();
      ui.forbidCopy(hintBox);
      hintBox.style.display = "none";
      body.appendChild(hintBox);

      var BLUR_START = 6, BLUR_MIN = 3, HINT_COOLDOWN_MS = 5000;
      var blurPx = BLUR_START;
      var hintShown = false;
      function applyBlur() { hintBox.style.filter = "blur(" + blurPx + "px)"; }

      var ta = el("textarea", "ytg-input");
      ta.setAttribute("autocomplete", "off");
      ta.setAttribute("autocorrect", "off");
      ta.setAttribute("autocapitalize", "off");
      ta.setAttribute("spellcheck", "false");
      ta.rows = 2;
      ta.placeholder = "下の句を入力…";
      ui.forbidPaste(ta);
      body.appendChild(ta);

      body.appendChild(buildCite());

      var row = el("div", "ytg-btnrow");
      var submit = el("button", "ytg-btn ytg-btn-primary", "Submit");
      submit.addEventListener("click", function () { check(ta.value); });
      var hint = el("button", "ytg-btn ytg-btn-ghost", "ヒント");
      hint.addEventListener("click", function () {
        if (!hintShown) {
          hintShown = true;
          hintBox.style.display = "";
          applyBlur();
        } else if (blurPx > BLUR_MIN) {
          blurPx--;
          applyBlur();
        }
        if (blurPx <= BLUR_MIN) {
          hint.disabled = true; // これ以上薄くならない
          hint.textContent = "ヒントを薄く";
          return;
        }
        hint.textContent = "ヒントを薄く";
        hint.disabled = true; // クールダウン: 5秒後に再び押せる
        setTimeout(function () {
          if (hint.isConnected && blurPx > BLUR_MIN) hint.disabled = false;
        }, HINT_COOLDOWN_MS);
      });
      var reread = el("button", "ytg-btn ytg-btn-ghost",
        cfg.mode === "recall" ? "答えを見る" : "もう一度見る");
      reread.addEventListener("click", showDisplay);
      row.appendChild(submit);
      row.appendChild(hint);
      row.appendChild(reread);
      body.appendChild(row);

      // Ctrl+Enter で送信（プレーンEnterは改行のまま）。
      setEnter(function () { check(ta.value); });
      ta.focus();
    }

    // 答え合わせ（下の句のみ判定）。
    // 入力モードは元の表記を見せていないので、漢字をかなで書いても正解とする。
    function check(input) {
      var answers = cfg.mode === "recall" ? expandRuby(poem().shimo) : [shimo()];
      var ok = answers.some(function (a) { return isCorrect(a, input); });
      if (ok) next();
      else showDiff(closestAnswer(answers, input), input);
    }

    // 正解 → 何も讃えず、淡々と次へ。
    function next() {
      state.index++;
      if (state.index >= poems.length) complete();
      else ask();
    }

    // 不正解 → diff表示 → やり直す
    function showDiff(expected, input) {
      body.innerHTML = "";
      body.appendChild(el("div", "ytg-result ytg-ng", "間違いがあります"));

      body.appendChild(buildKami());

      var diff = alignedDiff(expected, input);
      var view = el("div", "ytg-diff");
      diff.forEach(function (d) {
        view.appendChild(el("span", "ytg-" + d.type, d.ch));
      });
      body.appendChild(view);

      var legend = el("div", "ytg-legend");
      legend.appendChild(el("span", "ytg-eq", "■"));  legend.appendChild(document.createTextNode(" 正しい　"));
      legend.appendChild(el("span", "ytg-ins", "■")); legend.appendChild(document.createTextNode(" 余分・誤り　"));
      legend.appendChild(el("span", "ytg-del", "■")); legend.appendChild(document.createTextNode(" 抜け"));
      body.appendChild(legend);

      var btn = el("button", "ytg-btn ytg-btn-primary", "やり直す");
      btn.addEventListener("click", ask);
      body.appendChild(btn);

      setEnter(ask);
    }

    // 全問終了 → 基盤側（ctx.onComplete）に委譲
    function complete() {
      renderHeader();
      body.innerHTML = "";
      setEnter(null); // クリア後画面のボタンは Ctrl+Enter 対象外
      if (typeof ctx.onComplete === "function") {
        ctx.onComplete({
          container: container,
          body: body,
          ui: ui,
          el: el,
          restart: function (poemsOverride) {
            startQuiz(cfg, container, Object.assign({}, ctx, {
              options: Object.assign({}, opts, { poems: poemsOverride || null })
            }));
          }
        });
      }
    }

    ask();
  }

  // ---- 基盤へ登録 --------------------------------------------------------
  VARIANTS.forEach(function (cfg) {
    K.registerQuiz({
      id: cfg.id,
      title: cfg.title,
      badge: BADGE,
      start: function (container, ctx) { startQuiz(cfg, container, ctx); },
      util: { normalize: normalize, isCorrect: isCorrect, stripRuby: stripRuby, expandRuby: expandRuby }
    });
  });
})();
