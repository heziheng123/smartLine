CREATE TABLE IF NOT EXISTS workspace_sync_heads (
  owner TEXT NOT NULL,
  room TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  operation_id TEXT NOT NULL,
  PRIMARY KEY (owner, room)
);

CREATE TABLE IF NOT EXISTS workspace_sync_chunks (
  owner TEXT NOT NULL,
  room TEXT NOT NULL,
  revision INTEGER NOT NULL,
  part INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (owner, room, revision, part)
);

CREATE TABLE IF NOT EXISTS workspace_sync_receipts (
  owner TEXT NOT NULL,
  room TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  request_hash TEXT NOT NULL,
  PRIMARY KEY (owner, room, operation_id)
);
