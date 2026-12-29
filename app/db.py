"""PostgreSQL: получатели из abonents и журнал отправок push_log.

Схема таблиц - sql/*.sql, создаётся командой  python -m tools.init_db
"""
import asyncio

import asyncpg

from .config import settings

_pool: asyncpg.Pool | None = None
_pool_lock = asyncio.Lock()


def enabled() -> bool:
    return bool(settings.DATABASE_URL)


async def pool() -> asyncpg.Pool:
    global _pool
    if _pool is not None:
        return _pool
    # Без блокировки параллельные запросы (asyncio.gather) создали бы каждый свой пул
    async with _pool_lock:
        if _pool is None:
            if not enabled():
                raise RuntimeError("DATABASE_URL не задан в .env")
            dsn = settings.DATABASE_URL.replace("postgresql+asyncpg://", "postgresql://")
            # База общая с ботом и другими сервисами (max_connections=100) - держим мало соединений
            _pool = await asyncpg.create_pool(
                dsn, min_size=1, max_size=4, timeout=10,
                server_settings={"application_name": "push_sender"},
            )
    return _pool


async def close() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


# ---------- получатели ----------
def _target_sql(tp_ids: list[int], feeder_id: int | None) -> tuple[str, list]:
    """Условие «кого затрагивает отключение».

    Точнее всего - по ТП (transformer_list/tp журнала = abonents.transformer_id).
    Если ТП в записи не указаны - по фидеру (feeder = abonents.feeder_id).
    """
    if tp_ids:
        return "a.transformer_id = ANY($2::int[])", [tp_ids]
    # feeder_id = NULL никого не выберет - запись без ТП и фидера
    return "a.feeder_id = $2", [feeder_id]


def _split_targets(targets: list[tuple[int, list[int], int | None]]) -> tuple[list, list, list, list]:
    """(outage_id, ТП, фидер) -> пары для unnest: по ТП, а у кого ТП нет - по фидеру."""
    t_out, t_tp, f_out, f_feeder = [], [], [], []
    for outage_id, tp_ids, feeder_id in targets:
        if tp_ids:
            t_out += [outage_id] * len(tp_ids)
            t_tp += tp_ids
        elif feeder_id:
            f_out.append(outage_id)
            f_feeder.append(feeder_id)
    return t_out, t_tp, f_out, f_feeder


async def count_recipients_many(targets: list[tuple[int, list[int], int | None]]) -> dict[int, int]:
    """Число абонентов по каждому отключению одним запросом: {outage_id: n}.

    targets - (outage_id, ТП, фидер). Правило то же, что в _target_sql:
    по ТП, а если их нет - по фидеру. Один проход по abonents вместо
    отдельного запроса на каждое отключение.
    """
    t_out, t_tp, f_out, f_feeder = _split_targets(targets)
    p = await pool()
    rows = await p.fetch(
        """WITH t AS (SELECT * FROM unnest($2::bigint[], $3::int[]) AS x(outage_id, tp)),
                f AS (SELECT * FROM unnest($4::bigint[], $5::int[]) AS x(outage_id, feeder))
           SELECT outage_id, count(*) n FROM (
               SELECT t.outage_id FROM abonents a JOIN t ON a.transformer_id = t.tp
               WHERE a.cust_type = $1
               UNION ALL
               SELECT f.outage_id FROM abonents a JOIN f ON a.feeder_id = f.feeder
               WHERE a.cust_type = $1
           ) x GROUP BY outage_id""",
        settings.PUSH_CUST_TYPE, t_out, t_tp, f_out, f_feeder,
    )
    return {r["outage_id"]: r["n"] for r in rows}


async def recipients(tp_ids: list[int], feeder_id: int | None, outage_id: int) -> tuple[list[str], int]:
    """ЛС абонентов, кому по этому отключению ещё не отправляли.

    Возвращает (список ЛС, сколько пропущено как уже получившие).
    Уже получившие = есть в push_log по любой рассылке этого отключения
    со статусом ok или unknown (unknown могло дойти - дубль не шлём).
    """
    cond, args = _target_sql(tp_ids, feeder_id)
    p = await pool()
    rows = await p.fetch(
        f"""SELECT a.customer_no,
                   EXISTS (SELECT 1 FROM push_log l JOIN push_campaigns c ON c.id = l.campaign_id
                           WHERE c.outage_id = $3 AND l.customer_no = a.customer_no
                             AND l.status IN ('ok', 'unknown')) AS sent
            FROM abonents a
            WHERE a.cust_type = $1 AND {cond}
            ORDER BY a.customer_no""",
        settings.PUSH_CUST_TYPE, *args, outage_id,
    )
    fresh = [r["customer_no"] for r in rows if not r["sent"]]
    return fresh, len(rows) - len(fresh)


