"use strict";
// Главная: журнал отключений, автоматическая рассылка, ручная отправка по отключению.

renderTopbar("/");
document.querySelectorAll(".letters").forEach((el) => { el.innerHTML = lettersHtml(); });

const PER_PAGE = 25;
const st = { items: [], missed: [], missedHours: 24, now: null, q: "", day: "all", status: "all", page: 1, cfg: null, template: null };

// ---------- время ----------
const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const hours = (d) => d.getHours() + d.getMinutes() / 60;

function dayTitle(key, today) {
  const d = new Date(key + "T00:00:00");
  const t = new Date(today + "T00:00:00");
  const diff = Math.round((d - t) / 86400000);
  const name = d.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });
  if (diff === 0) return "Сегодня, " + name;
  if (diff === 1) return "Завтра, " + name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
function dayShort(key, today) {
  const d = new Date(key + "T00:00:00");
  const diff = Math.round((d - new Date(today + "T00:00:00")) / 86400000);
  if (diff === 0) return "Сегодня";
  if (diff === 1) return "Завтра";
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" }).replace(".", "");
}
function duration(a, b) {
  const m = Math.round((b - a) / 60000);
  if (m <= 0) return "";
  const h = Math.floor(m / 60), r = m % 60;
  return (h ? `${h} ч` : "") + (h && r ? " " : "") + (r ? `${r} мин` : "");
}

// ---------- статус уведомления по отключению ----------
function notifyState(o) {
  const j = o.job;
  if (j) {
    if (j.status === "running" || j.status === "pausing") return "running";
    if (j.queued && (j.status === "ready" || j.status === "paused")) return "queued";
    if (j.status === "paused" || j.status === "cancelled" || (j.status === "done" && j.error)) return "problem";
    if (j.status === "done") return "sent";
    if (j.status === "ready") return "queued";
  }
  if (o.sent > 0) return "sent";
  return o.warning || !o.abonents || o.auto_skip ? "problem" : "new";
}

// Что не так с записью журнала: это передаётся диспетчерам.
function problemText(o) {
  if (o.warning) return o.warning;
  if (!o.abonents) return o.tp_count
    ? "ТП из записи не найдены в базе абонентов: проверьте ТП в журнале"
    : "в записи не указаны ТП, по фидеру абоненты не найдены: укажите ТП в журнале";
  if (o.auto_skip) return "авторассылка пропустит: " + o.auto_skip;
  return "";
}
const STATUS_FILTERS = [
  ["all", "Все"], ["new", "Не отправлено"], ["active", "В очереди и отправляются"],
  ["sent", "Отправлено"], ["problem", "Требуют внимания"],
];
const matchStatus = (o, f) => {
  const s = notifyState(o);
  return f === "all" || s === f || (f === "active" && (s === "queued" || s === "running"));
};

function notifyCell(o) {
  const j = o.job;
  const s = notifyState(o);
  if (s === "running") {
    const pct = j.total ? (j.processed / j.total) * 100 : 0;
    return `<span class="badge running">Отправляется</span>
      <div class="meter" style="margin-top:8px"><span style="width:${pct.toFixed(1)}%"></span></div>
      <div class="cell-sub">${fmt(j.processed)} из ${fmt(j.total)}</div>`;
  }
  if (s === "queued") return `<span class="badge queued">В очереди</span>`;
  if (s === "sent") return `<span class="badge done">Отправлено</span><div class="cell-sub">${fmt(o.sent)} ${plural(o.sent, "абоненту", "абонентам", "абонентам")}</div>`;
  if (s === "problem") {
    if (j) return jobBadge(j) + (j.status === "cancelled" ? "" : `<div class="cell-sub">${fmt(o.sent)} получили</div>`);
    return `<span class="badge problem">${o.warning ? "Ошибка в записи" : !o.abonents ? "Нет абонентов" : "Не хватает данных"}</span><div class="cell-sub warn">${esc(problemText(o))}</div>`;
  }
  return `<span class="badge">Не отправлено</span>`;
}

