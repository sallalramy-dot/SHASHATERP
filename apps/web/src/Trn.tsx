/** The exact reason a value is not a valid UAE TRN (15 digits), or null when it is. */
export function trnIssue(raw: string): string | null {
  const v = raw.trim();
  const digits = v.replace(/\D/g, '');
  const other = v.replace(/[\d\s-]/g, '');
  if (other) return `contains characters other than digits; a UAE TRN is 15 digits`;
  if (digits.length !== 15)
    return `has ${digits.length} digits; a UAE TRN has 15 (${
      digits.length < 15 ? `${15 - digits.length} missing` : `${digits.length - 15} too many`
    })`;
  return null;
}

/**
 * A TRN on a record: the valid one, or the one on file as printed with the
 * reason it is not valid (kept for review).
 */
export function TrnValue({
  trn,
  printed,
  issue,
}: {
  trn: string | null | undefined;
  printed?: string | null;
  issue?: string | null;
}) {
  if (trn) {
    const why = trnIssue(trn);
    return why ? <TrnFlag printed={trn} issue={`${trn} ${why}`} /> : <>{trn}</>;
  }
  if (printed)
    return <TrnFlag printed={printed} issue={issue ?? `${printed} ${trnIssue(printed) ?? ''}`} />;
  return <>–</>;
}

function TrnFlag({ printed, issue }: { printed: string; issue: string }) {
  return (
    <>
      {printed} <span className="tag">As printed</span>
      <div className="flag">Not a valid UAE TRN: {issue}. Kept for review.</div>
    </>
  );
}
