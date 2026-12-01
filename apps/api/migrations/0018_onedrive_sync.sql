-- Live link to SHASHAT's OneDrive folder through Microsoft Graph.
-- One source folder per company. The mirror of its files lets the ERP list
-- project files and open originals without a synced copy on any computer, and
-- the delta link lets the sync resume after downtime without losing a change.

CREATE TABLE onedrive_sources (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL UNIQUE REFERENCES companies (id),
  folder_url           text NOT NULL,
  drive_id             text NOT NULL,
  root_item_id         text NOT NULL,
  name                 text NOT NULL,
  web_url              text,
  delta_link           text,
  status               text NOT NULL DEFAULT 'indexing'
                       CHECK (status IN ('indexing', 'live', 'error', 'paused')),
  last_sync_at         timestamptz,
  last_change_at       timestamptz,
  last_error           text,
  subscription_id      text,
  subscription_expires timestamptz,
  client_state         text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', ''),
  created_by           uuid REFERENCES users (id),
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE onedrive_items (
  source_id     uuid NOT NULL REFERENCES onedrive_sources (id) ON DELETE CASCADE,
  item_id       text NOT NULL,
  parent_id     text,
  is_folder     boolean NOT NULL DEFAULT false,
  -- Path relative to the source folder, '/'-separated (the same paths the
  -- migration used for the synced folder, e.g. 'Inquires/SHA-QT-26-690 …/QT-690.xlsx').
  path          text NOT NULL,
  size          bigint,
  modified_at   timestamptz,
  ctag          text,
  web_url       text,
  -- Content version last read into the ERP (costing workbooks).
  synced_ctag   text,
  PRIMARY KEY (source_id, item_id)
);
CREATE INDEX onedrive_items_path ON onedrive_items (source_id, path);
