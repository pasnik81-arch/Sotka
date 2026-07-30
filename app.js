(function () {
  "use strict";

  var STORAGE_KEY = "sotka_state_v1";
  var TOTAL_DAYS = 100;
  var REST_SECONDS = 30;
  var BASE_EXERCISE_COUNT = 4;

  var DAY_MS = 24 * 60 * 60 * 1000;

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------

  function defaultSettings() {
    return {
      cyclesPerDay: 3,
      baseExercises: [
        { id: "pullups", name: "Подтягивания", qty: 5 },
        { id: "squats1", name: "Приседания", qty: 20 },
        { id: "pushups", name: "Отжимания", qty: 10 },
        { id: "squats2", name: "Приседания", qty: 20 }
      ],
      customExercises: []
    };
  }

  function defaultState() {
    return {
      startDate: null, // "YYYY-MM-DD"
      settings: defaultSettings(),
      days: {} // { "1": DayRecord, ... }
    };
  }

  var state = loadState();
  var activeTab = "today";
  var todayEditOpen = false;
  var today0 = new Date();
  var calendarViewMonth = { year: today0.getFullYear(), month: today0.getMonth() };
  var reportGranularity = "day";
  var reportExerciseFilter = null; // null = all exercises combined

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      var parsed = JSON.parse(raw);
      var fresh = defaultState();
      var settings = Object.assign({}, fresh.settings, parsed.settings || {});
      // Migrate custom exercises saved before per-exercise cycles existed.
      settings.customExercises = (settings.customExercises || []).map(function (e) {
        return {
          id: e.id,
          name: e.name,
          qty: e.qty,
          followMain: e.followMain !== false,
          ownCycles: e.ownCycles || 1
        };
      });
      return {
        startDate: parsed.startDate || null,
        settings: settings,
        days: parsed.days || {}
      };
    } catch (e) {
      return defaultState();
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  // ---------------------------------------------------------------------
  // Date / day-number helpers
  // ---------------------------------------------------------------------

  function localMidnight(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  function todayISO() {
    var d = new Date();
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, "0");
    var day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function parseISODateLocal(iso) {
    var parts = iso.split("-").map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function computeDayNumber() {
    if (!state.startDate) return null;
    var start = localMidnight(parseISODateLocal(state.startDate));
    var today = localMidnight(new Date());
    var diffDays = Math.round((today - start) / DAY_MS);
    return diffDays + 1; // day of click = day 1
  }

  function dayNumberForDate(d) {
    if (!state.startDate) return null;
    var start = localMidnight(parseISODateLocal(state.startDate));
    var target = localMidnight(d);
    return Math.round((target - start) / DAY_MS) + 1;
  }

  function fmtDate(iso) {
    if (!iso) return "";
    var d = parseISODateLocal(iso);
    return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
  }

  // ---------------------------------------------------------------------
  // Day records
  // ---------------------------------------------------------------------

  function ensureDay(n) {
    var key = String(n);
    if (!state.days[key]) {
      state.days[key] = { status: null, recordedDate: null, workout: null };
    }
    return state.days[key];
  }

  function buildExerciseSnapshot(cyclesTotal) {
    var base = state.settings.baseExercises.map(function (e) {
      return { name: e.name, qty: e.qty };
    });
    var custom = state.settings.customExercises.map(function (e) {
      var cycles = e.followMain === false ? (e.ownCycles || 1) : cyclesTotal;
      cycles = Math.max(1, Math.min(cyclesTotal, cycles));
      return { name: e.name, qty: e.qty, cycles: cycles };
    });
    return base.concat(custom);
  }

  // Effective number of cycles a given exercise (by its index in a workout's
  // exercises snapshot) participates in. Base exercises always follow the
  // day's total; custom exercises carry their own "cycles" field.
  function cyclesForExerciseIndex(w, i) {
    var baseCount = workoutBaseCount(w);
    if (i < baseCount) return w.cyclesTotal;
    var e = w.exercises[i];
    return e && e.cycles != null ? e.cycles : w.cyclesTotal;
  }

  // ---------------------------------------------------------------------
  // Audio
  // ---------------------------------------------------------------------

  var audioCtx = null;

  function ensureAudioCtx() {
    try {
      if (!audioCtx) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === "suspended") audioCtx.resume();
    } catch (e) { /* audio unavailable */ }
    return audioCtx;
  }

  function beep(freq, durMs, delaySec) {
    try {
      var ctx = ensureAudioCtx();
      if (!ctx) return;
      var t0 = ctx.currentTime + (delaySec || 0);
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      osc.connect(gain);
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.35, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durMs / 1000);
      osc.start(t0);
      osc.stop(t0 + durMs / 1000 + 0.03);
    } catch (e) { /* ignore */ }
  }

  function playCycleSignal() { beep(880, 220, 0); }
  function playCompletionSignal() {
    beep(660, 150, 0);
    beep(880, 150, 0.18);
    beep(1046, 280, 0.36);
  }

  // ---------------------------------------------------------------------
  // Workout flow
  // ---------------------------------------------------------------------

  function startProgram() {
    state.startDate = todayISO();
    saveState();
    activeTab = "today";
    todayEditOpen = false;
    render();
  }

  function resetProgram() {
    if (!confirm("Сбросить весь прогресс и начать программу заново? Это действие необратимо.")) return;
    state = defaultState();
    saveState();
    activeTab = "today";
    todayEditOpen = false;
    render();
  }

  function markStatus(dayNum, status) {
    var day = ensureDay(dayNum);
    if (status === "workout") {
      ensureAudioCtx();
      day.status = "workout";
      day.recordedDate = todayISO();
      day.workout = {
        cyclesTotal: state.settings.cyclesPerDay,
        currentCycle: 1,
        phase: "active",
        restEndAt: null,
        baseCount: state.settings.baseExercises.length,
        exercises: buildExerciseSnapshot(state.settings.cyclesPerDay),
        completedAt: null
      };
    } else {
      day.status = status;
      day.recordedDate = todayISO();
      day.workout = null;
    }
    todayEditOpen = false;
    saveState();
    render();
  }

  function completeCycle(dayNum) {
    var day = state.days[String(dayNum)];
    if (!day || !day.workout || day.workout.phase !== "active") return;
    ensureAudioCtx();
    day.workout.phase = "resting";
    day.workout.restEndAt = Date.now() + REST_SECONDS * 1000;
    todayEditOpen = false;
    saveState();
    render();
  }

  function advanceAfterRest(dayNum) {
    var day = state.days[String(dayNum)];
    if (!day || !day.workout || day.workout.phase !== "resting") return;
    var w = day.workout;
    if (w.currentCycle < w.cyclesTotal) {
      w.currentCycle += 1;
      w.phase = "active";
      w.restEndAt = null;
      playCycleSignal();
    } else {
      w.phase = "done";
      w.restEndAt = null;
      w.completedAt = Date.now();
      playCompletionSignal();
    }
    todayEditOpen = false;
    saveState();
    render();
  }

  function resetTodayStatus(dayNum) {
    if (!confirm("Сбросить отметку за сегодняшний день?")) return;
    state.days[String(dayNum)] = { status: null, recordedDate: null, workout: null };
    todayEditOpen = false;
    saveState();
    render();
  }

  function workoutBaseCount(w) {
    return w.baseCount || BASE_EXERCISE_COUNT;
  }

  function normalizeCustomForEditor(customExercises) {
    return customExercises.map(function (e) {
      return { name: e.name, qty: e.qty, follows: e.followMain !== false, own: e.ownCycles || 1 };
    });
  }

  // Ticks frequently regardless of active tab, so the rest timer keeps
  // advancing even if the user switches to another tab while resting.
  setInterval(function () {
    var dayNum = computeDayNumber();
    if (!dayNum || dayNum < 1 || dayNum > TOTAL_DAYS) return;
    var day = state.days[String(dayNum)];
    if (!day || day.status !== "workout" || !day.workout || day.workout.phase !== "resting") return;
    var remaining = day.workout.restEndAt - Date.now();
    if (remaining <= 0) {
      advanceAfterRest(dayNum);
    } else if (activeTab === "today") {
      var el = document.getElementById("restSeconds");
      if (el) el.textContent = Math.ceil(remaining / 1000);
    }
  }, 250);

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  var toastTimer = null;
  function showToast(msg) {
    var t = document.getElementById("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 1300);
  }

  function render() {
    var started = !!state.startDate;
    var dayBadge = document.getElementById("dayBadge");
    var progressWrap = document.getElementById("progressWrap");
    var progressFill = document.getElementById("progressFill");
    var tabsEl = document.getElementById("tabs");

    tabsEl.hidden = false;
    Array.prototype.forEach.call(tabsEl.querySelectorAll(".tab-btn"), function (btn) {
      btn.classList.toggle("active", btn.dataset.tab === activeTab);
    });

    if (started) {
      var dayNum = computeDayNumber();
      var clamped = Math.min(Math.max(dayNum, 1), TOTAL_DAYS);
      dayBadge.hidden = false;
      dayBadge.textContent = dayNum > TOTAL_DAYS ? "Программа завершена" : "День " + dayNum + " из " + TOTAL_DAYS;
      progressWrap.hidden = false;
      progressFill.style.width = (clamped / TOTAL_DAYS * 100) + "%";
    } else {
      dayBadge.hidden = true;
      progressWrap.hidden = true;
    }

    var content = document.getElementById("content");
    if (activeTab === "today") content.innerHTML = renderToday();
    else if (activeTab === "calendar") content.innerHTML = renderCalendar();
    else if (activeTab === "report") content.innerHTML = renderReport();
    else content.innerHTML = renderSettings();
  }

  function renderToday() {
    if (!state.startDate) {
      return (
        '<div class="card">' +
        "<h2>Добро пожаловать в «Сотку» 💯</h2>" +
        "<p>Это 100-дневная программа тренировок. Каждый день отсчёта — тренировка, отдых или день болезни. " +
        "Тренировка состоит из циклов упражнений: подтягивания → приседания → отжимания → приседания, " +
        "плюс любые дополнительные упражнения, которые вы зададите в настройках. " +
        "После каждого цикла — 30 секунд отдыха и звуковой сигнал, затем следующий цикл. " +
        "После последнего цикла день отмечается в календаре как выполненный.</p>" +
        '<p>Перед стартом можно настроить количество повторений и циклов на вкладке «Настройки».</p>' +
        '<button class="btn" data-action="start-program">Начать программу — день 1 начнётся сегодня</button>' +
        "</div>"
      );
    }

    var dayNum = computeDayNumber();

    if (dayNum > TOTAL_DAYS) {
      return renderProgramComplete();
    }

    var day = ensureDay(dayNum);
    var html = '<div class="card"><h2>День ' + dayNum + " из " + TOTAL_DAYS + "</h2>";

    if (day.status === null) {
      html +=
        "<p>Отметьте, что сегодня произошло:</p>" +
        '<div class="btn-row">' +
        '<button class="btn btn-workout" data-action="mark" data-status="workout">🏋️ Тренировка</button>' +
        '<button class="btn btn-rest" data-action="mark" data-status="rest">😴 Отдых</button>' +
        '<button class="btn btn-sick" data-action="mark" data-status="sick">🤒 Болезнь</button>' +
        "</div>" +
        "<hr class=\"sep\">" +
        '<div class="section-title">План тренировки на сегодня</div>';
      if (!todayEditOpen) {
        html +=
          renderExercisePreview() +
          '<button class="link-btn" data-action="toggle-today-edit">✎ Изменить план на сегодня</button>';
      } else {
        html +=
          renderExerciseEditor(state.settings.baseExercises, normalizeCustomForEditor(state.settings.customExercises), state.settings.cyclesPerDay, {
            cyclesAction: "cycles-input", baseAction: "base-qty", customAction: "custom-qty",
            removeAction: "remove-custom", addAction: "add-custom", followAction: "custom-follow",
            ownCyclesAction: "custom-owncycles", selectAllAction: "select-all-follow",
            addNameId: "newExName", addQtyId: "newExQty", addTypeId: "newExType", cyclesMin: 1, cyclesMax: 5
          }) +
          '<button class="link-btn" data-action="toggle-today-edit">Готово</button>';
      }
      html += "</div>";
      return html;
    }

    if (day.status === "rest") {
      html +=
        '<div class="status-banner rest">😴 Сегодня — день отдыха</div>' +
        '<button class="link-btn" data-action="reset-today">Сбросить отметку за сегодня</button>' +
        "</div>";
      return html;
    }

    if (day.status === "sick") {
      html +=
        '<div class="status-banner sick">🤒 Сегодня — день болезни. Выздоравливайте!</div>' +
        '<button class="link-btn" data-action="reset-today">Сбросить отметку за сегодня</button>' +
        "</div>";
      return html;
    }

    // status === 'workout'
    var w = day.workout;

    if (w.phase === "active" || w.phase === "resting") {
      var baseCount = workoutBaseCount(w);
      var isLast = w.currentCycle >= w.cyclesTotal;

      if (todayEditOpen) {
        var customForEditor = w.exercises.slice(baseCount).map(function (e) {
          return { name: e.name, qty: e.qty, follows: e.cycles >= w.cyclesTotal, own: e.cycles };
        });
        html +=
          '<span class="cycle-label">Цикл ' + w.currentCycle + " из " + w.cyclesTotal + "</span>" +
          renderExerciseEditor(w.exercises.slice(0, baseCount), customForEditor, w.cyclesTotal, {
            cyclesAction: "wo-cycles", baseAction: "wo-base-qty", customAction: "wo-custom-qty",
            removeAction: "wo-remove-custom", addAction: "wo-add-custom", followAction: "wo-custom-follow",
            ownCyclesAction: "wo-custom-owncycles", selectAllAction: "wo-select-all-follow",
            addNameId: "woNewExName", addQtyId: "woNewExQty", addTypeId: "woNewExType", cyclesMin: w.currentCycle, cyclesMax: 5
          }) +
          '<button class="link-btn" data-action="toggle-today-edit">Готово</button>' +
          "</div>";
        return html;
      }

      if (w.phase === "active") {
        var cycleExercises = w.exercises.filter(function (e, i) { return cyclesForExerciseIndex(w, i) >= w.currentCycle; });
        html +=
          '<span class="cycle-label">Цикл ' + w.currentCycle + " из " + w.cyclesTotal + "</span>" +
          renderExerciseList(cycleExercises) +
          '<button class="btn btn-workout" data-action="complete-cycle">Цикл завершён ✅</button>' +
          '<button class="link-btn" data-action="toggle-today-edit">✎ Изменить план тренировки</button>' +
          "</div>";
        return html;
      }

      // resting
      html +=
        '<span class="cycle-label">Цикл ' + w.currentCycle + " из " + w.cyclesTotal + " — отдых</span>" +
        '<div class="rest-timer">' +
        '<div class="seconds" id="restSeconds">' + Math.max(0, Math.ceil((w.restEndAt - Date.now()) / 1000)) + "</div>" +
        '<div class="caption">' +
        (isLast ? "Финальный отдых — после сигнала день будет завершён" : "Отдых перед циклом " + (w.currentCycle + 1)) +
        "</div></div>" +
        '<button class="link-btn" data-action="toggle-today-edit">✎ Изменить план тренировки</button>' +
        "</div>";
      return html;
    }

    // done
    var totalReps = repsForDay(day, null);
    html +=
      '<div class="status-banner workout">💪 Тренировка дня ' + dayNum + " завершена! Все " + w.cyclesTotal + " цикл(а/ов) выполнены</div>" +
      renderExerciseList(w.exercises) +
      '<p>Всего повторений за день (по всем циклам): <strong>' + totalReps + "</strong></p>" +
      '<button class="link-btn" data-action="reset-today">Сбросить отметку за сегодня</button>' +
      "</div>";
    return html;
  }

  function renderExercisePreview() {
    return renderExerciseList(buildExerciseSnapshot(state.settings.cyclesPerDay)) +
      "<p>Циклов сегодня: <strong>" + state.settings.cyclesPerDay + "</strong></p>";
  }

  function renderExerciseList(list) {
    return (
      '<ul class="exercise-list">' +
      list.map(function (e) {
        return '<li class="exercise-item"><span>' + esc(e.name) + '</span><span class="qty">' + esc(e.qty) + "</span></li>";
      }).join("") +
      "</ul>"
    );
  }

  // Shared editor markup used both by Settings (edits the default template)
  // and by the Today tab (edits either the default template before a day is
  // started, or the in-progress day's own snapshot once a workout began).
  // customList items are normalized as { name, qty, follows, own }, where
  // follows=true means "runs in every one of the day's cycles" and own is
  // only shown/used when follows=false.
  function renderExerciseEditor(baseList, customList, cyclesValue, actions) {
    var cyclesMin = actions.cyclesMin || 1;
    var cyclesMax = actions.cyclesMax || 5;
    var baseRows = baseList.map(function (e, i) {
      return (
        '<div class="exercise-edit-row">' +
        '<span class="name">' + esc(e.name) + "</span>" +
        '<input type="number" min="1" max="999" value="' + e.qty + '" data-action="' + actions.baseAction + '" data-index="' + i + '">' +
        "</div>"
      );
    }).join("");

    var customRows = customList.map(function (e, i) {
      return (
        '<div class="exercise-edit-row">' +
        '<span class="name">' + esc(e.name) + "</span>" +
        '<input type="number" min="1" max="999" value="' + e.qty + '" data-action="' + actions.customAction + '" data-index="' + i + '">' +
        '<button class="remove-btn" data-action="' + actions.removeAction + '" data-index="' + i + '">✕</button>' +
        "</div>" +
        '<div class="cycles-sub-row">' +
        '<label><input type="checkbox" ' + (e.follows ? "checked" : "") + ' data-action="' + actions.followAction + '" data-index="' + i + '"> во всех циклах (' + cyclesValue + ')</label>' +
        (!e.follows
          ? '<span class="own-cycles-field">своих циклов: <input type="number" min="1" max="' + cyclesValue + '" value="' + e.own + '" data-action="' + actions.ownCyclesAction + '" data-index="' + i + '"></span>'
          : "") +
        "</div>"
      );
    }).join("");

    return (
      '<div class="field">' +
      "<label>Циклов (" + cyclesMin + "–" + cyclesMax + ")</label>" +
      '<input type="number" min="' + cyclesMin + '" max="' + cyclesMax + '" value="' + cyclesValue + '" data-action="' + actions.cyclesAction + '">' +
      "</div>" +
      '<div class="section-title">Базовые упражнения</div>' +
      baseRows +
      '<hr class="sep">' +
      '<div class="section-title">Дополнительные упражнения</div>' +
      (customList.length
        ? '<button class="btn btn-secondary btn-sm" data-action="' + actions.selectAllAction + '">Выбрать все — по общим циклам</button>'
        : "") +
      (customRows || '<p class="empty-hint">Пока не добавлены</p>') +
      customRows +
      '<div class="custom-add-row-wrap">' +
      '<select id="' + actions.addTypeId + '" data-action="toggle-custom-name" data-target="' + actions.addNameId + '">' +
      '<option value="Подтягивания">Подтягивания</option>' +
      '<option value="Приседания">Приседания</option>' +
      '<option value="Отжимания">Отжимания</option>' +
      '<option value="__custom__">Другое…</option>' +
      "</select>" +
      '<input type="text" id="' + actions.addNameId + '" placeholder="Своё упражнение" hidden>' +
      '<div class="custom-add-row">' +
      '<input type="number" id="' + actions.addQtyId + '" placeholder="Кол-во" min="1" value="10">' +
      "</div>" +
      "</div>" +
      '<button class="btn btn-secondary" style="margin-top:10px" data-action="' + actions.addAction + '">Добавить упражнение</button>'
    );
  }

  function renderProgramComplete() {
    var stats = computeStats();
    return (
      '<div class="card">' +
      "<h2>🎉 Программа завершена!</h2>" +
      "<p>Прошло 100 дней с момента старта. Отличная работа!</p>" +
      renderStatsBlock(stats) +
      '<button class="btn btn-outline" data-action="reset-program">Начать программу заново</button>' +
      "</div>"
    );
  }

  function computeStats() {
    var workout = 0, rest = 0, sick = 0;
    Object.keys(state.days).forEach(function (k) {
      var d = state.days[k];
      if (d.status === "workout" && d.workout && d.workout.phase === "done") workout++;
      else if (d.status === "rest") rest++;
      else if (d.status === "sick") sick++;
    });
    var dayNum = computeDayNumber() || 0;
    var remaining = Math.max(0, TOTAL_DAYS - Math.min(dayNum, TOTAL_DAYS));
    return { workout: workout, rest: rest, sick: sick, remaining: remaining };
  }

  function renderStatsBlock(stats) {
    return (
      '<div class="stats-grid">' +
      '<div class="stat-box"><div class="num">' + stats.workout + '</div><div class="label">тренировок</div></div>' +
      '<div class="stat-box"><div class="num">' + stats.rest + '</div><div class="label">дней отдыха</div></div>' +
      '<div class="stat-box"><div class="num">' + stats.sick + '</div><div class="label">дней болезни</div></div>' +
      "</div>"
    );
  }

  function cyclesDoneForDay(day) {
    var w = day.workout;
    if (!w) return 0;
    if (w.phase === "done") return w.cyclesTotal;
    if (w.phase === "resting") return w.currentCycle;
    return Math.max(0, w.currentCycle - 1); // phase === 'active'
  }

  // Reps actually performed for one day, optionally filtered to a single
  // exercise name. Accounts for each exercise's own cycle count, so a
  // custom exercise set to fewer cycles than the day's total isn't
  // over-counted.
  function repsForDay(day, exerciseFilter) {
    if (!day || day.status !== "workout" || !day.workout) return 0;
    var w = day.workout;
    var cyclesDone = cyclesDoneForDay(day);
    if (cyclesDone <= 0) return 0;
    var total = 0;
    w.exercises.forEach(function (e, i) {
      if (exerciseFilter && e.name !== exerciseFilter) return;
      var participated = Math.min(cyclesDone, cyclesForExerciseIndex(w, i));
      total += e.qty * participated;
    });
    return total;
  }

  function computeExerciseTotals() {
    var totals = {};
    var order = [];
    for (var n = 1; n <= TOTAL_DAYS; n++) {
      var day = state.days[String(n)];
      if (!day || day.status !== "workout" || !day.workout) continue;
      var cyclesDone = cyclesDoneForDay(day);
      if (cyclesDone <= 0) continue;
      day.workout.exercises.forEach(function (e, i) {
        var participated = Math.min(cyclesDone, cyclesForExerciseIndex(day.workout, i));
        if (!(e.name in totals)) { totals[e.name] = 0; order.push(e.name); }
        totals[e.name] += e.qty * participated;
      });
    }
    return order.map(function (name) { return { name: name, reps: totals[name] }; });
  }

  function niceCeil(v) {
    if (v <= 0) return 1;
    var exp = Math.floor(Math.log10(v));
    var base = Math.pow(10, exp);
    var n = v / base;
    var nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return nice * base;
  }

  function roundedTopBarPath(x, y, w, h, r) {
    r = Math.min(r, w / 2, h);
    if (r <= 0) {
      return "M" + x + "," + (y + h) + " L" + x + "," + y + " L" + (x + w) + "," + y + " L" + (x + w) + "," + (y + h) + " Z";
    }
    return (
      "M" + x + "," + (y + h) +
      " L" + x + "," + (y + r) +
      " Q" + x + "," + y + " " + (x + r) + "," + y +
      " L" + (x + w - r) + "," + y +
      " Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + r) +
      " L" + (x + w) + "," + (y + h) + " Z"
    );
  }

  function bucketsForGranularity(gran) {
    var dayNum = computeDayNumber();
    var maxDay = Math.min(dayNum || 0, TOTAL_DAYS);
    if (maxDay <= 0) return [];
    var buckets = [];
    if (gran === "week") {
      var totalWeeks = Math.ceil(maxDay / 7);
      var startWeek = Math.max(1, totalWeeks - 7);
      for (var w = startWeek; w <= totalWeeks; w++) {
        buckets.push({ label: "Н" + w, dayStart: (w - 1) * 7 + 1, dayEnd: Math.min(w * 7, maxDay) });
      }
    } else if (gran === "month") {
      var totalMonths = Math.ceil(maxDay / 30);
      for (var mo = 1; mo <= totalMonths; mo++) {
        buckets.push({ label: "М" + mo, dayStart: (mo - 1) * 30 + 1, dayEnd: Math.min(mo * 30, maxDay) });
      }
    } else {
      var startDay = Math.max(1, maxDay - 13);
      for (var d = startDay; d <= maxDay; d++) buckets.push({ label: String(d), dayStart: d, dayEnd: d });
    }
    return buckets;
  }

  function bucketValue(bucket, exerciseFilter) {
    var sum = 0;
    for (var d = bucket.dayStart; d <= bucket.dayEnd; d++) {
      sum += repsForDay(state.days[String(d)], exerciseFilter);
    }
    return sum;
  }

  function allKnownExerciseNames() {
    var names = ["Подтягивания", "Приседания", "Отжимания"];
    var seen = {};
    names.forEach(function (n) { seen[n] = true; });
    computeExerciseTotals().forEach(function (t) {
      if (!seen[t.name]) { seen[t.name] = true; names.push(t.name); }
    });
    state.settings.customExercises.forEach(function (e) {
      if (!seen[e.name]) { seen[e.name] = true; names.push(e.name); }
    });
    return names;
  }

  function renderBarChartSVG(buckets, values, ariaLabel) {
    var barSlot = 32, barWidth = 22, baselineY = 130, plotTop = 14, H = 158, plotLeft = 26;
    var W = plotLeft + Math.max(buckets.length * barSlot, 220);
    var maxVal = Math.max.apply(null, values.concat([1]));
    var niceMax = niceCeil(maxVal);
    var plotHeight = baselineY - plotTop;
    var scale = plotHeight / niceMax;

    var svg = '<svg class="bar-chart" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMinYMid meet" role="img" aria-label="' + esc(ariaLabel) + '">';

    [0, 0.5, 1].forEach(function (frac) {
      var y = baselineY - frac * plotHeight;
      var val = Math.round(niceMax * frac);
      svg += '<line x1="' + plotLeft + '" y1="' + y + '" x2="' + W + '" y2="' + y + '" stroke="var(--border)" stroke-width="1"></line>';
      svg += '<text x="0" y="' + (y - 3) + '" font-size="9" fill="var(--text-muted)">' + val + "</text>";
    });

    buckets.forEach(function (b, i) {
      var v = values[i];
      var h = Math.round(v * scale);
      var x = plotLeft + i * barSlot + (barSlot - barWidth) / 2;
      var y = baselineY - h;
      if (h > 0) {
        svg += '<path d="' + roundedTopBarPath(x, y, barWidth, h, 4) + '" fill="var(--accent)"><title>' + esc(b.label) + ": " + v + "</title></path>";
        svg += '<text x="' + (x + barWidth / 2) + '" y="' + (y - 4) + '" font-size="9" text-anchor="middle" fill="var(--text-muted)">' + v + "</text>";
      }
      svg += '<text x="' + (x + barWidth / 2) + '" y="' + (baselineY + 12) + '" font-size="9" text-anchor="middle" fill="var(--text-muted)">' + esc(b.label) + "</text>";
    });

    svg += '<line x1="' + plotLeft + '" y1="' + baselineY + '" x2="' + W + '" y2="' + baselineY + '" stroke="var(--border)" stroke-width="1"></line>';
    svg += "</svg>";
    return svg;
  }

  function renderReportChart() {
    var buckets = bucketsForGranularity(reportGranularity);
    var granLabels = { day: "по дням", week: "по неделям", month: "по месяцам" };
    var exerciseLabel = reportExerciseFilter || "Всего повторений";
    var title = exerciseLabel + " — " + granLabels[reportGranularity];

    var names = allKnownExerciseNames();
    var options = '<option value="__total__"' + (!reportExerciseFilter ? " selected" : "") + ">Все упражнения</option>" +
      names.map(function (n) {
        return '<option value="' + esc(n) + '"' + (reportExerciseFilter === n ? " selected" : "") + ">" + esc(n) + "</option>";
      }).join("");

    var chartHtml;
    if (!buckets.length) {
      chartHtml = '<p class="chart-empty">Пока нет данных для графика.</p>';
    } else {
      var values = buckets.map(function (b) { return bucketValue(b, reportExerciseFilter); });
      chartHtml = '<div class="chart-wrap">' + renderBarChartSVG(buckets, values, title) + "</div>";
    }

    return (
      '<div class="card">' +
      "<h2>Динамика</h2>" +
      '<div class="chart-toolbar">' +
      '<div class="granularity-btns">' +
      ["day", "week", "month"].map(function (g) {
        var labels = { day: "День", week: "Неделя", month: "Месяц" };
        return '<button data-action="report-granularity" data-gran="' + g + '" class="' + (reportGranularity === g ? "active" : "") + '">' + labels[g] + "</button>";
      }).join("") +
      "</div>" +
      '<select data-action="report-exercise">' + options + "</select>" +
      "</div>" +
      '<div class="section-title">' + esc(title) + "</div>" +
      chartHtml +
      "</div>"
    );
  }

  function renderReport() {
    if (!state.startDate) {
      return '<div class="card"><p class="empty-hint">Программа ещё не начата. Перейдите на вкладку «Сегодня», чтобы начать.</p></div>';
    }
    var stats = computeStats();
    var totals = computeExerciseTotals();
    var totalsHtml = totals.length
      ? '<ul class="exercise-list">' + totals.map(function (t) {
          return '<li class="exercise-item"><span>' + esc(t.name) + '</span><span class="qty">' + t.reps + "</span></li>";
        }).join("") + "</ul>"
      : '<p class="empty-hint">Пока нет данных — выполните первую тренировку.</p>';

    var dayNum = computeDayNumber();
    var logRows = "";
    for (var n = Math.min(dayNum, TOTAL_DAYS); n >= 1; n--) {
      var day = state.days[String(n)];
      if (!day || day.status === null) continue;
      logRows += renderLogRow(n, day);
    }
    if (!logRows) logRows = '<p class="empty-hint">Пока нет записей.</p>';

    return (
      '<div class="card"><h2>Прогресс</h2>' + renderStatsBlock(stats) + "</div>" +
      renderReportChart() +
      '<div class="card"><div class="section-title">Итого повторений по упражнениям</div>' + totalsHtml + "</div>" +
      '<div class="card"><div class="section-title">Дневник тренировок</div>' + logRows + "</div>"
    );
  }

  function renderLogRow(n, day) {
    var label, colorVar;
    if (day.status === "rest") { label = "😴 Отдых"; colorVar = "--orange"; }
    else if (day.status === "sick") { label = "🤒 Болезнь"; colorVar = "--red"; }
    else {
      var w = day.workout;
      var done = w.phase === "done";
      label = done
        ? "💪 Тренировка (" + w.cyclesTotal + " цикл.)"
        : "⚠️ Не завершена (цикл " + w.currentCycle + "/" + w.cyclesTotal + ")";
      colorVar = done ? "--green" : "--red";
    }
    return (
      '<div class="exercise-item log-row" data-action="open-day" data-day="' + n + '">' +
      "<span>День " + n + " • " + esc(fmtDate(day.recordedDate)) + "</span>" +
      '<span class="qty" style="color:var(' + colorVar + ')">' + label + "</span>" +
      "</div>"
    );
  }

  function dayCellClass(n, dayNum) {
    if (n > dayNum) return "future";
    var day = state.days[String(n)];
    if (n === dayNum) {
      if (!day || day.status === null) return "today";
      if (day.status === "workout" && day.workout && day.workout.phase !== "done") return "in-progress today";
      if (day.status === "workout") return "workout today";
      return day.status + " today";
    }
    if (!day || day.status === null) return "missed";
    if (day.status === "workout") return day.workout && day.workout.phase === "done" ? "workout" : "missed";
    return day.status;
  }

  var MONTH_NAMES = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
  var WEEKDAY_NAMES = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

  function renderMonthCalendar() {
    var y = calendarViewMonth.year, m = calendarViewMonth.month;
    var dayNum = computeDayNumber();
    var firstOfMonth = new Date(y, m, 1);
    var leadingBlanks = (firstOfMonth.getDay() + 6) % 7; // Monday-first
    var daysInMonth = new Date(y, m + 1, 0).getDate();
    var realToday = todayISO();

    var cells = "";
    for (var b = 0; b < leadingBlanks; b++) cells += '<div class="month-cell empty"></div>';
    for (var d = 1; d <= daysInMonth; d++) {
      var cellDate = new Date(y, m, d);
      var progDay = dayNumberForDate(cellDate);
      var isRealToday = todayISOFor(cellDate) === realToday;
      var cls = "month-cell";
      var progLabel = "";
      var clickable = false;

      if (progDay !== null && progDay >= 1 && progDay <= TOTAL_DAYS) {
        progLabel = String(progDay);
        var statusWord = dayCellClass(progDay, dayNum).split(" ")[0]; // workout/rest/sick/missed/today/in-progress/future
        cls += " " + statusWord;
        if (progDay <= dayNum) clickable = true;
      }
      if (isRealToday) cls += " today-real";
      if (clickable) cls += " clickable";

      cells +=
        '<div class="' + cls + '"' + (clickable ? ' data-action="open-day" data-day="' + progDay + '"' : "") + '>' +
        '<span class="date-num">' + d + "</span>" +
        (progLabel ? '<span class="prog-day">д.' + progLabel + "</span>" : "") +
        "</div>";
    }

    var weekdayHeader = WEEKDAY_NAMES.map(function (w) { return '<div class="month-weekday">' + w + "</div>"; }).join("");

    return (
      '<div class="card">' +
      '<div class="cal-nav">' +
      '<button data-action="cal-prev-month">‹</button>' +
      '<span class="cal-month-label">' + MONTH_NAMES[m] + " " + y + "</span>" +
      '<button data-action="cal-next-month">›</button>' +
      "</div>" +
      '<div class="month-grid">' + weekdayHeader + cells + "</div>" +
      "</div>"
    );
  }

  function todayISOFor(d) {
    var y = d.getFullYear();
    var mo = String(d.getMonth() + 1).padStart(2, "0");
    var da = String(d.getDate()).padStart(2, "0");
    return y + "-" + mo + "-" + da;
  }

  function renderCalendar() {
    if (!state.startDate) {
      return '<div class="card"><p class="empty-hint">Программа ещё не начата. Перейдите на вкладку «Сегодня», чтобы начать.</p></div>';
    }
    var dayNum = computeDayNumber();
    var cells = "";
    for (var n = 1; n <= TOTAL_DAYS; n++) {
      var cls = dayCellClass(n, dayNum);
      cells += '<div class="day-cell ' + cls + '" data-action="open-day" data-day="' + n + '">' + n + "</div>";
    }
    var stats = computeStats();
    return (
      renderMonthCalendar() +
      '<div class="card">' +
      "<h2>Обзор 100 дней</h2>" +
      '<div class="calendar-grid">' + cells + "</div>" +
      '<div class="legend">' +
      legendItem("var(--green-bg)", "var(--green)", "Тренировка") +
      legendItem("var(--orange-bg)", "var(--orange)", "Отдых") +
      legendItem("var(--red-bg)", "var(--red)", "Болезнь") +
      legendItem("var(--gray-bg)", "var(--gray)", "Пропущено") +
      "</div>" +
      renderStatsBlock(stats) +
      "</div>"
    );
  }

  function legendItem(bg, dot, label) {
    return (
      '<span class="legend-item"><span class="legend-dot" style="background:' + dot + '"></span>' + label + "</span>"
    );
  }

  function openDayModal(n) {
    var dayNum = computeDayNumber();
    var day = state.days[String(n)];
    var overlay = document.getElementById("modalOverlay");
    var box = document.getElementById("modalBox");

    if (n > dayNum) { return; }

    var html = "<h3>День " + n + "</h3>";
    if (!day || day.status === null) {
      html += '<p class="empty-hint">Нет отметки за этот день (пропущен).</p>';
    } else if (day.status === "rest") {
      html += '<div class="status-banner rest">😴 Отдых</div><p>Дата: ' + esc(fmtDate(day.recordedDate)) + "</p>";
    } else if (day.status === "sick") {
      html += '<div class="status-banner sick">🤒 Болезнь</div><p>Дата: ' + esc(fmtDate(day.recordedDate)) + "</p>";
    } else if (day.status === "workout") {
      var w = day.workout;
      var done = w.phase === "done";
      html +=
        '<div class="status-banner ' + (done ? "workout" : "sick") + '">' +
        (done ? "💪 Тренировка выполнена" : "⚠️ Тренировка не завершена") +
        "</div>" +
        "<p>Дата: " + esc(fmtDate(day.recordedDate)) + "<br>Циклов: " + w.cyclesTotal +
        (done ? "" : " (дошёл до цикла " + w.currentCycle + ")") + "</p>" +
        renderExerciseList(w.exercises);
    }
    html += '<button class="btn btn-secondary" data-action="close-modal">Закрыть</button>';
    box.innerHTML = html;
    overlay.hidden = false;
  }

  function closeModal() {
    document.getElementById("modalOverlay").hidden = true;
  }

  function renderSettings() {
    var s = state.settings;
    return (
      '<div class="card">' +
      "<h2>Настройки по умолчанию</h2>" +
      "<p>Этот шаблон используется для ещё не начатых дней. Чтобы изменить план уже начатой сегодняшней тренировки, зайдите на вкладку «Сегодня» — там есть своя кнопка «Изменить план».</p>" +
      renderExerciseEditor(s.baseExercises, normalizeCustomForEditor(s.customExercises), s.cyclesPerDay, {
        cyclesAction: "cycles-input", baseAction: "base-qty", customAction: "custom-qty",
        removeAction: "remove-custom", addAction: "add-custom", followAction: "custom-follow",
        ownCyclesAction: "custom-owncycles", selectAllAction: "select-all-follow",
        addNameId: "newExName", addQtyId: "newExQty", addTypeId: "newExType", cyclesMin: 1, cyclesMax: 5
      }) +
      '<hr class="sep">' +
      '<button class="btn btn-danger" data-action="reset-program">Сбросить всю программу и начать заново</button>' +
      "</div>"
    );
  }

  // ---------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------

  document.getElementById("tabs").addEventListener("click", function (e) {
    var btn = e.target.closest(".tab-btn");
    if (!btn) return;
    if (btn.dataset.tab !== "today") todayEditOpen = false;
    activeTab = btn.dataset.tab;
    render();
  });

  document.getElementById("content").addEventListener("click", function (e) {
    var el = e.target.closest("[data-action]");
    if (!el) return;
    var action = el.dataset.action;
    var dayNum = computeDayNumber();
    var day;

    if (action === "start-program") startProgram();
    else if (action === "mark") markStatus(dayNum, el.dataset.status);
    else if (action === "complete-cycle") completeCycle(dayNum);
    else if (action === "reset-today") resetTodayStatus(dayNum);
    else if (action === "reset-program") resetProgram();
    else if (action === "open-day") openDayModal(Number(el.dataset.day));
    else if (action === "cal-prev-month") {
      calendarViewMonth.month -= 1;
      if (calendarViewMonth.month < 0) { calendarViewMonth.month = 11; calendarViewMonth.year -= 1; }
      render();
    } else if (action === "cal-next-month") {
      calendarViewMonth.month += 1;
      if (calendarViewMonth.month > 11) { calendarViewMonth.month = 0; calendarViewMonth.year += 1; }
      render();
    } else if (action === "report-granularity") {
      reportGranularity = el.dataset.gran;
      render();
    }
    else if (action === "toggle-today-edit") {
      todayEditOpen = !todayEditOpen;
      render();
    } else if (action === "remove-custom") {
      state.settings.customExercises.splice(Number(el.dataset.index), 1);
      saveState();
      showToast("Удалено");
      render();
    } else if (action === "add-custom") {
      var typeSelect = document.getElementById("newExType");
      var nameInput = document.getElementById("newExName");
      var qtyInput = document.getElementById("newExQty");
      var name = typeSelect.value === "__custom__" ? nameInput.value.trim() : typeSelect.value;
      var qty = parseInt(qtyInput.value, 10);
      if (!name) { nameInput.focus(); return; }
      if (!qty || qty < 1) qty = 1;
      state.settings.customExercises.push({
        id: "c" + Date.now() + Math.random().toString(36).slice(2, 6),
        name: name, qty: qty, followMain: true, ownCycles: 1
      });
      saveState();
      showToast("Добавлено");
      render();
    } else if (action === "select-all-follow") {
      state.settings.customExercises.forEach(function (e) { e.followMain = true; });
      saveState();
      showToast("Сохранено");
      render();
    } else if (action === "wo-remove-custom") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      day.workout.exercises.splice(workoutBaseCount(day.workout) + Number(el.dataset.index), 1);
      saveState();
      showToast("Удалено");
      render();
    } else if (action === "wo-add-custom") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      var woTypeSelect = document.getElementById("woNewExType");
      var woNameInput = document.getElementById("woNewExName");
      var woQtyInput = document.getElementById("woNewExQty");
      var woName = woTypeSelect.value === "__custom__" ? woNameInput.value.trim() : woTypeSelect.value;
      var woQty = parseInt(woQtyInput.value, 10);
      if (!woName) { woNameInput.focus(); return; }
      if (!woQty || woQty < 1) woQty = 1;
      day.workout.exercises.push({ name: woName, qty: woQty, cycles: day.workout.cyclesTotal });
      saveState();
      showToast("Добавлено");
      render();
    } else if (action === "wo-select-all-follow") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      var baseCountSA = workoutBaseCount(day.workout);
      day.workout.exercises.forEach(function (e, i) {
        if (i >= baseCountSA) e.cycles = day.workout.cyclesTotal;
      });
      saveState();
      showToast("Сохранено");
      render();
    }
  });

  document.getElementById("content").addEventListener("change", function (e) {
    var el = e.target;
    var action = el.dataset.action;
    var dayNum = computeDayNumber();
    var day, w;

    if (action === "report-exercise") {
      reportExerciseFilter = el.value === "__total__" ? null : el.value;
      render();
    } else if (action === "cycles-input") {
      var v = Math.min(5, Math.max(1, parseInt(el.value, 10) || 1));
      state.settings.cyclesPerDay = v;
      saveState();
      showToast("Сохранено");
      render();
    } else if (action === "base-qty") {
      var i1 = Number(el.dataset.index);
      var v1 = Math.max(1, parseInt(el.value, 10) || 1);
      state.settings.baseExercises[i1].qty = v1;
      saveState();
      showToast("Сохранено");
    } else if (action === "custom-qty") {
      var i2 = Number(el.dataset.index);
      var v2 = Math.max(1, parseInt(el.value, 10) || 1);
      state.settings.customExercises[i2].qty = v2;
      saveState();
      showToast("Сохранено");
    } else if (action === "custom-follow") {
      var i5 = Number(el.dataset.index);
      state.settings.customExercises[i5].followMain = el.checked;
      saveState();
      showToast("Сохранено");
      render();
    } else if (action === "custom-owncycles") {
      var i6 = Number(el.dataset.index);
      var v6 = Math.max(1, Math.min(state.settings.cyclesPerDay, parseInt(el.value, 10) || 1));
      state.settings.customExercises[i6].ownCycles = v6;
      saveState();
      showToast("Сохранено");
    } else if (action === "toggle-custom-name") {
      var targetInput = document.getElementById(el.dataset.target);
      if (el.value === "__custom__") { targetInput.hidden = false; targetInput.focus(); }
      else { targetInput.hidden = true; targetInput.value = ""; }
    } else if (action === "wo-custom-follow") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      w = day.workout;
      var i7 = workoutBaseCount(w) + Number(el.dataset.index);
      w.exercises[i7].cycles = el.checked ? w.cyclesTotal : 1;
      saveState();
      showToast("Сохранено");
      render();
    } else if (action === "wo-custom-owncycles") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      w = day.workout;
      var i8 = workoutBaseCount(w) + Number(el.dataset.index);
      var v8 = Math.max(1, Math.min(w.cyclesTotal, parseInt(el.value, 10) || 1));
      w.exercises[i8].cycles = v8;
      saveState();
      showToast("Сохранено");
    } else if (action === "wo-cycles") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      w = day.workout;
      var minC = w.currentCycle;
      var vC = Math.min(5, Math.max(minC, parseInt(el.value, 10) || minC));
      w.cyclesTotal = vC;
      var baseCountC = workoutBaseCount(w);
      w.exercises.forEach(function (e, i) {
        if (i >= baseCountC && e.cycles > vC) e.cycles = vC;
      });
      saveState();
      showToast("Сохранено");
      render();
    } else if (action === "wo-base-qty") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      var i3 = Number(el.dataset.index);
      var v3 = Math.max(1, parseInt(el.value, 10) || 1);
      day.workout.exercises[i3].qty = v3;
      saveState();
      showToast("Сохранено");
    } else if (action === "wo-custom-qty") {
      day = state.days[String(dayNum)];
      if (!day || !day.workout) return;
      var i4 = workoutBaseCount(day.workout) + Number(el.dataset.index);
      var v4 = Math.max(1, parseInt(el.value, 10) || 1);
      day.workout.exercises[i4].qty = v4;
      saveState();
      showToast("Сохранено");
    }
  });

  document.getElementById("modalOverlay").addEventListener("click", function (e) {
    if (e.target.id === "modalOverlay" || e.target.closest("[data-action='close-modal']")) closeModal();
  });

  // ---------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------

  render();
})();
