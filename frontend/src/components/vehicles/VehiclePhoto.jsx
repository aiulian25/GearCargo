import { useState } from 'react'
import { availablePhoto } from '../../utils/vehiclePhotos'

// Fixed-size slots let the browser account for screen density. The responsive
// cards are always wider than 128px, so only offer their larger preview.
export default function VehiclePhoto({ vehicle, size, priority = false, fallback = null, className }) {
  const small = vehicle?.photo_thumbnails?.[128]
  const large = vehicle?.photo_thumbnails?.[640]
  const original = vehicle?.photo_url || vehicle?.photo
  return (
    <Preview key={JSON.stringify([vehicle?.id, small, large, original])}
      small={small} large={large} original={original} alt={vehicle?.name || ''}
      size={size} priority={priority} fallback={fallback} className={className} />
  )
}

function Preview({ small, large, original, alt, size, priority, fallback, className }) {
  const [failed, setFailed] = useState([])
  const usable = url => availablePhoto(url) && !failed.includes(url)
  const responsive = size && usable(small) && usable(large)
  const source = (size ? [small, large, original] : [large, small, original]).find(usable)
  if (!source) return fallback

  function tryNext({ currentTarget }) {
    // currentSrc is absolute even for relative srcset candidates.
    const selected = currentTarget.currentSrc
    const failedUrl = responsive && selected === new URL(large, document.baseURI).href ? large : source
    setFailed(previous => [...previous, failedUrl])
  }

  return (
    <img
      key={failed.length}
      alt={alt}
      className={className}
      draggable={false}
      width={size}
      height={size}
      loading={priority ? 'eager' : 'lazy'}
      fetchpriority={priority ? 'high' : 'auto'}
      decoding="async"
      onError={tryNext}
      sizes={responsive ? `${size}px` : undefined}
      srcSet={responsive ? `${small} 128w, ${large} 640w` : undefined}
      src={source}
    />
  )
}
