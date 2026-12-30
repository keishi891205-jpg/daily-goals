/*
 * 目標達成記録 app.js
 * - 記録はこの端末の localStorage にだけ保存します（外部送信なし）。
 * - 画面に出す文字は textContent で設定し、HTMLとして解釈しません。
 */
(function () {
  "use strict";

  /* =========================================================
   * 定数
   * ========================================================= */
  var APP_ID = "goal-records";
  var SCHEMA_VERSION = 2;
  var CALENDAR_MAX = 5;   // カレンダーに同時に表示する目標の数（登録できる数の上限ではない）
  var SEARCH_MIN = 6;     // 目標がこの数以上のとき検索欄を出す
  var NAME_MAX = 20;
  var MAX_IMPORT_BYTES = 20 * 1024 * 1024;
  var DEFAULT_GOALS = ["起床", "10分前集合"];
  var WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
  var MARK = { ok: "◯", ng: "×", unset: "・", none: "―" };
  var WORD = { ok: "達成", ng: "未達成" };

  // アプリを置いたディレクトリのパス（例: "/goal-records/"）。前後のスラッシュを含む。
  var BASE_PATH = location.pathname.replace(/[^/]*$/, "") || "/";
  // 保存キー（公開場所ごとに分かれる）
  var STORAGE_KEY = APP_ID + ":" + BASE_PATH + ":data:v2";
  // 以前の版（目標5個まで）の保存キー。読むだけで、書き込み・削除はしない
  var V1_STORAGE_KEY = APP_ID + ":" + BASE_PATH + ":data:v1";
  // さらに古い版（起床・10分前集合の固定版）の保存キー。こちらも読むだけ
  var OLD_STORAGE_KEY = "daily-goals:" + BASE_PATH + ":records:v1";

  /* =========================================================
   * 状態
   * ========================================================= */
  var state = null;             // 保存済み（確定済み）のデータ
  var lastRaw = null;           // 保存領域にあるはずの文字列（別画面での変更を見つけるため）
  /*
   * 保存を止めているときの情報。null なら保存できる。
   * { reason, raw, usable }
   *   raw    … 読めなかった保存データ（そのまま書き出せるように保管）
   *   usable … 画面に出ている記録が正しいもので、バックアップを書き出してよいか
   */
  var block = null;
  var pendingMigration = null;  // daily-goals から変換したデータ（移行確認待ち）
  var today = todayStr();
  var viewYear, viewMonth;      // 表示中の年・月（月は1〜12）
  var openDate = null;          // 入力パネルで開いている日付
  var statsMode = "month";      // 画面で選んでいる集計の種類（実際に集計中の条件は state.settings.stats）
  var dayExpanded = new Set();  // 入力パネルで詳細を開いている目標ID
  var goalExpanded = new Set(); // 設定で編集欄を開いている目標ID
  var renameDrafts = new Map(); // 設定で入力途中の名前
  var dialogStack = [];         // 開いているダイアログ
  var returnFocus = new Map();  // ダイアログを閉じた後に戻すフォーカス
  var toastTimer = null;
  var swState = { text: "オフライン準備：確認中…", cls: "" };

  /* =========================================================
   * 小さな道具
   * ========================================================= */
  function $(id) { return document.getElementById(id); }

  // 要素を作る。文字は必ず textContent で入れる。
  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (k === "onclick") el.addEventListener("click", v);
        else if (k === "dataset") Object.keys(v).forEach(function (d) { el.dataset[d] = v[d]; });
        else if (v === true) el.setAttribute(k, "");
        else el.setAttribute(k, String(v));
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  function charLen(s) { return Array.from(s).length; }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

  // 「__proto__」などの特殊な名前の影響を受けない、空の入れ物
  function dict(from) { return Object.assign(Object.create(null), from || {}); }

  // 検索用に、全角・半角、大文字・小文字、カタカナ・ひらがなの違いをそろえる
  function searchKey(text) {
    return String(text).normalize("NFKC").toLowerCase()
      .replace(/[\u30a1-\u30f6]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0x60); })
      .replace(/\s+/g, "");
  }

  // 文字列が変わったかを調べるための短い目印
  function fingerprint(text) {
    var hash = 2166136261;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return text.length + "-" + (hash >>> 0).toString(16);
  }

  function newId(prefix) {
    var rand;
    if (window.crypto && typeof crypto.randomUUID === "function") {
      rand = crypto.randomUUID().replace(/-/g, "");
    } else if (window.crypto && crypto.getRandomValues) {
      var a = new Uint8Array(16);
      crypto.getRandomValues(a);
      rand = Array.from(a, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    } else {
      rand = Date.now().toString(36) + Math.random().toString(36).slice(2);
    }
    return prefix + "_" + rand.slice(0, 20);
  }

  /* ---------- 日付（端末のローカル日付。UTC変換はしない） ---------- */
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function dateStr(y, m, d) { return y + "-" + pad2(m) + "-" + pad2(d); }
  function todayStr() {
    var d = new Date();
    return dateStr(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  function parseDate(s) {
    var p = s.split("-").map(Number);
    return { y: p[0], m: p[1], d: p[2] };
  }
  function daysInMonth(y, m) { return new Date(y, m, 0).getDate(); }
  function weekdayOf(y, m, d) { return new Date(y, m - 1, d).getDay(); }
  function isValidDateStr(s) {
    if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var p = parseDate(s);
    if (p.y < 1900 || p.y > 2200 || p.m < 1 || p.m > 12) return false;
    return p.d >= 1 && p.d <= daysInMonth(p.y, p.m);
  }
  function isFuture(s) { return s > today; } // "YYYY-MM-DD" は文字列比較で前後が判定できる
  function formatDateJa(s) {
    var p = parseDate(s);
    return p.y + "年" + p.m + "月" + p.d + "日（" + WEEKDAYS[weekdayOf(p.y, p.m, p.d)] + "）";
  }

  /* =========================================================
   * データ構造（version 2）
   *
   * {
   *   app: "goal-records", version: 2,
   *   goals: [ { id: "g_xxx", name: "起床" }, ... ],   // 配列の順番 = 表示順。数の上限はない
   *   records: {
   *     "2026-12-08": {
   *       "g_xxx": { state: "recorded", items: [ { id: "r_xxx", result: "ok" } ] },
   *       "g_yyy": { state: "none" }
   *     }
   *   },
   *   settings: {
   *     calendarGoals: null,        // null = 先頭から最大5件を自動表示。配列 = 選んだ目標のID
   *     stats: { mode: "month" または "range", start: "YYYY-MM-DD" または null, end: 同左 }
   *   },
   *   legacySeen: "..." または null // 最後に確認した version 1 データの目印（内容ではない）
   * }
   * 未入力は「キーが存在しない」ことで表します。
   *
   * state は直接書き換えません。draftOf() で作った下書きを変更し、保存に成功したら差し替えます。
   * 下書きは日付の中身を state と共有しているため、変更は必ず setEntry() で行います。
   * ========================================================= */
  function defaultSettings() {
    return { calendarGoals: null, stats: { mode: "month", start: null, end: null } };
  }

  function emptyData() {
    return { app: APP_ID, version: SCHEMA_VERSION, goals: [], records: dict(), settings: defaultSettings(), legacySeen: null };
  }

  function defaultData() {
    var d = emptyData();
    DEFAULT_GOALS.forEach(function (name) { d.goals.push({ id: newId("g"), name: name }); });
    return d;
  }

  function draftOf(data) {
    return {
      app: APP_ID,
      version: SCHEMA_VERSION,
      goals: data.goals.map(function (g) { return { id: g.id, name: g.name }; }),
      records: dict(data.records),
      settings: JSON.parse(JSON.stringify(data.settings)),
      legacySeen: data.legacySeen
    };
  }

  function getEntry(data, date, goalId) {
    var day = data.records[date];
    return day && day[goalId] ? day[goalId] : null; // null = 未入力
  }

  // その日の中身を複製してから変更する（元の state には影響しない）
  function setEntry(data, date, goalId, entry) {
    var day = dict(data.records[date]);
    if (entry) day[goalId] = entry;
    else delete day[goalId];
    if (Object.keys(day).length === 0) delete data.records[date];
    else data.records[date] = day;
  }

  // 壊れた表示設定や削除済みの目標IDを取り除く。設定の不備で記録本体を失敗扱いにはしない
  function normalizeSettings(raw, goals) {
    var out = defaultSettings();
    if (!isPlainObject(raw)) return out;
    if (Array.isArray(raw.calendarGoals) && goals.length > 0) {
      var wanted = new Set(raw.calendarGoals);
      out.calendarGoals = goals.map(function (g) { return g.id; })
        .filter(function (id) { return wanted.has(id); }).slice(0, CALENDAR_MAX);
    }
    var st = raw.stats;
    if (isPlainObject(st) && isValidDateStr(st.start) && isValidDateStr(st.end) && st.start <= st.end) {
      out.stats.start = st.start;
      out.stats.end = st.end;
      if (st.mode === "range") out.stats.mode = "range";
    }
    return out;
  }

  // カレンダーに表示する目標のID（目標の並び順）
  function calendarGoalIds() {
    if (state.settings.calendarGoals) return state.settings.calendarGoals;
    return state.goals.slice(0, CALENDAR_MAX).map(function (g) { return g.id; });
  }

  /* ---------- 目標名の検証 ---------- */
  function checkGoalName(raw, goals, exceptId) {
    var name = String(raw || "").trim();
    if (name === "") return { error: "名前を入力してください。" };
    if (charLen(name) > NAME_MAX) return { error: "名前は" + NAME_MAX + "文字以内にしてください（現在" + charLen(name) + "文字）。" };
    if (/[\u0000-\u001f\u007f]/.test(name)) return { error: "使用できない文字が含まれています。" };
    var dup = goals.some(function (g) { return g.name === name && g.id !== exceptId; });
    if (dup) return { error: "「" + name + "」はすでに登録されています。" };
    return { name: name };
  }

  /* ---------- データの検証（保存データの読み込み・バックアップの復元で共通） ----------
   * version 1 と version 2 の両方を受け付け、必ず version 2 の形で返す。
   * version 1 の maxGoals は引き継がない。
   */
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  // 「constructor」「__proto__」など、JavaScript が特別扱いする名前は識別子として認めない
  function isValidId(id) { return typeof id === "string" && ID_RE.test(id) && !(id in Object.prototype); }

  function validateData(obj) {
    function fail(msg) { return { ok: false, error: msg }; }
    if (!isPlainObject(obj)) return fail("データの形式が正しくありません。");
    if (obj.app !== APP_ID) return fail("このアプリのデータではありません。");
    if (obj.version !== 1 && obj.version !== SCHEMA_VERSION) {
      return fail("対応していないバージョンのデータです（version: " + String(obj.version) + "）。");
    }
    if (!Array.isArray(obj.goals)) return fail("目標の一覧がありません。");

    var goalIds = new Set();
    var goalNames = new Set();
    var goals = [];
    for (var i = 0; i < obj.goals.length; i++) {
      var g = obj.goals[i];
      if (!isPlainObject(g)) return fail("目標" + (i + 1) + "の形式が正しくありません。");
      if (!isValidId(g.id)) return fail("目標" + (i + 1) + "の識別子が正しくありません。");
      if (goalIds.has(g.id)) return fail("目標の識別子が重複しています。");
      if (typeof g.name !== "string") return fail("目標" + (i + 1) + "の名前が正しくありません。");
      var chk = checkGoalName(g.name, [], null);
      if (goalNames.has(g.name)) return fail("目標名「" + g.name + "」が重複しています。");
      if (chk.error || chk.name !== g.name) return fail("目標" + (i + 1) + "の名前が正しくありません：" + (chk.error || "前後に空白があります。"));
      goalIds.add(g.id);
      goalNames.add(g.name);
      goals.push({ id: g.id, name: g.name });
    }

    if (!isPlainObject(obj.records)) return fail("記録の形式が正しくありません。");
    var itemIds = new Set();
    var records = dict();
    var dates = Object.keys(obj.records);
    for (var di = 0; di < dates.length; di++) {
      var date = dates[di];
      if (!isValidDateStr(date)) return fail("日付「" + date + "」が正しくありません。");
      var day = obj.records[date];
      if (!isPlainObject(day)) return fail(date + " の記録の形式が正しくありません。");
      var gids = Object.keys(day);
      if (gids.length === 0) continue; // 空の日は無視
      records[date] = dict();
      for (var gi = 0; gi < gids.length; gi++) {
        var gid = gids[gi];
        if (!goalIds.has(gid)) return fail(date + " に存在しない目標の記録があります。");
        var e = day[gid];
        if (!isPlainObject(e)) return fail(date + " の記録の形式が正しくありません。");
        if (e.state === "none") {
          if (hasOwn(e, "items") && !(Array.isArray(e.items) && e.items.length === 0)) {
            return fail(date + "：「実施機会なし」と◯×の記録が同時に存在します。");
          }
          records[date][gid] = { state: "none" };
        } else if (e.state === "recorded") {
          if (!Array.isArray(e.items) || e.items.length === 0) return fail(date + "：記録済みなのに◯×がありません。");
          var items = [];
          for (var k = 0; k < e.items.length; k++) {
            var it = e.items[k];
            if (!isPlainObject(it)) return fail(date + " の記録の形式が正しくありません。");
            if (!isValidId(it.id)) return fail(date + " の記録の識別子が正しくありません。");
            if (itemIds.has(it.id)) return fail("記録の識別子が重複しています。");
            if (it.result !== "ok" && it.result !== "ng") return fail(date + " の記録の値が正しくありません。");
            itemIds.add(it.id);
            items.push({ id: it.id, result: it.result });
          }
          records[date][gid] = { state: "recorded", items: items };
        } else {
          return fail(date + " の記録の状態が正しくありません。");
        }
      }
    }
    var data = emptyData();
    data.goals = goals;
    data.records = records;
    data.settings = normalizeSettings(obj.settings, goals);
    if (typeof obj.legacySeen === "string" && /^[0-9a-f-]{1,40}$/.test(obj.legacySeen)) data.legacySeen = obj.legacySeen;
    return { ok: true, data: data };
  }

  /* ---------- さらに古い版（daily-goals）の検証と変換 ---------- */
  function convertOldData(obj) {
    function fail(msg) { return { ok: false, error: "旧版データ：" + msg }; }
    if (!isPlainObject(obj) || obj.app !== "daily-goals") return fail("形式が正しくありません。");
    if (obj.version !== 1) return fail("対応していないバージョンです。");
    if (!isPlainObject(obj.days)) return fail("日付別の記録がありません。");

    var data = emptyData();
    var wakeGoal = { id: newId("g"), name: "起床" };
    var meetGoal = { id: newId("g"), name: "10分前集合" };
    data.goals = [wakeGoal, meetGoal];
    var oldIds = new Set();

    var dates = Object.keys(obj.days);
    for (var i = 0; i < dates.length; i++) {
      var date = dates[i];
      if (!isValidDateStr(date)) return fail("日付「" + date + "」が正しくありません。");
      var day = obj.days[date];
      if (!isPlainObject(day)) return fail(date + " の形式が正しくありません。");

      var wake = hasOwn(day, "wake") ? day.wake : null;
      if (wake !== null && wake !== "ok" && wake !== "ng") return fail(date + " の起床の値が正しくありません。");
      if (wake === "ok" || wake === "ng") {
        setEntry(data, date, wakeGoal.id, { state: "recorded", items: [{ id: newId("r"), result: wake }] });
      }

      var m = hasOwn(day, "meetings") ? day.meetings : null;
      if (m === null) continue;
      if (!isPlainObject(m)) return fail(date + " の10分前集合の形式が正しくありません。");
      var items = hasOwn(m, "items") ? m.items : [];
      if (!Array.isArray(items)) return fail(date + " の10分前集合の記録が正しくありません。");
      for (var k = 0; k < items.length; k++) {
        var it = items[k];
        if (!isPlainObject(it) || (it.result !== "ok" && it.result !== "ng")) return fail(date + " の10分前集合の値が正しくありません。");
        if (typeof it.id !== "string" && typeof it.id !== "number") return fail(date + " の記録の識別子が正しくありません。");
        var key = String(it.id);
        if (oldIds.has(key)) return fail("記録の識別子が重複しています。");
        oldIds.add(key);
      }
      if (m.state === "unset") {
        if (items.length) return fail(date + "：未入力なのに記録があります。");
      } else if (m.state === "none") {
        if (items.length) return fail(date + "：「実施機会なし」と記録が同時に存在します。");
        setEntry(data, date, meetGoal.id, { state: "none" });
      } else if (m.state === "recorded") {
        if (!items.length) return fail(date + "：記録済みなのに記録がありません。");
        setEntry(data, date, meetGoal.id, {
          state: "recorded",
          // 順序を維持し、識別子は新しく振り直して重複を防ぐ
          items: items.map(function (it) { return { id: newId("r"), result: it.result }; })
        });
      } else {
        return fail(date + " の10分前集合の状態が正しくありません。");
      }
    }
    var v = validateData(data);
    if (!v.ok) return fail(v.error);
    return { ok: true, data: v.data };
  }

  /* =========================================================
   * 保存
   * ========================================================= */
  function readRaw(key) { return localStorage.getItem(key); }

  // 書き込めたことを読み直して確かめる。失敗したら例外になり、呼び出し側は state を変えない
  function writeStorage(data) {
    var json = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, json);
    if (readRaw(STORAGE_KEY) !== json) throw new Error("保存内容を確認できませんでした。");
    lastRaw = json;
  }

  /*
   * 別のタブなどで保存データが変わっていたら、上書きせずに最新の内容を読み込む。
   * 変わっていれば true。
   * 確認してから書き込むまでのわずかな間の変更までは防げません（localStorage の限界）。
   */
  function syncIfChanged() {
    var raw = readRaw(STORAGE_KEY);
    if (raw === lastRaw) return false;
    lastRaw = raw;
    if (raw === null) {
      setBlock({ reason: "保存データが見つかりません", raw: null, usable: true });
      return true;
    }
    var v = parseAndValidate(raw);
    if (v.ok) {
      state = v.data;
      pendingMigration = null;
      clearBlock();
      statsMode = state.settings.stats.mode;
      fillRangeForm();
    } else {
      setBlock({ reason: "保存データを読み込めませんでした", detail: v.error, raw: raw, usable: true });
    }
    renderAll();
    return true;
  }

  function parseAndValidate(raw) {
    var parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return { ok: false, error: "JSONとして読み込めません。" }; }
    return validateData(parsed);
  }

  /*
   * 変更の確定。mutate は下書きを書き換える関数。
   * 保存に成功したときだけ state を差し替え「保存しました」を表示する。
   */
  function commit(mutate, okMessage) {
    if (pendingMigration) { askMigration(); return false; }
    if (block) {
      showToast("保存を停止中のため変更できません：" + block.reason, true);
      return false;
    }
    try {
      if (syncIfChanged()) {
        showToast(block
          ? "保存データが変わっていたため、保存を停止しました。画面上部の案内を確認してください。"
          : "別の画面で記録が変更されていたため、最新の内容を読み込みました。今の操作は保存していません。もう一度操作してください。", true);
        return false;
      }
      var next = draftOf(state);
      if (mutate(next) === false) return false;
      var v = validateData(next);
      if (!v.ok) {
        showToast("内部エラーのため保存しませんでした：" + v.error, true);
        return false;
      }
      writeStorage(v.data);
      state = v.data;
    } catch (err) {
      renderAll(); // 保存前の状態のまま表示する
      showToast("保存に失敗しました。変更は保存されていません。（" + errorText(err) + "）", true);
      return false;
    }
    renderAll();
    showToast(okMessage || "保存しました");
    return true;
  }

  /*
   * 全体の置き換え（復元・初期化・移行）。成功したら true。
   * 失敗したときは message に理由を入れて返す。
   */
  function replaceAll(data) {
    try {
      if (readRaw(STORAGE_KEY) !== lastRaw) {
        syncIfChanged();
        return { ok: false, message: "確認中に別の画面で保存データが変わったため、中止しました。内容を確かめて、もう一度操作してください。" };
      }
      var next = draftOf(data);
      next.legacySeen = currentLegacyMark();
      writeStorage(next);
      state = next;
    } catch (err) {
      return { ok: false, message: "保存に失敗しました（" + errorText(err) + "）。保存済みのデータは変更していません。" };
    }
    pendingMigration = null;
    clearBlock();
    removeBanner("legacy");
    statsMode = state.settings.stats.mode;
    fillRangeForm();
    renderAll();
    return { ok: true };
  }

  function errorText(err) {
    if (err && (err.name === "QuotaExceededError" || err.code === 22)) return "保存容量の上限に達したか、保存が許可されていません";
    return (err && err.message) ? err.message : String(err);
  }

  /* ---------- 起動時の読み込み ----------
   * 順番：version 2 → version 1（自動で変換） → daily-goals（確認してから変換） → 新規
   * 見つかったデータが読めないときは、次の候補へ進まず保存を止める。
   */
  function loadInitial() {
    var raw, v1Raw, oldRaw;
    try {
      raw = readRaw(STORAGE_KEY);
      v1Raw = readRaw(V1_STORAGE_KEY);
      oldRaw = readRaw(OLD_STORAGE_KEY);
    } catch (err) {
      state = defaultData();
      setBlock({ reason: "この環境では端末内に保存できません", detail: errorText(err), raw: null, usable: false, unavailable: true });
      return;
    }
    lastRaw = raw;

    if (raw !== null) {
      var v = parseAndValidate(raw);
      if (v.ok) { state = v.data; return; }
      setBlock({ reason: "保存データを読み込めませんでした", detail: v.error, raw: raw, usable: false });
      return;
    }

    if (v1Raw !== null) {
      var v1 = parseAndValidate(v1Raw);
      if (v1.ok) { migrateV1(v1.data, v1Raw); return; }
      setBlock({ reason: "以前の版の保存データを読み込めませんでした", detail: v1.error, raw: v1Raw, usable: false, legacy: true });
      return;
    }

    if (oldRaw !== null) {
      var parsed;
      try { parsed = JSON.parse(oldRaw); } catch (e) { parsed = null; }
      var conv = convertOldData(parsed);
      if (conv.ok) {
        pendingMigration = conv.data;
        state = conv.data; // 確認が済むまで保存はしない
        return;
      }
      setBlock({ reason: "旧版の保存データを読み込めませんでした", detail: conv.error, raw: oldRaw, usable: false, legacy: true });
      return;
    }

    // 完全な新規利用：初期目標を用意して保存（以後、全削除しても復活しない）
    state = defaultData();
    try {
      writeStorage(state);
    } catch (err) {
      setBlock({ reason: "初期データを保存できませんでした", detail: errorText(err), raw: null, usable: true });
    }
  }

  // version 1 → version 2。元の version 1 のデータには触れない
  function migrateV1(data, v1Raw) {
    data.legacySeen = fingerprint(v1Raw);
    state = data;
    try {
      writeStorage(data);
    } catch (err) {
      setBlock({ reason: "新しい形式での保存に失敗しました", detail: errorText(err) + "。以前の記録はそのまま残っています", raw: null, usable: true });
      return;
    }
    var items = 0;
    Object.keys(data.records).forEach(function (date) {
      Object.keys(data.records[date]).forEach(function (gid) {
        var e = data.records[date][gid];
        if (e.state === "recorded") items += e.items.length;
      });
    });
    addBanner("info", [
      h("p", { text: "これまでの記録を新しい形式に引き継ぎました（目標 " + data.goals.length + " 個、記録のある日 " + Object.keys(data.records).length + " 日、◯× " + items + " 件）。以前のデータも端末内に残しています。" }),
      h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn", text: "閉じる", onclick: function () { removeBanner("migrated"); } })
      ])
    ], "migrated");
  }

  /* ---------- 移行後に、古い画面が version 1 へ書き込んでいないか ---------- */
  function currentLegacyMark() {
    var raw = readRaw(V1_STORAGE_KEY);
    return raw === null ? null : fingerprint(raw);
  }

  function checkLegacy() {
    if (block || pendingMigration) return;
    var mark;
    try { mark = currentLegacyMark(); } catch (e) { return; }
    if (mark === null || mark === state.legacySeen) { removeBanner("legacy"); return; }
    if (document.querySelector('#banners [data-key="legacy"]')) return;
    addBanner("error", [
      h("p", { text: "引き継ぎのあとに、以前の版の画面で記録が変更されたようです。その変更は、今の画面には入っていません。" }),
      h("p", { text: "ほかに開いているこのアプリの画面があれば閉じてください。以前の版のデータを書き出して内容を確かめ、足りない記録があれば入力し直してください。" }),
      h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn", text: "以前の版のデータを書き出す", onclick: function () {
          downloadText(readRaw(V1_STORAGE_KEY) || "", APP_ID + "-raw-v1-" + today + ".txt", "text/plain");
        } }),
        h("button", { type: "button", class: "btn", text: "確認したので閉じる", onclick: function () {
          if (commit(function (d) { d.legacySeen = currentLegacyMark(); }, "確認済みにしました")) removeBanner("legacy");
        } })
      ])
    ], "legacy");
  }

  /* ---------- 保存を止めているときの案内 ---------- */
  function clearBlock() {
    block = null;
    removeBanner("blocked");
  }

  function setBlock(info) {
    block = info;
    if (!info.usable && !info.unavailable) state = emptyData();
    removeBanner("blocked");
    var lines = [info.reason + (info.detail ? "（" + info.detail + "）" : "") + "。"];
    var buttons = [];
    function add(text, fn, danger) {
      buttons.push(h("button", { type: "button", class: "btn" + (danger ? " btn-danger" : ""), text: text, onclick: fn }));
    }
    if (info.unavailable) {
      lines.push("この画面での変更は保存されません。");
    } else if (info.raw !== null) {
      lines.push("データは削除・上書きしていません。安全のため保存を停止しています。");
      lines.push("「保存データをそのまま書き出す」で中身を保管したうえで、バックアップから復元するか、初期化してください。");
      add("保存データをそのまま書き出す", exportRaw);
      if (info.usable) add("画面の内容をバックアップ", exportBackup);
      add("バックアップから復元", function () { $("import-file").click(); });
      add("初期化して新しく始める", resetBlocked, true);
    } else {
      lines.push("安全のため保存を停止しています。画面の内容はまだ保存されていません。");
      add("画面の内容をバックアップ", exportBackup);
      add("もう一度保存する", function () {
        var res = replaceAll(state);
        showToast(res.ok ? "保存しました" : res.message, !res.ok);
      });
    }
    var children = lines.map(function (t) { return h("p", { text: t }); });
    if (buttons.length) children.push(h("div", { class: "btn-row" }, buttons));
    addBanner("error", children, "blocked");
  }

  function exportRaw() {
    if (!block || block.raw === null) return;
    downloadText(block.raw, APP_ID + "-raw-" + today + ".txt", "text/plain");
  }

  function resetBlocked() {
    var legacy = block && block.legacy;
    confirmDialog({
      title: "初期化しますか？",
      lines: [
        legacy
          ? "以前の版のデータは残したまま、新しい版を空の状態から始めます。"
          : "読み込めなかった保存データを消して、空の状態から始めます。元に戻せません。",
        "先に「保存データをそのまま書き出す」で保管することをおすすめします。"
      ],
      okLabel: "初期化する",
      danger: true
    }).then(function (yes) {
      if (!yes) return;
      var res = replaceAll(emptyData());
      showToast(res.ok ? "初期化しました。設定から目標を作成してください。" : res.message, !res.ok);
    });
  }

  /* ---------- daily-goals からの移行 ---------- */
  function askMigration() {
    var data = pendingMigration;
    var dayCount = Object.keys(data.records).length;
    confirmDialog({
      title: "旧版の記録が見つかりました",
      lines: [
        "この公開場所に、旧版（起床・10分前集合）の記録が " + dayCount + " 日分あります。",
        "新しい形式に変換して引き継ぎますか？",
        "どちらを選んでも、旧版の記録そのものは削除・変更しません。"
      ],
      okLabel: "移行する",
      cancelLabel: "移行せずに新しく始める",
      danger: false,
      mandatory: true
    }).then(function (yes) {
      if (!pendingMigration) return; // 確認中に別の画面で移行が済んだ
      var res = replaceAll(yes ? data : defaultData());
      if (!res.ok) {
        showToast(res.message + "次回起動時にもう一度確認します。", true);
        return;
      }
      showToast(yes ? "旧版の記録を移行しました" : "新しく始めました（旧版の記録は残っています）");
    });
  }

  /* =========================================================
   * バックアップ
   * ========================================================= */
  // 目標や記録が多いと整形済みJSONは数倍の大きさになるため、改行や字下げを入れずに書き出す
  function backupJson() {
    return JSON.stringify({
      app: APP_ID,
      version: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      goals: state.goals,
      records: state.records,
      settings: state.settings
    });
  }
  function backupFileName() { return APP_ID + "-backup-" + today + ".json"; }

  function downloadText(text, fileName, type) {
    var blob = new Blob([text], { type: type + ";charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = h("a", { href: url, download: fileName });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  function exportBackup() {
    if (block && !block.usable) {
      setMsg("backup-msg", "正しい記録を読み込めていないため、バックアップを書き出せません。画面上部の案内を確認してください。", true);
      return;
    }
    downloadText(backupJson(), backupFileName(), "application/json");
    setMsg("backup-msg", "書き出しを開始しました（" + backupFileName() + "）。保存先を確認してください。", false);
  }

  function shareFileOf() {
    try {
      return new File([backupJson()], backupFileName(), { type: "application/json" });
    } catch (e) { return null; }
  }

  function canShareFiles() {
    if (!navigator.share || !navigator.canShare) return false;
    // 共有できるかの確認だけなので、記録ではなく小さな見本ファイルを使う
    try {
      var f = new File(["{}"], backupFileName(), { type: "application/json" });
      return navigator.canShare({ files: [f] });
    } catch (e) { return false; }
  }

  function shareBackup() {
    if (block && !block.usable) { exportBackup(); return; }
    var f = shareFileOf();
    if (!f) return;
    navigator.share({ files: [f], title: "目標達成記録のバックアップ" }).then(function () {
      setMsg("backup-msg", "共有メニューを閉じました。「ファイルに保存」を選んだ場合は保存先を確認してください。", false);
    }).catch(function (err) {
      if (err && err.name === "AbortError") return;
      setMsg("backup-msg", "共有できませんでした（" + errorText(err) + "）。ダウンロードを試してください。", true);
    });
  }

  function importFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setMsg("backup-msg", "ファイルが大きすぎます（20MBまで）。バックアップファイルを選んでください。データは変更していません。", true);
      return;
    }
    var reader = new FileReader();
    reader.onerror = function () { setMsg("backup-msg", "ファイルを読み込めませんでした。", true); };
    reader.onload = function () {
      var text = String(reader.result || "").replace(/^﻿/, "");
      var obj;
      try { obj = JSON.parse(text); } catch (e) {
        setMsg("backup-msg", "JSONファイルとして読み込めません。データは変更していません。", true);
        return;
      }
      var res, kind;
      if (isPlainObject(obj) && obj.app === "daily-goals") { res = convertOldData(obj); kind = "固定2目標版のバックアップ"; }
      else { res = validateData(obj); kind = isPlainObject(obj) && obj.version === 1 ? "以前の版のバックアップ" : "バックアップ"; }
      if (!res.ok) {
        setMsg("backup-msg", "このファイルは復元できません：" + res.error + " データは変更していません。", true);
        return;
      }
      var data = res.data;
      var dayCount = Object.keys(data.records).length;
      var names = data.goals.slice(0, 10).map(function (g) { return g.name; }).join("、") || "（なし）";
      if (data.goals.length > 10) names += " ほか" + (data.goals.length - 10) + "個";
      // 終了日が未来の期間は、この端末では指定できないため引き継がない
      var st = data.settings.stats;
      if (st.end !== null && isFuture(st.end)) data.settings.stats = defaultSettings().stats;
      confirmDialog({
        title: "バックアップから復元しますか？",
        lines: [
          "ファイル：" + file.name + "（" + kind + "）",
          "目標 " + data.goals.length + " 個：" + names,
          "記録のある日：" + dayCount + " 日",
          "現在の目標・記録・表示設定はすべて、このファイルの内容に置き換わります（全件置き換え）。元に戻せません。",
          block && block.raw !== null ? "読み込めなかった保存データも置き換わります。先に「保存データをそのまま書き出す」で保管してください。" : null
        ],
        okLabel: "置き換えて復元",
        danger: true
      }).then(function (yes) {
        if (!yes) { setMsg("backup-msg", "復元を中止しました。データは変更していません。", false); return; }
        var done = replaceAll(data);
        if (!done.ok) {
          setMsg("backup-msg", "復元できませんでした。" + done.message, true);
          showToast("復元できませんでした。" + done.message, true);
          return;
        }
        setMsg("backup-msg", "復元しました。", false);
        showToast("復元しました");
      });
    };
    reader.readAsText(file);
  }

  /* =========================================================
   * 記録の操作
   * どれも、今ある記録を直接書き換えず、新しい中身を作って setEntry() で差し替える。
   * ========================================================= */
  function addItem(date, goalId, result) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      var items = (e && e.state === "recorded") ? e.items : []; // 実施機会なし → 記録済みに切り替え
      setEntry(d, date, goalId, { state: "recorded", items: items.concat([{ id: newId("r"), result: result }]) });
    });
  }

  function toggleItem(date, goalId, itemId) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      if (!e || e.state !== "recorded" || !e.items.some(function (x) { return x.id === itemId; })) return false;
      setEntry(d, date, goalId, {
        state: "recorded",
        items: e.items.map(function (x) {
          return x.id === itemId ? { id: x.id, result: x.result === "ok" ? "ng" : "ok" } : x;
        })
      });
    });
  }

  function deleteItem(date, goalId, itemId) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      if (!e || e.state !== "recorded") return false;
      var items = e.items.filter(function (x) { return x.id !== itemId; });
      setEntry(d, date, goalId, items.length ? { state: "recorded", items: items } : null); // 最後の1件なら未入力に戻す
    });
  }

  function setNone(date, goalId, goalName) {
    if (isFuture(date)) return;
    var e = getEntry(state, date, goalId);
    var doIt = function () {
      commit(function (d) { setEntry(d, date, goalId, { state: "none" }); });
      focusPanelKey("clear-" + goalId, "add-ok-" + goalId);
    };
    if (e && e.state === "recorded") {
      confirmDialog({
        title: "「実施機会なし」にしますか？",
        lines: ["「" + goalName + "」の " + formatDateJa(date) + " の記録 " + e.items.length + " 件（" + marksText(e.items) + "）を削除して、「実施機会なし」にします。"],
        okLabel: "削除して変更",
        danger: true
      }).then(function (yes) { if (yes) doIt(); else focusPanelKey("none-" + goalId); });
    } else {
      doIt();
    }
  }

  function clearEntry(date, goalId, goalName) {
    if (isFuture(date)) return;
    var e = getEntry(state, date, goalId);
    if (!e) return;
    var doIt = function () {
      commit(function (d) { setEntry(d, date, goalId, null); });
      focusPanelKey("none-" + goalId, "add-ok-" + goalId);
    };
    if (e.state === "recorded" && e.items.length >= 2) {
      confirmDialog({
        title: "未入力に戻しますか？",
        lines: ["「" + goalName + "」の " + formatDateJa(date) + " の記録 " + e.items.length + " 件（" + marksText(e.items) + "）をすべて削除します。"],
        okLabel: "すべて削除",
        danger: true
      }).then(function (yes) { if (yes) doIt(); else focusPanelKey("clear-" + goalId); });
    } else {
      doIt();
    }
  }

  function marksText(items) { return items.map(function (x) { return MARK[x.result]; }).join(""); }

  /* =========================================================
   * 目標の操作
   * ========================================================= */
  function addGoal(rawName) {
    var chk = checkGoalName(rawName, state.goals, null);
    if (chk.error) { setMsg("add-goal-msg", chk.error, true); return false; }
    var id = newId("g");
    var ok = commit(function (d) { d.goals.push({ id: id, name: chk.name }); }, "「" + chk.name + "」を追加しました");
    if (ok) {
      var hiddenNote = calendarGoalIds().indexOf(id) < 0 ? "カレンダーには出ていませんが、記録と集計はできます。" : "";
      setMsg("add-goal-msg", "「" + chk.name + "」を追加しました。" + hiddenNote, false);
    } else {
      setMsg("add-goal-msg", "追加できませんでした。", true);
    }
    return ok;
  }

  function renameGoal(goalId, rawName) {
    var g = state.goals.find(function (x) { return x.id === goalId; });
    if (!g) return;
    var chk = checkGoalName(rawName, state.goals, goalId);
    if (chk.error) { setRowMsg(goalId, chk.error, "error"); return; }
    if (chk.name === g.name) { setRowMsg(goalId, "名前は変わっていません。", ""); return; }
    var oldName = g.name;
    if (commit(function (d) { d.goals.find(function (x) { return x.id === goalId; }).name = chk.name; }, "名前を変更しました")) {
      renameDrafts.delete(goalId);
      delete drawn.goals; // 入力欄を、前後の空白を除いた保存後の名前に合わせる
      renderSettings();
      focusSettingsKey("rename-" + goalId);
      setRowMsg(goalId, "「" + oldName + "」を「" + chk.name + "」に変更しました。", "ok");
    }
  }

  // 全体の並び順での位置（0が先頭）へ移動する。ほかの目標どうしの順番は変わらない
  function moveGoalTo(goalId, to, focusKey) {
    var idx = state.goals.findIndex(function (x) { return x.id === goalId; });
    if (idx < 0 || to < 0 || to >= state.goals.length || to === idx) return;
    if (commit(function (d) {
      var g = d.goals.splice(idx, 1)[0];
      d.goals.splice(to, 0, g);
    }, (to + 1) + "番目へ移動しました")) focusSettingsKey(focusKey);
  }

  function moveGoal(goalId, delta) {
    var to = state.goals.findIndex(function (x) { return x.id === goalId; }) + delta;
    var key = (delta < 0 ? "up-" : "down-") + goalId;
    // 端に着いて押せなくなるときは、反対向きのボタンへフォーカスを移す
    if (to === 0) key = "down-" + goalId;
    if (to === state.goals.length - 1) key = "up-" + goalId;
    moveGoalTo(goalId, to, key);
  }

  function countGoalRecords(goalId) {
    var days = 0, items = 0;
    Object.keys(state.records).forEach(function (date) {
      var e = state.records[date][goalId];
      if (!e) return;
      days++;
      if (e.state === "recorded") items += e.items.length;
    });
    return { days: days, items: items };
  }

  function deleteGoal(goalId) {
    var g = state.goals.find(function (x) { return x.id === goalId; });
    if (!g) return;
    var index = state.goals.indexOf(g);
    var c = countGoalRecords(goalId);
    confirmDialog({
      title: "目標「" + g.name + "」を削除しますか？",
      lines: [
        "この目標の過去の記録もすべて削除されます（" + c.days + " 日分、◯×は " + c.items + " 件）。元に戻せません。",
        "ほかの目標の記録は変わりません。カレンダーから外したいだけなら、削除せずに「表示する目標を選ぶ」を使ってください。",
        "心配な場合は、キャンセルして先に「バックアップを書き出す」を行ってください。"
      ],
      okLabel: "記録ごと削除",
      danger: true
    }).then(function (yes) {
      if (!yes) { focusSettingsKey("del-" + goalId); return; }
      var name = g.name;
      if (commit(function (d) {
        d.goals = d.goals.filter(function (x) { return x.id !== goalId; });
        Object.keys(d.records).forEach(function (date) { setEntry(d, date, goalId, null); });
      }, "「" + name + "」を削除しました")) {
        setMsg("add-goal-msg", "「" + name + "」と、その記録を削除しました。", false);
        renameDrafts.delete(goalId);
        goalExpanded.delete(goalId);
        var near = document.querySelectorAll("#goal-list .goal-row:not([hidden]) .btn-edit");
        (near[Math.min(index, near.length - 1)] || $("settings-dialog").querySelector("[data-close]")).focus();
      }
    });
  }

  /* ---------- カレンダーに表示する目標 ---------- */
  function setCalendarGoals(ids, message) {
    return commit(function (d) { d.settings.calendarGoals = ids; }, message);
  }

  function togglePick(goalId, on) {
    var ids = calendarGoalIds().filter(function (id) { return id !== goalId; });
    if (on) {
      if (ids.length >= CALENDAR_MAX) return;
      ids.push(goalId);
    }
    setCalendarGoals(ids, on ? "カレンダーに表示します" : "カレンダーから外しました（記録は残っています）");
  }

  /* ---------- 集計する期間 ---------- */
  function chooseStatsMode(mode) {
    var cur = state.settings.stats;
    statsMode = mode;
    setMsg("range-msg", "", false);
    if (mode === "month" && cur.mode !== "month") {
      if (!commit(function (d) { d.settings.stats.mode = "month"; }, "月間の集計に切り替えました")) statsMode = state.settings.stats.mode;
    } else if (mode === "range" && cur.mode !== "range" && cur.start) {
      // 前に使った期間があれば、それで集計する
      fillRangeForm();
      if (!commit(function (d) { d.settings.stats.mode = "range"; }, "前回の期間で集計します")) statsMode = state.settings.stats.mode;
    }
    renderStats();
  }

  function checkRange(startEl, endEl) {
    function one(el, label) {
      if (el.validity && el.validity.badInput) return label + "は実在する日付を入力してください。";
      if (el.value === "") return label + "を入力してください。";
      if (!isValidDateStr(el.value)) return label + "は1900年〜2200年の実在する日付を入力してください。";
      return null;
    }
    var errStart = one(startEl, "開始日"), errEnd = one(endEl, "終了日");
    if (errStart || errEnd) return { error: [errStart, errEnd].filter(Boolean).join(""), start: !!errStart, end: !!errEnd };
    if (isFuture(endEl.value)) return { error: "終了日に未来の日付は指定できません。", end: true };
    if (startEl.value > endEl.value) return { error: "開始日が終了日より後になっています。", start: true, end: true };
    return {};
  }

  function applyRange() {
    checkToday();
    var s = $("range-start"), e = $("range-end");
    var res = checkRange(s, e);
    s.setAttribute("aria-invalid", String(!!res.start));
    e.setAttribute("aria-invalid", String(!!res.end));
    if (res.error) {
      setMsg("range-msg", res.error + "集計の条件は変えていません。", true);
      (res.start ? s : e).focus();
      return;
    }
    var start = s.value, end = e.value;
    if (commit(function (d) { d.settings.stats = { mode: "range", start: start, end: end }; }, "この期間で集計しました")) {
      setMsg("range-msg", "", false);
    } else {
      setMsg("range-msg", "条件を保存できなかったため、集計の条件は変えていません。", true);
    }
  }

  // 入力欄を、適用済みの期間（なければ今月1日〜今日）に合わせる
  function fillRangeForm() {
    var st = state.settings.stats;
    $("range-start").value = st.start || today.slice(0, 8) + "01";
    $("range-end").value = st.end || today;
    $("range-start").removeAttribute("aria-invalid");
    $("range-end").removeAttribute("aria-invalid");
    setMsg("range-msg", "", false);
  }

  // 保存されている日付だけを1回たどり、全目標分をまとめて数える（両端の日を含む）
  function aggregate(records, from, to) {
    var result = dict();
    Object.keys(records).forEach(function (date) {
      if (date < from || date > to) return;
      var day = records[date];
      Object.keys(day).forEach(function (gid) {
        if (day[gid].state !== "recorded") return;
        var r = result[gid] || (result[gid] = { ok: 0, ng: 0 });
        day[gid].items.forEach(function (it) { r[it.result]++; });
      });
    });
    return result;
  }

  /* =========================================================
   * 描画
   * ========================================================= */
  /*
   * 前回と同じ内容の部分は作り直さない。
   * これにより、記録しても検索・詳細の開閉・スクロール・フォーカスが失われない。
   */
  var drawn = dict();
  function unchanged(key, signature) {
    var sig = JSON.stringify(signature);
    if (drawn[key] === sig) return true;
    drawn[key] = sig;
    return false;
  }

  function renderAll() {
    renderHeader();
    renderLegend();
    renderCalendar();
    renderStats();
    if (openDate && $("day-dialog").open) renderDayPanel();
    if ($("settings-dialog").open) renderSettings();
    if ($("pick-dialog").open) renderPick();
  }

  function goalKey() { return state.goals.map(function (g) { return [g.id, g.name]; }); }

  function numberedName(no, name) { return [h("span", { class: "num", text: String(no) }), name]; }

  // 検索欄で一覧を絞り込む。行を隠すだけで、記録や並び順には触れない
  function applySearch(prefix, listId) {
    var box = $(prefix + "-search-box"), input = $(prefix + "-search");
    var n = state.goals.length;
    box.hidden = n < SEARCH_MIN;
    if (box.hidden) input.value = "";
    var q = searchKey(input.value);
    var hit = 0;
    Array.from($(listId).children).forEach(function (row) {
      var show = q === "" || (row.dataset.search || "").indexOf(q) >= 0;
      row.hidden = !show;
      if (show) hit++;
    });
    var text = q === "" ? "" : hit === 0 ? "一致する目標がありません（" + n + "件中）" : n + "件中 " + hit + "件が一致";
    if ($(prefix + "-search-msg").textContent !== text) $(prefix + "-search-msg").textContent = text;
    return q !== "";
  }

  function renderHeader() {
    $("calendar-title").textContent = viewYear + "年" + viewMonth + "月";
    var t = parseDate(today);
    $("btn-this-month").disabled = (t.y === viewYear && t.m === viewMonth);
    $("empty-goals").hidden = state.goals.length > 0;
  }

  function renderLegend() {
    var ids = calendarGoalIds(), n = state.goals.length;
    if (unchanged("legend", [goalKey(), ids])) return;
    $("legend-head").hidden = n === 0;
    $("pick-empty").hidden = n === 0 || ids.length > 0;
    $("calendar-count").textContent = ids.length === n
      ? "全" + n + "件を表示"
      : n + "件中 " + ids.length + "件を表示";
    var list = $("legend-goals");
    list.textContent = "";
    state.goals.forEach(function (g, i) {
      if (ids.indexOf(g.id) < 0) return;
      list.appendChild(h("li", null, [h("span", { class: "num", text: (i + 1) + "：" }), g.name]));
    });
  }

  function entryMarks(entry) {
    if (!entry) return { marks: [{ cls: "mk-unset", ch: MARK.unset }], rest: 0, label: "未入力" };
    if (entry.state === "none") return { marks: [{ cls: "mk-none", ch: MARK.none }], rest: 0, label: "実施機会なし" };
    var shown = entry.items.slice(0, 3).map(function (it) { return { cls: "mk-" + it.result, ch: MARK[it.result] }; });
    return {
      marks: shown,
      rest: Math.max(0, entry.items.length - 3),
      label: entry.items.map(function (it) { return WORD[it.result]; }).join("、") + "（" + entry.items.length + "件）"
    };
  }

  function renderCalendar() {
    var box = $("calendar-days");
    var ids = calendarGoalIds();
    var shown = [];
    state.goals.forEach(function (g, i) { if (ids.indexOf(g.id) >= 0) shown.push({ id: g.id, name: g.name, no: i + 1 }); });

    // 月・日付・表示する目標が変わったときだけ、全部の日を作り直す
    if (!unchanged("calendar", [viewYear, viewMonth, today, shown])) {
      box.textContent = "";
      box.className = "days" + (shown.some(function (g) { return g.no >= 10; }) ? " wide-num" : "");
      var offset = (weekdayOf(viewYear, viewMonth, 1) + 6) % 7; // 月曜始まり
      var total = daysInMonth(viewYear, viewMonth);
      var cells = Math.ceil((offset + total) / 7) * 7;
      for (var i = 0; i < cells; i++) {
        var dayNum = i - offset + 1;
        if (dayNum < 1 || dayNum > total) {
          box.appendChild(h("div", { class: "day outside", "aria-hidden": "true" }));
          continue;
        }
        var ds = dateStr(viewYear, viewMonth, dayNum);
        var wd = weekdayOf(viewYear, viewMonth, dayNum);
        box.appendChild(h("button", {
          type: "button",
          class: "day" + (isFuture(ds) ? " future" : "") + (ds === today ? " today" : "") + (wd === 6 ? " sat" : "") + (wd === 0 ? " sun" : ""),
          "aria-current": ds === today ? "date" : null,
          disabled: isFuture(ds),
          dataset: { date: ds }
        }));
      }
    }

    // それ以外は、記録が変わった日の中身だけを差し替える
    Array.from(box.querySelectorAll(".day[data-date]")).forEach(function (btn) {
      var ds = btn.dataset.date;
      var entries = isFuture(ds) ? [] : shown.map(function (g) { return getEntry(state, ds, g.id); });
      var sig = JSON.stringify(entries);
      if (btn.drawnEntries === sig) return;
      btn.drawnEntries = sig;
      fillDayCell(btn, ds, shown, entries);
    });
  }

  function fillDayCell(btn, ds, shown, entries) {
    var p = parseDate(ds);
    var label = [p.m + "月" + p.d + "日 " + WEEKDAYS[weekdayOf(p.y, p.m, p.d)] + "曜日" + (ds === today ? "、今日" : "")];
    btn.textContent = "";
    btn.appendChild(h("span", { class: "day-num", "aria-hidden": "true", text: String(p.d) }));
    if (isFuture(ds)) label.push("未来の日付のため入力できません");
    entries.forEach(function (entry, i) {
      var m = entryMarks(entry);
      var line = [h("span", { class: "gnum", text: String(shown[i].no) })];
      m.marks.forEach(function (x) { line.push(h("span", { class: "mk " + x.cls, text: x.ch })); });
      if (m.rest > 0) line.push(h("span", { class: "more", text: "＋" + m.rest }));
      btn.appendChild(h("span", { class: "goal-line", "aria-hidden": "true" }, line));
      label.push(shown[i].name + "：" + m.label);
    });
    btn.setAttribute("aria-label", label.join("。"));
  }

  /* ---------- 達成率 ---------- */
  function renderStats() {
    var st = state.settings.stats;
    $("mode-month").checked = statsMode === "month";
    $("mode-range").checked = statsMode === "range";
    $("range-form").hidden = statsMode !== "range";
    $("range-end").max = today;
    $("range-start").max = today;

    var from, to, text;
    if (st.mode === "range") {
      from = st.start; to = st.end;
      text = "集計中：" + formatDateJa(from) + (from === to ? " の1日間" : " 〜 " + formatDateJa(to));
    } else {
      from = dateStr(viewYear, viewMonth, 1);
      to = dateStr(viewYear, viewMonth, daysInMonth(viewYear, viewMonth));
      text = "集計中：" + viewYear + "年" + viewMonth + "月（カレンダーの月）";
    }
    // 画面の入力と、実際に集計している条件が違うことを知らせる
    var pending = statsMode === "range" &&
      (st.mode !== "range" || $("range-start").value !== st.start || $("range-end").value !== st.end);
    $("range-pending").hidden = !pending;
    if ($("stats-applied").textContent !== text) $("stats-applied").textContent = text;

    var sums = aggregate(state.records, from, to);
    if (!unchanged("stats", [goalKey(), sums])) {
      var list = $("stats-list");
      list.textContent = "";
      if (state.goals.length === 0) {
        list.appendChild(h("li", { class: "hint", text: "目標を作成すると、ここに目標ごとの達成率が表示されます。" }));
      }
      state.goals.forEach(function (g, i) {
        var r = sums[g.id] || { ok: 0, ng: 0 };
        var all = r.ok + r.ng;
        list.appendChild(h("li", { class: "stat-row", dataset: { goal: g.id, search: searchKey(g.name) } }, [
          h("span", { class: "stat-name" }, numberedName(i + 1, g.name)),
          h("span", { class: "stat-detail" }, all === 0 ? [h("span", { text: "◯×の記録なし" })] : [
            h("span", { text: r.ok + "／" + all + "件" }),
            h("span", { text: "◯" + r.ok + "・×" + r.ng })
          ]),
          all === 0
            ? h("span", { class: "stat-rate na", text: "未集計" })
            : h("span", { class: "stat-rate", text: Math.round((r.ok / all) * 100) + "％" })
        ]));
      });
    }
    applySearch("stats", "stats-list");
  }

  /* ---------- 入力パネル ---------- */
  function openDay(date) {
    if (!isValidDateStr(date) || isFuture(date)) return;
    if (pendingMigration) { askMigration(); return; }
    openDate = date;
    dayExpanded.clear();
    $("day-search").value = "";
    delete drawn.day;
    renderDayPanel();
    openDialog($("day-dialog"), document.querySelector('.day[data-date="' + date + '"]') || document.activeElement);
    $("day-dialog-body").scrollTop = 0;
    $("day-dialog").querySelector("[data-close]").focus();
  }

  function stateText(e) {
    if (!e) return " 未入力";
    return e.state === "none" ? " 実施機会なし" : "（" + e.items.length + "件）";
  }

  function renderDayPanel() {
    var date = openDate, future = isFuture(date), n = state.goals.length;
    $("day-dialog-title").textContent = formatDateJa(date) + (date === today ? " 今日" : "");
    $("day-tools").hidden = n === 0;
    $("day-list").hidden = n === 0;
    $("day-note").hidden = n === 0;
    $("day-empty").hidden = n > 0;

    // 日付や目標の構成が変わったときだけ、行そのものを作り直す
    if (!unchanged("day", [date, future, goalKey()])) {
      var body = $("day-dialog-body"), scroll = body.scrollTop;
      var list = $("day-list");
      list.textContent = "";
      state.goals.forEach(function (g, i) { list.appendChild(buildDayRow(date, g, i + 1, future)); });
      body.scrollTop = scroll;
    }

    var done = 0;
    state.goals.forEach(function (g, i) {
      var e = getEntry(state, date, g.id);
      if (e) done++;
      updateDayRow($("day-list").children[i], date, g, e, future);
    });
    $("day-progress").textContent = future
      ? "未来の日付には入力できません。"
      : "入力済み " + done + "／" + n + "件（実施機会なしを含む）";
    applySearch("day", "day-list");
  }

  function buildDayRow(date, g, no, future) {
    var detailId = "day-detail-" + g.id;
    var open = dayExpanded.has(g.id);
    var detail = h("div", { class: "day-row-detail", id: detailId, hidden: !open });
    var toggle = h("button", {
      type: "button", class: "day-row-toggle", "aria-expanded": String(open), "aria-controls": detailId, dataset: { key: "open-" + g.id },
      onclick: function () {
        var show = !dayExpanded.has(g.id);
        if (show) dayExpanded.add(g.id); else dayExpanded.delete(g.id);
        detail.hidden = !show;
        toggle.setAttribute("aria-expanded", String(show));
      }
    }, [
      h("span", { class: "chevron", "aria-hidden": "true", text: "›" }),
      h("span", { class: "day-row-text" }, [
        h("span", { class: "day-row-name" }, numberedName(no, g.name)),
        h("span", { class: "day-row-state" })
      ])
    ]);
    function addButton(result) {
      return h("button", {
        type: "button", class: "btn btn-add btn-" + result, disabled: future,
        "aria-label": g.name + "：" + MARK[result] + "（" + WORD[result] + "）を追加",
        dataset: { key: "add-" + result + "-" + g.id },
        text: "＋" + MARK[result],
        onclick: function () { addItem(date, g.id, result); }
      });
    }
    return h("li", { class: "day-row", dataset: { goal: g.id, search: searchKey(g.name) } }, [
      h("div", { class: "day-row-main" }, [toggle, addButton("ok"), addButton("ng")]),
      detail
    ]);
  }

  // 1つの目標の状態と詳細だけを更新する。追加ボタンや検索欄には触れない
  function updateDayRow(row, date, g, e, future) {
    var sig = JSON.stringify(e);
    if (row.drawnEntry === sig) return;
    row.drawnEntry = sig;

    var stateEl = row.querySelector(".day-row-state");
    stateEl.textContent = "";
    var m = entryMarks(e);
    m.marks.forEach(function (x) { stateEl.appendChild(h("span", { class: "mk " + x.cls, "aria-hidden": "true", text: x.ch })); });
    if (m.rest > 0) stateEl.appendChild(h("span", { "aria-hidden": "true", text: "＋" + m.rest }));
    stateEl.appendChild(document.createTextNode(stateText(e)));

    var detail = row.querySelector(".day-row-detail");
    var focused = detail.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    detail.textContent = "";
    if (e && e.state === "recorded") {
      var ol = h("ol", { class: "items", "aria-label": g.name + "の記録" });
      e.items.forEach(function (it, idx) {
        var no = idx + 1;
        var next = e.items[idx + 1] || e.items[idx - 1];
        ol.appendChild(h("li", { class: "item" }, [
          h("span", { class: "item-no", "aria-hidden": "true", text: no + "件目" }),
          h("button", {
            type: "button",
            class: "item-toggle " + it.result,
            "aria-label": g.name + " " + no + "件目：" + WORD[it.result] + "。タップで" + (it.result === "ok" ? WORD.ng : WORD.ok) + "に変更",
            dataset: { key: "toggle-" + it.id },
            disabled: future,
            onclick: function () { toggleItem(date, g.id, it.id); },
            text: MARK[it.result] + " " + WORD[it.result]
          }),
          h("button", {
            type: "button",
            class: "item-del",
            "aria-label": g.name + " " + no + "件目（" + WORD[it.result] + "）を削除",
            dataset: { key: "del-" + it.id },
            disabled: future,
            onclick: function () {
              deleteItem(date, g.id, it.id);
              focusPanelKey("del-" + it.id, next ? "del-" + next.id : "add-ok-" + g.id);
            },
            text: "削除"
          })
        ]));
      });
      detail.appendChild(ol);
    }
    detail.appendChild(h("div", { class: "btn-row" }, [
      h("button", { type: "button", class: "btn btn-small", disabled: future || (e && e.state === "none"), "aria-label": g.name + "：実施機会なしにする", dataset: { key: "none-" + g.id },
        onclick: function () { setNone(date, g.id, g.name); }, text: "実施機会なし" }),
      h("button", { type: "button", class: "btn btn-small", disabled: future || !e, "aria-label": g.name + "：未入力に戻す", dataset: { key: "clear-" + g.id },
        onclick: function () { clearEntry(date, g.id, g.name); }, text: "未入力に戻す" })
    ]));
    if (focused) focusPanelKey(focused, "add-ok-" + g.id);
  }

  // 再描画後にフォーカスを戻す（使えない場合は代わりのボタンへ）
  function focusPanelKey(key, fallbackKey) {
    var root = $("day-dialog");
    if (!root.open) return;
    var el = root.querySelector('[data-key="' + key + '"]');
    if ((!el || el.disabled) && fallbackKey) el = root.querySelector('[data-key="' + fallbackKey + '"]');
    if (el && !el.disabled) el.focus({ preventScroll: true });
    else root.querySelector("[data-close]").focus();
  }

  /* ---------- 設定画面 ---------- */
  function openSettings(focusAdd) {
    if (pendingMigration) { askMigration(); return; }
    goalExpanded.clear();
    renameDrafts.clear();
    $("goal-search").value = "";
    setMsg("add-goal-msg", "", false);
    setMsg("backup-msg", "", false);
    delete drawn.goals;
    renderSettings();
    openDialog($("settings-dialog"), document.activeElement);
    $("settings-dialog").querySelector(".sheet-body").scrollTop = 0;
    (focusAdd ? $("new-goal-name") : $("settings-dialog").querySelector("[data-close]")).focus();
  }

  function renderSettings() {
    var n = state.goals.length;
    $("goal-count").textContent = "登録済み" + n + "件";

    if (!unchanged("goals", goalKey())) {
      var body = $("settings-dialog").querySelector(".sheet-body"), scroll = body.scrollTop;
      var list = $("goal-list");
      list.textContent = "";
      state.goals.forEach(function (g, i) { list.appendChild(buildGoalRow(g, i, n)); });
      body.scrollTop = scroll;
    }

    // 検索で一部だけ見えているときは、1つずつの移動だと見えない目標と入れ替わるため止める
    var searching = applySearch("goal", "goal-list");
    $("goal-sort-note").hidden = !searching;
    Array.from($("goal-list").children).forEach(function (row, i) {
      row.querySelector('[data-key^="up-"]').disabled = searching || i === 0;
      row.querySelector('[data-key^="down-"]').disabled = searching || i === n - 1;
    });

    $("btn-share").hidden = !canShareFiles();
    $("settings-offline").textContent = swState.text;
    $("settings-size").textContent = lastRaw === null ? "" :
      "保存データの大きさ：約" + (lastRaw.length / 1048576).toFixed(2) + "MB。端末内に保存できる量には上限があります（多くのブラウザで5MB前後）。上限に達すると、保存できなかったことを画面でお知らせします。";
  }

  function buildGoalRow(g, i, n) {
    var inputId = "rename-input-" + g.id, posId = "pos-" + g.id, detailId = "goal-detail-" + g.id;
    var open = goalExpanded.has(g.id);
    var draft = renameDrafts.has(g.id) ? renameDrafts.get(g.id) : g.name;
    var input = h("input", { type: "text", id: inputId, value: draft, maxlength: "40", autocomplete: "off", enterkeyhint: "done" });
    input.addEventListener("input", function () { renameDrafts.set(g.id, input.value); });
    input.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); renameGoal(g.id, input.value); }
    });
    var select = h("select", { id: posId }, state.goals.map(function (x, k) {
      return h("option", { value: String(k), selected: k === i, text: (k + 1) + "番目" });
    }));
    var detail = h("div", { class: "goal-row-detail", id: detailId, hidden: !open }, [
      h("label", { for: inputId, text: "名前" }),
      h("div", { class: "row" }, [input,
        h("button", { type: "button", class: "btn", dataset: { key: "rename-" + g.id }, "aria-label": "「" + g.name + "」の名前を変更", text: "変更",
          onclick: function () { renameGoal(g.id, input.value); } })]),
      h("label", { for: posId, text: "順番（全" + n + "件の中での位置）" }),
      h("div", { class: "row" }, [select,
        h("button", { type: "button", class: "btn", dataset: { key: "pos-" + g.id }, "aria-label": "「" + g.name + "」を選んだ順番へ移動", text: "移動",
          onclick: function () { moveGoalTo(g.id, Number(select.value), "pos-" + g.id); } })]),
      h("p", { class: "form-msg", "aria-live": "polite" }),
      h("button", { type: "button", class: "btn btn-small btn-ng", dataset: { key: "del-" + g.id }, "aria-label": "「" + g.name + "」を削除", text: "この目標を削除",
        onclick: function () { deleteGoal(g.id); } })
    ]);
    var edit = h("button", { type: "button", class: "btn btn-small btn-edit", "aria-expanded": String(open), "aria-controls": detailId, dataset: { key: "edit-" + g.id }, "aria-label": "「" + g.name + "」を編集", text: "編集",
      onclick: function () {
        var show = !goalExpanded.has(g.id);
        if (show) goalExpanded.add(g.id); else goalExpanded.delete(g.id);
        detail.hidden = !show;
        edit.setAttribute("aria-expanded", String(show));
      } });
    return h("li", { class: "goal-row", dataset: { goal: g.id, search: searchKey(g.name) } }, [
      h("div", { class: "goal-row-main" }, [
        h("span", { class: "goal-row-name" }, numberedName(i + 1, g.name)),
        h("button", { type: "button", class: "btn btn-icon", dataset: { key: "up-" + g.id }, "aria-label": "「" + g.name + "」を上へ移動", text: "↑",
          onclick: function () { moveGoal(g.id, -1); } }),
        h("button", { type: "button", class: "btn btn-icon", dataset: { key: "down-" + g.id }, "aria-label": "「" + g.name + "」を下へ移動", text: "↓",
          onclick: function () { moveGoal(g.id, 1); } }),
        edit
      ]),
      detail
    ]);
  }

  function setRowMsg(goalId, text, cls) {
    var row = document.querySelector('#goal-list .goal-row[data-goal="' + goalId + '"]');
    if (!row) return;
    var msg = row.querySelector(".form-msg");
    msg.textContent = text;
    msg.className = "form-msg" + (cls ? " " + cls : "");
  }

  function focusSettingsKey(key) {
    var el = document.querySelector('#goal-list [data-key="' + key + '"]');
    if (el && !el.disabled) el.focus();
  }

  /* ---------- カレンダーに表示する目標の選択 ---------- */
  function openPick() {
    if (pendingMigration) { askMigration(); return; }
    $("pick-search").value = "";
    renderPick();
    openDialog($("pick-dialog"), $("btn-pick"));
    $("pick-dialog").querySelector("[data-close]").focus();
  }

  function renderPick() {
    var ids = calendarGoalIds();
    var full = ids.length >= CALENDAR_MAX;
    if (!unchanged("pick", goalKey())) {
      var list = $("pick-list");
      list.textContent = "";
      state.goals.forEach(function (g, i) {
        var box = h("input", { type: "checkbox" });
        box.addEventListener("change", function () {
          togglePick(g.id, box.checked);
          renderPick(); // 保存できなかったときは、チェックを実際の状態に戻す
        });
        list.appendChild(h("li", { dataset: { goal: g.id, search: searchKey(g.name) } }, [
          h("label", null, [box, h("span", null, numberedName(i + 1, g.name))])
        ]));
      });
    }
    Array.from($("pick-list").children).forEach(function (row) {
      var box = row.querySelector("input");
      box.checked = ids.indexOf(row.dataset.goal) >= 0;
      box.disabled = full && !box.checked;
    });
    $("pick-count").textContent = "登録済み" + state.goals.length + "件中 " + ids.length + "件を表示" +
      (full && state.goals.length > CALENDAR_MAX ? "（最大です。ほかの目標を選ぶには、先にどれかを外してください）" : "（最大" + CALENDAR_MAX + "件まで選べます）");
    $("btn-pick-auto").disabled = state.settings.calendarGoals === null;
    $("btn-pick-clear").disabled = ids.length === 0;
    applySearch("pick", "pick-list");
  }

  function setMsg(id, text, isError) {
    var el = $(id);
    el.textContent = text;
    el.className = "form-msg" + (text ? (isError ? " error" : " ok") : "");
  }

  /* =========================================================
   * ダイアログ・トースト
   * ========================================================= */
  function openDialog(dlg, opener) {
    if (dlg.open) return;
    returnFocus.set(dlg, opener || null);
    dlg.showModal();
    dialogStack.push(dlg);
    document.documentElement.classList.add("modal-open");
  }

  function closeDialog(dlg) { if (dlg.open) dlg.close(); }

  function onDialogClosed(dlg) {
    dialogStack = dialogStack.filter(function (d) { return d !== dlg; });
    if (dialogStack.length === 0) document.documentElement.classList.remove("modal-open");
    if (dlg.id === "day-dialog") {
      var date = openDate;
      openDate = null;
      // 再描画で日付ボタンが作り直されることがあるため、日付で探してフォーカスを戻す
      var cell = date && document.querySelector('.day[data-date="' + date + '"]');
      if (cell && !cell.disabled) { cell.focus(); return; }
    }
    var back = returnFocus.get(dlg);
    returnFocus.delete(dlg);
    if (back && document.contains(back) && !back.disabled) back.focus();
    else if (dlg.id === "settings-dialog") $("btn-settings").focus();
    else if (dlg.id === "pick-dialog") $("btn-pick").focus();
  }

  var confirmResolve = null;
  function confirmDialog(opt) {
    var dlg = $("confirm-dialog");
    $("confirm-title").textContent = opt.title;
    var msg = $("confirm-message");
    msg.textContent = "";
    (opt.lines || []).filter(Boolean).forEach(function (l) { msg.appendChild(h("p", { text: l })); });
    var okBtn = $("confirm-ok");
    okBtn.textContent = opt.okLabel || "OK";
    okBtn.className = "btn " + (opt.danger ? "btn-danger" : "btn-primary");
    $("confirm-cancel").textContent = opt.cancelLabel || "キャンセル";
    dlg.dataset.mandatory = opt.mandatory ? "1" : "";
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      openDialog(dlg, document.activeElement);
      // 取り返しのつかない操作では「キャンセル」に初期フォーカス
      (opt.danger ? $("confirm-cancel") : okBtn).focus();
    });
  }
  function finishConfirm(result) {
    var r = confirmResolve;
    confirmResolve = null;
    closeDialog($("confirm-dialog"));
    if (r) r(result);
  }

  function showToast(text, isError) {
    var t = $("toast");
    // 開いているダイアログの上に表示されるよう、最前面のダイアログ内へ移動する
    var host = dialogStack.length ? dialogStack[dialogStack.length - 1] : document.body;
    if (t.parentNode !== host) host.appendChild(t);
    t.textContent = text;
    t.className = "toast" + (isError ? " error" : "");
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, isError ? 7000 : 2000);
  }

  var bannerSeq = 0;
  function addBanner(kind, children, key) {
    var el = h("div", { class: "banner" + (kind === "error" ? " error" : ""), role: kind === "error" ? "alert" : "status", dataset: { key: key || ("b" + (++bannerSeq)) } }, children);
    $("banners").appendChild(el);
    return el;
  }
  function removeBanner(key) {
    var el = document.querySelector('#banners [data-key="' + key + '"]');
    if (el) el.remove();
  }

  /* =========================================================
   * 日付の更新（日付変更・アプリ復帰時）
   * ========================================================= */
  function checkToday() {
    var t = todayStr();
    if (t === today) return;
    // 期間を一度も適用していなければ、入力欄の初期値も新しい日付に合わせる
    var refill = state.settings.stats.start === null && $("range-end").value === today;
    var wasViewingCurrent = (function () { var p = parseDate(today); return p.y === viewYear && p.m === viewMonth; })();
    today = t;
    if (wasViewingCurrent && !$("day-dialog").open) {
      var p = parseDate(today);
      viewYear = p.y; viewMonth = p.m;
    }
    if (refill) fillRangeForm();
    renderAll();
  }

  // アプリに戻ってきたとき：日付、別画面での変更、アプリの更新を確認する
  var lastUpdateCheck = Date.now();
  function onResume() {
    if (document.hidden) return;
    checkToday();
    if (!(block && block.unavailable)) {
      try { syncIfChanged(); } catch (e) { /* 読めないときは次の保存で知らせる */ }
      checkLegacy();
    }
    if (swReg && Date.now() - lastUpdateCheck > 60 * 60 * 1000) {
      lastUpdateCheck = Date.now();
      swReg.update().catch(function () { /* オフラインなら何もしない */ });
    }
  }

  /* =========================================================
   * Service Worker（オフライン対応）
   * ========================================================= */
  var swReg = null;
  function setOffline(text, cls) {
    swState = { text: text, cls: cls };
    var el = $("offline-status");
    el.textContent = text;
    el.className = "offline-status" + (cls ? " " + cls : "");
    if ($("settings-dialog").open) $("settings-offline").textContent = text;
  }

  function askWorker(worker, type) {
    return new Promise(function (resolve, reject) {
      var ch = new MessageChannel();
      var timer = setTimeout(function () { reject(new Error("応答がありません")); }, 8000);
      ch.port1.onmessage = function (ev) { clearTimeout(timer); resolve(ev.data); };
      worker.postMessage({ type: type }, [ch.port2]);
    });
  }

  function verifyCache(reg) {
    var w = reg.active;
    if (!w) return;
    askWorker(w, "CHECK_CACHE").then(function (res) {
      if (res && res.ok) {
        setOffline("オフライン利用可（キャッシュ準備完了・" + res.version + "）", "ok");
      } else {
        var missing = res && res.missing ? res.missing.join(", ") : "不明";
        setOffline("オフライン準備が完了していません（不足：" + missing + "）。通信状況のほか、ファイルの配置漏れ（404）が原因の場合があります。オンラインで再読み込みしてください。", "error");
      }
    }).catch(function (err) {
      setOffline("オフライン準備の確認に失敗しました（" + errorText(err) + "）。オンラインで再読み込みしてください。", "error");
    });
  }

  function watchInstalling(reg, worker) {
    worker.addEventListener("statechange", function () {
      if (worker.state === "redundant" && !reg.active) {
        setOffline("オフライン準備に失敗しました。通信状況のほか、必要なファイルが公開されていない（404）、プライベートブラウズ中、ストレージ不足などの可能性があります。", "error");
      }
      if (worker.state === "installed" && navigator.serviceWorker.controller) {
        showUpdateBanner(reg);
      }
    });
  }

  function showUpdateBanner(reg) {
    if (document.querySelector('#banners [data-key="update"]')) return;
    addBanner("info", [
      h("p", { text: "アプリの新しいバージョンがあります。記録はそのまま残ります。" }),
      h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn btn-primary", text: "更新を適用（再読み込み）", onclick: function () {
          if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
          else location.reload();
        } })
      ])
    ], "update");
  }

  function setupServiceWorker() {
    if (!("serviceWorker" in navigator)) {
      setOffline("この環境ではオフライン機能（Service Worker）を利用できません。file:// で開いている、または非対応ブラウザの可能性があります。", "error");
      return;
    }
    if (!window.isSecureContext) {
      setOffline("オフライン機能はHTTPSまたはlocalhostでのみ有効です。", "error");
      return;
    }
    var reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      // 更新を適用したとき（初回インストール時は除く）だけ再読み込み
      if (reloading || !hadController) return;
      reloading = true;
      location.reload();
    });
    var hadController = !!navigator.serviceWorker.controller;

    navigator.serviceWorker.register("./sw.js", { scope: "./" }).then(function (reg) {
      swReg = reg;
      if (reg.installing) watchInstalling(reg, reg.installing);
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg);
      reg.addEventListener("updatefound", function () { if (reg.installing) watchInstalling(reg, reg.installing); });
      setOffline("オフライン準備中…（初回はオンラインで開いたまま少し待ってください）", "");
      return navigator.serviceWorker.ready.then(function (readyReg) { verifyCache(readyReg); });
    }).catch(function (err) {
      setOffline("オフライン準備に失敗しました（" + errorText(err) + "）。sw.js が公開されているか確認してください。", "error");
    });
  }

  /* =========================================================
   * 起動
   * ========================================================= */
  function bindEvents() {
    $("btn-prev").addEventListener("click", function () {
      viewMonth--; if (viewMonth < 1) { viewMonth = 12; viewYear--; }
      renderAll();
    });
    $("btn-next").addEventListener("click", function () {
      viewMonth++; if (viewMonth > 12) { viewMonth = 1; viewYear++; }
      renderAll();
    });
    $("btn-this-month").addEventListener("click", function () {
      var p = parseDate(today); viewYear = p.y; viewMonth = p.m;
      renderAll();
      $("calendar-title").focus();
    });
    $("btn-today").addEventListener("click", function () {
      checkToday();
      openDay(today);
    });
    $("btn-settings").addEventListener("click", function () { openSettings(false); });
    $("btn-create-goal").addEventListener("click", function () { openSettings(true); });
    $("btn-day-settings").addEventListener("click", function () { closeDialog($("day-dialog")); openSettings(true); });

    $("btn-pick").addEventListener("click", openPick);
    $("btn-pick-auto").addEventListener("click", function () { setCalendarGoals(null, "先頭の5件を表示します"); });
    $("btn-pick-clear").addEventListener("click", function () { setCalendarGoals([], "すべて外しました（記録は残っています）"); });

    $("mode-month").addEventListener("change", function () { chooseStatsMode("month"); });
    $("mode-range").addEventListener("change", function () { chooseStatsMode("range"); });
    $("range-form").addEventListener("submit", function (ev) { ev.preventDefault(); applyRange(); });
    ["range-start", "range-end"].forEach(function (id) {
      $(id).addEventListener("input", function () { setMsg("range-msg", "", false); renderStats(); });
    });

    $("day-search").addEventListener("input", function () { applySearch("day", "day-list"); });
    $("pick-search").addEventListener("input", function () { applySearch("pick", "pick-list"); });
    $("stats-search").addEventListener("input", function () { applySearch("stats", "stats-list"); });
    $("goal-search").addEventListener("input", renderSettings);
    Array.from(document.querySelectorAll("[data-jump]")).forEach(function (b) {
      b.addEventListener("click", function () { $(b.dataset.jump).scrollIntoView(); $(b.dataset.jump).focus({ preventScroll: true }); });
    });

    $("calendar-days").addEventListener("click", function (ev) {
      var btn = ev.target.closest(".day[data-date]");
      if (btn && !btn.disabled) { checkToday(); openDay(btn.dataset.date); }
    });

    $("add-goal-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (addGoal($("new-goal-name").value)) {
        $("new-goal-name").value = "";
        $("new-goal-name").focus();
      }
    });

    $("btn-export").addEventListener("click", exportBackup);
    $("btn-share").addEventListener("click", shareBackup);
    $("btn-import").addEventListener("click", function () { $("import-file").click(); });
    $("import-file").addEventListener("change", function (ev) {
      var f = ev.target.files && ev.target.files[0];
      ev.target.value = ""; // 同じファイルを選び直せるように
      importFile(f);
    });

    ["day-dialog", "settings-dialog", "pick-dialog"].forEach(function (id) {
      var dlg = $(id);
      dlg.querySelector("[data-close]").addEventListener("click", function () { closeDialog(dlg); });
      dlg.addEventListener("close", function () { onDialogClosed(dlg); });
      // 背景（シートの外側）をクリックしたら閉じる
      dlg.addEventListener("click", function (ev) { if (ev.target === dlg) closeDialog(dlg); });
    });

    var cdlg = $("confirm-dialog");
    $("confirm-ok").addEventListener("click", function () { finishConfirm(true); });
    $("confirm-cancel").addEventListener("click", function () { finishConfirm(false); });
    cdlg.addEventListener("cancel", function (ev) {
      ev.preventDefault();
      if (cdlg.dataset.mandatory !== "1") finishConfirm(false); // Escキー＝キャンセル
    });
    cdlg.addEventListener("close", function () {
      onDialogClosed(cdlg);
      if (confirmResolve) { var r = confirmResolve; confirmResolve = null; r(false); }
    });

    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("pageshow", onResume);
    setInterval(checkToday, 30000);

    // 別タブで変更された場合に反映する（key が null のときは、保存領域全体が消された）
    window.addEventListener("storage", function (ev) {
      if (block && block.unavailable) return;
      if (ev.key === STORAGE_KEY || ev.key === null) syncIfChanged();
      if (ev.key === V1_STORAGE_KEY) checkLegacy();
    });
  }

  function init() {
    var p = parseDate(today);
    viewYear = p.y; viewMonth = p.m;
    state = emptyData();
    loadInitial();
    bindEvents();
    statsMode = state.settings.stats.mode;
    fillRangeForm();
    renderAll();
    checkLegacy();
    setupServiceWorker();
    if (pendingMigration) askMigration();
  }

  init();
})();
