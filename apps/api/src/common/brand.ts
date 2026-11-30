import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** SHASHAT logo for printed documents (dark text, for white paper). */
const LOGO_PATH = join(__dirname, '..', '..', 'assets', 'brand', 'shashat-logo-dark.png');
const LOGO = existsSync(LOGO_PATH) ? readFileSync(LOGO_PATH) : null;
/** Width ÷ height of the logo file. */
const LOGO_RATIO = 1580 / 412;

/**
 * Draw the logo at the top left of a PDF page and return the y position
 * below it. Without the file (for example a trimmed build) nothing is drawn.
 */
export function drawLogo(doc: PDFKit.PDFDocument, x: number, y: number, height = 34): number {
  if (!LOGO) return y;
  doc.image(LOGO, x, y, { height, width: height * LOGO_RATIO });
  return y + height + 8;
}
