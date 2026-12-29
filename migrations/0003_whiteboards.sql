CREATE TABLE IF NOT EXISTS whiteboard_objects (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('board', 'image')),
  object_id TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, object_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS whiteboard_chunks (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  object_id TEXT NOT NULL,
  etag TEXT NOT NULL,
  part INTEGER NOT NULL CHECK (part >= 0),
  body TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, object_id, etag, part),
  FOREIGN KEY (user_id, kind, object_id) REFERENCES whiteboard_objects (user_id, kind, object_id)
) WITHOUT ROWID;
