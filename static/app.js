"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));
const fmt = (n) => Number(n || 0).toLocaleString("ru-RU");

const state = { upload: null, textOk: false, previewOk: true, samples: [] };
const hasFields = (t) => /\{[^{}\s]+\}/.test(t);

async function api(url, opts = {}) {
  const init = { ...opts };
  if (opts.json !== undefined) {
    init.method = init.method || "POST";
    init.headers = { "Content-Type": "application/json; charset=utf-8" };
    init.body = JSON.stringify(opts.json);
  }
  const resp = await fetch(url, init);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.detail || `Ошибка ${resp.status}`);
  return data;
}

// ---------- конфиг ----------
api("/api/config").then((c) => {
  $("cfg").textContent = `${c.push_base_url} · режим ${c.push_mode} · потоков ${c.concurrency}`;
  if (c.outages_enabled) {
    $("outagesHint").textContent = `Вид: «${c.outage_type}», на ${c.outage_days} дн. вперёд`;
    loadOutages();
    initAuto(c);
  } else {
    $("tabOutages").classList.add("hidden");
    showTab("file");
  }
}).catch(() => {});

// ---------- вкладки получателей ----------
function showTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  $("paneOutages").classList.toggle("hidden", name !== "outages");
  $("paneFile").classList.toggle("hidden", name !== "file");
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));

