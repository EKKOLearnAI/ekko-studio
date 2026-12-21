import { expect, it } from 'vitest'
import { isApiKeyFunBaseUrl } from '../../packages/client/src/utils/providerBaseUrl'

it('recognizes the APIKey global host with or without its protocol and version path', () => {
  expect(isApiKeyFunBaseUrl('https://ai.api.tm/v1')).toBe(true)
  expect(isApiKeyFunBaseUrl(' AI.API.TM ')).toBe(true)
  expect(isApiKeyFunBaseUrl('https://api.apikey.fan')).toBe(true)
  expect(isApiKeyFunBaseUrl('https://ai.api.tm.invalid')).toBe(false)
  expect(isApiKeyFunBaseUrl('https://other.api.tm')).toBe(false)
})
