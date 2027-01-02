// What a new upload may be filed as; manual and insurance_document come from other flows.
export const UPLOAD_CATEGORIES = [
  'receipt', 'invoice', 'insurance', 'registration', 'maintenance', 'warranty', 'photo', 'document', 'other',
]

// A document saved without a category; saving it sends null.
export const NO_CATEGORY = ''

// An editor offers the upload choices plus the document's own category, or "No category", so the value
// shown is always the saved one: the editors showed Receipt for an invoice or a manual (FIX-229).
export function categoryChoices(current) {
  return UPLOAD_CATEGORIES.includes(current) ? UPLOAD_CATEGORIES : [...UPLOAD_CATEGORIES, current]
}

export const categoryLabelKey = category => `attachments.category.${category || 'none'}`
