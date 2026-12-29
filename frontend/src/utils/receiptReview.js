// The attachment's editable category cannot identify its parent. Use the
// owner's resolved relationship, including the separate policy ID space.
const expenseKinds = ['fuel', 'charging', 'service', 'repair', 'parking', 'tax', 'insurance', 'consumable']
const taskKinds = ['reminder', 'todo']

export function validReceiptParam(id) {
  return Number.isSafeInteger(Number(id)) && Number(id) > 0 && String(Number(id)) === id
}

export function receiptReviewPath(vehicleId, attachmentId) {
  return `/vehicles/${vehicleId}/receipts/${attachmentId}/review`
}

export function insuranceOnly(file) {
  return file.category === 'insurance' || file.category === 'insurance_document'
}

export function documentAction(vehicle, file) {
  if (!Number.isSafeInteger(vehicle?.id) || vehicle.id <= 0 || file?.vehicle_id !== vehicle.id
    || !Number.isSafeInteger(file.id) || file.id <= 0) return null
  const link = file.expense_link
  if (link) {
    if (!Number.isSafeInteger(link.id) || link.id <= 0) return null
    if (taskKinds.includes(link.kind)) return { linked: true, task: true, path: `/vehicles/${vehicle.id}/${link.kind}/add?edit=${link.id}` }
    if (!expenseKinds.includes(link.kind)) return null
    if (link.kind === 'charging') return { linked: true, path: `/vehicles/${vehicle.id}/charging/${link.id}/edit` }
    return { linked: true, path: `/vehicles/${vehicle.id}/${link.kind}/add?edit=${link.id}` }
  }
  // Older cached responses cannot confirm whether a policy already uses this file.
  if (link !== null || file.entry_id != null || file.reminder_id != null || file.todo_id != null || vehicle.archived || !(file.is_image || file.is_pdf)
    || !(insuranceOnly(file) || ['receipt', 'invoice', 'document', 'other', null, undefined].includes(file.category))) return null
  return { linked: false, path: receiptReviewPath(vehicle.id, file.id) }
}

export function documentActionLabel(action) {
  if (action.task) return 'receiptReview.openTask'
  return action.linked ? 'receiptReview.openExpense' : 'receiptReview.createExpense'
}
