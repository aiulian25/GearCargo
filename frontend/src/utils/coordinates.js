// A coordinate pair is usable when both axes are finite numbers in range. Zero is a real axis: the
// equator and the prime meridian were treated as missing all along the location path (FIX-072).
const LATITUDE_LIMIT = 90
const LONGITUDE_LIMIT = 180

export function isCoordinatePair(lat, lon) {
  if (lat === null || lat === undefined || lat === '' || lon === null || lon === undefined || lon === '') return false
  const latitude = Number(lat), longitude = Number(lon)
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && Math.abs(latitude) <= LATITUDE_LIMIT && Math.abs(longitude) <= LONGITUDE_LIMIT
}
