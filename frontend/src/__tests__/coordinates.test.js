// FIX-072: zero is a coordinate; a pair is sent whole or not at all.
import { afterEach, expect, it, vi } from 'vitest'
import api, { externalApi } from '../services/api'
import { isCoordinatePair } from '../utils/coordinates'

afterEach(() => vi.restoreAllMocks())

it.each([
  [51.48, 0, true], [0, 23, true], [0, 0, true], [-1, -1, true], ['0', '0', true],
  [51.48, null, false], [null, 0, false], ['', 0, false], [91, 0, false], [0, 181, false], [Number.NaN, 0, false],
])('takes %s, %s as a pair: %s', (lat, lon, pair) => {
  expect(isCoordinatePair(lat, lon)).toBe(pair)
})

it.each([
  [51.48, 0, 'lat=51.48&lon=0'],
  [0, 23, 'lat=0&lon=23'],
  [0, 0, 'lat=0&lon=0'],
  [51.48, null, ''],
])('sends %s, %s to the server as "%s"', (lat, lon, query) => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ data: {} })

  externalApi.getFuelPrices('UK', '', lat, lon)

  const sent = new URL(get.mock.calls[0][0], 'https://gearcargo.invalid').searchParams
  const pair = ['lat', 'lon'].filter(name => sent.has(name)).map(name => `${name}=${sent.get(name)}`).join('&')
  expect(pair).toBe(query)
})
