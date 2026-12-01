-- Order to cash: the documents the customer sees and the emails that carry
-- them.
--
-- * A goods issue against a sales order is the customer's Delivery Note.
--   It gets a ship-to address, and later the signed copy (proof of delivery)
--   with who received it and when.
-- * A sales order records when its Order Acknowledgement was first emailed.
-- * Every document emailed from the ERP is logged: who sent what to whom,
--   with the exact PDF that went out kept in the document store.

ALTER TABLE goods_issues
  ADD COLUMN delivery_address  text CHECK (delivery_address IS NULL OR length(delivery_address) <= 1000),
  ADD COLUMN received_by_name  text CHECK (received_by_name IS NULL OR length(received_by_name) <= 200),
  ADD COLUMN received_on       date,
  ADD COLUMN pod_document_id   uuid REFERENCES documents (id),
  ADD COLUMN pod_recorded_by   uuid REFERENCES users (id),
  ADD COLUMN pod_recorded_at   timestamptz;

ALTER TABLE sales_orders
  ADD COLUMN acknowledged_at timestamptz;

CREATE TABLE outbound_emails (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies (id),
  document_type     text NOT NULL CHECK (document_type IN
                      ('quotation', 'sales_order', 'goods_issue', 'customer_invoice', 'purchase_order')),
  document_id       uuid NOT NULL,
  document_number   text,
  to_addresses      text[] NOT NULL CHECK (cardinality(to_addresses) BETWEEN 1 AND 20),
  cc_addresses      text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cc_addresses) <= 20),
  subject           text NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  body              text NOT NULL CHECK (length(body) <= 10000),
  attachment_name   text NOT NULL,
  attachment_document_id uuid REFERENCES documents (id),
  status            text NOT NULL CHECK (status IN ('sent', 'failed')),
  error             text,
  sent_by           uuid NOT NULL REFERENCES users (id),
  sent_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbound_emails_document_idx
  ON outbound_emails (company_id, document_type, document_id, sent_at DESC);
