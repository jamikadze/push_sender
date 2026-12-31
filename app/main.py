import mimetypes

# На Windows реестр иногда отдаёт .js как text/plain - фиксируем типы явно
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")

import asyncio
import json
import re
import secrets
from datetime import datetime
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from loguru import logger
from pydantic import BaseModel

from . import db, outages, template, text_check
from .config import BASE_DIR, settings
from .jobs import JobConflict, JobManager
from .log import setup_logging
from .parser import ParseError, parse_file
from .sender import make_client, send_push, short

settings.DATA_DIR.mkdir(parents=True, exist_ok=True)
UPLOADS_DIR = settings.DATA_DIR / "uploads"
UPLOADS_DIR.mkdir(exist_ok=True)

setup_logging()

manager = JobManager(settings.DATA_DIR)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info(
        "Старт: push-сервис {} (режим {}, потоков {}, таймаут {} c)",
        settings.PUSH_BASE_URL, settings.PUSH_MODE, settings.PUSH_CONCURRENCY, settings.PUSH_TIMEOUT,
    )
    manager.load()
    logger.info("Загружено рассылок: {}", len(manager.jobs))
    if manager.queue:
        logger.info("В очереди автоматических рассылок: {}", len(manager.queue))
        manager.kick()
    yield
    logger.info("Остановка сервера")
    await manager.shutdown()
    await db.close()


app = FastAPI(title="Push-рассылка", lifespan=lifespan)
STATIC_DIR = BASE_DIR / "static"
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------- модели ----------
class TextIn(BaseModel):
    message: str


class TestSendIn(BaseModel):
    login: str
    message: str
    upload_id: str = ""  # нужен, если в тексте есть подстановки {колонка}


class PreviewIn(BaseModel):
    upload_id: str
    message: str


class JobIn(BaseModel):
    upload_id: str
    message: str
    name: str = ""
    start: bool = True


class RetryIn(BaseModel):
    include_unknown: bool = False


class LoginsIn(BaseModel):
    text: str  # логины через перенос строки, пробел, запятую или точку с запятой


class AutoTestIn(BaseModel):
    login: str
    message: str = ""  # пусто - сохранённый шаблон


class TemplateIn(BaseModel):
    message: str
    enabled: bool = True


# ---------- helpers ----------
def _check_message(message: str) -> str:
    info = text_check.analyze(message)
    if info["errors"]:
        raise HTTPException(400, " ".join(info["errors"]))
    return info["normalized"]


def _job_or_404(job_id: str):
    try:
        return manager.get(job_id)
    except KeyError:
        raise HTTPException(404, "Рассылка не найдена")


def _upload_path(upload_id: str) -> Path:
    if not upload_id.isalnum():
        raise HTTPException(400, "Некорректный upload_id")
    return UPLOADS_DIR / f"{upload_id}.json"


def _load_upload(upload_id: str) -> dict:
    path = _upload_path(upload_id)
    if not path.exists():
        raise HTTPException(404, "Файл получателей не найден, загрузите его заново")
    return json.loads(path.read_text(encoding="utf-8"))


def _personalize(message: str, payload: dict) -> dict[str, dict[str, str]] | None:
    """Для текста с {колонка} готовит значения по каждому логину.

    None - подстановок в тексте нет. Если колонки нет в файле или у кого-то
    пустое значение - ошибка 400: лучше исправить файл, чем отправить
    «ваш счёт изменён с  на ».
    """
    names = template.placeholders(message)
    if not names:
        return None
    fields = payload.get("fields") or []
    missing = template.unknown(message, fields)
    if missing:
        have = ", ".join("{" + f + "}" for f in fields) or "нет (в первой строке файла нет заголовков)"
        raise HTTPException(
            400, f"Нет таких подстановок: {', '.join('{' + m + '}' for m in missing)}. Есть: {have}"
        )
    rows = payload.get("values") or {}
    values: dict[str, dict[str, str]] = {}
    bad: list[str] = []
    for login in payload["logins"]:
        v = template.row_values(rows.get(login, {}), names)
        _, empty = template.render(message, v)
        if empty:
            bad.append(f"{login} ({', '.join(empty)})")
        values[login] = v
    if bad:
        raise HTTPException(
            400,
            f"Пустые значения для подстановки у {len(bad)} получателей: "
            + "; ".join(bad[:10]) + (" …" if len(bad) > 10 else "")
            + ". Заполните их в файле или уберите эти строки.",
        )
    return values


