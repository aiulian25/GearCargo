import { describe, it, expect, vi, afterEach } from 'vitest'
import api, { attachmentApi } from '../services/api'
import { documentAction, documentActionLabel } from '../utils/receiptReview'

const vehicle = { id: 3, archived: false }
const file = { id: 8, vehicle_id: 3, entry_id: null, reminder_id: null, todo_id: null, category: 'document', is_pdf: true }

afterEach(() => vi.restoreAllMocks())

describe('task documents (FIX-001)', () => {
  it.each([['reminderId', 'reminder_id'], ['todoId', 'todo_id']])('uploads %s under its own key, never as an expense', async (option, key) => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} })
    await attachmentApi.upload(new File(['document'], 'document.pdf'), { vehicleId: 3, [option]: 7, category: 'document' })
    const form = post.mock.calls[0][1]
    expect(form.get(key)).toBe('7')
    expect(form.has('entry_id')).toBe(false)
  })

  it.each(['reminder', 'todo'])('opens the %s a document belongs to and offers no expense', kind => {
    const linked = { ...file, [`${kind}_id`]: 7, expense_link: { kind, id: 7 } }
    const action = documentAction(vehicle, linked)
    expect(action).toEqual({ linked: true, task: true, path: `/vehicles/3/${kind}/add?edit=7` })
    expect(documentActionLabel(action)).toBe('receiptReview.openTask')
    // An older cached response has no resolved link: the task column alone still blocks a new expense.
    expect(documentAction(vehicle, { ...linked, expense_link: null })).toBeNull()
  })

  it('keeps the expense actions for other documents', () => {
    expect(documentActionLabel(documentAction(vehicle, { ...file, expense_link: null }))).toBe('receiptReview.createExpense')
    expect(documentActionLabel(documentAction(vehicle, { ...file, entry_id: 5, expense_link: { kind: 'service', id: 5 } }))).toBe('receiptReview.openExpense')
    expect(documentAction(vehicle, { ...file, expense_link: { kind: 'unavailable' } })).toBeNull()
  })
})