// ---------- шкала суток ----------
function whenCell(o, today, nowH) {
  const a = new Date(o.outage_date);
  const b = o.recovery_date ? new Date(o.recovery_date) : null;
  const start = hours(a);
  let end = b ? (dayKey(b) === dayKey(a) ? hours(b) : (b > a ? 24 : start)) : start;
  const bad = !b || b <= a;
  if (bad) end = Math.min(24, start + 0.5);
  const nextDay = b && b > a && dayKey(b) !== dayKey(a);
  const nowMark = dayKey(a) === today && nowH !== null
    ? `<span class="now" style="left:${(nowH / 24 * 100).toFixed(2)}%" title="Сейчас"></span>` : "";
  return `<div class="when">
    <div class="t">${hm(a)}–${b ? hm(b) : "?"}${nextDay ? `<span class="dur">до следующего дня</span>`
      : `<span class="dur">${b ? duration(a, b) : ""}</span>`}</div>
    <div class="day-track" role="img" aria-label="Отключение с ${hm(a)} до ${b ? hm(b) : "неизвестно"}">
      <span class="win${bad ? " bad" : ""}" style="left:${(start / 24 * 100).toFixed(2)}%;width:${((end - start) / 24 * 100).toFixed(2)}%"></span>${nowMark}
    </div></div>`;
}

// ---------- журнал ----------
function filtered() {
  const q = st.q.trim().toLowerCase();
  return st.items.filter((o) => {
    if (st.day !== "all" && dayKey(new Date(o.outage_date)) !== st.day) return false;
    if (!matchStatus(o, st.status)) return false;
    if (!q) return true;
    return [o.address, o.substation_name, o.feeder_name, o.region_name, o.tp_names, String(o.id)]
      .some((v) => (v || "").toLowerCase().includes(q));
  });
}

function render() {
  const today = st.now ? st.now.slice(0, 10) : dayKey(new Date());
  const nowD = st.now ? new Date(st.now) : new Date();
  const nowH = hours(nowD);

  // дни
  const byDay = {};
  st.items.forEach((o) => { const k = dayKey(new Date(o.outage_date)); byDay[k] = (byDay[k] || 0) + 1; });
  const days = Object.keys(byDay).sort();
  if (st.day !== "all" && !byDay[st.day]) st.day = "all";
  $("days").innerHTML = `<button type="button" data-day="all" aria-pressed="${st.day === "all"}">Все дни<span class="n">${fmt(st.items.length)}</span></button>` +
    days.map((k) => `<button type="button" data-day="${k}" aria-pressed="${st.day === k}">${dayShort(k, today)}<span class="n">${fmt(byDay[k])}</span></button>`).join("");

  // статусы (счётчики с учётом дня и поиска)
  const base = st.items.filter((o) => st.day === "all" || dayKey(new Date(o.outage_date)) === st.day);
  $("statuses").innerHTML = STATUS_FILTERS.map(([k, name]) => {
    const n = base.filter((o) => matchStatus(o, k)).length;
    return `<button type="button" data-status="${k}" aria-pressed="${st.status === k}">${name}<span class="n">${fmt(n)}</span></button>`;
  }).join("");

  const list = filtered();
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  st.page = Math.min(st.page, pages);
  const from = (st.page - 1) * PER_PAGE;
  const pageItems = list.slice(from, from + PER_PAGE);

  if (!pageItems.length) {
    $("rows").innerHTML = `<tr><td colspan="6" class="empty">${st.items.length
      ? "Ничего не найдено. Измените поиск или фильтр."
      : "В журнале нет отключений на ближайшие дни."}</td></tr>`;
  } else {
    let lastDay = "";
    $("rows").innerHTML = pageItems.map((o) => {
      const k = dayKey(new Date(o.outage_date));
      let head = "";
      if (k !== lastDay) {
        lastDay = k;
        head = `<tr class="day"><td colspan="6">${esc(dayTitle(k, today))}<span class="dim">${fmt(byDay[k])} ${plural(byDay[k], "отключение", "отключения", "отключений")}</span></td></tr>`;
      }
      const s = notifyState(o);
      const canSend = o.abonents > o.sent && s !== "queued" && s !== "running" && !o.warning;
      // ручная отправка с правкой текста: поможет и при пустых полях шаблона
      const tp = o.tp_count ? `${fmt(o.tp_count)} ТП` : "весь фидер";
      return head + `<tr class="trow">
        <td>${whenCell(o, today, nowH)}</td>
        <td><div class="cell-main">${esc(o.feeder_name || "—")}</div>
            <div class="cell-sub">${esc(o.substation_name || "")}</div>
            <div class="cell-sub">${esc(o.region_name || "")}</div></td>
        <td class="hide-sm"><div class="clamp" title="${esc(o.address || "")}">${esc(o.address || "—")}</div>
            <div class="cell-sub" title="${esc(o.tp_names)}">${tp}, запись №${o.id}</div></td>
        <td class="num"><span style="font:600 16px var(--display)">${fmt(o.abonents)}</span></td>
        <td>${notifyCell(o)}</td>
        <td class="num">${canSend ? `<button type="button" class="ghost small" data-send="${o.id}">Отправить</button>`
          : ""}</td>
      </tr>`;
    }).join("");
  }
  $("export").textContent = `Скачать в Excel (${fmt(list.length)})`;
  $("export").disabled = !list.length;
  $("pager").innerHTML = pagerHtml(st.page, pages, list.length, list.length ? from + 1 : 0, from + pageItems.length);
}

