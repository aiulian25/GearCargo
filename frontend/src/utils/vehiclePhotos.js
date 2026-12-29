// Keep signed URLs intact, including their expiry and signature. The private
// service worker can still serve previously loaded images during offline use.
export function availablePhoto(url) {
  if (typeof url !== 'string' || !url.trim()) return false
  const expiry = new URLSearchParams(url.split('?')[1]).get('exp')
  return !expiry || navigator.onLine === false || Number(expiry) * 1000 >= Date.now()
}

export function hasVehiclePhoto(vehicle) {
  return [vehicle?.photo_thumbnails?.[640], vehicle?.photo_thumbnails?.[128],
    vehicle?.photo_url || vehicle?.photo].some(availablePhoto)
}
