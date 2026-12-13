-- Only used while pending when a longer excerpt won the Reader content selection.
ALTER TABLE item_summaries ADD COLUMN alternate_feed_body TEXT;
