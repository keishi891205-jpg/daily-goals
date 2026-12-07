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
  var SCHEMA_VERSION = 1;
  var MAX_GOALS = 5;
  var NAME_MAX = 20;
  var MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  var DEFAULT_GOALS = ["起床", "10分前集合"];
  var WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
  var MARK = { ok: "◯", ng: "×", unset: "・", none: "―" };
  var WORD = { ok: "達成", ng: "未達成" };

  // アプリを置いたディレクトリのパス（例: "/goal-records/"）。前後のスラッシュを含む。
  var BASE_PATH = location.pathname.replace(/[^/]*$/, "") || "/";
  // 新版の保存キー（公開場所ごとに分かれ、旧版とも衝突しない）
  var STORAGE_KEY = APP_ID + ":" + BASE_PATH + ":data:v" + SCHEMA_VERSION;
  // 旧版（起床・10分前集合の固定版）の保存キー
  var OLD_STORAGE_KEY = "daily-goals:" + BASE_PATH + ":records:v1";

  /* =========================================================
   * 状態
   * ========================================================= */
  var state = emptyData();      // 保存済み（確定済み）のデータ
  var storageBlocked = null;    // 保存を止める理由（文字列）。null なら保存可能
  var blockedRaw = null;        // 読めなかった保存データ（そのまま保管）
  var pendingMigration = null;  // 旧版から変換したデータ（移行確認待ち）
  var today = todayStr();
  var viewYear, viewMonth;      // 表示中の年・月（月は1〜12）
  var openDate = null;          // 入力パネルで開いている日付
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

  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function charLen(s) { return Array.from(s).length; }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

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
   * データ構造
   *
   * {
   *   app: "goal-records", version: 1, maxGoals: 5,
   *   goals: [ { id: "g_xxx", name: "起床" }, ... ],   // 配列の順番 = 表示順
   *   records: {
   *     "2026-12-08": {
   *       "g_xxx": { state: "recorded", items: [ { id: "r_xxx", result: "ok" } ] },
   *       "g_yyy": { state: "none" }
   *     }
   *   }
   * }
   * 未入力は「キーが存在しない」ことで表します。
   * ========================================================= */
  function emptyData() {
    return { app: APP_ID, version: SCHEMA_VERSION, maxGoals: MAX_GOALS, goals: [], records: {} };
  }

  function defaultData() {
    var d = emptyData();
    DEFAULT_GOALS.forEach(function (name) { d.goals.push({ id: newId("g"), name: name }); });
    return d;
  }

  function getEntry(data, date, goalId) {
    var day = data.records[date];
    return day && day[goalId] ? day[goalId] : null; // null = 未入力
  }

  function setEntry(data, date, goalId, entry) {
    if (!entry) {
      if (data.records[date]) {
        delete data.records[date][goalId];
        if (Object.keys(data.records[date]).length === 0) delete data.records[date];
      }
      return;
    }
    if (!data.records[date]) data.records[date] = {};
    data.records[date][goalId] = entry;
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

  /* ---------- 新版データの検証（読み込み・復元で共通） ---------- */
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

  function validateData(obj) {
    function fail(msg) { return { ok: false, error: msg }; }
    if (!isPlainObject(obj)) return fail("データの形式が正しくありません。");
    if (obj.app !== APP_ID) return fail("このアプリのデータではありません。");
    if (obj.version !== SCHEMA_VERSION) return fail("対応していないバージョンのデータです（version: " + String(obj.version) + "）。");
    if (hasOwn(obj, "maxGoals") && obj.maxGoals !== MAX_GOALS) return fail("最大目標数が正しくありません。");
    if (!Array.isArray(obj.goals)) return fail("目標の一覧がありません。");
    if (obj.goals.length > MAX_GOALS) return fail("目標が" + MAX_GOALS + "個を超えています。");

    var goalIds = new Set();
    var goals = [];
    for (var i = 0; i < obj.goals.length; i++) {
      var g = obj.goals[i];
      if (!isPlainObject(g)) return fail("目標" + (i + 1) + "の形式が正しくありません。");
      if (typeof g.id !== "string" || !ID_RE.test(g.id)) return fail("目標" + (i + 1) + "の識別子が正しくありません。");
      if (goalIds.has(g.id)) return fail("目標の識別子が重複しています。");
      if (typeof g.name !== "string") return fail("目標" + (i + 1) + "の名前が正しくありません。");
      var chk = checkGoalName(g.name, goals, null);
      if (chk.error || chk.name !== g.name) return fail("目標" + (i + 1) + "の名前が正しくありません：" + (chk.error || "前後に空白があります。"));
      goalIds.add(g.id);
      goals.push({ id: g.id, name: g.name });
    }

    if (!isPlainObject(obj.records)) return fail("記録の形式が正しくありません。");
    var itemIds = new Set();
    var records = {};
    var dates = Object.keys(obj.records);
    for (var di = 0; di < dates.length; di++) {
      var date = dates[di];
      if (!isValidDateStr(date)) return fail("日付「" + date + "」が正しくありません。");
      var day = obj.records[date];
      if (!isPlainObject(day)) return fail(date + " の記録の形式が正しくありません。");
      var gids = Object.keys(day);
      if (gids.length === 0) continue; // 空の日は無視
      records[date] = {};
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
            if (typeof it.id !== "string" || !ID_RE.test(it.id)) return fail(date + " の記録の識別子が正しくありません。");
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
    return { ok: true, data: data };
  }

  /* ---------- 旧版データの検証と変換 ---------- */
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
  function writeStorage(data) {
    var json = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, json);
    // 書き込めたかを読み直して確かめる
    if (localStorage.getItem(STORAGE_KEY) !== json) throw new Error("保存内容を確認できませんでした。");
  }

  /*
   * 変更の確定。mutate は複製したデータを書き換える関数。
   * 保存に成功したときだけ state を更新し「保存しました」を表示する。
   */
  function commit(mutate, okMessage) {
    if (storageBlocked) {
      showToast("保存を停止中のため変更できません：" + storageBlocked, true);
      return false;
    }
    var next = clone(state);
    if (mutate(next) === false) return false;
    var v = validateData(next);
    if (!v.ok) {
      showToast("内部エラーのため保存しませんでした：" + v.error, true);
      renderAll();
      return false;
    }
    try {
      writeStorage(v.data);
    } catch (err) {
      showToast("保存に失敗しました。変更は保存されていません。（" + errorText(err) + "）", true);
      renderAll(); // 保存前の状態のまま表示する
      return false;
    }
    state = v.data;
    renderAll();
    showToast(okMessage || "保存しました");
    return true;
  }

  function errorText(err) {
    if (err && (err.name === "QuotaExceededError" || err.code === 22)) return "保存容量の上限に達したか、保存が許可されていません";
    return (err && err.message) ? err.message : String(err);
  }

  function loadInitial() {
    var raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      storageBlocked = "この環境では端末内に保存できません（" + errorText(err) + "）";
      state = defaultData();
      addBanner("error", [h("p", { text: storageBlocked + "。この画面での変更は保存されません。" })]);
      return;
    }

    if (raw !== null) {
      var parsed = null;
      try { parsed = JSON.parse(raw); } catch (e) { parsed = undefined; }
      var v = parsed === undefined ? { ok: false, error: "JSONとして読み込めません。" } : validateData(parsed);
      if (v.ok) {
        state = v.data;
      } else {
        // 壊れていても自動で上書き・削除しない
        storageBlocked = "保存データを読み込めませんでした";
        blockedRaw = raw;
        state = emptyData();
        showBlockedBanner(v.error);
      }
      return;
    }

    // 新版データがない場合：旧版データを探す
    var oldRaw = null;
    try { oldRaw = localStorage.getItem(OLD_STORAGE_KEY); } catch (e) { oldRaw = null; }
    if (oldRaw !== null) {
      var oldParsed;
      try { oldParsed = JSON.parse(oldRaw); } catch (e) { oldParsed = null; }
      var conv = convertOldData(oldParsed);
      if (conv.ok) {
        pendingMigration = conv.data;
        state = conv.data; // 確認が済むまで保存はしない
        return;
      }
      addBanner("error", [h("p", { text: "旧版の記録が見つかりましたが、内容を読み込めませんでした（" + conv.error + "）。旧版の記録は変更していません。" })]);
    }

    // 完全な新規利用：初期目標を用意して保存（以後、全削除しても復活しない）
    state = defaultData();
    try {
      writeStorage(state);
    } catch (err) {
      addBanner("error", [h("p", { text: "初期データを保存できませんでした（" + errorText(err) + "）。記録が保存されない可能性があります。" })]);
    }
  }

  function showBlockedBanner(reason) {
    addBanner("error", [
      h("p", { text: "保存データを読み込めませんでした（" + reason + "）。データは削除・上書きしていません。安全のため保存を停止しています。" }),
      h("p", { text: "「保存データをそのまま書き出す」で中身を保管したうえで、バックアップから復元するか、初期化してください。" }),
      h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn", text: "保存データをそのまま書き出す", onclick: exportRaw }),
        h("button", { type: "button", class: "btn", text: "バックアップから復元", onclick: function () { $("import-file").click(); } }),
        h("button", { type: "button", class: "btn btn-danger", text: "初期化して新しく始める", onclick: resetBlocked })
      ])
    ], "blocked");
  }

  function exportRaw() {
    if (blockedRaw === null) return;
    downloadText(blockedRaw, APP_ID + "-raw-" + today + ".txt", "text/plain");
  }

  function resetBlocked() {
    confirmDialog({
      title: "初期化しますか？",
      lines: ["読み込めなかった保存データを消して、空の状態から始めます。", "元に戻せません。先に「保存データをそのまま書き出す」で保管することをおすすめします。"],
      okLabel: "初期化する",
      danger: true
    }).then(function (yes) {
      if (!yes) return;
      var data = emptyData();
      try {
        writeStorage(data);
      } catch (err) {
        showToast("初期化に失敗しました（" + errorText(err) + "）", true);
        return;
      }
      state = data;
      storageBlocked = null;
      blockedRaw = null;
      removeBanner("blocked");
      renderAll();
      showToast("初期化しました。設定から目標を作成してください。");
    });
  }

  /* ---------- 旧版からの移行 ---------- */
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
      var next = yes ? pendingMigration : defaultData();
      try {
        writeStorage(next);
      } catch (err) {
        showToast("保存に失敗しました（" + errorText(err) + "）。次回起動時にもう一度確認します。", true);
        state = next;
        pendingMigration = null;
        storageBlocked = "保存に失敗しました";
        renderAll();
        return;
      }
      state = next;
      pendingMigration = null;
      renderAll();
      showToast(yes ? "旧版の記録を移行しました" : "新しく始めました（旧版の記録は残っています）");
    });
  }

  /* =========================================================
   * バックアップ
   * ========================================================= */
  function backupJson() {
    var out = clone(state);
    out.exportedAt = new Date().toISOString();
    return JSON.stringify(out, null, 2);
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
    if (storageBlocked && blockedRaw !== null) {
      setMsg("backup-msg", "保存データを読み込めていないため、バナーの「保存データをそのまま書き出す」を使ってください。", true);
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
    var f = shareFileOf();
    try { return !!f && navigator.canShare({ files: [f] }); } catch (e) { return false; }
  }

  function shareBackup() {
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
      setMsg("backup-msg", "ファイルが大きすぎます。バックアップファイルを選んでください。", true);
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
      if (isPlainObject(obj) && obj.app === "daily-goals") { res = convertOldData(obj); kind = "旧版のバックアップ"; }
      else { res = validateData(obj); kind = "バックアップ"; }
      if (!res.ok) {
        setMsg("backup-msg", "このファイルは復元できません：" + res.error + " データは変更していません。", true);
        return;
      }
      var data = res.data;
      var dayCount = Object.keys(data.records).length;
      var names = data.goals.map(function (g) { return g.name; }).join("、") || "（なし）";
      confirmDialog({
        title: "バックアップから復元しますか？",
        lines: [
          "ファイル：" + file.name + "（" + kind + "）",
          "目標 " + data.goals.length + " 個：" + names,
          "記録のある日：" + dayCount + " 日",
          "現在の目標と記録はすべて、このファイルの内容に置き換わります。元に戻せません。"
        ],
        okLabel: "置き換えて復元",
        danger: true
      }).then(function (yes) {
        if (!yes) { setMsg("backup-msg", "復元を中止しました。データは変更していません。", false); return; }
        try {
          writeStorage(data);
        } catch (err) {
          setMsg("backup-msg", "保存に失敗したため復元できませんでした（" + errorText(err) + "）。", true);
          showToast("復元に失敗しました。データは変更されていません。", true);
          return;
        }
        state = data;
        if (storageBlocked && blockedRaw !== null) { storageBlocked = null; blockedRaw = null; removeBanner("blocked"); }
        pendingMigration = null;
        renderAll();
        setMsg("backup-msg", "復元しました。", false);
        showToast("復元しました");
      });
    };
    reader.readAsText(file);
  }

  /* =========================================================
   * 記録の操作
   * ========================================================= */
  function addItem(date, goalId, result) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      var items = (e && e.state === "recorded") ? e.items : []; // 実施機会なし → 記録済みに切り替え
      items.push({ id: newId("r"), result: result });
      setEntry(d, date, goalId, { state: "recorded", items: items });
    });
  }

  function toggleItem(date, goalId, itemId) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      if (!e || e.state !== "recorded") return false;
      var it = e.items.find(function (x) { return x.id === itemId; });
      if (!it) return false;
      it.result = it.result === "ok" ? "ng" : "ok";
    });
  }

  function deleteItem(date, goalId, itemId) {
    if (isFuture(date)) return;
    commit(function (d) {
      var e = getEntry(d, date, goalId);
      if (!e || e.state !== "recorded") return false;
      e.items = e.items.filter(function (x) { return x.id !== itemId; });
      setEntry(d, date, goalId, e.items.length ? e : null); // 最後の1件なら未入力に戻す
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
    if (state.goals.length >= MAX_GOALS) {
      setMsg("add-goal-msg", "目標は最大" + MAX_GOALS + "個です。追加するには既存の目標を削除してください。", true);
      return false;
    }
    var chk = checkGoalName(rawName, state.goals, null);
    if (chk.error) { setMsg("add-goal-msg", chk.error, true); return false; }
    var ok = commit(function (d) { d.goals.push({ id: newId("g"), name: chk.name }); }, "「" + chk.name + "」を追加しました");
    if (ok) {
      var fullNow = state.goals.length >= MAX_GOALS;
      setMsg("add-goal-msg", "「" + chk.name + "」を追加しました。" + (fullNow ? "目標は最大" + MAX_GOALS + "個に達したため、これ以上は追加できません。" : ""), false);
    }
    return ok;
  }

  function renameGoal(goalId, rawName, msgEl) {
    var g = state.goals.find(function (x) { return x.id === goalId; });
    if (!g) return;
    var chk = checkGoalName(rawName, state.goals, goalId);
    if (chk.error) { msgEl.textContent = chk.error; msgEl.className = "form-msg error"; return; }
    if (chk.name === g.name) { msgEl.textContent = "名前は変わっていません。"; msgEl.className = "form-msg"; return; }
    var oldName = g.name;
    if (commit(function (d) { d.goals.find(function (x) { return x.id === goalId; }).name = chk.name; }, "名前を変更しました")) {
      focusSettingsKey("rename-" + goalId, "「" + oldName + "」を「" + chk.name + "」に変更しました。");
    }
  }

  function moveGoal(goalId, delta) {
    var idx = state.goals.findIndex(function (x) { return x.id === goalId; });
    var to = idx + delta;
    if (idx < 0 || to < 0 || to >= state.goals.length) return;
    if (commit(function (d) {
      var g = d.goals.splice(idx, 1)[0];
      d.goals.splice(to, 0, g);
    }, "並び順を変更しました")) {
      var key = (delta < 0 ? "up-" : "down-") + goalId;
      var el = document.querySelector('#goal-list [data-key="' + key + '"]');
      if (el && el.disabled) key = (delta < 0 ? "down-" : "up-") + goalId;
      focusSettingsKey(key);
    }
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
    var c = countGoalRecords(goalId);
    confirmDialog({
      title: "目標「" + g.name + "」を削除しますか？",
      lines: [
        "この目標の過去の記録もすべて削除されます（" + c.days + " 日分、◯×は " + c.items + " 件）。元に戻せません。",
        "ほかの目標の記録は変わりません。",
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
        var first = document.querySelector("#goal-list input");
        (first || $("new-goal-name")).focus();
      }
    });
  }

  /* =========================================================
   * 描画
   * ========================================================= */
  function renderAll() {
    renderHeader();
    renderLegend();
    renderCalendar();
    renderStats();
    if (openDate && $("day-dialog").open) renderDayPanel();
    if ($("settings-dialog").open) renderSettings();
  }

  function renderHeader() {
    $("calendar-title").textContent = viewYear + "年" + viewMonth + "月";
    var t = parseDate(today);
    $("btn-this-month").disabled = (t.y === viewYear && t.m === viewMonth);
    $("empty-goals").hidden = state.goals.length > 0;
  }

  function renderLegend() {
    var ol = $("legend-goals");
    ol.textContent = "";
    state.goals.forEach(function (g, i) {
      ol.appendChild(h("li", null, [h("span", { class: "num", text: (i + 1) + "：" }), g.name]));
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
    box.textContent = "";
    var first = weekdayOf(viewYear, viewMonth, 1);
    var offset = (first + 6) % 7; // 月曜始まり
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
      var future = isFuture(ds);
      var isToday = ds === today;
      var cls = "day" + (future ? " future" : "") + (isToday ? " today" : "") + (wd === 6 ? " sat" : "") + (wd === 0 ? " sun" : "");

      var labelParts = [viewMonth + "月" + dayNum + "日 " + WEEKDAYS[wd] + "曜日" + (isToday ? "、今日" : "")];
      var content = [h("span", { class: "day-num", text: String(dayNum) })];
      if (future) {
        labelParts.push("未来の日付のため入力できません");
      } else {
        state.goals.forEach(function (g, gi) {
          var m = entryMarks(getEntry(state, ds, g.id));
          var line = [h("span", { class: "gnum", text: String(gi + 1) })];
          m.marks.forEach(function (x) { line.push(h("span", { class: "mk " + x.cls, text: x.ch })); });
          if (m.rest > 0) line.push(h("span", { class: "more", text: "＋" + m.rest }));
          content.push(h("span", { class: "goal-line" }, line));
          labelParts.push(g.name + "：" + m.label);
        });
      }
      var btn = h("button", {
        type: "button",
        class: cls,
        "aria-label": labelParts.join("。"),
        "aria-current": isToday ? "date" : null,
        disabled: future,
        dataset: { date: ds }
      }, content);
      Array.from(btn.children).forEach(function (c) { c.setAttribute("aria-hidden", "true"); });
      box.appendChild(btn);
    }
  }

  function renderStats() {
    var box = $("stats-cards");
    box.textContent = "";
    if (state.goals.length === 0) {
      box.appendChild(h("p", { class: "hint", text: "目標を作成すると、ここに目標ごとの達成率が表示されます。" }));
      return;
    }
    var prefix = viewYear + "-" + pad2(viewMonth) + "-";
    state.goals.forEach(function (g, i) {
      var ok = 0, all = 0;
      Object.keys(state.records).forEach(function (date) {
        if (date.indexOf(prefix) !== 0) return;
        var e = state.records[date][g.id];
        if (!e || e.state !== "recorded") return;
        e.items.forEach(function (it) { all++; if (it.result === "ok") ok++; });
      });
      var rate = all === 0 ? null : Math.round((ok / all) * 100);
      box.appendChild(h("div", { class: "stat-card" }, [
        h("p", { class: "stat-name" }, [h("span", { class: "num", text: String(i + 1) }), g.name]),
        rate === null
          ? h("p", { class: "stat-rate na", text: "未集計" })
          : h("p", { class: "stat-rate", text: rate + "％" }),
        h("p", { class: "stat-detail", text: rate === null ? "◯×の記録なし" : "（" + ok + "回／" + all + "回）" })
      ]));
    });
  }

  /* ---------- 入力パネル ---------- */
  function openDay(date) {
    if (!isValidDateStr(date) || isFuture(date)) return;
    if (pendingMigration) { askMigration(); return; }
    openDate = date;
    renderDayPanel();
    openDialog($("day-dialog"), document.querySelector('.day[data-date="' + date + '"]') || document.activeElement);
    var closeBtn = $("day-dialog").querySelector("[data-close]");
    closeBtn.focus();
  }

  function renderDayPanel() {
    var date = openDate;
    var body = $("day-dialog-body");
    var scroll = body.scrollTop;
    $("day-dialog-title").textContent = formatDateJa(date) + (date === today ? " 今日" : "");
    body.textContent = "";
    var future = isFuture(date);

    if (future) body.appendChild(h("p", { class: "none-note", text: "未来の日付には入力できません。" }));
    if (state.goals.length === 0) {
      body.appendChild(h("p", { text: "目標がありません。設定から目標を作成してください。" }));
      body.appendChild(h("button", { type: "button", class: "btn btn-primary", text: "設定を開く", onclick: function () { closeDialog($("day-dialog")); openSettings(true); } }));
      return;
    }

    state.goals.forEach(function (g, gi) {
      var e = getEntry(state, date, g.id);
      var stateText = !e ? "未入力" : e.state === "none" ? "実施機会なし" : "記録済み " + e.items.length + "件";
      var block = h("section", { class: "goal-block", "aria-labelledby": "gb-" + g.id }, [
        h("div", { class: "goal-block-head" }, [
          h("h3", { id: "gb-" + g.id }, [h("span", { class: "num", text: String(gi + 1) }), g.name]),
          h("span", { class: "goal-state", text: stateText })
        ])
      ]);

      if (e && e.state === "recorded") {
        var ol = h("ol", { class: "items", "aria-label": g.name + "の記録" });
        e.items.forEach(function (it, idx) {
          var no = idx + 1;
          ol.appendChild(h("li", { class: "item" }, [
            h("span", { class: "item-no", "aria-hidden": "true", text: no + "件目" }),
            h("button", {
              type: "button",
              class: "item-toggle " + it.result,
              "aria-label": g.name + " " + no + "件目：" + WORD[it.result] + "。タップで" + (it.result === "ok" ? WORD.ng : WORD.ok) + "に変更",
              dataset: { key: "toggle-" + it.id },
              disabled: future,
              onclick: function () { toggleItem(date, g.id, it.id); focusPanelKey("toggle-" + it.id); },
              text: MARK[it.result] + " " + WORD[it.result]
            }),
            h("button", {
              type: "button",
              class: "item-del",
              "aria-label": g.name + " " + no + "件目（" + WORD[it.result] + "）を削除",
              dataset: { key: "del-" + it.id },
              disabled: future,
              onclick: function () { deleteItem(date, g.id, it.id); focusPanelKey("add-ok-" + g.id); },
              text: "削除"
            })
          ]));
        });
        block.appendChild(ol);
      } else if (e && e.state === "none") {
        block.appendChild(h("p", { class: "none-note", text: MARK.none + " 実施機会なし" }));
      } else {
        block.appendChild(h("p", { class: "none-note", text: MARK.unset + " 未入力" }));
      }

      block.appendChild(h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn btn-ok", disabled: future, "aria-label": g.name + "：◯（達成）を追加", dataset: { key: "add-ok-" + g.id },
          onclick: function () { addItem(date, g.id, "ok"); focusPanelKey("add-ok-" + g.id); }, text: "◯を追加" }),
        h("button", { type: "button", class: "btn btn-ng", disabled: future, "aria-label": g.name + "：×（未達成）を追加", dataset: { key: "add-ng-" + g.id },
          onclick: function () { addItem(date, g.id, "ng"); focusPanelKey("add-ng-" + g.id); }, text: "×を追加" })
      ]));
      block.appendChild(h("div", { class: "btn-row" }, [
        h("button", { type: "button", class: "btn btn-small", disabled: future || (e && e.state === "none"), "aria-label": g.name + "：実施機会なしにする", dataset: { key: "none-" + g.id },
          onclick: function () { setNone(date, g.id, g.name); }, text: "実施機会なし" }),
        h("button", { type: "button", class: "btn btn-small", disabled: future || !e, "aria-label": g.name + "：未入力に戻す", dataset: { key: "clear-" + g.id },
          onclick: function () { clearEntry(date, g.id, g.name); }, text: "未入力に戻す" })
      ]));
      body.appendChild(block);
    });
    body.appendChild(h("p", { class: "save-note", text: "変更は自動で保存されます。" }));
    body.scrollTop = scroll;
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
    renderSettings();
    openDialog($("settings-dialog"), document.activeElement);
    if (focusAdd && state.goals.length < MAX_GOALS) $("new-goal-name").focus();
    else $("settings-dialog").querySelector("[data-close]").focus();
  }

  function renderSettings() {
    var list = $("goal-list");
    list.textContent = "";
    var n = state.goals.length;
    $("goal-count").textContent = "（" + n + "／" + MAX_GOALS + "）";

    if (n === 0) {
      list.appendChild(h("li", { class: "hint", text: "目標がありません。下の欄から作成してください。" }));
    }
    state.goals.forEach(function (g, i) {
      var inputId = "rename-input-" + g.id;
      var msg = h("p", { class: "form-msg", "aria-live": "polite" });
      var input = h("input", { type: "text", id: inputId, value: g.name, maxlength: "40", autocomplete: "off", enterkeyhint: "done" });
      var renameBtn = h("button", { type: "button", class: "btn", dataset: { key: "rename-" + g.id }, "aria-label": "「" + g.name + "」の名前を変更", text: "変更",
        onclick: function () { renameGoal(g.id, input.value, msg); } });
      input.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); renameGoal(g.id, input.value, msg); }
      });
      list.appendChild(h("li", { class: "goal-row" }, [
        h("label", { for: inputId, text: "目標 " + (i + 1) + " の名前" }),
        h("div", { class: "row" }, [input, renameBtn]),
        msg,
        h("div", { class: "btn-row" }, [
          h("button", { type: "button", class: "btn btn-small", disabled: i === 0, dataset: { key: "up-" + g.id }, "aria-label": "「" + g.name + "」を上へ移動", text: "↑ 上へ",
            onclick: function () { moveGoal(g.id, -1); } }),
          h("button", { type: "button", class: "btn btn-small", disabled: i === n - 1, dataset: { key: "down-" + g.id }, "aria-label": "「" + g.name + "」を下へ移動", text: "↓ 下へ",
            onclick: function () { moveGoal(g.id, 1); } }),
          h("button", { type: "button", class: "btn btn-small", dataset: { key: "del-" + g.id }, "aria-label": "「" + g.name + "」を削除", text: "削除",
            onclick: function () { deleteGoal(g.id); } })
        ])
      ]));
    });

    var full = n >= MAX_GOALS;
    $("new-goal-name").disabled = full;
    $("btn-add-goal").disabled = full;
    if (full) setMsg("add-goal-msg", "目標は最大" + MAX_GOALS + "個まで登録済みです。追加するには既存の目標を削除してください。", false);
    else if ($("add-goal-msg").dataset.full === "1") setMsg("add-goal-msg", "", false);
    $("add-goal-msg").dataset.full = full ? "1" : "";

    $("btn-share").hidden = !canShareFiles();
    $("settings-offline").textContent = swState.text;
  }

  function focusSettingsKey(key, message) {
    var el = document.querySelector('#goal-list [data-key="' + key + '"]');
    if (el && !el.disabled) el.focus();
    if (message) {
      var row = el && el.closest(".goal-row");
      var msg = row && row.querySelector(".form-msg");
      if (msg) { msg.textContent = message; msg.className = "form-msg ok"; }
    }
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
      // 再描画で日付ボタンが作り直されているため、日付で探してフォーカスを戻す
      var cell = date && document.querySelector('.day[data-date="' + date + '"]');
      if (cell && !cell.disabled) { cell.focus(); return; }
    }
    var back = returnFocus.get(dlg);
    returnFocus.delete(dlg);
    if (back && document.contains(back) && !back.disabled) back.focus();
    else if (dlg.id === "settings-dialog") $("btn-settings").focus();
  }

  var confirmResolve = null;
  function confirmDialog(opt) {
    var dlg = $("confirm-dialog");
    $("confirm-title").textContent = opt.title;
    var msg = $("confirm-message");
    msg.textContent = "";
    (opt.lines || []).forEach(function (l) { msg.appendChild(h("p", { text: l })); });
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
    var wasViewingCurrent = (function () { var p = parseDate(today); return p.y === viewYear && p.m === viewMonth; })();
    today = t;
    if (wasViewingCurrent && !$("day-dialog").open) {
      var p = parseDate(today);
      viewYear = p.y; viewMonth = p.m;
    }
    renderAll();
  }

  /* =========================================================
   * Service Worker（オフライン対応）
   * ========================================================= */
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

    $("calendar-days").addEventListener("click", function (ev) {
      var btn = ev.target.closest(".day[data-date]");
      if (btn && !btn.disabled) { checkToday(); openDay(btn.dataset.date); }
    });

    $("add-goal-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (addGoal($("new-goal-name").value)) {
        $("new-goal-name").value = "";
        if (state.goals.length < MAX_GOALS) $("new-goal-name").focus();
        else $("settings-dialog").querySelector("[data-close]").focus();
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

    ["day-dialog", "settings-dialog"].forEach(function (id) {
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

    document.addEventListener("visibilitychange", function () { if (!document.hidden) checkToday(); });
    window.addEventListener("focus", checkToday);
    window.addEventListener("pageshow", checkToday);
    setInterval(checkToday, 30000);

    // 別タブで変更された場合に反映する
    window.addEventListener("storage", function (ev) {
      if (ev.key !== STORAGE_KEY || ev.newValue === null || storageBlocked) return;
      try {
        var v = validateData(JSON.parse(ev.newValue));
        if (v.ok) { state = v.data; renderAll(); }
      } catch (e) { /* 読めない変更は無視（データは触らない） */ }
    });
  }

  function init() {
    var p = parseDate(today);
    viewYear = p.y; viewMonth = p.m;
    bindEvents();
    loadInitial();
    renderAll();
    setupServiceWorker();
    if (pendingMigration) askMigration();
  }

  init();
})();