// ---------- прошли без уведомления ----------
function renderMissed() {
  const box = $("missed");
  const list = st.missed;
  box.classList.toggle("hidden", !list.length);
  if (!list.length) return;
  const today = st.now ? st.now.slice(0, 10) : dayKey(new Date());
  $("missedCount").textContent = fmt(list.length);
  $("missedTitle").textContent = `Прошли без уведомления за последние ${st.missedHours} ч`;
  $("missedRows").innerHTML = list.map((o) => {
    const a = new Date(o.outage_date);
    const b = o.recovery_date ? new Date(o.recovery_date) : null;
    const created = o.created_date ? `<div class="cell-sub">внесено ${hm(new Date(o.created_date))}</div>` : "";
    const canSend = o.ongoing && o.abonents && !o.warning;
    return `<tr class="trow">
      <td><div class="cell-main">${hm(a)}–${b ? hm(b) : "?"}</div>
          <div class="cell-sub">${esc(dayShort(dayKey(a), today))}${o.ongoing ? `, <span class="warn">идёт сейчас</span>` : ""}</div>${created}</td>
      <td><div class="cell-main">${esc(o.feeder_name || "—")}</div>
          <div class="cell-sub">${esc(o.substation_name || "")}</div>
          <div class="cell-sub">${esc(o.region_name || "")}</div></td>
      <td class="hide-sm"><div class="clamp" title="${esc(o.address || "")}">${esc(o.address || "—")}</div>
          <div class="cell-sub" title="${esc(o.tp_names)}">${o.tp_count ? `${fmt(o.tp_count)} ТП` : "весь фидер"}, запись №${o.id}</div></td>
      <td class="num"><span style="font:600 16px var(--display)">${fmt(o.abonents)}</span></td>
      <td><div class="reason">${esc(o.reason)}</div></td>
      <td class="num">${canSend ? `<button type="button" class="ghost small" data-send="${o.id}" title="Отключение ещё идёт: можно предупредить абонентов вручную">Отправить</button>` : ""}</td>
    </tr>`;
  }).join("");
}

