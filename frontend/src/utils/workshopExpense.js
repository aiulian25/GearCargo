// The expense forms generate titles from a list of type codes. Imported
// invoices can have free-text titles, which must stay exactly as recorded.
export function workshopExpenseTitle({ type, title }, t) {
  if (!title) return t('expenses.' + type)
  const labels = t(type === 'service' ? 'serviceTypes' : 'repairTypes')
  const keys = title.split(', ').map(code => code.replace(/_([a-z])/g, (_, c) => c.toUpperCase()))
  if (!keys.every(key => Object.hasOwn(labels, key))) return title
  return keys.map(key => labels[key]).join(', ')
}
