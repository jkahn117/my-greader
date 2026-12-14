UPDATE summary_settings
SET enabled=1,
    model='@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    daily_limit=3,
    default_prompt='Summarize the main argument in a short paragraph. Preserve names, dates, and numbers.'
WHERE id=1;
INSERT INTO summary_rules (hostname, enabled, prompt_extension, created_at, updated_at)
VALUES ('alpha.example.com', 1, 'Give one example.', 0, 0);
INSERT INTO item_summaries (item_id, hostname, requires_retrieval, created_at, completed_at, status, reserved_at, model, prompt_tokens, completion_tokens, diagnostic) VALUES
('e2e-item-1','alpha.example.com',0,0,unixepoch()*1000,'completed',unixepoch()*1000,'@cf/meta/llama-3.2-3b-instruct',31,4,NULL),
('e2e-item-2','alpha.example.com',1,0,unixepoch()*1000,'failed',NULL,NULL,NULL,NULL,'Article HTTP 403'),
('e2e-read-1','alpha.example.com',0,0,unixepoch()*1000,'skipped',NULL,NULL,NULL,NULL,'Daily limit reached or summary settings changed');