async function loadOutages(quiet = false) {
  clearTimeout(loadOutages.t);
  if (!quiet) $("subtitle").textContent = "Загрузка журнала…";
  try {
    const r = await api("/api/outages");
    st.items = r.items;
    st.missed = r.missed || [];
    st.missedHours = r.missed_hours || 24;
    st.now = r.now;
    renderMissed();
    const total = r.items.reduce((s, o) => s + o.abonents, 0);
    $("subtitle").textContent =
      `${fmt(r.items.length)} ${plural(r.items.length, "отключение", "отключения", "отключений")} на ${st.cfg?.outage_days || 10} дн. вперёд, ` +
      `${fmt(total)} ${plural(total, "абонент", "абонента", "абонентов")}. Обновлено в ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
    render();
    const busy = r.items.some((o) => ["queued", "running"].includes(notifyState(o)));
    loadOutages.t = setTimeout(() => loadOutages(true), busy ? 15000 : 120000);
  } catch (e) {
    $("subtitle").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    if (!st.items.length) $("rows").innerHTML = `<tr><td colspan="6" class="empty err">${esc(e.message)}</td></tr>`;
    loadOutages.t = setTimeout(() => loadOutages(true), 60000);
  }
}

$("reload").addEventListener("click", () => loadOutages());

const STATE_NAMES = { new: "Не отправлено", queued: "В очереди", running: "Отправляется", sent: "Отправлено", problem: "Требует внимания" };
$("export").addEventListener("click", async () => {
  const rows = filtered().map((o) => {
    const a = new Date(o.outage_date);
    const b = o.recovery_date ? new Date(o.recovery_date) : null;
    return {
      id: o.id, date: a.toLocaleDateString("ru-RU"), from: hm(a),
      to: b ? (dayKey(b) === dayKey(a) ? hm(b) : `${b.toLocaleDateString("ru-RU")} ${hm(b)}`) : "",
      region: o.region_name || "", substation: o.substation_name || "", feeder: o.feeder_name || "",
      address: o.address || "", tp_count: o.tp_count, tp_names: o.tp_names || "",
      abonents: o.abonents, sent: o.sent, status: STATE_NAMES[notifyState(o)] || "", problem: problemText(o),
    };
  });
  const btn = $("export");
  btn.disabled = true;
  try {
    const resp = await fetch("/api/outages/export", {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ rows }),
    });
    if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).detail || `Ошибка ${resp.status}`);
    const url = URL.createObjectURL(await resp.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `Отключения_${dayKey(new Date())}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
});
let qTimer;
$("q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { st.q = e.target.value; st.page = 1; render(); }, 150);
});
$("days").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-day]");
  if (b) { st.day = b.dataset.day; st.page = 1; render(); }
});
$("statuses").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-status]");
  if (b) { st.status = b.dataset.status; st.page = 1; render(); }
});
$("pager").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-page]");
  if (b && !b.disabled) { st.page = Number(b.dataset.page); render(); window.scrollTo({ top: 0, behavior: "smooth" }); }
});

// ---------- автоматическая рассылка ----------
function showAutoState(t) {
  st.template = t;
  const on = !!t.enabled && !!t.message;
  $("autoLamp").classList.toggle("on", on);
  $("autoSwitch").checked = on;
  $("autoState").textContent = !t.message
    ? "Текст ещё не задан: откройте «Текст уведомления» и сохраните его."
    : on ? "Включена: планировщик отправляет уведомления по каждому новому отключению."
      : "Выключена: планировщик ничего не отправит.";
  $("autoSaved").textContent = t.updated_at ? `Сохранено ${new Date(t.updated_at).toLocaleString("ru-RU")}` : "";
  if (t.message) $("autoPreview").textContent = t.message;
  else $("autoPreview").innerHTML = `<span class="muted">Текст ещё не задан: нажмите «Изменить текст».</span>`;
}