# ---------- страницы ----------
def _page(name: str) -> FileResponse:
    # no-cache: после обновления приложения страница сразу берёт новые скрипты
    return FileResponse(STATIC_DIR / name, media_type="text/html; charset=utf-8",
                        headers={"Cache-Control": "no-cache"})


@app.get("/")
async def index():
    return _page("index.html")


@app.get("/send")
async def send_page():
    return _page("send.html")


@app.get("/jobs")
async def jobs_page():
    return _page("jobs.html")


@app.get("/api/config")
async def get_config():
    return {
        "push_mode": settings.PUSH_MODE,
        "push_base_url": settings.PUSH_BASE_URL,
        "concurrency": settings.PUSH_CONCURRENCY,
        "min_login_digits": settings.MIN_LOGIN_DIGITS,
        "max_login_digits": settings.MAX_LOGIN_DIGITS,
        "max_upload_mb": settings.MAX_UPLOAD_MB,
        "outages_enabled": outages.enabled() and db.enabled(),
        "outage_type": settings.OUTAGE_TYPE,
        "outage_days": settings.OUTAGE_DAYS_AHEAD,
        "outage_fields": outages.FIELD_NAMES,
    }


# ---------- текст ----------
@app.post("/api/text/check")
async def check_text(body: TextIn):
    return text_check.analyze(body.message)


@app.post("/api/text/fix")
async def fix_text(body: TextIn):
    fixed, changes = text_check.fix(body.message)
    return {"message": fixed, "changes": changes}


# ---------- файл получателей ----------
@app.post("/api/uploads")
async def upload(file: UploadFile = File(...)):
    data = await file.read(settings.MAX_UPLOAD_MB * 1024 * 1024 + 1)
    if len(data) > settings.MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"Файл больше {settings.MAX_UPLOAD_MB} МБ")
    try:
        res = await run_in_threadpool(parse_file, file.filename or "", data)
    except ParseError as e:
        logger.warning("Файл «{}» не принят: {}", file.filename, e)
        raise HTTPException(400, str(e))
    logger.info(
        "Загружен файл «{}»: логинов {}, дублей {}, некорректных {}",
        file.filename, len(res.logins), res.duplicates, res.invalid,
    )
    return _save_upload(file.filename or "", res)


@app.post("/api/uploads/text")
async def upload_text(body: LoginsIn):
    """Разовая рассылка: логины вписаны вручную, без файла."""
    lines = "\n".join(x for x in re.split(r"[\s,;]+", body.text) if x)
    if not lines:
        raise HTTPException(400, "Впишите хотя бы один логин.")
    try:
        res = await run_in_threadpool(parse_file, "список.txt", lines.encode("utf-8"))
    except ParseError as e:
        raise HTTPException(400, str(e).replace("В файле", "В списке"))
    logger.info("Список логинов вручную: {}, дублей {}, некорректных {}",
                len(res.logins), res.duplicates, res.invalid)
    return _save_upload("Список вручную", res)


def _save_upload(source: str, res) -> dict:
    upload_id = uuid.uuid4().hex
    payload = {
        "source": source, "logins": res.logins,
        "fields": res.fields, "values": res.values,
    }
    _upload_path(upload_id).write_text(json.dumps(payload), encoding="utf-8")
    return {
        "upload_id": upload_id,
        "source": source,
        "count": len(res.logins),
        "rows": res.rows,
        "duplicates": res.duplicates,
        "invalid": res.invalid,
        "invalid_samples": res.invalid_samples,
        "column": res.column,
        "encoding": res.encoding,
        "sheets": res.sheets,
        "sample": res.logins[:5],
        "fields": res.fields,
    }


# ---------- получатели из журнала отключений ----------
def _need_outages() -> None:
    if not (outages.enabled() and db.enabled()):
        raise HTTPException(400, "Не настроены OUTAGE_JOURNAL_* или DATABASE_URL в .env")


