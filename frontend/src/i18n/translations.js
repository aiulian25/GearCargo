// Full catalogue for parity checks, component tests and browser fixtures.
// App code imports the English fallback and the locale loader instead.
import en from './locale-en.js'
import ro from './locale-ro.js'
import es from './locale-es.js'

export { defaultLanguage, supportedLanguages } from './languages.js'
export const translations = { en, ro, es }

export const languageNames = {
  en: 'English',
  ro: 'Română',
  es: 'Español',
}
