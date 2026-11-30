/**
 * Barcode/QR labels. Every label carries a QR payload that the scan
 * endpoint understands:
 *   location  LOC-<warehouse>-<code>   (also printed on the bin)
 *   product   SKU:<sku>
 *   lot       LOT:<sku>:<lot no>
 *   serial    SN:<sku>:<serial no>
 *
 * ZPL is produced for Zebra-compatible label printers (2" × 1" at 203 dpi
 * by default); the web app renders the same payload as a printable QR.
 */
export interface Label {
  payload: string;
  title: string;
  subtitle?: string | null;
}

export const payloads = {
  product: (sku: string) => `SKU:${sku}`,
  lot: (sku: string, lot: string) => `LOT:${sku}:${lot}`,
  serial: (sku: string, serial: string) => `SN:${sku}:${serial}`,
};

/** ZPL field data: ^ and ~ are control characters, so hex-escape them with ^FH. */
const fd = (v: string) =>
  `^FH^FD${v
    .replace(/_/g, '_5F')
    .replace(/\^/g, '_5E')
    .replace(/~/g, '_7E')
    .replace(/[^\x20-\x7e]/g, (c) =>
      [...Buffer.from(c, 'utf8')]
        .map((b) => `_${b.toString(16).toUpperCase().padStart(2, '0')}`)
        .join(''),
    )}^FS`;

export function zpl(labels: Label[], opts: { widthDots?: number; heightDots?: number } = {}) {
  const w = opts.widthDots ?? 406;
  const h = opts.heightDots ?? 203;
  return labels
    .map((l) =>
      [
        '^XA',
        '^CI28',
        `^PW${w}`,
        `^LL${h}`,
        `^FO16,16^BQN,2,4${fd(`QA,${l.payload}`)}`,
        `^FO180,28^A0N,30,30^FB${w - 196},2,0,L${fd(l.title)}`,
        l.subtitle ? `^FO180,100^A0N,22,22^FB${w - 196},3,0,L${fd(l.subtitle)}` : '',
        `^FO180,${h - 34}^A0N,18,18${fd(l.payload)}`,
        '^XZ',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n');
}
