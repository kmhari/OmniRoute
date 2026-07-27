-- Per-request tagging: `x-omniroute-tag` + `x-omniroute-metadata`.
--
-- call_logs could only ever be sliced by dimensions OmniRoute derives itself
-- (api_key_id, provider, model, combo_name, ...). Callers had no way to attach
-- their own — feature, environment, tenant, end-user — so segmenting usage
-- meant minting one API key per segment, which does not compose across axes.
--
--   tag      one short indexed label for the common "group by feature" case.
--   metadata flat JSON object (string->string), queried via json_extract.
--
-- Both are NULLable and default NULL: every pre-existing row stays valid and
-- untagged traffic is the norm, not an error. Values are bounded at parse time
-- (open-sse/utils/requestTagging.ts) because call_logs is rotated by row count —
-- unbounded metadata would silently shrink the retained history window.
ALTER TABLE call_logs ADD COLUMN tag TEXT DEFAULT NULL;
ALTER TABLE call_logs ADD COLUMN metadata TEXT DEFAULT NULL;

-- Partial index: only tagged rows are indexed, so untagged deployments pay
-- nothing for the feature.
CREATE INDEX IF NOT EXISTS idx_cl_tag ON call_logs(tag) WHERE tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cl_tag_timestamp ON call_logs(tag, timestamp) WHERE tag IS NOT NULL;
