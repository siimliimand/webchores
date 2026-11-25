export interface PdfOptions {
  /** Document title; embedded in the Info dictionary and drawn on the page. */
  title: string
  /** Second line drawn under the title. */
  body?: string
}

function escapePdfString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)')
}

/**
 * Build a small but structurally valid one-page PDF:
 * starts with `%PDF-1.4`, carries a cross-reference table and trailer, ends with `%%EOF`.
 * The title influences both the Info dictionary and the drawn text, so files for
 * different months differ slightly in size.
 */
export function buildPdf(options: PdfOptions): Buffer {
  const title = escapePdfString(options.title)
  const body = escapePdfString(options.body ?? 'Fixture document for end-to-end tests.')
  const stream = [
    `BT /F1 20 Tf 72 720 Td (${title}) Tj ET`,
    `BT /F1 12 Tf 72 690 Td (${body}) Tj ET`,
  ].join('\n')

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Title (${title}) /Producer (fixture portal) >>`,
  ]

  let pdf = Buffer.from('%PDF-1.4\n%âãÏÓ\n', 'latin1')
  const offsets: number[] = []
  objects.forEach((objectBody, index) => {
    offsets.push(pdf.length)
    pdf = Buffer.concat([
      pdf,
      Buffer.from(`${index + 1} 0 obj\n${objectBody}\nendobj\n`, 'latin1'),
    ])
  })

  const xrefOffset = pdf.length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    xref += `${offset.toString().padStart(10, '0')} 00000 n \n`
  }
  pdf = Buffer.concat([pdf, Buffer.from(xref, 'latin1')])
  pdf = Buffer.concat([
    pdf,
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\n` +
        `startxref\n${xrefOffset}\n%%EOF\n`,
      'latin1',
    ),
  ])
  return pdf
}
