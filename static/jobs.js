"use strict";
// История рассылок: фильтры, пагинация, управление.

renderTopbar("/jobs");

const PER_PAGE = 20;
const st = { q: "", kind: "", status: "", page: 1 };

function rowHtml(j) {
  const pct = (n) => (j.total ? (n / j.total) * 100 : 0);
  const left = j.total - j.processed;
  const a = [];
  if (j.status === "ready" || j.status === "paused")
    a.push(`<button class="small" data-act="start">${j.status === "paused" ? "Продолжить" : "Запустить"}</button>`);
  if (j.status === "running") a.push(`<button class="small ghost" data-act="pause">Пауза</button>`);
  if (["ready", "paused", "running"].includes(j.status)) a.push(`<button class="small danger" data-act="cancel">Отменить</button>`);
  if (j.processed) a.push(`<a class="btn ghost small" href="/api/jobs/${encodeURIComponent(j.id)}/report">Отчёт CSV</a>`);
  if (["done", "cancelled", "paused"].includes(j.status) && j.error)
    a.push(`<button class="small ghost" data-act="retry">Повторить ошибки</button>`);
  if (["done", "cancelled", "paused"].includes(j.status) && j.unknown)
    a.push(`<button class="small ghost" data-act="retry-unknown">Повторить без ответа</button>`);
  const kind = j.auto ? `<span class="tag auto">авто</span>` : j.outage_id ? `<span class="tag">по отключению</span>` : `<span class="tag">разовая</span>`;

  return `<tr class="trow" data-id="${esc(j.id)}">
    <td style="max-width:420px">
      <div class="cell-main">${esc(j.name)}</div>
      <div class="cell-sub" style="display:flex;gap:8px;align-items:center;margin-top:6px">${kind}
        <span title="${esc(j.message)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(j.message)}</span></div>
      ${j.last_error ? `<div class="cell-sub warn">${esc(j.last_error)}</div>` : ""}
    </td>
    <td>${jobBadge(j)}</td>
    <td>
      <div class="progress" aria-label="Отправлено ${j.processed} из ${j.total}">
        <span class="p-ok" style="width:${pct(j.ok)}%"></span>
        <span class="p-err" style="width:${pct(j.error)}%"></span>
        <span class="p-unk" style="width:${pct(j.unknown)}%"></span>
      </div>
      <div class="cell-sub" style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px">
        <span>${fmt(j.processed)} из ${fmt(j.total)}</span>
        <span class="ok">${fmt(j.ok)} доставлено</span>
        ${j.error ? `<span class="err">${fmt(j.error)} с ошибкой</span>` : ""}
        ${j.unknown ? `<span class="warn" title="Сервис не ответил: сообщение могло дойти">${fmt(j.unknown)} без ответа</span>` : ""}
        ${left > 0 && j.status !== "cancelled" ? `<span class="dim">осталось ${fmt(left)}</span>` : ""}
      </div>
    </td>
    <td class="hide-sm" style="white-space:nowrap"><div>${esc(j.created_at.slice(0, 16))}</div>
      ${j.finished_at ? `<div class="cell-sub">завершена ${esc(j.finished_at.slice(11, 16))}</div>` : ""}</td>
    <td class="num"><div class="row" style="justify-content:flex-end;gap:6px">${a.join("")}</div></td>
  </tr>`;
}

async function load() {
  clearTimeout(load.t);
  const params = new URLSearchParams({
    offset: String((st.page - 1) * PER_PAGE), limit: String(PER_PAGE),
    q: st.q, kind: st.kind, status: st.status,
  });
  try {
    const r = await api("/api/jobs?" + params);
    const pages = Math.max(1, Math.ceil(r.total / PER_PAGE));
    if (st.page > pages) { st.page = pages; return load(); }
    $("rows").innerHTML = r.items.length ? r.items.map(rowHtml).join("")
      : `<tr><td colspan="5" class="empty">${st.q || st.kind || st.status
        ? "Ничего не найдено. Измените поиск или фильтр."
        : "Рассылок пока нет. Запустите отправку на странице «Отключения» или «Разовая рассылка»."}</td></tr>`;
    const from = (st.page - 1) * PER_PAGE;
    $("pager").innerHTML = pagerHtml(st.page, pages, r.total, r.total ? from + 1 : 0, from + r.items.length);
    load.t = setTimeout(load, r.active ? 2000 : 8000);
  } catch (e) {
    $("rows").innerHTML = `<tr><td colspan="5" class="empty err">${esc(e.message)}</td></tr>`;
    load.t = setTimeout(load, 8000);
  }
}

function bindSeg(id, key) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    $(id).querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    st[key] = b.dataset[key];
    st.page = 1;
    load();
  });
}
bindSeg("kinds", "kind");
bindSeg("statuses", "status");

let qTimer;
$("q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { st.q = e.target.value; st.page = 1; load(); }, 250);
});
$("pager").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-page]");
  if (b && !b.disabled) { st.page = Number(b.dataset.page); load(); window.scrollTo({ top: 0, behavior: "smooth" }); }
});

$("rows").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.closest("tr").dataset.id;
  const act = btn.dataset.act;
  try {
    if (act === "cancel" && !confirm("Отменить рассылку? Продолжить её потом будет нельзя.")) return;
    if (act === "retry" || act === "retry-unknown") {
      if (act === "retry-unknown" && !confirm(
        "«Без ответа» — сервис не ответил, часть сообщений могла дойти. Эти абоненты могут получить уведомление второй раз. Продолжить?")) return;
      const job = await api(`/api/jobs/${id}/retry`, { json: { include_unknown: act === "retry-unknown" } });
      if (confirm(`Создана рассылка на ${fmt(job.total)} ${plural(job.total, "получателя", "получателей", "получателей")}. Отправить сейчас?`))
        await api(`/api/jobs/${job.id}/start`, { method: "POST" });
    } else {
      await api(`/api/jobs/${id}/${act}`, { method: "POST" });
      if (act === "pause") toast("Рассылка встанет на паузу после текущих сообщений. Очередь тоже остановится.");
    }
  } catch (err) { toast(err.message, true); }
  load();
  loadPulse();
});

load();