async def recipients_many(targets: list[tuple[int, list[int], int | None]]) -> dict[int, list[str]]:
    """ЛС по каждому отключению одним запросом: {outage_id: [customer_no]}.

    Правило то же, что в _target_sql. Уже отправленных не исключает -
    вызывается только для отключений, по которым рассылок ещё не было.
    """
    t_out, t_tp, f_out, f_feeder = _split_targets(targets)
    p = await pool()
    rows = await p.fetch(
        """WITH t AS (SELECT * FROM unnest($2::bigint[], $3::int[]) AS x(outage_id, tp)),
                f AS (SELECT * FROM unnest($4::bigint[], $5::int[]) AS x(outage_id, feeder))
           SELECT t.outage_id, a.customer_no FROM abonents a JOIN t ON a.transformer_id = t.tp
           WHERE a.cust_type = $1
           UNION
           SELECT f.outage_id, a.customer_no FROM abonents a JOIN f ON a.feeder_id = f.feeder
           WHERE a.cust_type = $1
           ORDER BY 1, 2""",
        settings.PUSH_CUST_TYPE, t_out, t_tp, f_out, f_feeder,
    )
    out: dict[int, list[str]] = {}
    for r in rows:
        out.setdefault(r["outage_id"], []).append(r["customer_no"])
    return out


async def outages_with_campaign(outage_ids: list[int]) -> set[int]:
    """Отключения, по которым рассылка уже заведена (любая, в том числе отменённая)."""
    if not outage_ids:
        return set()
    p = await pool()
    rows = await p.fetch(
        "SELECT DISTINCT outage_id FROM push_campaigns WHERE outage_id = ANY($1::bigint[])", outage_ids)
    return {r["outage_id"] for r in rows}


async def log_counts_since(since) -> dict[str, int]:
    """Сколько отправок по статусам в push_log с момента since: {"ok": n, ...}."""
    p = await pool()
    rows = await p.fetch("SELECT status, count(*) n FROM push_log WHERE sent_at >= $1 GROUP BY 1", since)
    return {r["status"]: r["n"] for r in rows}


async def sent_by_outage(outage_ids: list[int]) -> dict[int, int]:
    """Сколько абонентов уже получили push по каждому отключению."""
    if not outage_ids:
        return {}
    p = await pool()
    rows = await p.fetch(
        """SELECT c.outage_id, count(DISTINCT l.customer_no) n
           FROM push_campaigns c JOIN push_log l ON l.campaign_id = c.id
           WHERE c.outage_id = ANY($1::bigint[]) AND l.status IN ('ok', 'unknown')
           GROUP BY 1""",
        outage_ids,
    )
    return {r["outage_id"]: r["n"] for r in rows}


# ---------- рассылки и журнал ----------
async def create_campaign(name: str, message: str, outage_id: int | None, job_id: str,
                          auto: bool = False) -> int:
    p = await pool()
    return await p.fetchval(
        """INSERT INTO push_campaigns (name, message, cust_type, outage_id, job_id, auto)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id""",
        name, message, settings.PUSH_CUST_TYPE, outage_id, job_id, auto,
    )


_CAMPAIGN_STATUS = {"ready": "new", "running": "running", "paused": "paused",
                    "done": "done", "cancelled": "cancelled"}


async def set_campaign_status(campaign_id: int, job_status: str) -> None:
    status = _CAMPAIGN_STATUS.get(job_status)
    if not status:
        return
    p = await pool()
    await p.execute(
        """UPDATE push_campaigns SET status = $2,
               started_at  = CASE WHEN $2 = 'running' THEN coalesce(started_at, now()) ELSE started_at END,
               finished_at = CASE WHEN $2 IN ('done', 'cancelled') THEN now() ELSE finished_at END
           WHERE id = $1""",
        campaign_id, status,
    )


async def log_send(campaign_id: int, customer_no: str, message: str, status: str, response: str) -> None:
    """Одна строка на (рассылка, ЛС); повторная отправка обновляет её."""
    p = await pool()
    await p.execute(
        """INSERT INTO push_log (campaign_id, customer_no, message, status, response)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (campaign_id, customer_no) DO UPDATE
           SET message = EXCLUDED.message, status = EXCLUDED.status, response = EXCLUDED.response,
               attempts = push_log.attempts + 1, sent_at = now()""",
        campaign_id, customer_no, message, status, response or None,
    )


async def logged(campaign_id: int) -> dict[str, str]:
    """{ЛС: статус} по журналу рассылки - отсюда видно, где остановились."""
    p = await pool()
    rows = await p.fetch("SELECT customer_no, status FROM push_log WHERE campaign_id = $1", campaign_id)
    return {r["customer_no"]: r["status"] for r in rows}


# ---------- шаблон текста для автоматической рассылки ----------
async def get_template(outage_type: str) -> dict | None:
    p = await pool()
    row = await p.fetchrow(
        "SELECT outage_type, message, enabled, updated_at FROM push_templates WHERE outage_type = $1",
        outage_type)
    return dict(row) if row else None


async def save_template(outage_type: str, message: str, enabled: bool) -> dict:
    p = await pool()
    row = await p.fetchrow(
        """INSERT INTO push_templates (outage_type, message, enabled) VALUES ($1, $2, $3)
           ON CONFLICT (outage_type) DO UPDATE
           SET message = EXCLUDED.message, enabled = EXCLUDED.enabled, updated_at = now()
           RETURNING outage_type, message, enabled, updated_at""",
        outage_type, message, enabled)
    return dict(row)
