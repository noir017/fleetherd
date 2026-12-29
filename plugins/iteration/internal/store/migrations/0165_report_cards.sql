-- 0165_report_cards.sql: whether the card about a stop is still owed to the person ('owed'), was posted ('sent'), or is
-- not due ('none'). Summaries from before this column are left alone.
ALTER TABLE iteration_completion_summaries ADD COLUMN card_state TEXT NOT NULL DEFAULT 'none';

CREATE TABLE plugin_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