async function initAuto() {
  $("auto").classList.remove("hidden");
  $("autoChips").innerHTML = chipsHtml(st.cfg.outage_fields);
  try {
    const t = await api("/api/auto/template");
    $("autoMsg").value = t.message || "";
    showAutoState(t);
    checkAuto();
  } catch (e) { $("autoState").innerHTML = `<span class="err">${esc(e.message)}</span>`; }
}

async function checkAuto() {
  try {
    const r = await checkText($("autoMsg").value);
    $("autoStats").textContent = r.stats;
    $("autoNotes").innerHTML = r.html;
  } catch { /* проверка текста необязательна */ }
}
let autoTimer;
$("autoMsg").addEventListener("input", () => { clearTimeout(autoTimer); autoTimer = setTimeout(checkAuto, 300); });

function setEditing(open) {
  $("autoBody").classList.toggle("hidden", !open);
  $("autoPreview").parentElement.classList.toggle("hidden", open);
  $("autoToggle").setAttribute("aria-expanded", String(open));
  if (open) $("autoMsg").focus();
}
$("autoToggle").addEventListener("click", () => setEditing(true));
$("autoCancel").addEventListener("click", () => {
  $("autoMsg").value = st.template?.message || "";
  checkAuto();
  setEditing(false);
});

$("autoTestBtn").addEventListener("click", async () => {
  const out = $("autoTestResult");
  out.className = "muted";
  out.textContent = "Отправка…";
  const editing = !$("autoBody").classList.contains("hidden");
  try {
    const r = await api("/api/auto/test", { json: { login: $("autoTest").value, message: editing ? $("autoMsg").value : "" } });
    out.className = r.status === "ok" ? "ok" : "err";
    out.textContent = (r.status === "ok" ? `Отправлено на ${r.login}` : `Не отправлено (${r.status}): ${r.detail}`) +
      (r.note ? `, ${r.note}` : "");
  } catch (e) { out.className = "err"; out.textContent = e.message; }
});

async function saveTemplate(enabled) {
  const t = await api("/api/auto/template", { method: "PUT", json: { message: $("autoMsg").value, enabled } });
  $("autoMsg").value = t.message;
  showAutoState(t);
  return t;
}
$("autoSave").addEventListener("click", async () => {
  try { await saveTemplate(st.template?.enabled ?? false); setEditing(false); toast("Текст сохранён"); } catch (e) { toast(e.message, true); }
});
$("autoSwitch").addEventListener("change", async (e) => {
  const want = e.target.checked;
  if (want && !confirm("Включить автоматическую рассылку?\n\nПри следующем вызове планировщика уведомления уйдут " +
    "абонентам всех отключений, по которым ещё не отправляли. Перед включением проверьте текст.")) {
    e.target.checked = false;
    return;
  }
  try {
    await saveTemplate(want);
    toast(want ? "Автоматическая рассылка включена" : "Автоматическая рассылка выключена");
  } catch (err) {
    e.target.checked = !want;
    toast(err.message, true);
  }
});

