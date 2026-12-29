"""Создаёт таблицы журнала рассылок (sql/*.sql) в базе из DATABASE_URL.

Запуск из корня проекта:  venv\\Scripts\\python -m tools.init_db
Повторный запуск безопасен: в SQL везде IF NOT EXISTS.
"""
import asyncio
import sys

import asyncpg

from app.config import BASE_DIR, settings


async def main() -> int:
    if not settings.DATABASE_URL:
        print("DATABASE_URL не задан в .env")
        return 1
    dsn = settings.DATABASE_URL.replace("postgresql+asyncpg://", "postgresql://")
    files = sorted((BASE_DIR / "sql").glob("*.sql"))
    con = await asyncpg.connect(dsn, timeout=10)
    try:
        for f in files:
            async with con.transaction():
                await con.execute(f.read_text(encoding="utf-8"))
            print(f"применён {f.name}")
    finally:
        await con.close()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
