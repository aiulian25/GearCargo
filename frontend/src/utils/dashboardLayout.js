// Mirror the version 1 profile contract in docs/DASHBOARD_LAYOUT.md.
// Keep display strings out of persisted widget IDs.
export const widgetTitles = {
  fuel_prices: 'fuelPrices.title',
  garage: 'dashboard.yourGarage',
  due_soon: 'due.title',
  recent_transactions: 'recentTransactions.title',
  fleet_forecast: 'forecast.fleetTitle',
}

export const quickActions = {
  add_fuel: { title: 'vehicleDetail.addFuel', kind: 'fuel' },
  scan_receipt: { title: 'dashboardLayout.scanReceipt' },
  add_service: { title: 'vehicleDetail.addService', kind: 'service' },
  add_repair: { title: 'vehicleDetail.addRepair', kind: 'repair' },
  add_parking: { title: 'vehicleDetail.addParking', kind: 'parking' },
  add_tax: { title: 'vehicleDetail.addTax', kind: 'tax' },
  add_insurance: { title: 'vehicleDetail.addInsurance', kind: 'insurance' },
  add_consumable: { title: 'vehicleDetail.addConsumable', kind: 'consumable' },
}

export const defaultWidgets = Object.keys(widgetTitles).map(id => ({ id, visible: id !== 'fleet_forecast' }))

export function needsVehicleList({ id }) {
  return id === 'garage' || id === 'due_soon' || id === 'recent_transactions'
}

// A cached four-widget profile or an older server cannot yet save the new ID.
export function resetWidgets(widgets) {
  return defaultWidgets.filter(item => widgets.some(widget => widget.id === item.id))
}

// A stale client must not silently remove a newer widget or shortcut when it saves.
export function supportsLayout(layout) {
  const favourite = layout?.favourite_vehicle_id
  const pins = layout?.pinned_actions
  return layout?.version === 1 && Array.isArray(pins)
    && pins.every(id => typeof id === 'string' && Object.hasOwn(quickActions, id))
    && new Set(pins).size === pins.length
    && (favourite == null || (Number.isSafeInteger(favourite) && favourite > 0))
    && Array.isArray(layout.widgets)
    && defaultWidgets.every(item => item.id === 'fleet_forecast' || layout.widgets.some(w => w?.id === item.id))
    && layout.widgets.every(widget => Object.hasOwn(widgetTitles, widget?.id) && typeof widget.visible === 'boolean')
    && new Set(layout.widgets.map(widget => widget.id)).size === layout.widgets.length
}

export function sameLayout(a, b) {
  return a.favourite_vehicle_id === b.favourite_vehicle_id
    && a.pinned_actions.length === b.pinned_actions.length
    && a.pinned_actions.every((action, i) => action === b.pinned_actions[i])
    && a.widgets.length === b.widgets.length
    && a.widgets.every(({ id, visible }, i) => id === b.widgets[i].id && visible === b.widgets[i].visible)
}
