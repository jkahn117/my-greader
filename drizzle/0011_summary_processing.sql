ALTER TABLE item_summaries ADD COLUMN claim_id TEXT;
--> statement-breakpoint
ALTER TABLE item_summaries ADD COLUMN claim_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE item_summaries ADD COLUMN prompt_tokens INTEGER;
--> statement-breakpoint
ALTER TABLE item_summaries ADD COLUMN completion_tokens INTEGER;
--> statement-breakpoint
CREATE INDEX item_summaries_work ON item_summaries(status, claim_expires_at, created_at);
--> statement-breakpoint
CREATE INDEX item_summaries_usage ON item_summaries(reserved_at);
--> statement-breakpoint
UPDATE summary_settings SET model = '@cf/meta/llama-3.1-8b-instruct-fp8' WHERE model = '';
