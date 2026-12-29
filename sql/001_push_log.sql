-- Журнал push-рассылок по abonents.
-- Таблицу abonents НЕ меняем: она перезаливается синхронизацией (abonents_sync),
-- флаг push=true в ней потерялся бы. Где остановились, видно по push_log.
-- Скрипт можно запускать повторно: всё через IF NOT EXISTS.

-- Рассылка: один текст (шаблон) на всех получателей cust_type = N
CREATE TABLE IF NOT EXISTS push_campaigns (
    id          bigserial   PRIMARY KEY,
    name        text        NOT NULL,
    message     text        NOT NULL,              -- шаблон текста
    cust_type   smallint    NOT NULL DEFAULT 1,    -- кому: abonents.cust_type
    status      text        NOT NULL DEFAULT 'new'
                CHECK (status IN ('new', 'running', 'paused', 'done', 'cancelled')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    started_at  timestamptz,
    finished_at timestamptz
);

-- Какому ЛС, какой текст, когда и с каким результатом.
-- Одна строка на (рассылка, ЛС): повторная отправка обновляет строку,
-- поэтому одному абоненту в одной рассылке дубль не уйдёт.
CREATE TABLE IF NOT EXISTS push_log (
    id          bigserial   PRIMARY KEY,
    campaign_id bigint      NOT NULL REFERENCES push_campaigns (id) ON DELETE CASCADE,
    customer_no text        NOT NULL,              -- лицевой счёт = abonents.customer_no
    message     text        NOT NULL,              -- итоговый текст, который ушёл
    status      text        NOT NULL
                CHECK (status IN ('ok', 'error', 'unknown')),
                -- ok      - доставлено
                -- error   - точно не доставлено, можно повторить
                -- unknown - ответа нет, могло дойти: не повторяем автоматически
    response    text,                              -- ответ сервиса / текст ошибки
    attempts    smallint    NOT NULL DEFAULT 1,
    sent_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT push_log_campaign_customer UNIQUE (campaign_id, customer_no)
);

-- "Что отправляли этому ЛС" по всем рассылкам
CREATE INDEX IF NOT EXISTS push_log_customer_no ON push_log (customer_no);
-- Отчёты за период
CREATE INDEX IF NOT EXISTS push_log_sent_at ON push_log (sent_at);
