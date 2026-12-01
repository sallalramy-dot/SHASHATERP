-- Showing the year in a number and restarting the counter each year are two
-- separate settings. SHASHAT's quotations print the year (SHA-QT-26-690) but
-- the running number never restarts: QT-20-339 ... QT-26-690 is one counter.
ALTER TABLE document_sequences
  ADD COLUMN show_year boolean NOT NULL DEFAULT true;

-- Keep every existing sequence exactly as it numbers today.
UPDATE document_sequences SET show_year = reset_yearly;

UPDATE document_sequences
   SET reset_yearly = false, show_year = true, updated_at = now()
 WHERE document_type = 'quotation';

-- Continue after the highest number already used, in the ERP or in the
-- pre-ERP archive, so a new quote never repeats an old number.
UPDATE document_sequences s
   SET next_value = GREATEST(s.next_value, used.max_no + 1), updated_at = now()
  FROM (
    SELECT company_id, max(substring(number FROM '-(\d+)$')::bigint) AS max_no
      FROM (
        SELECT company_id, number FROM quotations
        UNION ALL
        SELECT company_id, number FROM legacy_documents WHERE document_type = 'quotation'
      ) n
     WHERE number ~ '^SHA-QT-\d{2}-\d+$'
     GROUP BY company_id
  ) used
 WHERE s.company_id = used.company_id
   AND s.document_type = 'quotation'
   AND s.prefix = 'SHA-QT';
