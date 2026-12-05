-- Deal-to-cash pack B (2026-12-05): a won deal is certain, a lost or
-- cancelled one has no chance (G13). Earlier closes left the stage's chance.
UPDATE tenders SET probability = 100 WHERE status = 'won' AND probability <> 100;
UPDATE tenders SET probability = 0 WHERE status IN ('lost', 'cancelled') AND probability <> 0;