$("autoDry").addEventListener("click", async () => {
  const out = $("autoResult");
  out.classList.remove("hidden");
  out.innerHTML = `<span class="muted">Проверка…</span>`;
  try {
    const r = await api("/api/auto/run?dry_run=1", { method: "POST" });
    out.innerHTML = `<div class="row" style="justify-content:space-between">
        <div class="stats-line">
          <span>Будет новых рассылок <b class="turq">${fmt(r.created.length)}</b></span>
          <span>Абонентов <b>${fmt(r.abonents)}</b></span>
          <span>Уже отправлялись <b>${fmt(r.existing)}</b></span>
          <span>Пропущено <b class="${r.skipped.length ? "warn" : ""}">${fmt(r.skipped.length)}</b></span>
        </div>
        <button type="button" class="x" aria-label="Скрыть результат проверки" onclick="this.closest('#autoResult').classList.add('hidden')">×</button>
      </div>` +
      (r.enabled ? "" : `<div class="warn" style="font-size:13px">Рассылка выключена: сейчас планировщик ничего не отправит.</div>`) +
      (r.created.length ? `<div class="sample">${esc(r.created[0].text)}</div><ul class="result-list">` +
        r.created.slice(0, 30).map((c) => `<li>${esc(c.title)}<span class="muted">, ${fmt(c.count)} ${plural(c.count, "абонент", "абонента", "абонентов")}</span></li>`).join("") +
        (r.created.length > 30 ? `<li class="muted">и ещё ${fmt(r.created.length - 30)}</li>` : "") + `</ul>` : "") +
      (r.skipped.length ? `<details><summary class="muted" style="cursor:pointer">Пропущенные отключения</summary><ul class="result-list" style="margin-top:8px">` +
        r.skipped.map((k) => `<li>${esc(k.title)}: <span class="warn">${esc(k.reason)}</span></li>`).join("") + `</ul></details>` : "");
  } catch (e) { out.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
});

// ---------- ручная отправка по отключению ----------
const dr = { upload: null, textOk: false, previewOk: false, outage: null };

function openDrawer() {
  $("drawer").hidden = false;
  $("drawerBg").classList.remove("hidden");
  requestAnimationFrame(() => $("drawer").classList.remove("closed"));
  document.body.style.overflow = "hidden";
}
function closeDrawer() {
  $("drawer").classList.add("closed");
  $("drawerBg").classList.add("hidden");
  document.body.style.overflow = "";
  setTimeout(() => { $("drawer").hidden = true; }, 250);
  dr.upload = null;
}
$("dClose").addEventListener("click", closeDrawer);
$("drawerBg").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("drawer").hidden) closeDrawer(); });

async function onSendClick(e) {
  const b = e.target.closest("button[data-send]");
  if (!b) return;
  const o = [...st.items, ...st.missed].find((x) => String(x.id) === b.dataset.send);
  dr.outage = o;
  dr.upload = null;
  $("dSub").textContent = `Запись №${o.id}, ${o.region_name || ""}`;
  $("dFacts").innerHTML = `<dt>Получатели</dt><dd class="muted">Подбор…</dd>`;
  $("dChips").innerHTML = chipsHtml(st.cfg.outage_fields);
  if (!$("dMsg").value.trim() && st.template?.message) $("dMsg").value = st.template.message;
  $("dTestResult").textContent = "";
  openDrawer();
  updateDrawer();
  try {
    const r = await api(`/api/outages/${o.id}/recipients`, { method: "POST" });
    dr.upload = r;
    const f = r.outage.fields;
    $("dFacts").innerHTML =
      `<dt>Когда</dt><dd>${esc(f["дата"])}, с ${esc(f["с"])} до ${esc(f["до"])}</dd>` +
      `<dt>Где</dt><dd>${esc(r.outage.substation_name || "")} / ${esc(r.outage.feeder_name || "")}</dd>` +
      `<dt>Адрес</dt><dd>${esc(f["адрес"] || "—")}</dd>` +
      `<dt>Получатели</dt><dd><b class="turq" style="font:600 18px var(--display)">${fmt(r.count)}</b> ${plural(r.count, "абонент", "абонента", "абонентов")}` +
      (r.already ? `<span class="muted">, ещё ${fmt(r.already)} уже получили и будут пропущены</span>` : "") + `</dd>` +
      (r.invalid ? `<dt>Пропущены</dt><dd class="warn">${fmt(r.invalid)} с некорректным ЛС</dd>` : "");
  } catch (err) {
    $("dFacts").innerHTML = `<dt>Получатели</dt><dd class="err">${esc(err.message)}</dd>`;
  }
  updateDrawer();
}
$("rows").addEventListener("click", onSendClick);
$("missedRows").addEventListener("click", onSendClick);