// ---------- автоматическая рассылка ----------
async function initAuto(c) {
  $("autoCard").classList.remove("hidden");
  $("autoType").textContent = c.outage_type;
  $("autoFieldBtns").innerHTML = c.outage_fields.map((f) =>
    `<button type="button" class="field" data-field="${esc(f)}">{${esc(f)}}</button>`).join("");
  try {
    const t = await api("/api/auto/template");
    $("autoMsg").value = t.message || "";
    $("autoEnabled").checked = !!t.enabled;
    $("autoSaved").textContent = t.updated_at ? `сохранён ${new Date(t.updated_at).toLocaleString("ru-RU")}` : "шаблон ещё не задан";
  } catch (e) { $("autoSaved").textContent = e.message; }
}
$("autoFieldBtns").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-field]");
  if (!btn) return;
  const ta = $("autoMsg"), ins = `{${btn.dataset.field}}`;
  const { selectionStart: a, selectionEnd: b, value } = ta;
  ta.value = value.slice(0, a) + ins + value.slice(b);
  ta.selectionStart = ta.selectionEnd = a + ins.length;
  ta.focus();
});
$("autoSave").addEventListener("click", async () => {
  try {
    const t = await api("/api/auto/template", {
      method: "PUT", json: { message: $("autoMsg").value, enabled: $("autoEnabled").checked },
    });
    $("autoMsg").value = t.message;
    $("autoSaved").textContent = `сохранён ${new Date(t.updated_at).toLocaleString("ru-RU")}` +
      (t.enabled ? "" : " · выключена");
  } catch (e) { alert(e.message); }
});
$("autoDry").addEventListener("click", async () => {
  const out = $("autoResult");
  out.classList.remove("hidden");
  out.innerHTML = "Проверка…";
  try {
    const r = await api("/api/auto/run?dry_run=1", { method: "POST" });
    out.innerHTML =
      `<div>Отключений: ${fmt(r.outages)} · уже разосланы раньше: ${fmt(r.existing)} · ` +
      `будет новых рассылок: <b>${fmt(r.created.length)}</b> (${fmt(r.abonents)} абонентов) · ` +
      `пропущено: <span class="${r.skipped.length ? "err" : ""}">${fmt(r.skipped.length)}</span></div>` +
      (r.enabled ? "" : `<div class="err">Шаблон выключен — планировщик сейчас ничего не отправит.</div>`) +
      (r.created.length ? `<ul class="auto-list">` + r.created.slice(0, 20).map((c) =>
        `<li>${esc(c.title)} — ${fmt(c.count)} абон.<div class="muted">${esc(c.text)}</div></li>`).join("") +
        (r.created.length > 20 ? `<li class="muted">… ещё ${r.created.length - 20}</li>` : "") + `</ul>` : "") +
      (r.skipped.length ? `<details><summary class="muted">Пропущенные</summary><ul class="auto-list">` +
        r.skipped.map((k) => `<li>${esc(k.title)}: <span class="err">${esc(k.reason)}</span></li>`).join("") +
        `</ul></details>` : "");
  } catch (e) { out.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
});

// ---------- журнал отключений ----------
const dtFmt = (s) => (s ? s.slice(8, 10) + "." + s.slice(5, 7) + " " + s.slice(11, 16) : "—");

async function loadOutages() {
  const box = $("outages");
  box.innerHTML = `<p class="muted" style="padding:8px">Загрузка…</p>`;
  try {
    const r = await api("/api/outages");
    if (!r.items.length) {
      box.innerHTML = `<p class="muted" style="padding:8px">Отключений не найдено.</p>`;
      return;
    }
    box.innerHTML = `<table><thead><tr>
        <th>Отключение</th><th>Включение</th><th>РЭС / ПС / фидер</th><th>Адрес</th>
        <th class="num">ТП</th><th class="num">Абонентов</th><th class="num">Отправлено</th><th></th>
      </tr></thead><tbody>` +
      r.items.map((o) => `<tr data-id="${o.id}" class="${state.upload?.outage?.id === o.id ? "selected" : ""}">
        <td>${esc(dtFmt(o.outage_date))}</td>
        <td>${esc(dtFmt(o.recovery_date))}${o.warning ? `<div class="warn">${esc(o.warning)}</div>` : ""}</td>
        <td>${esc(o.region_name || "")}<div class="muted">${esc(o.substation_name || "")} / ${esc(o.feeder_name || "")}</div></td>
        <td>${esc(o.address || "")}</td>
        <td class="num">${o.tp_count || "фидер"}</td>
        <td class="num">${fmt(o.abonents)}</td>
        <td class="num ${o.sent ? "ok" : "muted"}">${fmt(o.sent)}</td>
        <td><button type="button" class="small" data-pick="${o.id}" ${o.abonents > o.sent ? "" : "disabled"}>Выбрать</button></td>
      </tr>`).join("") + `</tbody></table>`;
  } catch (e) {
    box.innerHTML = `<p class="err" style="padding:8px">${esc(e.message)}</p>`;
  }
}
$("outagesReload").addEventListener("click", loadOutages);

$("outages").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-pick]");
  if (!btn) return;
  const info = $("uploadInfo");
  info.classList.remove("hidden");
  info.innerHTML = "Подбор получателей…";
  state.upload = null;
  showFields([]);
  updateStart();
  try {
    const r = await api(`/api/outages/${btn.dataset.pick}/recipients`, { method: "POST" });
    state.upload = r;
    document.querySelectorAll("#outages tr").forEach((tr) =>
      tr.classList.toggle("selected", tr.dataset.id === String(r.outage.id)));
    const f = r.outage.fields;
    info.innerHTML =
      `<div>${esc(r.source)}</div>` +
      `<div>Получателей: <b class="ok">${fmt(r.count)}</b>` +
      (r.already ? ` · уже получили раньше: ${fmt(r.already)} (пропущены)` : "") +
      (r.invalid ? ` · некорректных ЛС: <span class="err">${fmt(r.invalid)}</span>` : "") + `</div>` +
      `<div class="muted">{дата}=${esc(f["дата"])} · {с}=${esc(f["с"])} · {до}=${esc(f["до"])}` +
      ` · {адрес}=${esc(f["адрес"] || "—")}</div>` +
      (r.outage.warning ? `<div class="err">${esc(r.outage.warning)}</div>` : "") +
      `<div class="muted">Пример ЛС: ${r.sample.map(esc).join(", ")}</div>`;
    showFields(r.fields, "Подставить из отключения:");
  } catch (err) {
    info.innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
  loadPreview();
});

// ---------- текст ----------
const msg = $("message");

