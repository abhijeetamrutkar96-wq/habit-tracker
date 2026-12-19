(() => {
  "use strict";

  /* ---------------------------------------------------------
     Storage
  --------------------------------------------------------- */
  const STORAGE_KEY = "momentum_habits_v1";
  const THEME_KEY = "momentum_theme_v1";
  const CELEBRATED_KEY = "momentum_celebrated_v1";
  const MAX_STREAK_KEY = "momentum_max_streak_v1";
  const DELETED_KEY = "momentum_deleted_v1";
  const TOKEN_KEY = "momentum_gh_token_v1";
  const LAST_SYNC_KEY = "momentum_last_sync_v1";
  const TODOS_KEY = "momentum_todos_v1";
  const DELETED_TODOS_KEY = "momentum_deleted_todos_v1";
  // Lifetime tally of to-dos ever completed. Kept separate from the todos list
  // so the count survives auto-expiry and manual deletion of finished items.
  const TODO_COMPLETIONS_KEY = "momentum_todo_completions_v1";
  // Per-day count of to-dos completed ({ "YYYY-MM-DD": n }). Feeds the
  // total-check-ins time series; the lifetime tally above stays the source of
  // truth for the headline number.
  const TODO_LOG_KEY = "momentum_todo_log_v1";
  // "Remember": free-form notes and important dates, one list per user.
  const MEMORIES_KEY = "momentum_memories_v1";
  const DELETED_MEMORIES_KEY = "momentum_deleted_memories_v1";
  // The last day we showed the "something is happening today" heads-up.
  const REMINDED_KEY = "momentum_reminded_v1";
  // Daily to-dos: the recurring list, its deletions, and per-day ticks.
  const DAILY_TODOS_KEY = "momentum_daily_todos_v1";
  const DELETED_DAILY_KEY = "momentum_deleted_daily_v1";
  const DAILY_DONE_KEY = "momentum_daily_done_v1";
  // Which badge unlocks the user has already been celebrated for, so we only
  // throw confetti the moment a badge is newly earned, not on every render.
  const SEEN_BADGES_KEY = "momentum_seen_badges_v1";
  // Which private gist this specific user's habit data syncs to (each user
  // gets their own, so two people never overwrite each other's habits).
  const SYNC_GIST_KEY = "momentum_sync_gist_id_v1";

  // Records which logged-in user this device belongs to right now. Device-
  // level, not scoped to a user, since it's what *determines* the user.
  const CURRENT_USER_KEY = "momentum_current_user_v1";

  // Original private Gist used as the sync backend before multi-user support
  // existed. Kept as the admin's gist for continuity; anyone else who
  // connects sync later gets a fresh private gist created under their own
  // GitHub account (see ensureSyncGistId).
  const GIST_ID = "d611c0d5184b7b95ddd13c60847d2c52";
  const GIST_FILENAME = "momentum-data.json";

  // Keys whose values differ per logged-in user. Everything else (theme,
  // which user is currently logged in) is shared by the device itself.
  const USER_SCOPED_KEYS = new Set([
    STORAGE_KEY, DELETED_KEY, TODOS_KEY, DELETED_TODOS_KEY,
    TODO_COMPLETIONS_KEY, TODO_LOG_KEY, MEMORIES_KEY, DELETED_MEMORIES_KEY, REMINDED_KEY,
    DAILY_TODOS_KEY, DELETED_DAILY_KEY, DAILY_DONE_KEY,
    SEEN_BADGES_KEY, CELEBRATED_KEY,
    MAX_STREAK_KEY, TOKEN_KEY, LAST_SYNC_KEY, SYNC_GIST_KEY,
  ]);

  let currentUser = null; // { username, role: "admin" | "user" }

  function resolveKey(key) {
    return currentUser && USER_SCOPED_KEYS.has(key) ? `${key}::${currentUser.username}` : key;
  }

  const load = (key, fallback) => {
    try {
      const raw = localStorage.getItem(resolveKey(key));
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  const save = (key, val) => localStorage.setItem(resolveKey(key), JSON.stringify(val));
  const removeKey = (key) => localStorage.removeItem(resolveKey(key));

  let habits = [];
  let deletedIds = {};
  let todos = [];
  let deletedTodoIds = {};
  let forceTodoCompletionsReset = false;
  let todoCompletions = 0;
  let todoLog = {};
  let memories = [];
  let deletedMemoryIds = {};
  let dailyTodos = [];
  let deletedDailyIds = {};
  let dailyDone = {};
  let seenBadges = null;

  // Populates all per-user state from localStorage. Must only run once
  // `currentUser` is set, so keys resolve into that user's own namespace.
  function loadUserData() {
    habits = load(STORAGE_KEY, []);
    deletedIds = load(DELETED_KEY, {});
    todos = load(TODOS_KEY, []);
    deletedTodoIds = load(DELETED_TODOS_KEY, {});
    // Seed from the to-dos already marked done so upgrading doesn't drop the count.
    todoCompletions = load(TODO_COMPLETIONS_KEY, null);
    if (todoCompletions === null) {
      todoCompletions = todos.filter((t) => t.done).length;
      save(TODO_COMPLETIONS_KEY, todoCompletions);
    }
    todoLog = load(TODO_LOG_KEY, {});
    memories = load(MEMORIES_KEY, []);
    deletedMemoryIds = load(DELETED_MEMORIES_KEY, {});
    dailyTodos = load(DAILY_TODOS_KEY, []);
    deletedDailyIds = load(DELETED_DAILY_KEY, {});
    dailyDone = load(DAILY_DONE_KEY, {});
    seenBadges = load(SEEN_BADGES_KEY, null);
  }

  // Copies this device's pre-multi-user data (unnamespaced legacy keys) into
  // the new admin account's namespace. Copies rather than deletes the legacy
  // keys, so nothing is lost if anything here needs to be re-run.
  function migrateLegacyDataTo(username) {
    const savedUser = currentUser;
    currentUser = { username, role: "admin" };
    USER_SCOPED_KEYS.forEach((key) => {
      const legacyVal = localStorage.getItem(key);
      const newKey = resolveKey(key);
      if (legacyVal !== null && localStorage.getItem(newKey) === null) {
        localStorage.setItem(newKey, legacyVal);
      }
    });
    // The admin keeps using the original shared-history gist; everyone else
    // gets a fresh one the first time they connect sync.
    if (load(SYNC_GIST_KEY, null) === null) save(SYNC_GIST_KEY, GIST_ID);
    currentUser = savedUser;
  }

  // Transient one-shot markers: set right before a render, consumed by that
  // render to attach a "just completed" animation class, then cleared.
  let celebrateHabitId = null;
  let celebrateTodoId = null;

  /* ---------------------------------------------------------
     Date helpers
  --------------------------------------------------------- */
  const pad = (n) => String(n).padStart(2, "0");
  const toKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayKey = () => toKey(new Date());
  const dayOfWeek = (d) => (d.getDay() + 6) % 7; // 0=Mon ... 6=Sun
  const DAY_LABELS = ["M", "T", "W", "T", "F", "S", "S"];
  const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  function parseKey(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function daysAgo(n) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - n);
    return d;
  }

  /* ---------------------------------------------------------
     Constants
  --------------------------------------------------------- */
  const EMOJIS = ["💧","🏃","📚","🧘","🍎","🛌","💪","🚭","✍️","🎯","🧹","💰","🎨","🎵","🚴","🧠","❤️","☀️","🌙","✅","🧑‍💻","🥗","🚶","🦷"];
  const COLORS = ["#7c5cff","#ff7ab6","#35d0a3","#ffb84c","#4cc9ff","#ff6b6b","#a78bfa","#2bb98d"];

  const QUOTES = [
    "Small steps, repeated daily, build an unstoppable momentum.",
    "You don't have to be extreme, just consistent.",
    "Discipline is choosing between what you want now and what you want most.",
    "Every habit you keep is a vote for the person you want to become.",
    "Progress, not perfection.",
    "The chain of habits is too light to feel until it's too heavy to break — make it a good one.",
    "Motivation gets you started. Habit keeps you going.",
    "One day or day one. You decide.",
    "Success is the sum of small efforts, repeated day in and day out.",
    "Show up, even when it's inconvenient. Especially then.",
    "You are what you repeatedly do.",
    "A little progress each day adds up to big results.",
    "Don't break the chain.",
    "Consistency beats intensity.",
    "Your future self is watching you right now through memories.",
    "The secret of getting ahead is getting started.",
    "Habits are the compound interest of self-improvement.",
    "It's never too late to start again.",
    "Keep going. Everything you need will come to you.",
    "Focus on being consistent, not perfect."
  ];

  const BADGES = [
    { id: "b3", days: 3, icon: "🌱", name: "3-Day Spark" },
    { id: "b7", days: 7, icon: "🔥", name: "1 Week Streak" },
    { id: "b14", days: 14, icon: "⚡", name: "2 Weeks Strong" },
    { id: "b30", days: 30, icon: "🏆", name: "30 Day Champion" },
    { id: "b60", days: 60, icon: "💎", name: "60 Day Diamond" },
    { id: "b100", days: 100, icon: "👑", name: "Century Club" },
  ];

  const HABIT_PRAISE = [
    "Nice work! 🎉",
    "Crushing it! 💪",
    "That's the way! ✨",
    "Keep the momentum going 🔥",
    "You showed up — that's everything 🌟",
    "Boom, done! 🙌",
    "Look at you go! 🚀",
    "Small step, big win 🌱",
  ];
  const HABIT_STREAK_PRAISE = {
    3: "3 days strong — you're building something 🔥",
    7: "One full week! 🔥🔥",
    14: "Two weeks in — this is a habit now ⚡",
    21: "21 days — it's officially part of you 🌟",
    30: "30 days! Certified champion 🏆",
    60: "60 days of showing up 💎",
    100: "100 DAYS. Legendary. 👑",
  };
  const TODO_PRAISE = [
    "One less thing to worry about ✅",
    "Nice, knocked that out 💪",
    "Cleared! ✨",
    "Todo list getting lighter 🎈",
  ];

  function praiseForStreak(streak) {
    return HABIT_STREAK_PRAISE[streak] || HABIT_PRAISE[Math.floor(Math.random() * HABIT_PRAISE.length)];
  }
  function praiseForTodo() {
    return TODO_PRAISE[Math.floor(Math.random() * TODO_PRAISE.length)];
  }

  /* ---------------------------------------------------------
     Habit logic
  --------------------------------------------------------- */
  function isScheduled(habit, date) {
    if (habit.frequency === "monthly") {
      return (habit.monthDays || []).includes(date.getDate());
    }
    return habit.days.includes(dayOfWeek(date));
  }

  // habit.log[key] is one of: true (done), "missed" (explicitly marked not
  // done), or absent (never touched). For every stat/streak/analytics
  // calculation, "missed" and "absent" are deliberately treated identically
  // — isDone() is the only place that distinction would matter, and it
  // already only recognizes the literal `true` value as complete.
  function isDone(habit, key) {
    return habit.log[key] === true;
  }

  function isMissed(habit, key) {
    return habit.log[key] === "missed";
  }

  // current streak counting back from today, only counting scheduled days
  function currentStreak(habit) {
    let streak = 0;
    let cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    // if today is scheduled but not done yet, start checking from yesterday
    for (let i = 0; i < 3650; i++) {
      const key = toKey(cursor);
      if (isScheduled(habit, cursor)) {
        if (isDone(habit, key)) {
          streak++;
        } else if (key === todayKey() && habit.log[key] === undefined) {
          // today genuinely untouched (haven't gotten to it yet) — grace
          // period, doesn't break the streak. An *explicit* "missed" mark on
          // today is a conscious "I didn't do this" and breaks it immediately,
          // same as any other day.
        } else {
          break;
        }
      }
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  function longestStreakForHabit(habit) {
    const start = parseKey(habit.createdAt);
    const end = new Date();
    end.setHours(0, 0, 0, 0);
    let run = 0;
    let max = 0;
    for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
      if (!isScheduled(habit, cursor)) continue;
      if (isDone(habit, toKey(cursor))) {
        run++;
        max = Math.max(max, run);
      } else {
        run = 0;
      }
    }
    return max;
  }

  function totalCheckinsForHabit(habit) {
    return Object.values(habit.log).filter((v) => v === true).length;
  }

  // stats for a given calendar month (0-indexed month)
  function monthStats(habit, year, month) {
    const firstOfMonth = new Date(year, month, 1);
    const lastOfMonth = new Date(year, month + 1, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const rangeStart = firstOfMonth > parseKey(habit.createdAt) ? firstOfMonth : parseKey(habit.createdAt);
    const rangeEnd = lastOfMonth < today ? lastOfMonth : today;

    let scheduled = 0;
    let done = 0;
    for (let cursor = new Date(rangeStart); cursor <= rangeEnd; cursor.setDate(cursor.getDate() + 1)) {
      if (!isScheduled(habit, cursor)) continue;
      scheduled++;
      if (isDone(habit, toKey(cursor))) done++;
    }
    const pct = scheduled ? Math.round((done / scheduled) * 100) : 0;
    return { scheduled, done, pct };
  }

  function totalCheckins() {
    const habitCheckins = habits.reduce((sum, h) => sum + Object.values(h.log).filter((v) => v === true).length, 0);
    return habitCheckins + todoCompletions + dailyDoneCount();
  }

  function scheduledToday() {
    const now = new Date();
    return habits.filter((h) => isScheduled(h, now));
  }

  function doneTodayCount() {
    const key = todayKey();
    return scheduledToday().filter((h) => isDone(h, key)).length;
  }

  function bestStreak() {
    return habits.reduce((max, h) => Math.max(max, currentStreak(h)), 0);
  }

  function perfectDaysCount() {
    let count = 0;
    for (let i = 0; i < 90; i++) {
      const d = daysAgo(i);
      const key = toKey(d);
      const scheduled = habits.filter((h) => isScheduled(h, d) && h.createdAt <= key);
      if (scheduled.length === 0) continue;
      if (scheduled.every((h) => isDone(h, key))) count++;
    }
    return count;
  }

  // ---- Total check-ins over time -------------------------------------
  // Habit check-ins are dated by their log entries; to-do completions by
  // todoLog. To-dos finished before dated logging existed have no date, so
  // they're held as a baseline that sits under the whole curve. That keeps the
  // last point equal to the "Total check-ins" number everywhere else.
  function dailyCheckinCounts() {
    const counts = {};
    habits.forEach((h) => {
      Object.entries(h.log).forEach(([k, v]) => {
        if (v === true) counts[k] = (counts[k] || 0) + 1;
      });
    });
    Object.entries(todoLog).forEach(([k, n]) => { counts[k] = (counts[k] || 0) + n; });
    Object.entries(dailyCountsByDate()).forEach(([k, n]) => { counts[k] = (counts[k] || 0) + n; });
    return counts;
  }

  function undatedTodoBaseline() {
    const logged = Object.values(todoLog).reduce((a, b) => a + b, 0);
    return Math.max(0, todoCompletions - logged);
  }

  // range: 30 | 90 | "all". Returns one point per day: { date, daily, total }.
  function cumulativeCheckins(range) {
    const counts = dailyCheckinCounts();
    const keys = Object.keys(counts).sort();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = range === "all"
      ? (keys.length ? parseKey(keys[0]) : today)
      : daysAgo(range - 1);

    let running = undatedTodoBaseline();
    keys.forEach((k) => { if (parseKey(k) < start) running += counts[k]; });

    const points = [];
    for (const d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
      const key = toKey(d);
      const daily = counts[key] || 0;
      running += daily;
      points.push({ date: key, daily, total: running });
    }
    return points;
  }

  const CHECKIN_MILESTONES = [10, 25, 50, 100, 150, 250, 400, 600, 1000, 1500, 2500, 4000, 6000, 10000];

  function checkinSummary() {
    const counts = dailyCheckinCounts();
    const sumDays = (from, to) => {
      let s = 0;
      for (let i = from; i <= to; i++) s += counts[toKey(daysAgo(i))] || 0;
      return s;
    };
    const last7 = sumDays(0, 6);
    const prev7 = sumDays(7, 13);
    const last30 = sumDays(0, 29);
    let activeDays = 0;
    for (let i = 0; i < 30; i++) if (counts[toKey(daysAgo(i))]) activeDays++;
    const avg30 = last30 / 30;

    const total = totalCheckins();
    const next = CHECKIN_MILESTONES.find((m) => m > total) || null;
    const prevMilestone = [...CHECKIN_MILESTONES].reverse().find((m) => m <= total) || 0;
    const remaining = next ? next - total : 0;
    const etaDays = next && avg30 > 0 ? Math.ceil(remaining / avg30) : null;
    return { total, last7, prev7, avg30, activeDays, next, prevMilestone, remaining, etaDays };
  }

  function longestStreakEver() {
    return habits.reduce((max, h) => Math.max(max, longestStreakForHabit(h)), 0);
  }

  /* ---------------------------------------------------------
     Analytics — all derived live from habits/log data, nothing extra stored.
  --------------------------------------------------------- */
  function last30DaysCompletion() {
    const points = [];
    for (let i = 29; i >= 0; i--) {
      const d = daysAgo(i);
      const key = toKey(d);
      const scheduled = habits.filter((h) => isScheduled(h, d) && h.createdAt <= key);
      const done = scheduled.filter((h) => isDone(h, key)).length;
      points.push({
        date: key,
        scheduled: scheduled.length,
        done,
        pct: scheduled.length ? Math.round((done / scheduled.length) * 100) : null,
      });
    }
    return points;
  }

  function avgCompletionLastNDays(n) {
    const points = last30DaysCompletion().slice(30 - n);
    const withData = points.filter((p) => p.pct !== null);
    if (withData.length === 0) return 0;
    return Math.round(withData.reduce((sum, p) => sum + p.pct, 0) / withData.length);
  }

  function perHabitCompletion() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return habits
      .map((h) => {
        let scheduled = 0;
        let done = 0;
        for (let cursor = new Date(parseKey(h.createdAt)); cursor <= today; cursor.setDate(cursor.getDate() + 1)) {
          if (!isScheduled(h, cursor)) continue;
          scheduled++;
          if (isDone(h, toKey(cursor))) done++;
        }
        return { habit: h, scheduled, done, pct: scheduled ? Math.round((done / scheduled) * 100) : 0 };
      })
      .sort((a, b) => b.pct - a.pct);
  }

  function dayOfWeekPerformance() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const buckets = Array.from({ length: 7 }, () => ({ scheduled: 0, done: 0 }));
    habits.forEach((h) => {
      for (let cursor = new Date(parseKey(h.createdAt)); cursor <= today; cursor.setDate(cursor.getDate() + 1)) {
        if (!isScheduled(h, cursor)) continue;
        const bucket = buckets[dayOfWeek(cursor)];
        bucket.scheduled++;
        if (isDone(h, toKey(cursor))) bucket.done++;
      }
    });
    return buckets.map((b, i) => ({
      label: DAY_LABELS[i],
      scheduled: b.scheduled,
      done: b.done,
      pct: b.scheduled ? Math.round((b.done / b.scheduled) * 100) : 0,
    }));
  }

  function activityHeatmap(weeks) {
    const days = weeks * 7;
    const cells = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = daysAgo(i);
      const key = toKey(d);
      const scheduled = habits.filter((h) => isScheduled(h, d) && h.createdAt <= key);
      const done = scheduled.filter((h) => isDone(h, key)).length;
      cells.push({
        date: key,
        pct: scheduled.length ? done / scheduled.length : null,
      });
    }
    return cells;
  }

  function heatmapLevel(pct) {
    if (pct === null) return 0;
    if (pct <= 0) return 0;
    if (pct < 0.4) return 1;
    if (pct < 0.7) return 2;
    if (pct < 1) return 3;
    return 4;
  }

  /* ---------------------------------------------------------
     Rendering
  --------------------------------------------------------- */
  const $ = (sel) => document.querySelector(sel);
  const habitListEl = $("#habitList");
  const emptyStateEl = $("#emptyState");
  const weekGridEl = $("#weekGrid");
  const badgeGridEl = $("#badgeGrid");

  function greetingText() {
    const h = new Date().getHours();
    if (h < 5) return "Still up? 🌙";
    if (h < 12) return "Good morning ☀️";
    if (h < 17) return "Good afternoon 🌤️";
    if (h < 21) return "Good evening 🌆";
    return "Good night 🌙";
  }

  function renderHero() {
    $("#todayDate").textContent = new Date().toLocaleDateString(undefined, {
      weekday: "long", month: "long", day: "numeric",
    });
    $("#greeting").textContent = greetingText();

    const dayIndex = Math.floor(Date.now() / 86400000) % QUOTES.length;
    $("#quote").textContent = `"${QUOTES[dayIndex]}"`;

    const scheduled = scheduledToday();
    const done = doneTodayCount();
    const pct = scheduled.length ? Math.round((done / scheduled.length) * 100) : 0;

    const circumference = 326.7;
    const offset = circumference - (pct / 100) * circumference;
    $("#ringFg").style.strokeDashoffset = offset;
    $("#ringPercent").textContent = `${pct}%`;

    const ringFg = $("#ringFg");
    const ringWrap = $("#ringWrap");
    if (pct >= 100 && scheduled.length > 0) {
      ringFg.style.stroke = "#35d0a3";
      ringWrap.classList.add("complete");
    } else {
      ringFg.style.stroke = "#7c5cff";
      ringWrap.classList.remove("complete");
    }

    maybeCelebrate(pct, scheduled.length);
  }

  function renderStats() {
    $("#statStreak").textContent = bestStreak();
    $("#statDone").textContent = `${doneTodayCount()}/${scheduledToday().length}`;
    $("#statTotal").textContent = totalCheckins();
    $("#statPerfect").textContent = perfectDaysCount();
  }

  function renderHabitList() {
    habitListEl.innerHTML = "";
    if (habits.length === 0) {
      emptyStateEl.hidden = false;
      return;
    }
    emptyStateEl.hidden = true;

    const now = new Date();
    const key = todayKey();

    habits.forEach((h) => {
      const scheduled = isScheduled(h, now);
      const done = isDone(h, key);
      const missed = isMissed(h, key);
      const streak = currentStreak(h);
      const justCompleted = h.id === celebrateHabitId;

      const card = document.createElement("div");
      card.className = `habit-card card ${justCompleted ? "just-completed" : ""}`;
      card.style.opacity = scheduled ? "1" : "0.55";
      card.style.setProperty("--glow", `${h.color}73`);

      const dotsHtml = Array.from({ length: 7 }).map((_, i) => {
        const d = daysAgo(6 - i);
        const dKey = toKey(d);
        const dotDone = isDone(h, dKey);
        const dotMissed = isMissed(h, dKey);
        const isToday = dKey === key;
        const dimScheduled = !isScheduled(h, d);
        return `<button type="button" class="habit-dot ${dotDone ? "filled" : ""} ${dotMissed ? "missed" : ""} ${isToday ? "today-outline" : ""} ${dimScheduled ? "unscheduled" : ""}" data-dot-toggle="${h.id}" data-dot-date="${dKey}" title="${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}" aria-label="Cycle ${dKey}"></button>`;
      }).join("");

      card.innerHTML = `
        <div class="habit-emoji" style="background:${h.color}22;color:${h.color}">${h.emoji}</div>
        <div class="habit-info">
          <p class="habit-name">${escapeHtml(h.name)}</p>
          <div class="habit-meta">
            ${streak > 0 ? `<span class="${streak >= 3 ? "streak-hot" : ""}">🔥 ${streak} day${streak === 1 ? "" : "s"}</span>` : `<span>${scheduled ? "Let's start today" : "Not scheduled today"}</span>`}
          </div>
          <div class="habit-dots">${dotsHtml}</div>
        </div>
        <button class="habit-icon-btn" data-stats="${h.id}" aria-label="View stats">📊</button>
        <button class="habit-icon-btn" data-edit="${h.id}" aria-label="Edit habit">✎</button>
        <button class="check-btn ${done ? "done" : ""} ${missed ? "missed" : ""} ${justCompleted ? "just-completed" : ""}" data-toggle="${h.id}" ${scheduled ? "" : "disabled"} aria-label="${done ? "Mark as missed" : missed ? "Clear status" : "Mark done"}">
          ${done ? "✓" : missed ? "✕" : ""}
        </button>
      `;
      habitListEl.appendChild(card);
    });

    habitListEl.querySelectorAll("[data-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => toggleHabit(btn.dataset.toggle));
    });
    habitListEl.querySelectorAll("[data-edit]").forEach((btn) => {
      btn.addEventListener("click", () => openModal(btn.dataset.edit));
    });
    habitListEl.querySelectorAll("[data-stats]").forEach((btn) => {
      btn.addEventListener("click", () => openStatsModal(btn.dataset.stats));
    });
    habitListEl.querySelectorAll("[data-dot-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => toggleHabitDate(btn.dataset.dotToggle, btn.dataset.dotDate));
    });
  }

  function renderWeek() {
    weekGridEl.innerHTML = "";
    const now = new Date();
    const key = todayKey();
    const monday = new Date(now);
    monday.setDate(now.getDate() - dayOfWeek(now));

    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      const dKey = toKey(d);
      const isToday = dKey === key;
      const isFuture = d > new Date();

      const scheduled = habits.filter((h) => isScheduled(h, d) && h.createdAt <= dKey);
      const doneCount = scheduled.filter((h) => isDone(h, dKey)).length;
      const pct = scheduled.length ? doneCount / scheduled.length : 0;

      const col = document.createElement("div");
      col.className = "week-col";
      let bg = "var(--border)";
      if (!isFuture && scheduled.length) {
        if (pct >= 1) bg = "#35d0a3";
        else if (pct >= 0.5) bg = "#9be8cf";
        else if (pct > 0) bg = "#d8f3e8";
      }
      col.innerHTML = `
        <span class="week-day-label">${DAY_LABELS[i]}</span>
        <div class="week-cell ${isToday ? "today" : ""}" style="background:${bg}" title="${DAY_NAMES[i]}: ${doneCount}/${scheduled.length}"></div>
      `;
      weekGridEl.appendChild(col);
    }
  }

  function renderBadges() {
    const maxEver = load(MAX_STREAK_KEY, 0);
    const currentBest = bestStreak();
    const effectiveMax = Math.max(maxEver, currentBest);
    if (effectiveMax > maxEver) save(MAX_STREAK_KEY, effectiveMax);

    // First run after this feature shipped: mark whatever's already unlocked
    // as "seen" so existing streaks don't all fire the celebration at once.
    if (seenBadges === null) {
      seenBadges = {};
      BADGES.forEach((b) => { if (effectiveMax >= b.days) seenBadges[b.id] = true; });
      save(SEEN_BADGES_KEY, seenBadges);
    }

    const newlyUnlocked = [];
    badgeGridEl.innerHTML = "";
    BADGES.forEach((b) => {
      const unlocked = effectiveMax >= b.days;
      const isNew = unlocked && !seenBadges[b.id];
      if (isNew) {
        seenBadges[b.id] = true;
        newlyUnlocked.push(b);
      }
      const el = document.createElement("div");
      el.className = `badge ${unlocked ? "unlocked" : ""} ${isNew ? "badge-unlock-flash" : ""}`;
      el.innerHTML = `<span class="badge-icon">${b.icon}</span><span class="badge-name">${b.name}</span>`;
      badgeGridEl.appendChild(el);
    });

    if (newlyUnlocked.length) {
      save(SEEN_BADGES_KEY, seenBadges);
      newlyUnlocked.forEach((b) => showToast(`🏆 New badge unlocked: ${b.name}!`));
      fireConfetti(90);
    }
  }

  const TODO_EXPIRY_MS = 24 * 60 * 60 * 1000;

  function purgeExpiredTodos() {
    const now = Date.now();
    const before = todos.length;
    todos = todos.filter((t) => {
      const expired = t.done && t.completedAt && now - t.completedAt > TODO_EXPIRY_MS;
      if (expired) deletedTodoIds[t.id] = now;
      return !expired;
    });
    if (todos.length !== before) {
      save(TODOS_KEY, todos);
      save(DELETED_TODOS_KEY, deletedTodoIds);
      scheduleSync();
    }
  }

  function renderTodos() {
    purgeExpiredTodos();
    const listEl = $("#todoList");
    const emptyEl = $("#todoEmptyState");
    const countEl = $("#todoCount");

    const remaining = todos.filter((t) => !t.done).length;
    countEl.textContent = todos.length ? `${remaining} remaining` : "";

    if (todos.length === 0) {
      listEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    const sorted = [...todos].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

    listEl.innerHTML = sorted.map((t) => {
      let hint = "";
      if (t.done && t.completedAt) {
        const hoursLeft = Math.max(0, Math.ceil((TODO_EXPIRY_MS - (Date.now() - t.completedAt)) / 3600000));
        hint = `<span class="todo-expiry">clears in ${hoursLeft}h</span>`;
      }
      const justCompleted = t.id === celebrateTodoId;
      return `
      <div class="todo-item card ${t.done ? "done" : ""} ${justCompleted ? "just-completed" : ""}">
        <button class="todo-check ${t.done ? "done" : ""} ${justCompleted ? "just-completed" : ""}" data-todo-toggle="${t.id}" aria-label="Toggle to-do">${t.done ? "✓" : ""}</button>
        <span class="todo-text">${escapeHtml(t.text)}</span>
        ${hint}
        <button class="todo-delete" data-todo-delete="${t.id}" aria-label="Delete to-do">✕</button>
      </div>
    `;
    }).join("");

    listEl.querySelectorAll("[data-todo-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => toggleTodo(btn.dataset.todoToggle));
    });
    listEl.querySelectorAll("[data-todo-delete]").forEach((btn) => {
      btn.addEventListener("click", () => deleteTodo(btn.dataset.todoDelete));
    });
  }

  function toggleTodo(id) {
    const t = todos.find((x) => x.id === id);
    if (!t) return;
    const prevCompletedAt = t.completedAt;
    t.done = !t.done;
    t.completedAt = t.done ? Date.now() : null;
    t.updatedAt = Date.now();

    // Date the completion for the check-ins time series: completing logs
    // against today, un-checking removes it from the day it was completed.
    const logDay = t.done ? todayKey() : toKey(new Date(prevCompletedAt || Date.now()));
    const nextCount = Math.max(0, (todoLog[logDay] || 0) + (t.done ? 1 : -1));
    if (nextCount === 0) delete todoLog[logDay]; else todoLog[logDay] = nextCount;
    save(TODO_LOG_KEY, todoLog);

    // Completing adds to the lifetime tally; un-checking is an undo so it
    // rolls back. Deleting or auto-expiring a done item leaves the tally alone.
    todoCompletions = Math.max(0, todoCompletions + (t.done ? 1 : -1));
    save(TODO_COMPLETIONS_KEY, todoCompletions);

    save(TODOS_KEY, todos);

    if (t.done) celebrateTodoId = id;
    renderTodos();
    celebrateTodoId = null;

    renderStats();
    scheduleSync();
    if (t.done) {
      fireConfetti(50);
      showToast(praiseForTodo());
    }
  }

  function deleteTodo(id) {
    todos = todos.filter((x) => x.id !== id);
    deletedTodoIds[id] = Date.now();
    save(TODOS_KEY, todos);
    save(DELETED_TODOS_KEY, deletedTodoIds);
    renderTodos();
    scheduleSync();
  }

  $("#todoForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#todoInput");
    const text = input.value.trim();
    if (!text) return;
    todos.push({
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      text,
      done: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    save(TODOS_KEY, todos);
    input.value = "";
    renderTodos();
    scheduleSync();
  });

  function renderAll() {
    renderHero();
    renderStats();
    renderComingUp();
    renderHabitList();
    renderDaily();
    renderTodos();
    renderWeek();
    renderBadges();
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  /* ---------------------------------------------------------
     Actions
  --------------------------------------------------------- */
  function toggleHabit(id) {
    toggleHabitDate(id, todayKey());
  }

  // Cycles a day through three states on each click: untouched -> done (✓) ->
  // explicitly missed (✕) -> back to untouched. "Missed" exists purely so you
  // can consciously log "I didn't do this" instead of leaving it ambiguous —
  // it counts identically to "untouched" everywhere else (streaks, stats,
  // analytics all already only recognize the literal `true` done state).
  function toggleHabitDate(id, dateKey) {
    const h = habits.find((x) => x.id === id);
    if (!h) return;
    if (dateKey > todayKey()) return; // can't mark future days

    let justCompleted = false;
    if (h.log[dateKey] === true) {
      h.log[dateKey] = "missed";
    } else if (h.log[dateKey] === "missed") {
      delete h.log[dateKey];
    } else {
      h.log[dateKey] = true;
      justCompleted = true;
    }
    save(STORAGE_KEY, habits);

    const celebrateToday = justCompleted && dateKey === todayKey();
    if (celebrateToday) celebrateHabitId = id;
    renderAll();
    celebrateHabitId = null;

    scheduleSync();
    if (celebrateToday) {
      fireConfetti(50);
      showToast(praiseForStreak(currentStreak(h)));
    }
  }

  // Small queue so a habit-praise toast, an "all done" toast, and a badge
  // unlock toast triggered in the same tick show one after another instead of
  // clobbering each other.
  let toastQueue = [];
  let toastShowing = false;

  function showToast(msg) {
    if (toastQueue.length >= 4) return; // avoid pile-ups from rapid taps
    toastQueue.push(msg);
    processToastQueue();
  }

  function processToastQueue() {
    if (toastShowing || toastQueue.length === 0) return;
    toastShowing = true;
    const msg = toastQueue.shift();
    const t = $("#toast");
    t.textContent = msg;
    t.classList.add("show");
    setTimeout(() => {
      t.classList.remove("show");
      setTimeout(() => {
        toastShowing = false;
        processToastQueue();
      }, 300);
    }, 2000);
  }

  function maybeCelebrate(pct, scheduledCount) {
    if (pct < 100 || scheduledCount === 0) return;
    const celebrated = load(CELEBRATED_KEY, {});
    const key = todayKey();
    if (celebrated[key]) return;
    celebrated[key] = true;
    save(CELEBRATED_KEY, celebrated);
    fireConfetti(140);
    showToast("🎉 All habits done for today. Amazing work!");
  }

  /* ---------------------------------------------------------
     Modal
  --------------------------------------------------------- */
  const overlay = $("#modalOverlay");
  const form = $("#habitForm");
  let editingId = null;
  let selectedEmoji = EMOJIS[0];
  let selectedColor = COLORS[0];
  let selectedDays = [0, 1, 2, 3, 4, 5, 6];
  let selectedFrequency = "weekly"; // "weekly" | "monthly"
  let selectedMonthDays = [1];

  function buildEmojiPicker() {
    const el = $("#emojiPicker");
    el.innerHTML = EMOJIS.map((e) => `<button type="button" class="emoji-opt" data-emoji="${e}">${e}</button>`).join("");
    el.querySelectorAll(".emoji-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedEmoji = btn.dataset.emoji;
        syncEmojiPicker();
      });
    });
  }
  function syncEmojiPicker() {
    $("#emojiPicker").querySelectorAll(".emoji-opt").forEach((b) => {
      b.classList.toggle("selected", b.dataset.emoji === selectedEmoji);
    });
  }

  function buildColorPicker() {
    const el = $("#colorPicker");
    el.innerHTML = COLORS.map((c) => `<button type="button" class="color-opt" data-color="${c}" style="background:${c};border-color:${c}"></button>`).join("");
    el.querySelectorAll(".color-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedColor = btn.dataset.color;
        syncColorPicker();
      });
    });
  }
  function syncColorPicker() {
    $("#colorPicker").querySelectorAll(".color-opt").forEach((b) => {
      b.classList.toggle("selected", b.dataset.color === selectedColor);
    });
  }

  function buildDayPicker() {
    const el = $("#dayPicker");
    el.innerHTML = DAY_LABELS.map((l, i) => `<button type="button" class="day-opt" data-day="${i}">${l}</button>`).join("");
    el.querySelectorAll(".day-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const day = Number(btn.dataset.day);
        if (selectedDays.includes(day)) {
          selectedDays = selectedDays.filter((d) => d !== day);
        } else {
          selectedDays.push(day);
        }
        syncDayPicker();
      });
    });
  }
  function syncDayPicker() {
    $("#dayPicker").querySelectorAll(".day-opt").forEach((b) => {
      b.classList.toggle("selected", selectedDays.includes(Number(b.dataset.day)));
    });
  }

  function buildMonthDayPicker() {
    const el = $("#monthDayPicker");
    el.innerHTML = Array.from({ length: 31 }).map((_, i) => {
      const day = i + 1;
      return `<button type="button" class="month-day-opt" data-month-day="${day}">${day}</button>`;
    }).join("");
    el.querySelectorAll(".month-day-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const day = Number(btn.dataset.monthDay);
        if (selectedMonthDays.includes(day)) {
          selectedMonthDays = selectedMonthDays.filter((d) => d !== day);
        } else {
          selectedMonthDays.push(day);
        }
        syncMonthDayPicker();
      });
    });
  }
  function syncMonthDayPicker() {
    $("#monthDayPicker").querySelectorAll(".month-day-opt").forEach((b) => {
      b.classList.toggle("selected", selectedMonthDays.includes(Number(b.dataset.monthDay)));
    });
  }

  function syncFreqToggle() {
    $("#freqToggle").querySelectorAll(".freq-opt").forEach((b) => {
      b.classList.toggle("selected", b.dataset.freq === selectedFrequency);
    });
    $("#weeklyField").hidden = selectedFrequency !== "weekly";
    $("#monthlyField").hidden = selectedFrequency !== "monthly";
  }

  $("#freqToggle").querySelectorAll(".freq-opt").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedFrequency = btn.dataset.freq;
      syncFreqToggle();
    });
  });

  $("#presetOnce").addEventListener("click", () => {
    selectedMonthDays = [1];
    syncMonthDayPicker();
  });
  $("#presetTwice").addEventListener("click", () => {
    selectedMonthDays = [1, 15];
    syncMonthDayPicker();
  });

  function openModal(id) {
    editingId = id || null;
    const h = id ? habits.find((x) => x.id === id) : null;

    $("#modalTitle").textContent = h ? "Edit habit" : "New habit";
    $("#habitName").value = h ? h.name : "";
    selectedEmoji = h ? h.emoji : EMOJIS[Math.floor(Math.random() * EMOJIS.length)];
    selectedColor = h ? h.color : COLORS[habits.length % COLORS.length];
    selectedFrequency = h && h.frequency === "monthly" ? "monthly" : "weekly";
    selectedDays = h && h.days && h.days.length ? [...h.days] : [0, 1, 2, 3, 4, 5, 6];
    selectedMonthDays = h && h.monthDays && h.monthDays.length ? [...h.monthDays] : [1];
    $("#deleteHabitBtn").hidden = !h;

    syncEmojiPicker();
    syncColorPicker();
    syncFreqToggle();
    syncDayPicker();
    syncMonthDayPicker();

    overlay.hidden = false;
    setTimeout(() => $("#habitName").focus(), 50);
  }

  function closeModal() {
    overlay.hidden = true;
    editingId = null;
    form.reset();
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("#habitName").value.trim();
    if (!name) return;
    if (selectedFrequency === "weekly" && selectedDays.length === 0) {
      showToast("Pick at least one day");
      return;
    }
    if (selectedFrequency === "monthly" && selectedMonthDays.length === 0) {
      showToast("Pick at least one day of the month");
      return;
    }

    const days = selectedFrequency === "weekly" ? [...selectedDays] : [];
    const monthDays = selectedFrequency === "monthly" ? [...selectedMonthDays] : [];

    if (editingId) {
      const h = habits.find((x) => x.id === editingId);
      h.name = name;
      h.emoji = selectedEmoji;
      h.color = selectedColor;
      h.frequency = selectedFrequency;
      h.days = days;
      h.monthDays = monthDays;
      h.updatedAt = Date.now();
    } else {
      habits.push({
        id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
        name,
        emoji: selectedEmoji,
        color: selectedColor,
        frequency: selectedFrequency,
        days,
        monthDays,
        createdAt: todayKey(),
        updatedAt: Date.now(),
        log: {},
      });
    }
    save(STORAGE_KEY, habits);
    closeModal();
    renderAll();
    scheduleSync();
  });

  $("#deleteHabitBtn").addEventListener("click", () => {
    if (!editingId) return;
    if (!confirm("Delete this habit? This can't be undone.")) return;
    habits = habits.filter((x) => x.id !== editingId);
    deletedIds[editingId] = Date.now();
    save(STORAGE_KEY, habits);
    save(DELETED_KEY, deletedIds);
    closeModal();
    renderAll();
    scheduleSync();
  });

  $("#cancelModalBtn").addEventListener("click", closeModal);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeModal(); });
  $("#addHabitBtn").addEventListener("click", () => openModal(null));

  /* ---------------------------------------------------------
     Habit Stats Modal (monthly view)
  --------------------------------------------------------- */
  const statsOverlay = $("#statsOverlay");
  let statsHabitId = null;
  let statsViewDate = new Date(); // any date within the viewed month

  function openStatsModal(id) {
    statsHabitId = id;
    statsViewDate = new Date();
    statsOverlay.hidden = false;
    renderStatsModal();
  }

  function closeStatsModal() {
    statsOverlay.hidden = true;
    statsHabitId = null;
  }

  function motivationLine(pct) {
    if (pct >= 90) return "Incredible consistency! 🔥";
    if (pct >= 70) return "Great momentum, keep going 💪";
    if (pct >= 40) return "You're building the habit — stay with it 🌱";
    if (pct > 0) return "Every check-in counts. Keep showing up ✨";
    return "This month is a fresh page — start today ✨";
  }

  function renderStatsModal() {
    const h = habits.find((x) => x.id === statsHabitId);
    if (!h) { closeStatsModal(); return; }

    $("#statsEmoji").textContent = h.emoji;
    $("#statsEmoji").style.background = `${h.color}22`;
    $("#statsEmoji").style.color = h.color;
    $("#statsName").textContent = h.name;

    const year = statsViewDate.getFullYear();
    const month = statsViewDate.getMonth();
    $("#statsMonthLabel").textContent = statsViewDate.toLocaleDateString(undefined, { month: "long", year: "numeric" });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const isCurrentMonth = year === today.getFullYear() && month === today.getMonth();
    $("#statsNextMonth").disabled = isCurrentMonth;

    // calendar grid
    const firstOfMonth = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const leadingBlanks = dayOfWeek(firstOfMonth);

    let cellsHtml = "";
    for (let i = 0; i < leadingBlanks; i++) {
      cellsHtml += `<div class="cal-cell empty"></div>`;
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day);
      const dKey = toKey(d);
      const isFuture = d > today;
      // Deliberately allow marking days before the habit was created in the
      // app — the real-world habit (e.g. "pay rent on the 1st") may predate
      // when you got around to adding it here, and you should still be able
      // to backfill that history. Only the future is off-limits.
      const done = isDone(h, dKey);
      const missed = isMissed(h, dKey);
      const scheduled = isScheduled(h, d);
      const isToday = dKey === todayKey();
      cellsHtml += `<button type="button" class="cal-cell ${done ? "done" : ""} ${missed ? "missed" : ""} ${!scheduled && !done && !missed ? "unscheduled" : ""} ${isToday ? "today" : ""}" data-cal-date="${dKey}" ${isFuture ? "disabled" : ""}>${day}</button>`;
    }
    $("#statsCalendar").innerHTML = cellsHtml;
    $("#statsCalendar").querySelectorAll("[data-cal-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleHabitDate(h.id, btn.dataset.calDate);
        renderStatsModal();
      });
    });

    const ms = monthStats(h, year, month);
    $("#statsMonthPct").textContent = `${ms.pct}%`;
    $("#statsMotivation").textContent = motivationLine(ms.pct);
    $("#statsCurrentStreak").textContent = currentStreak(h);
    $("#statsLongestStreak").textContent = longestStreakForHabit(h);
    $("#statsTotalDone").textContent = totalCheckinsForHabit(h);
  }

  $("#statsPrevMonth").addEventListener("click", () => {
    statsViewDate = new Date(statsViewDate.getFullYear(), statsViewDate.getMonth() - 1, 1);
    renderStatsModal();
  });
  $("#statsNextMonth").addEventListener("click", () => {
    statsViewDate = new Date(statsViewDate.getFullYear(), statsViewDate.getMonth() + 1, 1);
    renderStatsModal();
  });
  $("#statsCloseBtn").addEventListener("click", closeStatsModal);
  statsOverlay.addEventListener("click", (e) => { if (e.target === statsOverlay) closeStatsModal(); });

  /* ---------------------------------------------------------
     Analytics screen
  --------------------------------------------------------- */
  const analyticsScreen = $("#analyticsScreen");
  const HEATMAP_WEEKS = 16;

  function renderTrendChart() {
    const points = last30DaysCompletion();
    const svg = $("#trendChart");
    const w = 300;
    const h = 100;
    const pad = 6;

    const coords = points.map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const pct = p.pct === null ? 0 : p.pct;
      const y = pad + (1 - pct / 100) * (h - pad * 2);
      return { x, y, has: p.pct !== null };
    });

    const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const areaPath = `${linePath} L${w},${h} L0,${h} Z`;

    const dots = coords
      .map((c, i) => (points[i].pct !== null
        ? `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2.2" fill="#7c5cff" />`
        : ""))
      .join("");

    svg.innerHTML = `
      <defs>
        <linearGradient id="trendFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#7c5cff" stop-opacity="0.35" />
          <stop offset="100%" stop-color="#7c5cff" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#trendFill)" stroke="none" />
      <path d="${linePath}" fill="none" stroke="#7c5cff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      ${dots}
    `;
  }

  function renderHabitBars() {
    const rows = perHabitCompletion();
    const el = $("#habitBars");
    if (rows.length === 0) {
      el.innerHTML = `<p class="sync-hint">No habits yet.</p>`;
      return;
    }
    el.innerHTML = rows.map((r) => `
      <div class="habit-bar-row">
        <div class="habit-bar-top">
          <span class="habit-bar-name">${r.habit.emoji} ${escapeHtml(r.habit.name)}</span>
          <span class="habit-bar-pct">${r.pct}%</span>
        </div>
        <div class="habit-bar-track">
          <div class="habit-bar-fill" style="width:${r.pct}%;background:${r.habit.color}"></div>
        </div>
      </div>
    `).join("");
  }

  function renderDowChart() {
    const buckets = dayOfWeekPerformance();
    const el = $("#dowChart");
    el.innerHTML = buckets.map((b) => `
      <div class="dow-col">
        <div class="dow-bar-track"><div class="dow-bar" style="height:${Math.max(b.pct, b.scheduled ? 4 : 0)}%" title="${b.label}: ${b.pct}% (${b.done}/${b.scheduled})"></div></div>
        <span class="dow-label">${b.label}</span>
      </div>
    `).join("");
  }

  function renderHeatmap() {
    const cells = activityHeatmap(HEATMAP_WEEKS);
    const el = $("#heatmapGrid");
    el.innerHTML = cells.map((c) => {
      const level = heatmapLevel(c.pct);
      const pctLabel = c.pct === null ? "no habits scheduled" : `${Math.round(c.pct * 100)}% done`;
      return `<div class="heatmap-cell level-${level}" title="${c.date}: ${pctLabel}"></div>`;
    }).join("");
  }

  // ---- Total check-ins chart ------------------------------------------
  let cumRange = 30;
  let cumPoints = [];
  let cumActive = -1;
  const CUM_W = 300;
  const CUM_H = 120;
  const CUM_PAD = 8;

  function fmtDay(key, withYear) {
    return parseKey(key).toLocaleDateString(undefined, withYear
      ? { month: "short", day: "numeric", year: "numeric" }
      : { month: "short", day: "numeric" });
  }

  function cumGeometry() {
    const totals = cumPoints.map((p) => p.total);
    let lo = Math.min(...totals);
    let hi = Math.max(...totals);
    if (hi === lo) { lo -= 1; hi += 1; }
    const padV = (hi - lo) * 0.08;
    lo -= padV; hi += padV;
    const n = cumPoints.length;
    const x = (i) => (n === 1 ? CUM_W : (i / (n - 1)) * CUM_W);
    const y = (v) => CUM_PAD + (1 - (v - lo) / (hi - lo)) * (CUM_H - CUM_PAD * 2);
    return { x, y, lo, hi };
  }

  function setCumReadout(i) {
    const p = cumPoints[i];
    const isLatest = i === cumPoints.length - 1;
    $("#cumValue").textContent = p.total;
    $("#cumSub").textContent = isLatest && cumActive < 0
      ? `Today · +${p.daily} today`
      : `${fmtDay(p.date)} · +${p.daily} that day`;
    const g = cumGeometry();
    const xPct = (g.x(i) / CUM_W) * 100;
    const yPct = (g.y(p.total) / CUM_H) * 100;
    const cross = $("#cumCross");
    const dot = $("#cumDot");
    cross.style.left = `${xPct}%`;
    dot.style.left = `${xPct}%`;
    dot.style.top = `${yPct}%`;
    cross.hidden = false;
    dot.hidden = false;
  }

  function renderCumulative() {
    cumPoints = cumulativeCheckins(cumRange);
    cumActive = -1;
    const g = cumGeometry();
    const n = cumPoints.length;

    const line = cumPoints
      .map((p, i) => `${i === 0 ? "M" : "L"}${g.x(i).toFixed(2)},${g.y(p.total).toFixed(2)}`)
      .join(" ");
    const area = `${line} L${CUM_W},${CUM_H} L0,${CUM_H} Z`;
    $("#cumSvg").innerHTML = `
      <defs>
        <linearGradient id="cumFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#7c5cff" stop-opacity="0.18" />
          <stop offset="100%" stop-color="#7c5cff" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      <path d="${area}" fill="url(#cumFill)" stroke="none" />
      <path d="${line}" fill="none" stroke="#7c5cff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
    `;

    $("#cumYMax").textContent = Math.round(g.hi);
    $("#cumYMin").textContent = Math.max(0, Math.round(g.lo));
    $("#cumX0").textContent = fmtDay(cumPoints[0].date);
    $("#cumX1").textContent = n > 2 ? fmtDay(cumPoints[Math.floor((n - 1) / 2)].date) : "";
    $("#cumX2").textContent = "Today";

    document.querySelectorAll("#cumRange .seg-btn").forEach((b) => {
      const on = String(b.dataset.range) === String(cumRange);
      b.classList.toggle("selected", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });

    const first = cumPoints[0].total - cumPoints[0].daily;
    const last = cumPoints[n - 1].total;
    $("#cumPlot").setAttribute(
      "aria-label",
      `Total check-ins rose from ${first} to ${last} over ${n} days. Use left and right arrow keys to read each day.`
    );
    setCumReadout(n - 1);

    // Stats tiles + next-milestone progress
    const s = checkinSummary();
    $("#cumLast7").textContent = s.last7;
    const diff = s.last7 - s.prev7;
    $("#cumLast7Delta").textContent = diff === 0
      ? "same as the 7 days before"
      : `${diff > 0 ? "▲" : "▼"} ${Math.abs(diff)} vs the 7 days before`;
    $("#cumAvg").textContent = s.avg30 >= 10 ? Math.round(s.avg30) : (Math.round(s.avg30 * 10) / 10);
    $("#cumActive").textContent = `${s.activeDays}/30`;

    if (s.next) {
      const span = s.next - s.prevMilestone;
      const pct = Math.max(0, Math.min(100, ((s.total - s.prevMilestone) / span) * 100));
      $("#cumMilestoneText").textContent = s.etaDays !== null
        ? `${s.remaining} more to reach ${s.next} — about ${s.etaDays} day${s.etaDays === 1 ? "" : "s"} at your 30-day pace`
        : `${s.remaining} more to reach ${s.next} — check something off to get moving`;
      $("#cumMilestoneFill").style.width = `${pct}%`;
    } else {
      $("#cumMilestoneText").textContent = "Every milestone cleared. Legendary.";
      $("#cumMilestoneFill").style.width = "100%";
    }
  }

  function cumIndexFromEvent(e) {
    const rect = $("#cumPlot").getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    return Math.round(frac * (cumPoints.length - 1));
  }

  (function wireCumulative() {
    const plot = $("#cumPlot");
    plot.addEventListener("pointermove", (e) => { cumActive = cumIndexFromEvent(e); setCumReadout(cumActive); });
    plot.addEventListener("pointerdown", (e) => { cumActive = cumIndexFromEvent(e); setCumReadout(cumActive); });
    plot.addEventListener("pointerleave", () => { cumActive = -1; setCumReadout(cumPoints.length - 1); });
    plot.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const cur = cumActive < 0 ? cumPoints.length - 1 : cumActive;
      cumActive = Math.min(cumPoints.length - 1, Math.max(0, cur + (e.key === "ArrowRight" ? 1 : -1)));
      setCumReadout(cumActive);
    });
    plot.addEventListener("blur", () => { cumActive = -1; setCumReadout(cumPoints.length - 1); });
    document.querySelectorAll("#cumRange .seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        cumRange = b.dataset.range === "all" ? "all" : Number(b.dataset.range);
        renderCumulative();
      });
    });
  })();

  function renderAnalytics() {
    const hasHabits = habits.length > 0;
    $("#analyticsEmpty").hidden = hasHabits;
    $("#analyticsContent").hidden = !hasHabits;
    if (!hasHabits) return;

    $("#anaTotalHabits").textContent = habits.length;
    $("#anaTotalCheckins").textContent = totalCheckins();
    $("#anaLongestStreak").textContent = longestStreakEver();
    $("#anaAvg30").textContent = `${avgCompletionLastNDays(30)}%`;

    renderCumulative();
    renderTrendChart();
    renderHabitBars();
    renderDowChart();
    renderHeatmap();
  }

  $("#analyticsToggle").addEventListener("click", () => {
    analyticsScreen.hidden = false;
    renderAnalytics();
  });
  $("#analyticsBackBtn").addEventListener("click", () => { analyticsScreen.hidden = true; });

  /* ---------------------------------------------------------
     Daily to-dos — a lightweight list that resets every morning.
     Not habits: no streaks, schedules or stats. Each tick is a check-in.
     dailyDone is { "YYYY-MM-DD": { id: ±timestamp } }: positive = ticked,
     negative = un-ticked later, so devices can merge by "latest change wins".
  --------------------------------------------------------- */
  let celebrateDailyId = null;

  const isDailyTicked = (id, day) => ((dailyDone[day] || {})[id] || 0) > 0;

  function dailyCountsByDate() {
    const out = {};
    for (const [day, ids] of Object.entries(dailyDone)) {
      const n = Object.values(ids).filter((ts) => ts > 0).length;
      if (n) out[day] = n;
    }
    return out;
  }

  // Lifetime ticks. Removing a daily to-do never takes its past ticks away.
  function dailyDoneCount() {
    return Object.values(dailyCountsByDate()).reduce((a, b) => a + b, 0);
  }

  function saveDaily() {
    save(DAILY_TODOS_KEY, dailyTodos);
    save(DELETED_DAILY_KEY, deletedDailyIds);
    save(DAILY_DONE_KEY, dailyDone);
  }

  function renderDaily() {
    const list = $("#dailyList");
    const empty = $("#dailyEmpty");
    const countEl = $("#dailyCount");
    if (dailyTodos.length === 0) {
      list.innerHTML = "";
      empty.hidden = false;
      countEl.textContent = "";
      return;
    }
    empty.hidden = true;

    const today = todayKey();
    const done = dailyTodos.filter((t) => isDailyTicked(t.id, today)).length;
    countEl.textContent = done === dailyTodos.length ? "All done today ✓" : `${done}/${dailyTodos.length} today`;

    const sorted = [...dailyTodos].sort((a, b) =>
      (isDailyTicked(a.id, today) ? 1 : 0) - (isDailyTicked(b.id, today) ? 1 : 0)
      || (a.createdAt || 0) - (b.createdAt || 0));

    list.innerHTML = sorted.map((t) => {
      const ticked = isDailyTicked(t.id, today);
      const just = t.id === celebrateDailyId;
      return `
      <div class="todo-item card ${ticked ? "done" : ""} ${just ? "just-completed" : ""}">
        <button class="todo-check ${ticked ? "done" : ""} ${just ? "just-completed" : ""}" data-daily-toggle="${t.id}" aria-label="${ticked ? "Mark not done today" : "Mark done today"}">${ticked ? "✓" : ""}</button>
        <span class="todo-text">${escapeHtml(t.text)}</span>
        <button class="todo-delete" data-daily-delete="${t.id}" aria-label="Remove from daily list">✕</button>
      </div>`;
    }).join("");
  }

  function toggleDaily(id) {
    if (!dailyTodos.some((t) => t.id === id)) return;
    const today = todayKey();
    const day = dailyDone[today] || (dailyDone[today] = {});
    const wasTicked = isDailyTicked(id, today);
    day[id] = (wasTicked ? -1 : 1) * Date.now();
    saveDaily();

    if (!wasTicked) celebrateDailyId = id;
    renderDaily();
    celebrateDailyId = null;
    renderStats();
    scheduleSync();

    if (!wasTicked) {
      const allDone = dailyTodos.every((t) => isDailyTicked(t.id, today));
      if (allDone && dailyTodos.length > 1) {
        fireConfetti(90);
        showToast("🎉 Daily list cleared!");
      } else {
        fireConfetti(30);
      }
    }
  }

  function deleteDaily(id) {
    dailyTodos = dailyTodos.filter((t) => t.id !== id);
    deletedDailyIds[id] = Date.now();
    saveDaily();
    renderDaily();
    scheduleSync();
  }

  function addDaily(text) {
    const clean = (text || "").trim();
    if (!clean) return false;
    const now = Date.now();
    dailyTodos.push({
      id: crypto.randomUUID ? crypto.randomUUID() : String(now),
      text: clean,
      createdAt: now,
      updatedAt: now,
    });
    saveDaily();
    renderDaily();
    scheduleSync();
    return true;
  }

  (function wireDaily() {
    $("#dailyForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("#dailyInput");
      if (addDaily(input.value)) input.value = "";
    });
    // Rows are re-rendered often, so listen once on the container.
    $("#dailyList").addEventListener("click", (e) => {
      const tick = e.target.closest("[data-daily-toggle]");
      if (tick) { toggleDaily(tick.dataset.dailyToggle); return; }
      const del = e.target.closest("[data-daily-delete]");
      if (del) deleteDaily(del.dataset.dailyDelete);
    });
  })();

  /* ---------------------------------------------------------
     Remember — notes and important dates
  --------------------------------------------------------- */
  const MEMORY_KINDS = {
    birthday: { emoji: "🎂", label: "Birthday", repeat: "yearly", remind: 7 },
    anniversary: { emoji: "💍", label: "Anniversary", repeat: "yearly", remind: 14 },
    deadline: { emoji: "⏰", label: "Deadline", repeat: "once", remind: 30 },
    other: { emoji: "📌", label: "Other", repeat: "once", remind: 14 },
  };
  const MEMORY_EMOJIS = ["🎂", "💍", "⏰", "📌", "🛂", "🎁", "🏍️", "🅿️", "🔑", "💡", "🏠", "📞", "🧾", "💊", "🚗", "✈️", "🐶", "📍", "💼", "🎓", "📝"];
  const NOTE_DEFAULT_EMOJI = "📝";

  const rememberScreen = $("#rememberScreen");
  const memoryOverlay = $("#memoryOverlay");
  let rememberTab = "dates"; // "dates" | "notes"
  let rememberQuery = "";
  let memEditingId = null;
  let memType = "date"; // "date" | "note"
  let memKind = "birthday";
  let memRepeat = "yearly"; // "yearly" | "once"
  let memEmoji = MEMORY_KINDS.birthday.emoji;

  const startOfToday = () => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  };
  const daysBetween = (a, b) => Math.round((b - a) / 86400000);

  // Feb 29 in a non-leap year lands on Feb 28 instead of rolling into March.
  function occurrenceInYear(year, month1, day) {
    const d = new Date(year, month1 - 1, day);
    return d.getMonth() === month1 - 1 ? d : new Date(year, month1, 0);
  }

  // Everything the UI needs to know about one dated memory, relative to today:
  // the next time it happens, how many days away that is, and (for yearly
  // ones) how many years it will have been.
  function describeDate(m, today = startOfToday()) {
    const [y, mo, d] = m.date.split("-").map(Number);
    let when;
    if (m.repeat === "yearly") {
      when = occurrenceInYear(today.getFullYear(), mo, d);
      if (when < today) when = occurrenceInYear(today.getFullYear() + 1, mo, d);
    } else {
      when = new Date(y, mo - 1, d);
    }
    const days = daysBetween(today, when);
    const years = m.repeat === "yearly" ? when.getFullYear() - y : 0;
    return { when, days, years, overdue: m.repeat !== "yearly" && days < 0 && !m.done };
  }

  function countdownLabel(info, done) {
    if (done) return "Done";
    const n = info.days;
    if (n === 0) return "Today";
    if (n === 1) return "Tomorrow";
    if (n === -1) return "1 day overdue";
    if (n < 0) return `${-n} days overdue`;
    if (n < 60) return `in ${n} days`;
    if (n < 730) return `in ${Math.round(n / 30.44)} months`;
    return `in ${(n / 365.25).toFixed(1).replace(/\.0$/, "")} years`;
  }

  function yearsLabel(m, info) {
    if (m.repeat !== "yearly" || info.years < 1) return "";
    if (m.kind === "birthday") return `turning ${info.years}`;
    if (m.kind === "anniversary") return `${info.years} year${info.years === 1 ? "" : "s"}`;
    return "";
  }

  function chipClass(info, done) {
    if (done) return "done";
    if (info.overdue) return "overdue";
    if (info.days <= 0) return "today";
    if (info.days <= 7) return "soon";
    return "";
  }

  const dateMemories = () => memories.filter((m) => m.type === "date");

  // Dated items that deserve the dashboard's attention right now: overdue
  // deadlines, plus anything inside its own "show from N days before" window.
  function upcomingDates() {
    const today = startOfToday();
    return dateMemories()
      .map((m) => ({ m, info: describeDate(m, today) }))
      .filter(({ m, info }) => !m.done && (info.overdue || info.days <= (m.remindDays || 14)))
      .sort((a, b) => a.info.days - b.info.days);
  }

  function saveMemories() {
    save(MEMORIES_KEY, memories);
    save(DELETED_MEMORIES_KEY, deletedMemoryIds);
  }

  function dateRowHtml(m, info, { edit, actions }) {
    const when = info.when.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const yl = yearsLabel(m, info);
    const done = !!m.done;
    const hook = edit ? `data-memory-edit="${m.id}"` : `data-open-remember="1"`;
    const tick = actions && m.repeat !== "yearly"
      ? `<button type="button" class="memo-done-btn" data-memory-done="${m.id}" aria-label="${done ? "Mark as not done" : "Mark as done"}">${done ? "↺" : "✓"}</button>`
      : "";
    return `
      <div class="memo-row card ${done ? "is-done" : ""}" ${hook} role="button" tabindex="0">
        <div class="memo-emoji">${escapeHtml(m.emoji || "📌")}</div>
        <div class="memo-main">
          <p class="memo-title">${escapeHtml(m.title)}</p>
          <p class="memo-sub">${when}${yl ? ` · ${yl}` : ""}</p>
          ${edit && m.text ? `<p class="memo-detail">${escapeHtml(m.text)}</p>` : ""}
        </div>
        <span class="memo-chip ${chipClass(info, done)}">${countdownLabel(info, done)}</span>
        ${tick}
      </div>`;
  }

  function noteCardHtml(m) {
    const updated = new Date(m.updatedAt || m.createdAt || Date.now())
      .toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
    return `
      <div class="memo-note card" data-memory-edit="${m.id}" role="button" tabindex="0">
        <div class="memo-note-head">
          <span class="memo-emoji">${escapeHtml(m.emoji || NOTE_DEFAULT_EMOJI)}</span>
          <p class="memo-title">${escapeHtml(m.title)}</p>
          ${m.pinned ? `<span class="memo-pin" title="Pinned" aria-label="Pinned">★</span>` : ""}
        </div>
        ${m.text ? `<p class="memo-text">${escapeHtml(m.text)}</p>` : ""}
        <p class="memo-meta">Updated ${updated}</p>
      </div>`;
  }

  function matchesQuery(m) {
    if (!rememberQuery) return true;
    const q = rememberQuery.toLowerCase();
    return (m.title || "").toLowerCase().includes(q) || (m.text || "").toLowerCase().includes(q);
  }

  function renderComingUp() {
    const items = upcomingDates();
    $("#comingUp").hidden = items.length === 0;
    if (!items.length) return;
    $("#comingUpList").innerHTML = items
      .slice(0, 3)
      .map(({ m, info }) => dateRowHtml(m, info, { edit: false, actions: false }))
      .join("");
    $("#comingUpAll").textContent = items.length > 3 ? `See all (${items.length})` : "See all";
  }

  function renderRemember() {
    document.querySelectorAll("#rememberTabs .seg-btn").forEach((b) => {
      const on = b.dataset.tab === rememberTab;
      b.classList.toggle("selected", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });

    let html = "";
    if (rememberTab === "dates") {
      const today = startOfToday();
      const items = dateMemories().filter(matchesQuery).map((m) => ({ m, info: describeDate(m, today) }));
      const active = items.filter(({ m }) => !m.done).sort((a, b) => a.info.days - b.info.days);
      const done = items.filter(({ m }) => m.done).sort((a, b) => b.info.days - a.info.days);
      const section = (title, arr) => (arr.length
        ? `<h3 class="memo-section-title">${title}</h3>${arr.map(({ m, info }) => dateRowHtml(m, info, { edit: true, actions: true })).join("")}`
        : "");
      html = section("Overdue", active.filter((x) => x.info.overdue))
        + section("Upcoming", active.filter((x) => !x.info.overdue))
        + section("Done", done);
    } else {
      html = memories
        .filter((m) => m.type === "note" && matchesQuery(m))
        .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0))
        .map(noteCardHtml)
        .join("");
    }

    $("#rememberList").innerHTML = html;
    const empty = html === "";
    $("#rememberEmpty").hidden = !empty;
    if (empty) {
      const searching = rememberQuery !== "";
      $("#rememberEmptyTitle").textContent = searching
        ? "🔍 Nothing matches"
        : rememberTab === "dates" ? "📅 No dates yet" : "📝 No notes yet";
      $("#rememberEmptyText").textContent = searching
        ? "Try a different word."
        : rememberTab === "dates"
          ? "Add birthdays, anniversaries, renewals and deadlines — you'll get a heads-up on the dashboard."
          : "Jot down things you'd otherwise forget — like which floor your bike is parked on.";
    }
  }

  function openRemember(tab) {
    if (tab) rememberTab = tab;
    rememberScreen.hidden = false;
    renderRemember();
  }

  function toggleMemoryDone(id) {
    const m = memories.find((x) => x.id === id);
    if (!m) return;
    m.done = !m.done;
    m.updatedAt = Date.now();
    saveMemories();
    renderRemember();
    renderComingUp();
    scheduleSync();
    if (m.done) {
      fireConfetti(30);
      showToast("Ticked off ✅");
    }
  }

  // Once per day, on first open: a heads-up for anything happening today.
  function remindToday() {
    const today = todayKey();
    if (load(REMINDED_KEY, null) === today) return;
    const due = upcomingDates().filter(({ info }) => info.days === 0);
    if (!due.length) return;
    save(REMINDED_KEY, today);
    due.slice(0, 2).forEach(({ m }) => showToast(`${m.emoji || "📌"} Today: ${m.title}`));
    if (due.some(({ m }) => m.kind === "birthday" || m.kind === "anniversary")) fireConfetti(60);
  }

  /* ---- add / edit modal ---- */
  function buildMemoryEmojiPicker() {
    $("#memEmoji").innerHTML = MEMORY_EMOJIS
      .map((e) => `<button type="button" class="emoji-opt" data-emoji="${e}">${e}</button>`)
      .join("");
  }

  function syncMemoryForm() {
    $("#memTypeToggle").querySelectorAll("[data-mem-type]").forEach((b) => b.classList.toggle("selected", b.dataset.memType === memType));
    $("#memKind").querySelectorAll("[data-mem-kind]").forEach((b) => b.classList.toggle("selected", b.dataset.memKind === memKind));
    $("#memRepeat").querySelectorAll("[data-mem-repeat]").forEach((b) => b.classList.toggle("selected", b.dataset.memRepeat === memRepeat));
    $("#memEmoji").querySelectorAll(".emoji-opt").forEach((b) => b.classList.toggle("selected", b.dataset.emoji === memEmoji));
    $("#memDateFields").hidden = memType !== "date";
    $("#memPinnedField").hidden = memType !== "note";
    $("#memTitle").placeholder = memType === "note" ? "e.g. Bike parking spot" : "e.g. Passport renewal";
    $("#memText").placeholder = memType === "note"
      ? "e.g. Basement 2, near the lift, pillar B14"
      : "e.g. Book the slot 3 months ahead — documents in the blue folder";
    $("#memModalTitle").textContent = `${memEditingId ? "Edit" : "New"} ${memType === "note" ? "note" : "important date"}`;
  }

  function isDefaultMemoryEmoji(e) {
    return e === NOTE_DEFAULT_EMOJI || Object.values(MEMORY_KINDS).some((k) => k.emoji === e);
  }

  function openMemoryModal(id) {
    memEditingId = id || null;
    const m = id ? memories.find((x) => x.id === id) : null;
    memType = m ? m.type : rememberTab === "notes" ? "note" : "date";
    memKind = m && m.kind ? m.kind : "birthday";
    memRepeat = m && m.repeat ? m.repeat : MEMORY_KINDS[memKind].repeat;
    memEmoji = m ? (m.emoji || NOTE_DEFAULT_EMOJI) : memType === "note" ? NOTE_DEFAULT_EMOJI : MEMORY_KINDS[memKind].emoji;
    $("#memTitle").value = m ? m.title : "";
    $("#memDate").value = m && m.date ? m.date : "";
    $("#memRemind").value = String(m && m.remindDays ? m.remindDays : MEMORY_KINDS[memKind].remind);
    $("#memText").value = m ? (m.text || "") : "";
    $("#memPinned").checked = !!(m && m.pinned);
    $("#memDeleteBtn").hidden = !m;
    syncMemoryForm();
    memoryOverlay.hidden = false;
    setTimeout(() => $("#memTitle").focus(), 50);
  }

  function closeMemoryModal() {
    memoryOverlay.hidden = true;
    memEditingId = null;
  }

  function pickMemoryKind(kind) {
    memKind = kind;
    memRepeat = MEMORY_KINDS[kind].repeat;
    memEmoji = MEMORY_KINDS[kind].emoji;
    $("#memRemind").value = String(MEMORY_KINDS[kind].remind);
    syncMemoryForm();
  }

  function pickMemoryType(type) {
    if (type === memType) return;
    memType = type;
    if (isDefaultMemoryEmoji(memEmoji)) memEmoji = type === "note" ? NOTE_DEFAULT_EMOJI : MEMORY_KINDS[memKind].emoji;
    syncMemoryForm();
  }

  function submitMemory(e) {
    if (e && e.preventDefault) e.preventDefault();
    const title = $("#memTitle").value.trim();
    if (!title) { showToast("Give it a title"); return; }
    const fields = { type: memType, title, text: $("#memText").value.trim(), emoji: memEmoji, updatedAt: Date.now() };

    let date = null;
    if (memType === "date") {
      date = $("#memDate").value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { showToast("Pick a date"); return; }
      Object.assign(fields, { date, kind: memKind, repeat: memRepeat, remindDays: Number($("#memRemind").value) || 14, pinned: false });
    } else {
      fields.pinned = $("#memPinned").checked;
    }

    const existing = memEditingId ? memories.find((x) => x.id === memEditingId) : null;
    if (existing) {
      const dateChanged = memType === "date" && existing.date !== date;
      Object.assign(existing, fields);
      if (memType === "note") {
        ["date", "kind", "repeat", "remindDays", "done"].forEach((k) => { delete existing[k]; });
      } else if (dateChanged) {
        existing.done = false; // moved the date — it's a live item again
      }
    } else {
      memories.push({
        id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
        createdAt: Date.now(),
        done: false,
        ...fields,
      });
    }
    saveMemories();
    closeMemoryModal();
    renderRemember();
    renderComingUp();
    scheduleSync();
  }

  function deleteMemory() {
    if (!memEditingId) return;
    if (!confirm("Delete this? This can't be undone.")) return;
    memories = memories.filter((x) => x.id !== memEditingId);
    deletedMemoryIds[memEditingId] = Date.now();
    saveMemories();
    closeMemoryModal();
    renderRemember();
    renderComingUp();
    scheduleSync();
  }

  (function wireRemember() {
    buildMemoryEmojiPicker();
    $("#rememberToggle").addEventListener("click", () => openRemember());
    $("#rememberBackBtn").addEventListener("click", () => { rememberScreen.hidden = true; });
    $("#rememberAddBtn").addEventListener("click", () => openMemoryModal(null));
    $("#comingUpAll").addEventListener("click", () => openRemember("dates"));

    $("#rememberTabs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tab]");
      if (!b) return;
      rememberTab = b.dataset.tab;
      renderRemember();
    });
    $("#rememberSearch").addEventListener("input", (e) => {
      rememberQuery = e.target.value.trim();
      renderRemember();
    });

    // Rows are re-rendered often, so listen once on the containers.
    const activate = (e) => {
      const done = e.target.closest("[data-memory-done]");
      if (done) { e.stopPropagation(); toggleMemoryDone(done.dataset.memoryDone); return; }
      const edit = e.target.closest("[data-memory-edit]");
      if (edit) openMemoryModal(edit.dataset.memoryEdit);
    };
    $("#rememberList").addEventListener("click", activate);
    $("#rememberList").addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        if (e.target.closest("[data-memory-done]")) return;
        const edit = e.target.closest("[data-memory-edit]");
        if (edit) { e.preventDefault(); openMemoryModal(edit.dataset.memoryEdit); }
      }
    });
    $("#comingUpList").addEventListener("click", (e) => {
      if (e.target.closest("[data-open-remember]")) openRemember("dates");
    });

    $("#memTypeToggle").addEventListener("click", (e) => {
      const b = e.target.closest("[data-mem-type]");
      if (b) pickMemoryType(b.dataset.memType);
    });
    $("#memKind").addEventListener("click", (e) => {
      const b = e.target.closest("[data-mem-kind]");
      if (b) pickMemoryKind(b.dataset.memKind);
    });
    $("#memRepeat").addEventListener("click", (e) => {
      const b = e.target.closest("[data-mem-repeat]");
      if (b) { memRepeat = b.dataset.memRepeat; syncMemoryForm(); }
    });
    $("#memEmoji").addEventListener("click", (e) => {
      const b = e.target.closest("[data-emoji]");
      if (b) { memEmoji = b.dataset.emoji; syncMemoryForm(); }
    });
    $("#memoryForm").addEventListener("submit", submitMemory);
    $("#memDeleteBtn").addEventListener("click", deleteMemory);
    $("#memCancelBtn").addEventListener("click", closeMemoryModal);
    memoryOverlay.addEventListener("click", (e) => { if (e.target === memoryOverlay) closeMemoryModal(); });
  })();

  /* ---------------------------------------------------------
     Theme
  --------------------------------------------------------- */
  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    $("#themeToggle").textContent = theme === "dark" ? "☀️" : "🌙";
    save(THEME_KEY, theme);
  }
  $("#themeToggle").addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    applyTheme(current === "dark" ? "light" : "dark");
  });

  /* ---------------------------------------------------------
     Export / Import / Reset
  --------------------------------------------------------- */
  $("#exportBtn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ habits, todos, memories, dailyTodos, dailyDone, exportedAt: new Date().toISOString() }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `momentum-backup-${todayKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  $("#importInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (Array.isArray(data.habits)) {
          habits = data.habits;
          todos = Array.isArray(data.todos) ? data.todos : [];
          if (Array.isArray(data.memories)) {
            memories = data.memories;
            saveMemories();
          }
          if (Array.isArray(data.dailyTodos)) {
            dailyTodos = data.dailyTodos;
            dailyDone = data.dailyDone || {};
            saveDaily();
          }
          save(STORAGE_KEY, habits);
          save(TODOS_KEY, todos);
          renderAll();
          showToast("Import successful");
          scheduleSync();
        } else {
          showToast("Invalid file");
        }
      } catch {
        showToast("Couldn't read file");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  $("#resetBtn").addEventListener("click", () => {
    if (!confirm("This will permanently delete all habits, to-dos, and history. Continue?")) return;
    const now = Date.now();
    habits.forEach((h) => { deletedIds[h.id] = now; });
    todos.forEach((t) => { deletedTodoIds[t.id] = now; });
    habits = [];
    todos = [];
    save(STORAGE_KEY, habits);
    save(DELETED_KEY, deletedIds);
    save(TODOS_KEY, todos);
    save(DELETED_TODOS_KEY, deletedTodoIds);
    todoCompletions = 0;
    save(TODO_COMPLETIONS_KEY, todoCompletions);
    todoLog = {};
    save(TODO_LOG_KEY, todoLog);
    // Daily to-dos are to-dos too: wipe the list and its tick history.
    const wipedAt = Date.now();
    dailyTodos.forEach((t) => { deletedDailyIds[t.id] = wipedAt; });
    dailyTodos = [];
    dailyDone = {};
    saveDaily();
    // A deliberate wipe must beat the usual monotonic merge, otherwise the
    // remote tally would flow straight back in on the next sync.
    forceTodoCompletionsReset = true;
    removeKey(CELEBRATED_KEY);
    removeKey(MAX_STREAK_KEY);
    seenBadges = {};
    save(SEEN_BADGES_KEY, seenBadges);
    renderAll();
    scheduleSync();
  });

  /* ---------------------------------------------------------
     Confetti (lightweight, no dependencies)
  --------------------------------------------------------- */
  let confettiPieces = [];
  let confettiRunning = false;
  const CONFETTI_COLORS = ["#7c5cff", "#ff7ab6", "#35d0a3", "#ffb84c", "#4cc9ff"];

  function fireConfetti(count = 70) {
    const canvas = $("#confettiCanvas");
    if (!confettiRunning) {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    }
    canvas.style.display = "block";

    for (let i = 0; i < count; i++) {
      confettiPieces.push({
        x: Math.random() * canvas.width,
        y: -20 - Math.random() * canvas.height * 0.4,
        w: 6 + Math.random() * 6,
        h: 8 + Math.random() * 10,
        color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
        speedY: 2 + Math.random() * 3,
        speedX: -2 + Math.random() * 4,
        rot: Math.random() * 360,
        rotSpeed: -8 + Math.random() * 16,
      });
    }

    if (!confettiRunning) {
      confettiRunning = true;
      requestAnimationFrame(confettiTick);
    }
  }

  function confettiTick() {
    const canvas = $("#confettiCanvas");
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    confettiPieces.forEach((p) => {
      p.x += p.speedX;
      p.y += p.speedY;
      p.rot += p.rotSpeed;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate((p.rot * Math.PI) / 180);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    });

    confettiPieces = confettiPieces.filter((p) => p.y < canvas.height + 30);

    if (confettiPieces.length > 0) {
      requestAnimationFrame(confettiTick);
    } else {
      confettiRunning = false;
      canvas.style.display = "none";
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  /* ---------------------------------------------------------
     Cross-device sync (private GitHub Gist)
  --------------------------------------------------------- */
  const syncOverlay = $("#syncOverlay");
  const syncStatusEl = $("#syncStatus");
  let syncInFlight = false;
  let syncQueued = false;
  let syncDebounceTimer = null;

  function getToken() {
    return load(TOKEN_KEY, "");
  }

  // Each user syncs to their own private gist. The admin keeps using the
  // original gist for continuity; anyone else gets a fresh one created under
  // their own GitHub account the first time they connect, so two users' data
  // never lands in the same place.
  async function ensureSyncGistId(token) {
    const existing = load(SYNC_GIST_KEY, null);
    if (existing) return existing;
    const gistId = currentUser && currentUser.role === "admin" ? GIST_ID : await createPersonalSyncGist(token);
    save(SYNC_GIST_KEY, gistId);
    return gistId;
  }

  async function createPersonalSyncGist(token) {
    const empty = { habits: [], deletedIds: {}, todos: [], deletedTodoIds: {}, todoCompletions: 0, todoLog: {}, memories: [], deletedMemoryIds: {}, dailyTodos: [], deletedDailyIds: {}, dailyDone: {}, updatedAt: 0 };
    const res = await fetch("https://api.github.com/gists", {
      method: "POST",
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        description: "Momentum Habit Tracker data (private, do not share)",
        public: false,
        files: { [GIST_FILENAME]: { content: JSON.stringify(empty) } },
      }),
    });
    if (!res.ok) throw new Error(res.status === 401 ? "Invalid token" : `Couldn't create your private sync storage (${res.status})`);
    const gist = await res.json();
    return gist.id;
  }

  async function fetchRemote(token, gistId) {
    const res = await fetch(`https://api.github.com/gists/${gistId}`, {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
      },
    });
    if (!res.ok) throw new Error(res.status === 401 ? "Invalid token" : `GitHub error ${res.status}`);
    const gist = await res.json();
    const raw = gist.files && gist.files[GIST_FILENAME] && gist.files[GIST_FILENAME].content;
    const empty = { habits: [], deletedIds: {}, todos: [], deletedTodoIds: {}, todoCompletions: 0, todoLog: {}, memories: [], deletedMemoryIds: {}, dailyTodos: [], deletedDailyIds: {}, dailyDone: {}, updatedAt: 0 };
    if (!raw) return empty;
    try {
      const parsed = JSON.parse(raw);
      return {
        habits: Array.isArray(parsed.habits) ? parsed.habits : [],
        deletedIds: parsed.deletedIds || {},
        todos: Array.isArray(parsed.todos) ? parsed.todos : [],
        deletedTodoIds: parsed.deletedTodoIds || {},
        todoCompletions: parsed.todoCompletions || 0,
        todoLog: parsed.todoLog || {},
        memories: Array.isArray(parsed.memories) ? parsed.memories : [],
        deletedMemoryIds: parsed.deletedMemoryIds || {},
        dailyTodos: Array.isArray(parsed.dailyTodos) ? parsed.dailyTodos : [],
        deletedDailyIds: parsed.deletedDailyIds || {},
        dailyDone: parsed.dailyDone || {},
        updatedAt: parsed.updatedAt || 0,
      };
    } catch {
      return empty;
    }
  }

  async function pushRemote(token, gistId, data) {
    const res = await fetch(`https://api.github.com/gists/${gistId}`, {
      method: "PATCH",
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ files: { [GIST_FILENAME]: { content: JSON.stringify(data) } } }),
    });
    if (!res.ok) throw new Error(res.status === 401 ? "Invalid token" : `GitHub error ${res.status}`);
  }

  // Merges two data sets without ever losing a completed check-in:
  // habit logs are unioned, metadata conflicts resolved by most-recent edit,
  // and deletions propagate via timestamped tombstones.
  function mergeCountMaps(a, b) {
    const out = { ...b };
    for (const [k, v] of Object.entries(a)) out[k] = Math.max(out[k] || 0, v);
    return out;
  }

  // Notes/dates merge by id, newest edit wins, and deletions travel as
  // timestamped tombstones so a delete on one device sticks on the others.
  function mergeMemories(local, remote) {
    const deleted = mergeCountMaps(local.deletedMemoryIds || {}, remote.deletedMemoryIds || {});
    const byId = new Map();
    for (const m of remote.memories || []) byId.set(m.id, m);
    for (const m of local.memories || []) {
      const existing = byId.get(m.id);
      if (!existing || (m.updatedAt || 0) >= (existing.updatedAt || 0)) byId.set(m.id, m);
    }
    const kept = [...byId.values()].filter((m) => !deleted[m.id] || deleted[m.id] < (m.updatedAt || 0));
    return { memories: kept, deletedMemoryIds: deleted };
  }

  // Daily to-do ticks merge per (day, item): whichever side changed it last
  // wins, so un-ticking on one device sticks on the others.
  function mergeDailyDone(a, b) {
    const out = {};
    for (const src of [b || {}, a || {}]) {
      for (const [day, ids] of Object.entries(src)) {
        const slot = out[day] || (out[day] = {});
        for (const [id, ts] of Object.entries(ids)) {
          if (slot[id] === undefined || Math.abs(ts) >= Math.abs(slot[id])) slot[id] = ts;
        }
      }
    }
    return out;
  }

  function mergeDaily(local, remote) {
    const deleted = mergeCountMaps(local.deletedDailyIds || {}, remote.deletedDailyIds || {});
    const byId = new Map();
    for (const t of remote.dailyTodos || []) byId.set(t.id, t);
    for (const t of local.dailyTodos || []) {
      const existing = byId.get(t.id);
      if (!existing || (t.updatedAt || 0) >= (existing.updatedAt || 0)) byId.set(t.id, t);
    }
    return {
      dailyTodos: [...byId.values()].filter((t) => !deleted[t.id] || deleted[t.id] < (t.updatedAt || 0)),
      deletedDailyIds: deleted,
      // A deliberate "Reset all" on this device beats the remote history.
      dailyDone: forceTodoCompletionsReset
        ? { ...(local.dailyDone || {}) }
        : mergeDailyDone(local.dailyDone, remote.dailyDone),
    };
  }

  function mergeData(local, remote) {
    const mergedDeleted = { ...remote.deletedIds };
    for (const [id, ts] of Object.entries(local.deletedIds)) {
      mergedDeleted[id] = Math.max(mergedDeleted[id] || 0, ts);
    }

    const byId = new Map();
    for (const h of remote.habits) byId.set(h.id, h);
    for (const h of local.habits) {
      const existing = byId.get(h.id);
      if (!existing) {
        byId.set(h.id, h);
        continue;
      }
      const newer = (h.updatedAt || 0) >= (existing.updatedAt || 0) ? h : existing;
      byId.set(h.id, {
        ...newer,
        log: { ...existing.log, ...h.log },
      });
    }

    const merged = [...byId.values()].filter((h) => {
      const deletedAt = mergedDeleted[h.id];
      return !deletedAt || deletedAt < (h.updatedAt || 0);
    });
    merged.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

    const mergedDeletedTodos = { ...remote.deletedTodoIds };
    for (const [id, ts] of Object.entries(local.deletedTodoIds)) {
      mergedDeletedTodos[id] = Math.max(mergedDeletedTodos[id] || 0, ts);
    }

    const todosById = new Map();
    for (const t of remote.todos) todosById.set(t.id, t);
    for (const t of local.todos) {
      const existing = todosById.get(t.id);
      todosById.set(t.id, !existing || (t.updatedAt || 0) >= (existing.updatedAt || 0) ? t : existing);
    }
    const mergedTodos = [...todosById.values()].filter((t) => {
      const deletedAt = mergedDeletedTodos[t.id];
      return !deletedAt || deletedAt < (t.updatedAt || 0);
    });

    return {
      habits: merged,
      deletedIds: mergedDeleted,
      todos: mergedTodos,
      deletedTodoIds: mergedDeletedTodos,
      // Monotonic tally — take the higher of the two so a stale device can't
      // roll the lifetime count backwards, unless this device just reset.
      todoCompletions: forceTodoCompletionsReset
        ? (local.todoCompletions || 0)
        : Math.max(local.todoCompletions || 0, remote.todoCompletions || 0),
      // Per-day counts merge by taking the higher value for each day, the same
      // never-roll-backwards rule as the lifetime tally (a deliberate reset
      // here wins instead).
      todoLog: forceTodoCompletionsReset
        ? { ...(local.todoLog || {}) }
        : mergeCountMaps(local.todoLog || {}, remote.todoLog || {}),
      ...mergeMemories(local, remote),
      ...mergeDaily(local, remote),
      updatedAt: Date.now(),
    };
  }

  function setSyncStatus(text, kind) {
    syncStatusEl.textContent = text;
    syncStatusEl.className = `sync-status ${kind || ""}`;
  }

  function refreshSyncStatusDisplay() {
    const token = getToken();
    $("#syncDisconnectBtn").hidden = !token;
    $("#syncToken").value = token || "";
    $("#syncToggle").textContent = token ? "☁️" : "☁️";
    $("#syncToggle").style.opacity = token ? "1" : "0.6";
    if (!token) {
      setSyncStatus("Not connected — data stays on this device only.");
      return;
    }
    const last = load(LAST_SYNC_KEY, null);
    setSyncStatus(last ? `Connected — last synced ${new Date(last).toLocaleTimeString()}` : "Connected — syncing…", "connected");
  }

  function scheduleSync() {
    if (!getToken()) return;
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(doSync, 700);
  }

  async function doSync() {
    const token = getToken();
    if (!token) return;
    if (syncInFlight) { syncQueued = true; return; }
    syncInFlight = true;
    try {
      const gistId = await ensureSyncGistId(token);
      const remote = await fetchRemote(token, gistId);
      const local = { habits, deletedIds, todos, deletedTodoIds, todoCompletions, todoLog, memories, deletedMemoryIds, dailyTodos, deletedDailyIds, dailyDone };
      const merged = mergeData(local, remote);

      habits = merged.habits;
      deletedIds = merged.deletedIds;
      todos = merged.todos;
      deletedTodoIds = merged.deletedTodoIds;
      todoCompletions = merged.todoCompletions;
      todoLog = merged.todoLog;
      save(TODO_LOG_KEY, todoLog);
      memories = merged.memories;
      deletedMemoryIds = merged.deletedMemoryIds;
      save(MEMORIES_KEY, memories);
      save(DELETED_MEMORIES_KEY, deletedMemoryIds);
      dailyTodos = merged.dailyTodos;
      deletedDailyIds = merged.deletedDailyIds;
      dailyDone = merged.dailyDone;
      saveDaily();
      save(STORAGE_KEY, habits);
      save(DELETED_KEY, deletedIds);
      save(TODOS_KEY, todos);
      save(DELETED_TODOS_KEY, deletedTodoIds);
      save(TODO_COMPLETIONS_KEY, todoCompletions);

      await pushRemote(token, gistId, merged);
      forceTodoCompletionsReset = false;

      save(LAST_SYNC_KEY, Date.now());
      renderAll();
      refreshSyncStatusDisplay();
    } catch (err) {
      setSyncStatus(err.message || "Sync failed", "error");
    } finally {
      syncInFlight = false;
      if (syncQueued) {
        syncQueued = false;
        doSync();
      }
    }
  }

  $("#syncToggle").addEventListener("click", () => {
    refreshSyncStatusDisplay();
    syncOverlay.hidden = false;
  });
  $("#syncCancelBtn").addEventListener("click", () => { syncOverlay.hidden = true; });
  syncOverlay.addEventListener("click", (e) => { if (e.target === syncOverlay) syncOverlay.hidden = true; });

  $("#syncForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = $("#syncToken").value.trim();
    if (!token) return;
    save(TOKEN_KEY, token);
    setSyncStatus("Connecting…");
    await doSync();
  });

  $("#syncDisconnectBtn").addEventListener("click", () => {
    removeKey(TOKEN_KEY);
    removeKey(LAST_SYNC_KEY);
    refreshSyncStatusDisplay();
    showToast("Disconnected from sync");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleSync();
  });
  window.addEventListener("focus", () => scheduleSync());

  /* ---------------------------------------------------------
     Authentication — purely local, per-device accounts. This is a simple
     gate (see the note in the auth screen), not real security: everything
     lives in this browser's localStorage and nothing is ever sent over the
     network. Each device manages its own small list of accounts, so two
     people on two separate phones never share, see, or transmit each
     other's credentials — there's no shared server or directory at all.
  --------------------------------------------------------- */
  const LOCAL_USERS_KEY = "momentum_local_users_v1"; // device-level, not user-scoped

  const authScreen = $("#authScreen");
  const appRoot = document.querySelector(".app");

  function toHex(bytes) {
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function sha256Hex(str) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return toHex(new Uint8Array(buf));
  }

  function randomSalt() {
    return toHex(crypto.getRandomValues(new Uint8Array(16)));
  }

  async function hashPassword(password, salt) {
    return sha256Hex(`${salt}:${password}`);
  }

  function getLocalUsers() {
    return load(LOCAL_USERS_KEY, []);
  }
  function saveLocalUsers(users) {
    save(LOCAL_USERS_KEY, users);
  }

  function setAuthError(msg) {
    $("#authError").textContent = msg || "";
  }

  function setAuthBusy(busy) {
    $("#authSubmitBtn").disabled = busy;
    $("#authSubmitBtn").textContent = busy ? "Please wait…" : $("#authSubmitBtn").dataset.label;
  }

  function showAuthScreen(isOnboarding) {
    authScreen.hidden = false;
    appRoot.style.display = "none";
    $("#authOnboardingNote").hidden = !isOnboarding;
    $("#authHeading").textContent = isOnboarding ? "Set up your account" : "Log in";
    $("#authSubmitBtn").dataset.label = isOnboarding ? "Create account" : "Log in";
    $("#authSubmitBtn").textContent = $("#authSubmitBtn").dataset.label;
    authScreen.dataset.onboarding = isOnboarding ? "1" : "0";
    setAuthError("");
  }

  function hideAuthScreen() {
    authScreen.hidden = true;
    appRoot.style.display = "";
  }

  $("#authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = $("#authUsername").value.trim();
    const password = $("#authPassword").value;
    if (!username || !password) return;
    const isOnboarding = authScreen.dataset.onboarding === "1";

    setAuthBusy(true);
    setAuthError("");
    try {
      const users = getLocalUsers();

      if (isOnboarding) {
        if (users.length > 0) {
          // Someone finished onboarding in another tab first — fall back to
          // a normal login instead of creating a second admin account.
          showAuthScreen(false);
          setAuthBusy(false);
          return;
        }
        const salt = randomSalt();
        const hash = await hashPassword(password, salt);
        users.push({ username, salt, hash, role: "admin" });
        saveLocalUsers(users);

        currentUser = { username, role: "admin" };
        save(CURRENT_USER_KEY, currentUser);
        migrateLegacyDataTo(username);
        loadUserData();
        hideAuthScreen();
        startApp();
      } else {
        const match = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
        if (!match) {
          setAuthError("No account with that username on this device.");
          setAuthBusy(false);
          return;
        }
        const hash = await hashPassword(password, match.salt);
        if (hash !== match.hash) {
          setAuthError("Incorrect password.");
          setAuthBusy(false);
          return;
        }
        currentUser = { username: match.username, role: match.role };
        save(CURRENT_USER_KEY, currentUser);
        loadUserData();
        hideAuthScreen();
        startApp();
      }
    } catch (err) {
      setAuthError(err.message || "Something went wrong.");
      setAuthBusy(false);
    }
  });

  /* ---------------------------------------------------------
     Manage users on this device (admin only). Purely local — this only
     pre-creates a login for someone who'll use *this same* device/browser.
     Someone on their own phone should just use the "Set up your account"
     screen there instead; there's nothing to grant remotely.
  --------------------------------------------------------- */
  const usersOverlay = $("#usersOverlay");

  function renderUsersList() {
    const listEl = $("#usersList");
    const users = getLocalUsers();
    listEl.innerHTML = users.map((u) =>
      `<div class="user-row"><span>${escapeHtml(u.username)}</span><span class="user-role">${u.role}</span></div>`
    ).join("") || "<p class=\"sync-hint\">No users yet.</p>";
  }

  $("#usersToggle").addEventListener("click", () => {
    usersOverlay.hidden = false;
    $("#newUsersError").textContent = "";
    renderUsersList();
  });
  $("#usersCancelBtn").addEventListener("click", () => { usersOverlay.hidden = true; });
  usersOverlay.addEventListener("click", (e) => { if (e.target === usersOverlay) usersOverlay.hidden = true; });

  $("#newUserForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = $("#newUsername").value.trim();
    const password = $("#newPassword").value;
    const errorEl = $("#newUsersError");
    errorEl.textContent = "";
    if (!username || !password) return;

    const users = getLocalUsers();
    if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      errorEl.textContent = "That username is already taken on this device.";
      return;
    }
    const salt = randomSalt();
    const hash = await hashPassword(password, salt);
    users.push({ username, salt, hash, role: "user" });
    saveLocalUsers(users);
    $("#newUsername").value = "";
    $("#newPassword").value = "";
    showToast(`Added ${username} to this device.`);
    renderUsersList();
  });

  /* ---------------------------------------------------------
     Init
  --------------------------------------------------------- */
  function startApp() {
    $("#usersToggle").hidden = currentUser.role !== "admin";
    $("#currentUserLabel").textContent = `👤 ${currentUser.username}`;

    buildEmojiPicker();
    buildColorPicker();
    buildDayPicker();
    buildMonthDayPicker();

    const savedTheme = load(THEME_KEY, null) || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    applyTheme(savedTheme);

    renderAll();
    remindToday();
    refreshSyncStatusDisplay();
    if (getToken()) doSync();

    // refresh at midnight rollover / periodically while app stays open
    setInterval(renderAll, 60 * 1000);
    setInterval(() => scheduleSync(), 30 * 1000);
  }

  $("#logoutBtn").addEventListener("click", () => {
    localStorage.removeItem(CURRENT_USER_KEY);
    location.reload();
  });

  function boot() {
    const users = getLocalUsers();
    const saved = load(CURRENT_USER_KEY, null);
    if (saved && users.some((u) => u.username === saved.username)) {
      currentUser = saved;
      loadUserData();
      hideAuthScreen();
      startApp();
      return;
    }
    showAuthScreen(users.length === 0);
  }

  boot();
})();
