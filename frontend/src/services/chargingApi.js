import api from './api'
import { CHARGING_QUEUE_HEADER } from '../utils/chargingQueue'

const path = vehicleId => `/vehicles/${vehicleId}/charging`
const defaults = '/vehicles/charging-defaults'
const queueable = options => options?.params ? options : {
  ...options, headers: { ...options?.headers, [CHARGING_QUEUE_HEADER]: '1' },
}

export const chargingApi = {
  get: (vehicleId, id) => api.get(`${path(vehicleId)}/${id}`),
  create: (vehicleId, data, options) => api.post(path(vehicleId), data, queueable(options)),
  update: (vehicleId, id, data, options) => api.put(`${path(vehicleId)}/${id}`, data, queueable(options)),
  delete: (vehicleId, id, options) => api.delete(`${path(vehicleId)}/${id}`, queueable(options)),
  getDefaults: () => api.get(defaults),
  setDefaults: (data, options) => api.put(defaults, data, options),
}
