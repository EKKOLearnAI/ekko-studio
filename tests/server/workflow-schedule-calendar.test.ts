import { expect, it } from 'vitest'
import { nextWorkflowScheduleAt } from '../../packages/server/src/modules/studio/services/workflow/schedule'

it.each([
  ['0 0 29 2 *', 'UTC', '2028-02-29T00:00Z', '2032-02-29T00:00Z'],
  ['0 0 29 2 1', 'UTC', '2016-02-29T00:00Z', '2044-02-29T00:00Z'],
  ['30 2 * * *', 'America/New_York', '2026-03-08T05:00Z', '2026-03-09T06:30Z'],
  ['30 1 * * *', 'America/New_York', '2026-11-01T05:30Z', '2026-11-01T06:30Z'],
  ['@monthly', 'Asia/Kathmandu', '2026-04-02T00:00Z', '2026-04-30T18:15Z'],
  ['0/15 * * * *', 'UTC', '2026-12-28T10:00Z', '2026-12-28T10:15Z'],
  ['5/20 * * * *', 'UTC', '2026-12-28T10:05Z', '2026-12-28T10:25Z'],
  ['0 9/4 * * *', 'UTC', '2026-12-28T13:00Z', '2026-12-28T17:00Z'],
  ['0 9 * * 7', 'UTC', '2026-12-28T00:00Z', '2027-01-03T09:00Z'],
  ['0 9 * * 5-7', 'UTC', '2027-01-02T09:00Z', '2027-01-03T09:00Z'],
  ['0 9 * * 1/2', 'UTC', '2027-01-01T09:00Z', '2027-01-04T09:00Z'],
  ['0 9 * * 1/2', 'UTC', '2027-01-04T09:00Z', '2027-01-06T09:00Z'],
  ['/15 * * * *', 'UTC', '2026-12-28T10:00Z', '2026-12-28T10:15Z'],
])('finds %s in %s after %s', (cron, zone, after, expected) => {
  expect(nextWorkflowScheduleAt(cron, zone, Date.parse(after))).toBe(Date.parse(expected))
})

it('rejects impossible dates', () => {
  expect(() => nextWorkflowScheduleAt('0 0 31 2 *', 'UTC', Date.now())).toThrow(/no possible/)
})

it.each([
  '0/0 * * * *', '60/5 * * * *', '0 9 * * 8', '0 9 * * 6-8',
  '0/1/15 * * * *', '*/2/3 * * * *', '5/ * * * *', '/ * * * *', '5, * * * *', '1-5-9 * * * *', '-3 * * * *', '0 9 * * 7//2', '0 9 * * 5-7-8',
])('rejects %s', cron => {
  expect(() => nextWorkflowScheduleAt(cron, 'UTC', Date.now())).toThrow(/invalid cron/)
})
