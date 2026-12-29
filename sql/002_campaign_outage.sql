-- Связь рассылки с записью журнала отключений и с рассылкой в приложении.
ALTER TABLE push_campaigns ADD COLUMN IF NOT EXISTS outage_id bigint;  -- id записи /api/outage-journal
ALTER TABLE push_campaigns ADD COLUMN IF NOT EXISTS job_id    text;    -- id рассылки в data/jobs

-- "Кому по этому отключению уже отправляли"
CREATE INDEX IF NOT EXISTS push_campaigns_outage_id ON push_campaigns (outage_id);
