import type { Context } from 'koa'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { miniMaxImageToVideo } from '../../packages/server/src/modules/studio/controllers/media'

const state = vi.hoisted(() => ({ home: '', dir: '' }))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({
  getProfileDir: () => state.dir,
  listProfileNamesFromDisk: () => ['default'],
}))
vi.mock('../../packages/server/src/modules/studio/public/media-profile-config', () => ({
  readConfigYamlForProfile: async () => ({}),
}))
vi.mock('../../packages/server/src/modules/studio/public/config', () => {
  // The media controller loads the app config path before any test runs.
  state.home = mkdtempSync(join(tmpdir(), 'minimax-video-'))
  return { config: { appHome: state.home } }
})

afterAll(() => rmSync(state.home, { recursive: true, force: true }))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(state.dir, { recursive: true, force: true })
})

function context(body: Record<string, unknown>): Context {
  state.dir = mkdtempSync(join(state.home, 'profile-'))
  return {
    state: { serverTokenAuth: true },
    get: () => 'default',
    query: {},
    request: { body: { ...body, output_path: join(state.dir, 'video.mp4') } },
  } as unknown as Context
}

it('submits the first frame and downloads the completed v2 task', async () => {
  vi.stubEnv('MINIMAX_CN_API_KEY', 'test')
  vi.useFakeTimers()
  const image = 'https://example.test/frame.png'
  const video = 'https://example.test/result.mp4'
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ task_id: 't/1' }))
    .mockResolvedValueOnce(Response.json({ task: { status: 'succeeded', content: { url: video } } }))
    .mockResolvedValueOnce(new Response('video bytes'))
  vi.stubGlobal('fetch', request)
  const ctx = context({ model: 'MiniMax-H3', prompt: 'Slow zoom', image_url: image, region: 'cn_zh' })
  const done = miniMaxImageToVideo(ctx)
  await vi.advanceTimersByTimeAsync(5000)
  await done
  expect(request.mock.calls[0][0]).toBe('https://api.minimaxi.com/v2/video_generation')
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
    model: 'MiniMax-H3',
    duration: 6,
    resolution: '2K',
    content: [
      { type: 'text', text: 'Slow zoom' },
      { type: 'image_url', image_url: { url: image }, role: 'first_frame' },
    ],
  })
  expect(request.mock.calls[1][0]).toBe('https://api.minimaxi.com/v2/query/video_generation/t%2F1')
  expect(request.mock.calls[2]).toEqual([video])
  expect(ctx.body).toMatchObject({ api_version: 'v2', video_url: video })
  expect(readFileSync(join(state.dir, 'video.mp4'), 'utf8')).toBe('video bytes')
})

it('requires a text prompt before submitting an H3 image', async () => {
  vi.stubEnv('MINIMAX_API_KEY', 'test')
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  const ctx = context({ model: 'MiniMax-H3', image_url: 'https://example.test/frame.png' })
  await miniMaxImageToVideo(ctx)
  expect(ctx.status).toBe(400)
  expect(request).not.toHaveBeenCalled()
})

it('keeps the existing default request and file lookup on v1', async () => {
  vi.stubEnv('MINIMAX_API_KEY', 'test')
  vi.useFakeTimers()
  const image = 'https://example.test/frame.png'
  const video = 'https://example.test/result.mp4'
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ task_id: 't1' }))
    .mockResolvedValueOnce(Response.json({ status: 'Success', file_id: 'f1' }))
    .mockResolvedValueOnce(Response.json({ file: { download_url: video } }))
    .mockResolvedValueOnce(new Response('video bytes'))
  vi.stubGlobal('fetch', request)
  const ctx = context({ image_url: image })
  const done = miniMaxImageToVideo(ctx)
  await vi.advanceTimersByTimeAsync(5000)
  await done
  expect(request.mock.calls[0][0]).toBe('https://api.minimax.io/v1/video_generation')
  expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({ first_frame_image: image })
  expect(request.mock.calls[1][0]).toBe('https://api.minimax.io/v1/query/video_generation?task_id=t1')
  expect(request.mock.calls[2][0]).toBe('https://api.minimax.io/v1/files/retrieve?file_id=f1')
  expect(ctx.body).toMatchObject({ api_version: 'v1', file_id: 'f1' })
})
