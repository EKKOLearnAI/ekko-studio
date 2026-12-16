import { afterEach, expect, it, vi } from 'vitest'
import { saveBlob } from '@/api/studio/binary-content'
import { downloadPreviewImage } from '@/api/studio/download'

vi.mock('@/api/client', () => ({}))
vi.mock('@/api/studio/binary-content', () => ({ saveBlob: vi.fn() }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([
  ['/api/studio/files/download?path=%2Ftmp%2F%E8%8A%B1%20A.png&profile=work&token=test', '', '花 A.png'],
  ['/api/studio/group-chat/invites/guest/attachments/id.png?name=chart.png', '', 'chart.png'],
  ['blob:https://studio.test/local-id', '原图.png', '原图.png'],
  ['https://cdn.test/photos/blue%20sky.png?signature=test', '', 'blue sky.png'],
  ['data:image/png;base64,iVBORw==', '', 'image'],
])('downloads preview %s without adding Studio credentials or including query strings in the name', async (src, name, expected) => {
  const baseURI = 'https://studio.test/'
  vi.stubGlobal('document', { baseURI })
  const fetchImage = vi.fn().mockResolvedValue(new Response('bytes', { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', fetchImage)

  await downloadPreviewImage(src, name)

  expect(fetchImage).toHaveBeenCalledWith(new URL(src, baseURI))
  expect(saveBlob).toHaveBeenCalledWith(expect.any(Blob), expected)
})

it('does not save an error response or a login page as an image', async () => {
  vi.stubGlobal('document', { baseURI: 'https://studio.test/' })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response('Login', { headers: { 'Content-Type': 'text/html' } })))
  await expect(downloadPreviewImage('/image.png')).rejects.toThrow()
  await expect(downloadPreviewImage('/image.png')).rejects.toThrow()
  expect(saveBlob).not.toHaveBeenCalled()
})
