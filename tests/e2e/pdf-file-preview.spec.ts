import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

// Two black 8x8 images. pdf.js decodes fax images with the same file as JBIG2.
const JPEG_2000 = 'ff4fff51002900000000000800000008000000000000000000000008000000080000000000000000'
  + '0001070101ff52000c00000001000004040001ff5c00044040ff90000a0000000000160001ff93df8028115054a36fffd9'
const FAX = 'ff001001'

function pdf(): string {
  const stream = (dict: string, data: string) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`
  const image = (filter: string, rest: string, hex: string) => stream(
    `/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /Filter [/ASCIIHexDecode /${filter}] ${rest}`,
    `${hex}>`,
  )
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R'
      + ' /Resources << /XObject << /Jpx 5 0 R /Fax 6 0 R >> /Font << /F1 7 0 R >> >> >>',
    stream('', 'q 80 0 0 80 10 10 cm /Jpx Do Q q 80 0 0 80 110 10 cm /Fax Do Q BT /F1 40 Tf 210 30 Td <4F60597D> Tj ET'),
    image('JPXDecode', '/BitsPerComponent 8', JPEG_2000),
    image('CCITTFaxDecode', '/BitsPerComponent 1 /DecodeParms [null << /K -1 /Columns 8 /Rows 8 /BlackIs1 true >>]', FAX),
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /FontDescriptor 9 0 R'
      + ' /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> >>',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880]'
      + ' /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>',
  ]
  let text = '%PDF-1.5\n'
  const offsets = objects.map((body, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${body}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  const start = text.length
  return `${text}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
}

test('draws scanned images and Chinese text in the PDF preview', async ({ page }) => {
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    if (new URL(route.request().url()).pathname.startsWith('/api/studio/files/')) {
      return route.fulfill({ contentType: 'application/pdf', body: pdf() })
    }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/pdf-file-preview.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__pdf__', route => route.fulfill({
    contentType: 'text/html',
    body: `<div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__pdf__')

  const preview = page.locator('.pdf-stage canvas')
  await expect(preview).toBeVisible({ timeout: 20_000 })
  // Is anything dark drawn in the area of the JPEG 2000 image, the fax image and the text?
  const drawn = () => preview.evaluate((canvas: HTMLCanvasElement) => {
    const scale = canvas.width / 300
    return [10, 110, 210].map(x => {
      const { data } = canvas.getContext('2d')!.getImageData(x * scale, 10 * scale, 80 * scale, 80 * scale)
      return data.some((value, index) => index % 4 === 0 && value < 128 && data[index + 3] === 255)
    })
  })
  await expect.poll(drawn, { timeout: 10_000 }).toEqual([true, true, true])
})
