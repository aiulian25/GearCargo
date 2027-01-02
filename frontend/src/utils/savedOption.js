// FIX-187: a required selector that does not offer the value a record already has cannot be saved
// without changing that value. The record's own value is added to the choices, so an edit of
// something else leaves it as it is. A new record is offered only the usual choices.
export function withSavedOption(options, savedValue, savedLabel) {
  const isOffered = !savedValue || options.some(option => option.value === savedValue)
  return isOffered ? options : [...options, { value: savedValue, label: savedLabel || savedValue }]
}
