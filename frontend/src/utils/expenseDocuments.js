import toast from 'react-hot-toast'

// Audit L-12: deleting an expense asks whether its documents go too. Unticked, they stay under the
// vehicle's documents, and the dialog says so.
const DELETE_DOCUMENTS_PARAMS = { documents: 'delete' }

export function documentsChoice(record, t) {
  const count = record?.attachments?.length || 0
  // A reminder its service keeps is dismissed, and its documents stay whatever is chosen (FIX-213).
  if (!count || record?.keeps_documents_on_delete) return {}
  if (count === 1) {
    return { message: t('expenseDocuments.staysOne'), choice: { label: t('expenseDocuments.deleteOne') } }
  }
  return {
    message: t('expenseDocuments.stayMany', { count }),
    choice: { label: t('expenseDocuments.deleteMany', { count }) },
  }
}

export function deleteRequestConfig(config, answer) {
  return answer?.choice ? { ...config, params: DELETE_DOCUMENTS_PARAMS } : config
}

// A policy's document stays when another policy, such as its renewal, uses it too.
export function notifyKeptDocuments(response, answer, t) {
  if (!answer?.choice || !response?.data?.documents_kept) return
  toast(t('expenseDocuments.keptShared'), { icon: 'ℹ️' })
}
