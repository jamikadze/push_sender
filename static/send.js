"use strict";
// Рассылка по файлу: загрузка, текст с подстановками, тест, запуск.

renderTopbar("/send");
document.querySelectorAll(".letters").forEach((el) => { el.innerHTML = lettersHtml(); });

const state = { upload: null, textOk: false, previewOk: true, samples: [] };
const hasFields = (t) => /\{[^{}\s]+\}/.test(t);
const msg = $("message");

// ---------- текст ----------
let checkTimer;
msg.addEventListener("input", () => { clearTimeout(checkTimer); checkTimer = setTimeout(onText, 300); });

async function onText() {
  try {
    const r = await checkText(msg.value);
    state.textOk = r.ok;
    $("textStats").textContent = r.stats;
    $("textWarnings").innerHTML = r.html;
    $("fixBtn").classList.toggle("hidden", !r.fixable);
  } catch (e) {
    state.textOk = false;
    $("textWarnings").innerHTML = `<li class="error">${esc(e.message)}</li>`;
  }
  $("step2").classList.toggle("done", state.textOk);
  loadPreview();
}

$("fixBtn").addEventListener("click", async () => {
  try {
    const r = await api("/api/text/fix", { json: { message: msg.value } });
    msg.value = r.message;
    if (r.changes.length) toast("Исправлено: " + r.changes.join("; "));
    onText();
  } catch (e) { toast(e.message, true); }
});

async function loadPreview() {
  const box = $("previewBox");
  state.previewOk = true;
  state.samples = [];
  if (!hasFields(msg.value)) { box.classList.add("hidden"); updateStart(); return; }
  box.classList.remove("hidden");
  if (!state.upload) {
    $("preview").innerHTML = `<span class="muted">В тексте есть подстановки: загрузите файл, чтобы увидеть результат.</span>`;
    state.previewOk = false;
    updateStart();
    return;
  }
  try {
    const r = await api("/api/preview", { json: { upload_id: state.upload.upload_id, message: msg.value } });
    state.samples = r.samples;
    $("preview").innerHTML = r.samples.map((s) =>
      `<div><div class="dim" style="font-size:12px;margin-bottom:4px">${esc(s.login)}</div><div class="sample">${esc(s.text)}</div></div>`).join("");
  } catch (e) {
    $("preview").innerHTML = `<span class="err">${esc(e.message)}</span>`;
    state.previewOk = false;
  }
  updateStart();
}

// ---------- источник получателей: список или файл ----------
document.querySelector('[data-src]').parentElement.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-src]");
  if (!b) return;
  b.parentElement.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $("srcList").classList.toggle("hidden", b.dataset.src !== "list");
  $("drop").classList.toggle("hidden", b.dataset.src !== "file");
});

$("loginsBtn").addEventListener("click", () => useUpload(
  "Проверка списка…",
  () => api("/api/uploads/text", { json: { text: $("logins").value } }),
));
let loginsTimer;
$("logins").addEventListener("input", () => {
  // список изменился - прежняя проверка больше не годится
  if (state.upload && state.upload.source === "Список вручную") {
    clearTimeout(loginsTimer);
    loginsTimer = setTimeout(() => $("loginsBtn").click(), 600);
  }
});

// ---------- файл ----------
const drop = $("drop");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => { if (e.dataTransfer.files.length) uploadFile(e.dataTransfer.files[0]); });
$("file").addEventListener("change", () => {
  if ($("file").files.length) uploadFile($("file").files[0]);
  $("file").value = "";
});

function uploadFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  return useUpload(`Проверка «${file.name}»…`, () => api("/api/uploads", { method: "POST", body: fd }));
}

async function useUpload(progress, request) {
  const info = $("uploadInfo");
  info.classList.remove("hidden");
  info.innerHTML = `<span class="muted">${esc(progress)}</span>`;
  state.upload = null;
  showFields([]);
  $("step1").classList.remove("done");
  updateStart();
  try {
    const r = await request();
    state.upload = r;
    info.innerHTML =
      `<div class="stats-line">
        <span>Получателей <b class="turq">${fmt(r.count)}</b></span>
        <span>Строк <b>${fmt(r.rows)}</b></span>
        <span>Дубликатов <b>${fmt(r.duplicates)}</b></span>
        <span>Некорректных <b class="${r.invalid ? "err" : ""}">${fmt(r.invalid)}</b></span>
      </div>
      <div class="muted" style="font-size:13px;margin-top:8px">${r.source === "Список вручную" ? "" : `${esc(r.source)}: колонка «${esc(r.column)}», ${esc(r.encoding)}` +
      (r.sheets > 1 ? `, листов ${r.sheets}` : "") + ". "}Например: ${r.sample.map(esc).join(", ")}</div>` +
      (r.invalid_samples.length ? `<details style="margin-top:6px"><summary class="muted" style="cursor:pointer;font-size:13px">Некорректные строки</summary><ul class="result-list" style="margin-top:6px;font-size:13px">` +
        r.invalid_samples.map((s) => `<li>${s.sheet ? esc(s.sheet) + ", " : ""}строка ${s.row}: «${esc(s.value)}»</li>`).join("") + `</ul></details>` : "");
    showFields(r.fields);
    $("step1").classList.add("done");
  } catch (e) {
    info.innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
  loadPreview();
}

function showFields(fields) {
  $("fieldsBox").classList.toggle("hidden", !fields.length);
  $("fieldBtns").innerHTML = chipsHtml(fields);
}

// ---------- тест и запуск ----------
function updateStart() {
  const ready = state.textOk && state.upload && state.previewOk;
  $("startBtn").disabled = !ready;
  $("startBtn").textContent = state.upload
    ? `Отправить ${fmt(state.upload.count)} ${plural(state.upload.count, "получателю", "получателям", "получателям")}` : "Отправить";
  $("startHint").textContent = ready ? ""
    : state.textOk && state.upload ? "Исправьте подстановки в тексте."
      : !state.upload ? "Укажите получателей и нажмите «Проверить список» или загрузите файл." : "Напишите текст уведомления.";
}

$("testBtn").addEventListener("click", async () => {
  const out = $("testResult");
  out.className = "muted";
  out.textContent = "Отправка…";
  try {
    const r = await api("/api/test-send", { json: { login: $("testLogin").value, message: msg.value, upload_id: state.upload?.upload_id || "" } });
    out.className = r.status === "ok" ? "ok" : "err";
    out.textContent = (r.status === "ok" ? `Отправлено на ${r.login}` : `Не отправлено (${r.status}): ${r.detail}`) + (r.note ? `, ${r.note}` : "");
  } catch (e) { out.className = "err"; out.textContent = e.message; }
});

$("startBtn").addEventListener("click", async () => {
  if (!state.upload) return;
  const text = state.samples.length ? state.samples[0].text : msg.value.trim();
  if (!confirm(`Отправить уведомление ${fmt(state.upload.count)} ${plural(state.upload.count, "получателю", "получателям", "получателям")}?\n\n«${text.slice(0, 240)}»`)) return;
  $("startBtn").disabled = true;
  try {
    const job = await api("/api/jobs", { json: { upload_id: state.upload.upload_id, message: msg.value, name: $("jobName").value, start: true } });
    if (job.last_error) toast(job.last_error, true);
    location.href = "/jobs";
  } catch (e) {
    toast(e.message, true);
    updateStart();
  }
});

updateStart();