function insertAtCursor(ch) {
  const { selectionStart: s, selectionEnd: e, value } = msg;
  msg.value = value.slice(0, s) + ch + value.slice(e);
  msg.selectionStart = msg.selectionEnd = s + ch.length;
  msg.focus();
  scheduleCheck();
}
document.querySelectorAll(".letter").forEach((btn) => {
  btn.addEventListener("click", () => insertAtCursor(btn.dataset.ch));
});
$("fieldBtns").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-field]");
  if (btn) insertAtCursor(`{${btn.dataset.field}}`);
});

let checkTimer = null;
function scheduleCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(checkText, 300);
}
msg.addEventListener("input", scheduleCheck);

async function checkText() {
  const text = msg.value;
  if (!text.trim()) {
    $("textStats").textContent = "0 символов";
    $("textWarnings").innerHTML = "";
    $("fixBtn").classList.add("hidden");
    state.textOk = false;
    loadPreview();
    return;
  }
  try {
    const r = await api("/api/text/check", { json: { message: text } });
    $("textStats").textContent =
      `${fmt(r.length)} символов · ${fmt(r.bytes_utf8)} байт UTF-8` +
      (r.has_kyrgyz ? " · есть кыргызские буквы ✓" : "");
    $("textWarnings").innerHTML =
      r.errors.map((w) => `<li class="error">${esc(w)}</li>`).join("") +
      r.warnings.map((w) => `<li>${esc(w)}</li>`).join("");
    $("fixBtn").classList.toggle("hidden", !r.fixable);
    state.textOk = r.errors.length === 0;
  } catch (e) {
    $("textWarnings").innerHTML = `<li class="error">${esc(e.message)}</li>`;
    state.textOk = false;
  }
  loadPreview();
}

// ---------- предпросмотр текста с подстановками ----------
async function loadPreview() {
  const card = $("previewCard");
  const text = msg.value;
  state.previewOk = true;
  state.samples = [];
  if (!hasFields(text)) {
    card.classList.add("hidden");
    updateStart();
    return;
  }
  card.classList.remove("hidden");
  if (!state.upload) {
    $("preview").innerHTML = `<span class="muted">В тексте есть подстановки — выберите получателей, чтобы увидеть результат.</span>`;
    state.previewOk = false;
    updateStart();
    return;
  }
  try {
    const r = await api("/api/preview", { json: { upload_id: state.upload.upload_id, message: text } });
    state.samples = r.samples;
    $("preview").innerHTML = r.samples.map((s) =>
      `<div class="muted">${esc(s.login)}</div><div class="sample">${esc(s.text)}</div>`).join("");
  } catch (e) {
    $("preview").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    state.previewOk = false;
  }
  updateStart();
}

$("fixBtn").addEventListener("click", async () => {
  try {
    const r = await api("/api/text/fix", { json: { message: msg.value } });
    msg.value = r.message;
    if (r.changes.length) alert("Исправлено:\n" + r.changes.join("\n"));
    checkText();
  } catch (e) { alert(e.message); }
});

// ---------- файл ----------
const drop = $("drop");
const fileInput = $("file");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => {
  e.preventDefault(); drop.classList.add("over");
}));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => {
  e.preventDefault(); drop.classList.remove("over");
}));
drop.addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length) uploadFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener("change", () => {
  if (fileInput.files.length) uploadFile(fileInput.files[0]);
  fileInput.value = "";
});

