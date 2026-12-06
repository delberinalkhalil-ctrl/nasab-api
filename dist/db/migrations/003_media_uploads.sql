-- Upload lifecycle and review for photos / videos / documents.
CREATE TYPE media_status AS ENUM ('uploading', 'ready');
ALTER TABLE media
  ADD COLUMN status   media_status NOT NULL DEFAULT 'uploading',
  ADD COLUMN approved boolean NOT NULL DEFAULT true;   -- contributor uploads wait for review
CREATE INDEX ON media(tree_id, status) WHERE deleted_at IS NULL;