async function updateDrawer() {
  const text = $("dMsg").value;
  try {
    const r = await checkText(text);
    dr.textOk = r.ok;
    $("dStats").textContent = r.stats;
    $("dNotes").innerHTML = r.html;
  } catch (e) { dr.textOk = false; $("dNotes").innerHTML = `<li class="error">${esc(e.message)}</li>`; }
  dr.previewOk = false;
  if (!text.trim()) {
    $("dPreview").innerHTML = `<span class="muted">Введите текст</span>`;
  } else if (!dr.upload) {
    $("dPreview").innerHTML = `<span class="muted">Подбор получателей…</span>`;
  } else {
    try {
      const p = await api("/api/preview", { json: { upload_id: dr.upload.upload_id, message: text } });
      $("dPreview").textContent = p.personalized ? p.samples[0].text : text.trim();
      dr.previewOk = true;
    } catch (e) { $("dPreview").innerHTML = `<span class="err">${esc(e.message)}</span>`; }
  }
  const ready = dr.upload && dr.textOk && dr.previewOk;
  $("dStart").disabled = !ready;
  $("dStart").textContent = dr.upload ? `Отправить ${fmt(dr.upload.count)} ${plural(dr.upload.count, "абоненту", "абонентам", "абонентам")}` : "Отправить";
  $("dHint").textContent = ready ? "" : (!text.trim() ? "Введите текст уведомления" : dr.upload ? "Исправьте текст" : "");
}
let dTimer;
$("dMsg").addEventListener("input", () => { clearTimeout(dTimer); dTimer = setTimeout(updateDrawer, 300); });

$("dTestBtn").addEventListener("click", async () => {
  const out = $("dTestResult");
  out.className = "muted";
  out.textContent = "Отправка…";
  try {
    const r = await api("/api/test-send", { json: { login: $("dTest").value, message: $("dMsg").value, upload_id: dr.upload?.upload_id || "" } });
    out.className = r.status === "ok" ? "ok" : "err";
    out.textContent = r.status === "ok" ? `Отправлено на ${r.login}` : `Не отправлено (${r.status}): ${r.detail}`;
  } catch (e) { out.className = "err"; out.textContent = e.message; }
});

$("dStart").addEventListener("click", async () => {
  if (!dr.upload) return;
  if (!confirm(`Отправить уведомление ${fmt(dr.upload.count)} ${plural(dr.upload.count, "абоненту", "абонентам", "абонентам")}?\n\n«${$("dPreview").textContent.slice(0, 240)}»`)) return;
  $("dStart").disabled = true;
  try {
    const job = await api("/api/jobs", { json: { upload_id: dr.upload.upload_id, message: $("dMsg").value, name: "", start: true } });
    toast(job.last_error ? job.last_error : "Отправка запущена", !!job.last_error);
    closeDrawer();
    loadOutages(true);
    loadPulse();
  } catch (e) { toast(e.message, true); updateDrawer(); }
});

// ---------- старт ----------
api("/api/config").then((c) => {
  st.cfg = c;
  if (!c.outages_enabled) {
    $("subtitle").textContent = "Журнал отключений не настроен: в .env нужны OUTAGE_JOURNAL_* и DATABASE_URL.";
    $("rows").innerHTML = `<tr><td colspan="6" class="empty">Журнал отключений не настроен. Разовая рассылка работает на странице «Разовая рассылка».</td></tr>`;
    return;
  }
  // «регулировочный» -> «Регулировочные отключения»; иной вид - как есть
  const t = (c.outage_type || "").trim().toLowerCase();
  $("title").textContent = !t ? "Отключения"
    : /ый$|ий$/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1).replace(/ый$/, "ые").replace(/ий$/, "ие") + " отключения"
      : `Отключения: ${t}`;
  initAuto();
  loadOutages();
}).catch((e) => { $("subtitle").innerHTML = `<span class="err">${esc(e.message)}</span>`; });