MISSED_HOURS = 24  # за сколько часов назад показывать отключения, которые прошли без уведомления


def _empty_fields(message: str, fields: dict[str, str]) -> list[str]:
    """Подстановки шаблона, которые в этой записи пустые ({лс} всегда есть)."""
    return [n for n in template.placeholders(message) if n != "лс" and not fields.get(n)]


def _auto_reason(info: dict, abonents: int, message: str) -> str:
    """Почему авторассылка пропускает отключение (пусто - не пропускает)."""
    if info["warning"]:
        return info["warning"]
    if not abonents:
        return "нет абонентов"
    empty = _empty_fields(message, info["fields"]) if message else []
    if empty:
        return "в записи пустые поля для шаблона: " + ", ".join("{" + e + "}" for e in empty)
    return ""


def _missed_reason(rec: dict, info: dict, abonents: int, tpl: dict | None) -> str:
    """Почему по уже начавшемуся отключению уведомление не ушло."""
    reason = _auto_reason(info, abonents, (tpl or {}).get("message") or "")
    if reason:
        return reason
    if not tpl or not (tpl.get("message") or "").strip():
        return "не задан шаблон автоматической рассылки"
    if not tpl.get("enabled"):
        return "автоматическая рассылка выключена"
    start, created = outages._dt(rec.get("outage_date")), outages.created_at(rec)
    if start and created:
        start, created = start.replace(tzinfo=None), created.replace(tzinfo=None)
        if created >= start:
            return f"запись внесена в журнал в {created:%H:%M}, уже после начала отключения"
        mins = int((start - created).total_seconds() // 60)
        return (f"запись внесена в {created:%H:%M}, за {mins} мин до начала; "
                "за это время авторассылка не запускалась - проверьте планировщик")
    return "до начала отключения авторассылка не запускалась - проверьте планировщик"


@app.get("/api/outages")
async def list_outages():
    """Ближайшие отключения нужного вида: сколько абонентов затронуто и скольким уже отправлено.

    missed - отключения за последние MISSED_HOURS часов, которые уже начались,
    а рассылки по ним не было: в основной список они больше не попадают.
    """
    _need_outages()
    try:
        recs, past = await asyncio.gather(outages.upcoming(), outages.started(MISSED_HOURS))
    except Exception as e:
        logger.warning("Журнал отключений недоступен: {}", e)
        raise HTTPException(502, f"Журнал отключений недоступен: {e}")
    done = await db.outages_with_campaign([r["id"] for r in past])
    past = [r for r in past if r["id"] not in done]
    every = recs + past
    counts = await db.count_recipients_many([(r["id"], outages.tp_ids(r), r.get("feeder")) for r in every])
    sent = await db.sent_by_outage([r["id"] for r in recs])
    tpl = await db.get_template(settings.OUTAGE_TYPE)
    message = (tpl or {}).get("message") or ""
    jobs = manager.by_outage()
    items = []
    for r in recs:
        item = outages.summary(r)
        item["abonents"] = counts.get(r["id"], 0)
        item["sent"] = sent.get(r["id"], 0)
        j = jobs.get(r["id"])
        item["job"] = ({"id": j.id, "status": j.status, "queued": j.id in manager.queue,
                        "processed": j.ok + j.error + j.unknown, "total": j.total,
                        "error": j.error, "auto": j.auto} if j else None)
        # почему авторассылка не возьмёт это отключение (только пока рассылки по нему нет)
        item["auto_skip"] = "" if (j or item["sent"]) else _auto_reason(item, item["abonents"], message)
        items.append(item)
    now = datetime.now()
    missed = []
    for r in reversed(past):  # самые недавние сверху
        item = outages.summary(r)
        item["abonents"] = counts.get(r["id"], 0)
        item["reason"] = _missed_reason(r, item, item["abonents"], tpl)
        created = outages.created_at(r)
        item["created_date"] = created.isoformat() if created else None
        end = outages._dt(r.get("recovery_date"))
        item["ongoing"] = bool(end and end.replace(tzinfo=None) > now)
        missed.append(item)
    return {"items": items, "missed": missed, "missed_hours": MISSED_HOURS,
            "now": now.isoformat(timespec="seconds")}


class ExportIn(BaseModel):
    rows: list[dict]


EXPORT_COLUMNS = [
    ("id", "№ записи", 10), ("date", "Дата", 12), ("from", "С", 7), ("to", "До", 12),
    ("region", "РЭС", 22), ("substation", "ПС", 28), ("feeder", "Фидер", 26),
    ("address", "Адрес", 50), ("tp_count", "Кол-во ТП", 10), ("tp_names", "ТП", 50),
    ("abonents", "Абонентов", 11), ("sent", "Отправлено", 11), ("status", "Статус", 18),
    ("problem", "Что исправить", 50),
]


def _build_xlsx(rows: list[dict]) -> bytes:
    import io

    import openpyxl
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Отключения"
    ws.append([c[1] for c in EXPORT_COLUMNS])
    for r in rows:
        ws.append([r.get(k, "") for k, _, _ in EXPORT_COLUMNS])
    head_fill = PatternFill("solid", fgColor="0B1513")
    for cell in ws[1]:
        cell.font = Font(bold=True, color="1ED3C4")
        cell.fill = head_fill
        cell.alignment = Alignment(vertical="center")
    for i, (_, _, w) in enumerate(EXPORT_COLUMNS, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    wrap = Alignment(wrap_text=True, vertical="top")
    for row in ws.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = wrap
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


@app.post("/api/outages/export")
async def export_outages(body: ExportIn):
    """Выгружает показанный список отключений в Excel (например, для диспетчеров)."""
    from urllib.parse import quote

    from fastapi.responses import Response

    if len(body.rows) > 20000:
        raise HTTPException(400, "Слишком много строк для выгрузки")
    data = await run_in_threadpool(_build_xlsx, body.rows)
    name = f"otklyucheniya_{datetime.now():%Y-%m-%d_%H%M}.xlsx"
    return Response(
        data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"},
    )


@app.post("/api/outages/{record_id}/recipients")
async def outage_recipients(record_id: int):
    """Готовит получателей по отключению - дальше как с загруженным файлом."""
    _need_outages()
    try:
        rec = await outages.get(record_id)
    except outages.OutageError as e:
        if e.status == 404:
            raise HTTPException(404, "Запись удалена из журнала отключений")
        raise HTTPException(502, str(e))
    if outages.is_deleted(rec):
        raise HTTPException(400, "Запись удалена из журнала отключений (deleted_date)")
    logins, already = await db.recipients(outages.tp_ids(rec), rec.get("feeder"), record_id)
    bad = [l for l in logins if not (l.isdigit() and settings.MIN_LOGIN_DIGITS <= len(l) <= settings.MAX_LOGIN_DIGITS)]
    logins = [l for l in logins if l not in set(bad)]
    if not logins:
        raise HTTPException(400, "По этому отключению некому отправлять"
                            + (f" (уже получили: {already})" if already else ""))
    info = outages.summary(rec)
    vals = info["fields"]
    source = (f"Отключение №{record_id}: {vals['дата']} {vals['с']}–{vals['до']}, "
              f"{info['substation_name'] or ''} / {info['feeder_name'] or ''}")
    upload_id = uuid.uuid4().hex
    payload = {
        "source": source, "logins": logins, "outage_id": record_id,
        "fields": outages.FIELD_NAMES,
        "values": {l: {**vals, "лс": l} for l in logins},
    }
    _upload_path(upload_id).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    logger.info("Отключение {}: получателей {}, уже получили {}, некорректных ЛС {}",
                record_id, len(logins), already, len(bad))
    return {
        "upload_id": upload_id, "source": source, "count": len(logins),
        "already": already, "invalid": len(bad), "invalid_samples": bad[:5],
        "sample": logins[:5], "fields": outages.FIELD_NAMES,
        "outage": info,
    }


# ---------- автоматическая рассылка ----------
_auto_lock = asyncio.Lock()


def _check_template(message: str) -> str:
    message = _check_message(message)
    unknown = template.unknown(message, outages.FIELD_NAMES)
    if unknown:
        raise HTTPException(400, "Нет таких подстановок: " + ", ".join("{" + u + "}" for u in unknown)
                            + ". Есть: " + ", ".join("{" + f + "}" for f in outages.FIELD_NAMES))
    return message


@app.get("/api/auto/template")
async def get_template():
    _need_outages()
    tpl = await db.get_template(settings.OUTAGE_TYPE)
    return tpl or {"outage_type": settings.OUTAGE_TYPE, "message": "", "enabled": False, "updated_at": None}


@app.put("/api/auto/template")
async def put_template(body: TemplateIn):
    _need_outages()
    message = _check_template(body.message)
    tpl = await db.save_template(settings.OUTAGE_TYPE, message, body.enabled)
    logger.info("Шаблон автоматической рассылки «{}» сохранён (включён: {})", settings.OUTAGE_TYPE, body.enabled)
    return tpl


@app.post("/api/auto/test")
async def auto_test(body: AutoTestIn):
    """Тест шаблона на свой номер: подставляются данные ближайшего отключения."""
    _need_outages()
    login = "".join(c for c in body.login if c.isdigit())
    if not (settings.MIN_LOGIN_DIGITS <= len(login) <= settings.MAX_LOGIN_DIGITS):
        raise HTTPException(400, "Некорректный логин")
    message = body.message
    if not message.strip():
        tpl = await db.get_template(settings.OUTAGE_TYPE)
        message = (tpl or {}).get("message") or ""
    if not message.strip():
        raise HTTPException(400, "Текст уведомления пустой")
    message = _check_template(message)
    note = ""
    fields: dict[str, str] = {}
    try:
        rec = next((r for r in await outages.upcoming() if not outages.summary(r)["warning"]), None)
    except Exception:
        rec = None
    if rec:
        fields = outages.fields(rec)
        note = f"подставлены данные отключения №{rec['id']}"
    text, empty = template.render(message, {**fields, "лс": login})
    if empty:
        note += (", " if note else "") + "пустые подстановки: " + ", ".join("{" + e + "}" for e in empty)
    async with make_client() as client:
        status, detail = await send_push(client, login, text)
    logger.info("Тест шаблона -> {} {}", login, short(status, detail))
    return {"login": login, "status": status, "detail": detail, "text": text, "note": note}


@app.post("/api/auto/run")
async def auto_run(dry_run: bool = False, token: str = "", x_auto_token: str = Header("")):
    """Для планировщика: заводит рассылки по новым отключениям и ставит их в очередь.

    Новое отключение - то, по которому рассылки ещё не было. Вызывать можно сколько
    угодно раз: по одному отключению рассылка заводится один раз.
    dry_run=1 - только показать, что было бы отправлено (токен не нужен).
    """
    _need_outages()
    if not dry_run and settings.AUTO_TOKEN:
        expected = settings.AUTO_TOKEN.encode()
        # достаточно верного токена в заголовке или в ?token= (в Swagger легко оставить в поле мусор)
        if not any(g and secrets.compare_digest(g.encode(), expected) for g in (x_auto_token, token)):
            raise HTTPException(401, "Нужен токен: заголовок X-Auto-Token или ?token=")
    async with _auto_lock:  # два одновременных вызова не заведут рассылку дважды
        tpl = await db.get_template(settings.OUTAGE_TYPE)
        if not tpl or not tpl["message"].strip():
            raise HTTPException(400, f"Не задан шаблон текста для «{settings.OUTAGE_TYPE}»")
        if not tpl["enabled"] and not dry_run:
            return {"enabled": False, "created": [], "skipped": [], "existing": 0,
                    "detail": "Автоматическая рассылка выключена в шаблоне"}
        message = _check_template(tpl["message"])
        try:
            recs = await outages.upcoming()
        except Exception as e:
            logger.warning("Авторассылка: журнал отключений недоступен: {}", e)
            raise HTTPException(502, f"Журнал отключений недоступен: {e}")

        cancelled = [] if dry_run else await _cancel_deleted({r["id"] for r in recs})
        done = await db.outages_with_campaign([r["id"] for r in recs])
        new = [r for r in recs if r["id"] not in done]
        logins_by = await db.recipients_many([(r["id"], outages.tp_ids(r), r.get("feeder")) for r in new])
        names = template.placeholders(message)
        created, skipped = [], []
        for r in new:
            info = outages.summary(r)
            f = info["fields"]
            title = f"{f['дата']} {f['с']}–{f['до']} {info['substation_name'] or ''} / {info['feeder_name'] or ''}"
            base = {"outage_id": r["id"], "title": title}
            if info["warning"]:
                skipped.append({**base, "reason": info["warning"]})
                continue
            logins = [l for l in logins_by.get(r["id"], [])
                      if l.isdigit() and settings.MIN_LOGIN_DIGITS <= len(l) <= settings.MAX_LOGIN_DIGITS]
            if not logins:
                skipped.append({**base, "reason": "нет абонентов"})
                continue
            empty = _empty_fields(message, f)
            if empty:
                skipped.append({**base, "reason": "в записи пустые поля для шаблона: "
                                + ", ".join("{" + e + "}" for e in empty)})
                continue
            text, _ = template.render(message, {**f, "лс": logins[0]})
            item = {**base, "count": len(logins), "text": text}
            if not dry_run:
                values = {l: {**{n: f.get(n, "") for n in names}, "лс": l} for l in logins} if names else None
                job = manager.create(f"Авто: {title}", message, f"Отключение №{r['id']}: {title}",
                                     logins, values, r["id"], auto=True)
                await manager.attach_campaign(job)
                manager.enqueue(job.id)
                item["job_id"] = job.id
            created.append(item)
        if not dry_run:
            manager.kick()  # и продолжит очередь, если она стояла
        total = sum(c["count"] for c in created)
        logger.info("Авторассылка{}: отключений {}, уже было {}, новых рассылок {} ({} абонентов), пропущено {}",
                    " (проверка)" if dry_run else "", len(recs), len(done), len(created), total, len(skipped))
        for sk in skipped:
            logger.warning("Авторассылка: пропущено отключение {} ({}): {}", sk["outage_id"], sk["title"], sk["reason"])
        return {"enabled": tpl["enabled"], "dry_run": dry_run, "outages": len(recs), "existing": len(done),
                "created": created, "skipped": skipped, "abonents": total, "queue": len(manager.queue),
                "cancelled": cancelled}


async def _cancel_deleted(listed: set[int]) -> list[dict]:
    """Отменяет неотправленные рассылки по отключениям, удалённым из журнала.

    Проверяются только рассылки, которые ещё ждут или идут, и только те, чьего
    отключения нет в текущем списке (удалённые журнал может просто не отдавать).
    """
    waiting = [j for j in manager.jobs.values()
               if j.outage_id and j.status in ("ready", "paused", "running") and j.outage_id not in listed]
    if not waiting:
        return []
    gone = await outages.deleted_ids(sorted({j.outage_id for j in waiting}))
    out = []
    for j in waiting:
        if j.outage_id in gone:
            manager.cancel(j.id)
            if j.status == "cancelled":
                await manager.sync_status(j)
            j.last_error = "Отключение удалено из журнала"
            manager._save(j)
            logger.warning("Рассылка {} отменена: отключение {} удалено из журнала", j.id, j.outage_id)
            out.append({"job_id": j.id, "outage_id": j.outage_id, "name": j.name})
    return out


@app.post("/api/preview")
async def preview(body: PreviewIn):
    """Как будет выглядеть текст у первых получателей (для текста с подстановками)."""
    message = text_check.normalize(body.message)
    payload = _load_upload(body.upload_id)
    values = _personalize(message, payload)
    if values is None:
        return {"personalized": False, "samples": []}
    samples = [
        {"login": l, "text": template.render(message, values[l])[0]}
        for l in payload["logins"][:3]
    ]
    return {"personalized": True, "samples": samples}


# ---------- тестовая отправка ----------
@app.post("/api/test-send")
async def test_send(body: TestSendIn):
    message = _check_message(body.message)
    login = "".join(c for c in body.login if c.isdigit())
    if not (settings.MIN_LOGIN_DIGITS <= len(login) <= settings.MAX_LOGIN_DIGITS):
        raise HTTPException(400, "Некорректный логин")
    note = ""
    if template.placeholders(message):
        if not body.upload_id:
            raise HTTPException(400, "В тексте есть подстановки {колонка} - сначала загрузите файл")
        payload = _load_upload(body.upload_id)
        values = _personalize(message, payload)
        # своя строка, если тестовый логин есть в файле, иначе значения первой строки
        source_login = login if login in values else payload["logins"][0]
        if source_login != login:
            note = f"значения взяты из строки логина {source_login}"
        message, _ = template.render(message, values[source_login])
    async with make_client() as client:
        status, detail = await send_push(client, login, message)
    logger.info("Тестовая отправка -> {} {}", login, short(status, detail))
    return {"login": login, "status": status, "detail": detail, "text": message, "note": note}


# ---------- рассылки ----------
@app.get("/api/jobs")
async def list_jobs(offset: int = 0, limit: int = 20, q: str = "", kind: str = "", status: str = ""):
    return manager.list_jobs(max(0, offset), max(0, min(limit, 200)), q, kind, status)


@app.get("/api/summary")
async def summary():
    """Сводка для страницы: очередь, текущая рассылка, отправлено за сегодня."""
    out = manager.summary()
    since = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    today = None
    if db.enabled():
        try:
            today = await db.log_counts_since(since)  # по журналу push_log
        except Exception as e:
            logger.warning("Сводка: не удалось прочитать push_log: {}", e)
    if today is None:  # без БД - по рассылкам, созданным сегодня
        day = since.strftime("%Y-%m-%d")
        jobs = [j for j in manager.jobs.values() if j.created_at.startswith(day)]
        today = {k: sum(getattr(j, k) for j in jobs) for k in ("ok", "error", "unknown")}
    out["today"] = {k: today.get(k, 0) for k in ("ok", "error", "unknown")}
    return out


@app.post("/api/jobs")
async def create_job(body: JobIn):
    message = _check_message(body.message)
    payload = _load_upload(body.upload_id)
    values = _personalize(message, payload)
    outage_id = payload.get("outage_id")
    job = manager.create(body.name.strip(), message, payload["source"], payload["logins"], values, outage_id)
    if outage_id:
        await manager.attach_campaign(job)
    _upload_path(body.upload_id).unlink(missing_ok=True)
    if body.start:
        try:
            manager.start(job.id)
        except JobConflict as e:
            job.last_error = str(e)
    return job.public()


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str):
    return _job_or_404(job_id).public()


@app.post("/api/jobs/{job_id}/start")
async def start_job(job_id: str):
    _job_or_404(job_id)
    try:
        return manager.start(job_id).public()
    except JobConflict as e:
        raise HTTPException(409, str(e))


@app.post("/api/jobs/{job_id}/pause")
async def pause_job(job_id: str):
    _job_or_404(job_id)
    return manager.pause(job_id).public()


@app.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: str):
    _job_or_404(job_id)
    job = manager.cancel(job_id)
    if job.status == "cancelled":
        await manager.sync_status(job)
    return job.public()


@app.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: str, body: RetryIn):
    job = _job_or_404(job_id)
    if job.status in ("running", "pausing", "cancelling"):
        raise HTTPException(409, "Сначала дождитесь окончания рассылки")
    logins = manager.failed_logins(job, body.include_unknown)
    if not logins:
        raise HTTPException(400, "Нет логинов для повтора")
    new = manager.create(
        f"{job.name} — повтор", job.message, job.source, logins, manager.read_values(job) or None,
        job.outage_id,
    )
    if job.campaign_id:
        await manager.attach_campaign(new)
    return new.public()


@app.get("/api/jobs/{job_id}/report")
async def report(job_id: str):
    job = _job_or_404(job_id)
    return FileResponse(
        manager.results_path(job),
        media_type="text/csv; charset=utf-8",
        filename=f"report_{job.id}.csv",
    )


if __name__ == "__main__":
    # log_config=None - uvicorn не настраивает свой logging, всё идёт через loguru
    uvicorn.run("app.main:app", host=settings.HOST, port=settings.PORT, log_config=None)
