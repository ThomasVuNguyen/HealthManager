-- Date of the test/record itself, separate from the upload time. Additive only.
--   npx wrangler d1 execute health-manager-db --remote --file=migrations/0003_record_date.sql
ALTER TABLE files ADD COLUMN record_date TEXT;
ALTER TABLE links ADD COLUMN record_date TEXT;
CREATE INDEX IF NOT EXISTS idx_files_record_date ON files(record_date);
