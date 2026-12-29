-- Шаблон текста для автоматической рассылки: один на вид отключения (поле type журнала).
-- Подстановки: {дата} {с} {до} {дата_до} {адрес} {пс} {фидер} {рэс} {лс}
CREATE TABLE IF NOT EXISTS push_templates (
    id          serial      PRIMARY KEY,
    outage_type text        NOT NULL UNIQUE,         -- например 'регулировочный'
    message     text        NOT NULL,
    enabled     boolean     NOT NULL DEFAULT true,   -- false - автоматическая рассылка выключена
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Рассылка создана автоматически (эндпоинт /api/auto/run) или вручную
ALTER TABLE push_campaigns ADD COLUMN IF NOT EXISTS auto boolean NOT NULL DEFAULT false;
