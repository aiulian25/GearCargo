// A newly installed worker can control old pages, and vice versa. Both ends
// must opt in before a charging save can rely on local acknowledgement.
export const CHARGING_QUEUE_HEADER = 'X-GearCargo-Charging-Queue'
export const CHARGING_QUEUE_PROBE = 'CHARGING_QUEUE_CAPABILITY'

export async function supportsChargingQueue() {
  const worker = navigator.serviceWorker?.controller
  if (!worker || typeof MessageChannel === 'undefined') return false
  return new Promise(resolve => {
    const channel = new MessageChannel()
    const finish = supported => {
      clearTimeout(timer)
      channel.port1.close()
      resolve(supported && navigator.serviceWorker?.controller === worker)
    }
    const timer = setTimeout(() => finish(false), 1500)
    channel.port1.onmessage = event => finish(event.data?.charging === 1)
    try { worker.postMessage({ type: CHARGING_QUEUE_PROBE }, [channel.port2]) }
    catch { finish(false) }
  })
}
