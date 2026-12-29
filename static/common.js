"use strict";
// Общее для всех страниц: запросы, форматирование, верхняя панель и строка состояния.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));
const fmt = (n) => Number(n || 0).toLocaleString("ru-RU");
const plural = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
};

async function api(url, opts = {}) {
  const init = { ...opts };
  if (opts.json !== undefined) {
    init.method = init.method || "POST";
    init.headers = { "Content-Type": "application/json; charset=utf-8" };
    init.body = JSON.stringify(opts.json);
  }
  const resp = await fetch(url, init);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const d = data.detail;
    throw new Error(typeof d === "string" ? d : `Ошибка ${resp.status}`);
  }
  return data;
}

function toast(text, isError = false) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    el.setAttribute("role", "status");
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add("hidden"), isError ? 7000 : 3500);
}

// ---------- верхняя панель ----------
const LOGO = `<svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
  <rect x="1" y="1" width="24" height="24" rx="5" fill="none" stroke="#1ED3C4" stroke-width="1.5"/>
  <path d="M14.5 4.5 7.5 14h5l-1 7.5 7-9.5h-5z" fill="#2BD576"/></svg>`;

function renderTopbar(active) {
  const pages = [
    ["/", "Отключения"],
    ["/send", "Разовая рассылка"],
    ["/jobs", "История рассылок"],
  ];
  const bar = document.createElement("header");
  bar.className = "topbar";
  bar.innerHTML =
    `<a class="brand" href="/">${LOGO}Push-уведомления</a>` +
    `<nav class="nav" aria-label="Разделы">` +
    pages.map(([href, name]) =>
      `<a href="${href}"${href === active ? ' aria-current="page"' : ""}>${name}</a>`).join("") +
    `</nav><span class="service" id="service"></span>`;
  const pulse = document.createElement("section");
  pulse.className = "pulse";
  pulse.id = "pulse";
  pulse.setAttribute("aria-label", "Состояние отправки");
  document.body.prepend(bar, pulse);
  api("/api/config").then((c) => {
    $("service").textContent = `Push-сервис ${c.push_base_url}, ${c.concurrency} ${plural(c.concurrency, "поток", "потока", "потоков")}`;
  }).catch(() => {});
  loadPulse();
}

// ---------- строка состояния: доставлено сегодня, очередь, что идёт ----------
async function loadPulse() {
  clearTimeout(loadPulse.t);
  try {
    const s = await api("/api/summary");
    const t = s.today, r = s.running;
    const pct = r && r.total ? (r.processed / r.total) * 100 : 0;
    $("pulse").innerHTML =
      `<div class="cell"><div class="v ok">${fmt(t.ok)}</div><div class="k">доставлено сегодня</div></div>` +
      `<div class="cell"><div class="v${t.error ? " err" : ""}">${fmt(t.error)}</div><div class="k">с ошибкой</div></div>` +
      `<div class="cell" title="Сервис не ответил: сообщение могло дойти"><div class="v${t.unknown ? " warn" : ""}">${fmt(t.unknown)}</div><div class="k">без ответа</div></div>` +
      `<div class="cell"><div class="v">${fmt(s.queue_jobs)}</div><div class="k">${s.queue_jobs
        ? `в очереди, ${fmt(s.queue_abonents)} ${plural(s.queue_abonents, "абонент", "абонента", "абонентов")}`
        : "очередь пуста"}</div></div>` +
      `<div class="cell">${r
        ? `<div class="now-name">Сейчас отправляется: ${esc(r.name)}</div>
           <div class="meter"><span style="width:${pct.toFixed(1)}%"></span></div>
           <div class="k">${fmt(r.processed)} из ${fmt(r.total)}</div>`
        : `<div class="now-name muted">Сейчас ничего не отправляется</div>`}</div>`;
    loadPulse.t = setTimeout(loadPulse, r || s.queue_jobs ? 2000 : 10000);
  } catch {
    loadPulse.t = setTimeout(loadPulse, 10000);
  }
}

// ---------- статус рассылки ----------
const JOB_STATUS = {
  ready: ["Готова", ""], running: ["Отправляется", "running"], pausing: ["Ставится на паузу", "paused"],
  paused: ["На паузе", "paused"], cancelling: ["Отменяется", "cancelled"],
  cancelled: ["Отменена", "cancelled"], done: ["Отправлено", "done"],
};
function jobBadge(j) {
  if (j.queued && (j.status === "ready" || j.status === "paused")) return `<span class="badge queued">В очереди</span>`;
  const [name, cls] = JOB_STATUS[j.status] || [j.status, ""];
  if (j.status === "done" && j.error) return `<span class="badge problem">Отправлено, ошибок ${fmt(j.error)}</span>`;
  return `<span class="badge ${cls}">${esc(name)}</span>`;
}

// ---------- пагинация ----------
function pagerHtml(page, pages, total, from, to) {
  if (!total) return "";
  const nums = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  return `<span class="muted">${fmt(from)}–${fmt(to)} из ${fmt(total)}</span>` +
    (pages > 1 ? `<div class="pages">
      <button class="ghost small" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="Предыдущая страница">‹</button>
      ${nums.map((p) => p === "…" ? `<span class="gap">…</span>`
        : `<button class="ghost small" data-page="${p}" ${p === page ? 'aria-current="page"' : ""}>${p}</button>`).join("")}
      <button class="ghost small" data-page="${page + 1}" ${page >= pages ? "disabled" : ""} aria-label="Следующая страница">›</button>
    </div>` : "");
}

// ---------- проверка текста (кыргызские буквы, лишние символы) ----------
async function checkText(text) {
  if (!text.trim()) return { ok: false, html: "", stats: "" };
  const r = await api("/api/text/check", { json: { message: text } });
  return {
    ok: r.errors.length === 0,
    fixable: r.fixable,
    stats: `${fmt(r.length)} ${plural(r.length, "символ", "символа", "символов")}` +
      (r.has_kyrgyz ? ", есть кыргызские буквы" : ""),
    html: r.errors.map((w) => `<li class="error">${esc(w)}</li>`).join("") +
      r.warnings.map((w) => `<li>${esc(w)}</li>`).join(""),
  };
}

function insertAt(ta, text) {
  const { selectionStart: a, selectionEnd: b, value } = ta;
  ta.value = value.slice(0, a) + text + value.slice(b);
  ta.selectionStart = ta.selectionEnd = a + text.length;
  ta.focus();
  ta.dispatchEvent(new Event("input"));
}

const chipsHtml = (fields) => fields.map((f) =>
  `<button type="button" class="chip" data-insert="{${esc(f)}}">{${esc(f)}}</button>`).join("");
const LETTERS = ["ң", "ө", "ү", "Ң", "Ө", "Ү"];
const lettersHtml = () => LETTERS.map((ch) =>
  `<button type="button" class="chip" data-insert="${ch}" aria-label="Вставить ${ch}">${ch}</button>`).join("");

// клик по кнопке с data-insert вставляет текст в связанное поле
document.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-insert]");
  if (!btn) return;
  const box = btn.closest("[data-for]");
  const ta = box && $(box.dataset.for);
  if (ta) insertAt(ta, btn.dataset.insert);
});
