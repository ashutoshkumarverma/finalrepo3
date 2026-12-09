/**
 * Minimal pure-TypeScript PDF 1.4 generator for legal procurement documents.
 * Uses standard Type1 Helvetica & Courier fonts with automatic line wrapping and multi-page support.
 */

function escapePdfText(text: string): string {
  // Strip/replace non-Latin1 characters cleanly for Type1 WinAnsiEncoding
  const asciiSafe = text
    .replace(/₹/g, 'INR ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ');
  return asciiSafe.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLine(line: string, maxChars: number): string[] {
  if (line.length <= maxChars) return [line];
  const words = line.split(' ');
  const out: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current = `${current} ${w}`;
    } else {
      out.push(current);
      current = w;
    }
  }
  if (current) out.push(current);
  return out.length ? out : [''];
}

export interface PdfDocumentInput {
  title: string;
  documentNumber: string;
  subtitle?: string;
  bodyLines: string[];
  footerNote?: string;
}

export function buildLegalDocumentPdf(input: PdfDocumentInput): Buffer {
  const wrappedBody: string[] = [];
  for (const raw of input.bodyLines) {
    if (!raw.trim()) {
      wrappedBody.push('');
      continue;
    }
    wrappedBody.push(...wrapLine(raw, 84));
  }

  const linesPerPage = 44;
  const pages: string[][] = [];
  for (let i = 0; i < wrappedBody.length; i += linesPerPage) {
    pages.push(wrappedBody.slice(i, i + linesPerPage));
  }
  if (pages.length === 0) pages.push(['']);

  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Font Helvetica, 4: Font Helvetica-Bold
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');

  const pageObjNums: number[] = [];
  const nextObjStart = 5;
  for (let p = 0; p < pages.length; p++) {
    pageObjNums.push(nextObjStart + p * 2);
  }
  objects.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

  for (let p = 0; p < pages.length; p++) {
    const pageObjNum = nextObjStart + p * 2;
    const contentObjNum = pageObjNum + 1;

    const cmds: string[] = [];
    // Header bar & title
    cmds.push('0.07 0.14 0.25 rg');
    cmds.push('48 748 499 44 re f');
    cmds.push('1 1 1 rg');
    cmds.push('BT /F2 13 Tf 60 772 Td (' + escapePdfText(input.title) + ') Tj ET');
    cmds.push('0.82 0.87 0.94 rg');
    cmds.push('BT /F1 9 Tf 60 757 Td (' + escapePdfText(`Doc Ref: ${input.documentNumber}${input.subtitle ? '  |  ' + input.subtitle : ''}`) + ') Tj ET');

    // Body text
    cmds.push('0.12 0.15 0.20 rg');
    let y = 716;
    for (const line of pages[p]) {
      if (line.trim()) {
        cmds.push(`BT /F1 10 Tf 52 ${y} Td (${escapePdfText(line)}) Tj ET`);
      }
      y -= 14;
    }

    // Footer
    cmds.push('0.88 0.90 0.93 RG 1 w 48 56 m 547 56 l S');
    cmds.push('0.42 0.46 0.52 rg');
    const footer = input.footerNote
      ? `${input.footerNote}   |   Page ${p + 1} of ${pages.length}`
      : `ReCom Procurement Core Legal Record   |   Page ${p + 1} of ${pages.length}`;
    cmds.push(`BT /F1 8 Tf 52 40 Td (${escapePdfText(footer)}) Tj ET`);

    const streamStr = cmds.join('\n');
    const streamLen = Buffer.byteLength(streamStr, 'utf8');

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`
    );
    objects.push(`<< /Length ${streamLen} >>\nstream\n${streamStr}\nendstream`);
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}