async function uploadFile(file) {
  const info = $("uploadInfo");
  info.classList.remove("hidden");
  info.innerHTML = `Загрузка и проверка «${esc(file.name)}»…`;
  state.upload = null;
  showFields([]);
  updateStart();
  const fd = new FormData();
  fd.append("file", file);
  try {
    const r = await api("/api/uploads", { method: "POST", body: fd });
    state.upload = r;
    let html =
      `<div>Файл: <b>${esc(r.source)}</b> <span class="muted">(${esc(r.encoding)}, колонка: ${esc(r.column)}` +
      (r.sheets > 1 ? `, листов: ${r.sheets}` : "") + `)</span></div>` +
      `<div>Получателей: <b class="ok">${fmt(r.count)}</b>` +
      ` · строк в файле: ${fmt(r.rows)} · дубликатов: ${fmt(r.duplicates)}` +
      ` · некорректных: <span class="${r.invalid ? "err" : ""}">${fmt(r.invalid)}</span></div>` +
      `<div class="muted">Пример: ${r.sample.map(esc).join(", ")}</div>`;
    if (r.invalid_samples.length) {
      html += `<details><summary class="muted">Некорректные строки (первые ${r.invalid_samples.length})</summary><ul>` +
        r.invalid_samples.map((s) =>
          `<li>${s.sheet ? esc(s.sheet) + ", " : ""}строка ${s.row}: «${esc(s.value)}»</li>`).join("") +
        `</ul></details>`;
    }
    info.innerHTML = html;
    showFields(r.fields);
  } catch (e) {
    info.innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
  loadPreview();
}

function showFields(fields, label = "Подставить из файла:") {
  $("fieldsLabel").textContent = label;
  $("fieldsBar").classList.toggle("hidden", !fields.length);
  $("fieldBtns").innerHTML = fields.map((f) =>
    `<button type="button" class="field" data-field="${esc(f)}">{${esc(f)}}</button>`).join("");
}

// ---------- тест и запуск ----------
function updateStart() {
  const ready = state.textOk && state.upload && state.previewOk;
  $("startBtn").disabled = !ready;
  $("startHint").textContent = ready
    ? `Будет отправлено ${fmt(state.upload.count)} уведомлений.`
    : (state.textOk && state.upload ? "Исправьте ошибку подстановки выше." : "Введите текст и выберите получателей.");
}

$("testBtn").addEventListener("click", async () => {
  const out = $("testResult");
  out.textContent = "Отправка…";
  out.className = "muted";
  try {
    const r = await api("/api/test-send", {
      json: { login: $("testLogin").value, message: msg.value, upload_id: state.upload?.upload_id || "" },
    });
    out.textContent = (r.status === "ok" ? `✓ Отправлено на ${r.login}` : `✗ ${r.status}: ${r.detail}`) +
      (r.note ? ` (${r.note})` : "");
    out.className = r.status === "ok" ? "ok" : "err";
  } catch (e) {
    out.textContent = e.message;
    out.className = "err";
  }
});

$("startBtn").addEventListener("click", async () => {
  if (!state.upload) return;
  const full = state.samples.length ? state.samples[0].text : msg.value.trim();
  const preview = full.slice(0, 200) + (full.length > 200 ? "…" : "");
  const label = state.samples.length ? `Пример для ${state.samples[0].login}` : "Текст";
  if (!confirm(`Отправить уведомление ${fmt(state.upload.count)} получателям?\n\n${label}:\n«${preview}»`)) return;
  $("startBtn").disabled = true;
  try {
    const job = await api("/api/jobs", {
      json: { upload_id: state.upload.upload_id, message: msg.value, name: $("jobName").value, start: true },
    });
    if (job.last_error) alert(job.last_error);
    state.upload = null;
    showFields([]);
    $("previewCard").classList.add("hidden");
    $("uploadInfo").classList.add("hidden");
    $("jobName").value = "";
    loadJobs();
    if (!$("tabOutages").classList.contains("hidden")) loadOutages();
  } catch (e) {
    alert(e.message);
  }
  updateStart();
});

// ---------- список рассылок ----------
const STATUS = {
  ready: "готова", running: "идёт", pausing: "ставится на паузу", paused: "на паузе",
  cancelling: "отменяется", cancelled: "отменена", done: "завершена",
};

function jobHtml(j) {
  const pct = (n) => (j.total ? (n / j.total) * 100 : 0);
  const left = j.total - j.processed;
  const a = [];
  if (j.status === "ready" || j.status === "paused")
    a.push(`<button class="small" data-act="start">${j.status === "paused" ? "Продолжить" : "Запустить"}</button>`);
  if (j.status === "running") a.push(`<button class="small secondary" data-act="pause">Пауза</button>`);
  if (["ready", "paused", "running"].includes(j.status))
    a.push(`<button class="small danger" data-act="cancel">Отменить</button>`);
  if (j.processed) a.push(`<a href="/api/jobs/${j.id}/report"><button class="small secondary">Отчёт CSV</button></a>`);
  if (["done", "cancelled", "paused"].includes(j.status) && j.error)
    a.push(`<button class="small secondary" data-act="retry">Повторить ошибки (${fmt(j.error)})</button>`);
  if (["done", "cancelled", "paused"].includes(j.status) && j.unknown)
    a.push(`<button class="small secondary" data-act="retry-unknown">Повторить ошибки + без ответа</button>`);

  return `<div class="job" data-id="${esc(j.id)}">
    <div class="job-head">
      <span class="job-title">${esc(j.name)}</span>
      <span>${j.auto ? `<span class="badge auto">авто</span> ` : ""}${j.queued ? `<span class="badge">в очереди</span> ` : ""}<span class="badge ${["running", "pausing", "cancelling"].includes(j.status) ? "running" : esc(j.status)}">${esc(STATUS[j.status] || j.status)}</span></span>
    </div>
    <div class="job-msg">${esc(j.message)}</div>
    <div class="bar">
      <span class="b-ok" style="width:${pct(j.ok)}%"></span>
      <span class="b-err" style="width:${pct(j.error)}%"></span>
      <span class="b-unk" style="width:${pct(j.unknown)}%"></span>
    </div>
    <div class="stats">
      <span>${fmt(j.processed)} / ${fmt(j.total)} (${pct(j.processed).toFixed(1)}%)</span>
      <span class="ok">✓ ${fmt(j.ok)}</span>
      <span class="err">✗ ${fmt(j.error)}</span>
      <span class="unk" title="Нет ответа от сервиса — сообщение могло дойти">? ${fmt(j.unknown)}</span>
      ${left > 0 ? `<span class="muted">осталось ${fmt(left)}</span>` : ""}
      <span class="muted">создана ${esc(j.created_at)}${j.finished_at ? " · завершена " + esc(j.finished_at) : ""}</span>
    </div>
    ${j.last_error ? `<div class="err" style="font-size:13px">${esc(j.last_error)}</div>` : ""}
    <div class="actions">${a.join("")}</div>
  </div>`;
}

async function loadJobs() {
  try {
    const jobs = await api("/api/jobs");
    $("jobs").innerHTML = jobs.length ? jobs.map(jobHtml).join("") : `<p class="muted">Пока нет рассылок.</p>`;
    const active = jobs.some((j) => ["running", "pausing", "cancelling"].includes(j.status));
    clearTimeout(loadJobs.t);
    loadJobs.t = setTimeout(loadJobs, active ? 1500 : 8000);
  } catch {
    clearTimeout(loadJobs.t);
    loadJobs.t = setTimeout(loadJobs, 5000);
  }
}

$("jobs").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.closest(".job").dataset.id;
  const act = btn.dataset.act;
  try {
    if (act === "cancel" && !confirm("Отменить рассылку? Продолжить её потом будет нельзя.")) return;
    if (act === "retry" || act === "retry-unknown") {
      if (act === "retry-unknown" && !confirm(
        "«Без ответа» — сообщения, на которые сервис не ответил. Часть из них могла дойти, " +
        "эти абоненты получат уведомление повторно. Продолжить?")) return;
      const job = await api(`/api/jobs/${id}/retry`, { json: { include_unknown: act === "retry-unknown" } });
      if (confirm(`Создана рассылка на ${fmt(job.total)} логинов. Запустить сейчас?`))
        await api(`/api/jobs/${job.id}/start`, { method: "POST" });
    } else {
      await api(`/api/jobs/${id}/${act}`, { method: "POST" });
    }
  } catch (err) { alert(err.message); }
  loadJobs();
});

loadJobs();
