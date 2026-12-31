"""Журнал отключений: отсюда берём, кого затрагивает отключение.

Только чтение: GET /api/outage-journal. В журнал ничего не пишем.
"""
import asyncio
from datetime import datetime, timedelta

import httpx
from loguru import logger

from .config import settings

_token: str | None = None
_lock = asyncio.Lock()


class OutageError(Exception):
    def __init__(self, msg: str, status: int = 0) -> None:
        super().__init__(msg)
        self.status = status


def enabled() -> bool:
    return bool(settings.OUTAGE_JOURNAL_URL and settings.OUTAGE_JOURNAL_LOGIN)


async def _login(client: httpx.AsyncClient) -> str:
    r = await client.post("/api/auth/login", data={
        "username": settings.OUTAGE_JOURNAL_LOGIN, "password": settings.OUTAGE_JOURNAL_PASSWORD,
    })
    if r.status_code != 200:
        raise OutageError(f"Журнал отключений: вход не удался (HTTP {r.status_code})")
    return r.json()["access_token"]


async def _get(client: httpx.AsyncClient, path: str, params: dict) -> list | dict:
    global _token
    for attempt in range(2):
        async with _lock:
            if _token is None:
                _token = await _login(client)
            token = _token
        r = await client.get(path, params=params, headers={"Authorization": f"Bearer {token}"})
        if r.status_code == 401 and attempt == 0:
            _token = None  # токен истёк - перелогиниваемся один раз
            continue
        if r.status_code != 200:
            raise OutageError(f"Журнал отключений: HTTP {r.status_code} {r.text[:200]}", r.status_code)
        return r.json()
    raise OutageError("Журнал отключений: нет доступа")


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(base_url=settings.OUTAGE_JOURNAL_URL.rstrip("/"), timeout=30)


def _dt(s: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat(s) if s else None
    except ValueError:
        return None


def is_deleted(rec: dict) -> bool:
    """Запись удалена в журнале: заполнен deleted_date (или deleted_at)."""
    return bool(rec.get("deleted_date") or rec.get("deleted_at"))


def tp_ids(rec: dict) -> list[int]:
    ids = [t["gr_id"] for t in rec.get("transformer_list") or [] if t.get("gr_id")]
    if rec.get("tp"):
        ids.append(rec["tp"])
    return sorted(set(ids))


def fields(rec: dict) -> dict[str, str]:
    """Значения для подстановки в текст: {дата} {с} {до} {адрес} {пс} {фидер} {рэс}."""
    start, end = _dt(rec.get("outage_date")), _dt(rec.get("recovery_date"))
    return {
        "дата": start.strftime("%d.%m.%Y") if start else "",
        "с": start.strftime("%H:%M") if start else "",
        "до": end.strftime("%H:%M") if end else "",
        "дата_до": end.strftime("%d.%m.%Y") if end else "",
        "адрес": (rec.get("address") or "").strip(),
        "пс": (rec.get("substation_name") or "").strip(),
        "фидер": (rec.get("feeder_name") or "").strip(),
        "рэс": (rec.get("region_name") or "").strip(),
    }


FIELD_NAMES = list(fields({}).keys()) + ["лс"]


def summary(rec: dict) -> dict:
    start, end = _dt(rec.get("outage_date")), _dt(rec.get("recovery_date"))
    warn = ""
    if not end:
        warn = "не указано время включения"
    elif start and end <= start:
        warn = "время включения раньше отключения - проверьте запись в журнале"
    return {
        "id": rec["id"],
        "type": rec.get("type"),
        "outage_date": rec.get("outage_date"),
        "recovery_date": rec.get("recovery_date"),
        "region_name": rec.get("region_name"),
        "substation_name": rec.get("substation_name"),
        "feeder_name": rec.get("feeder_name"),
        "address": rec.get("address"),
        "tp_count": len(tp_ids(rec)),
        "tp_names": ", ".join(t.get("name") or "" for t in rec.get("transformer_list") or [])
                    or (rec.get("tp_name") or ""),
        "feeder": rec.get("feeder"),
        "fields": fields(rec),
        "warning": warn,
    }


async def _fetch(date_from: datetime, date_to: datetime) -> list[dict]:
    """Неудалённые записи нужного вида (OUTAGE_TYPE) с началом в [date_from, date_to]."""
    params = {"date_from": date_from.isoformat(), "date_to": date_to.isoformat(), "limit": 1000}
    wanted = settings.OUTAGE_TYPE.strip().lower()
    if wanted:
        params["type"] = settings.OUTAGE_TYPE.strip()  # фильтр на стороне журнала, меньше данных
    out: list[dict] = []
    async with _client() as client:
        skip = 0
        while True:
            page = await _get(client, "/api/outage-journal", {**params, "skip": skip})
            out += page
            if len(page) < 1000:
                break
            skip += 1000
    # и здесь тоже: на случай если журнал параметр type проигнорирует
    recs = [r for r in out if not is_deleted(r)
            and (not wanted or (r.get("type") or "").strip().lower() == wanted)]
    recs.sort(key=lambda r: r.get("outage_date") or "")
    return recs


async def upcoming() -> list[dict]:
    """Записи нужного вида (OUTAGE_TYPE) с сейчас до +OUTAGE_DAYS_AHEAD дней."""
    now = datetime.now().replace(second=0, microsecond=0)
    recs = await _fetch(now, now + timedelta(days=settings.OUTAGE_DAYS_AHEAD))
    logger.info("Журнал отключений: вида «{}» {}", settings.OUTAGE_TYPE, len(recs))
    return recs


async def started(hours: int = 24) -> list[dict]:
    """Записи нужного вида, которые уже начались за последние hours часов.

    В upcoming() они не попадают, и авторассылка их больше не берёт.
    """
    now = datetime.now().replace(second=0, microsecond=0)
    recs = await _fetch(now - timedelta(hours=hours), now)
    return [r for r in recs if (d := _dt(r.get("outage_date"))) and d.replace(tzinfo=None) < now]


def created_at(rec: dict) -> datetime | None:
    """Когда запись внесли в журнал (если журнал это отдаёт)."""
    for k in ("created_date", "created_at", "create_date", "date_create"):
        if d := _dt(rec.get(k)):
            return d
    return None


async def get(record_id: int) -> dict:
    async with _client() as client:
        return await _get(client, f"/api/outage-journal/{record_id}", {})


async def deleted_ids(record_ids: list[int]) -> set[int]:
    """Какие из записей удалены: 404 или заполнен deleted_date.

    Если журнал недоступен - считаем, что не удалены (рассылку не отменяем по ошибке сети).
    """
    out: set[int] = set()
    async with _client() as client:
        for rid in record_ids:
            try:
                rec = await _get(client, f"/api/outage-journal/{rid}", {})
            except OutageError as e:
                if e.status == 404:
                    out.add(rid)
                else:
                    logger.warning("Не удалось проверить запись журнала {}: {}", rid, e)
                continue
            if is_deleted(rec):
                out.add(rid)
    return out
