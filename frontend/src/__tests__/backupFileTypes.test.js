// FIX-075: each backup file error names every kind of file its selector accepts, in every language.
import { expect, it } from 'vitest'
import { translations } from '../i18n/translations'

it.each(['en', 'es', 'ro'])('lists the accepted backup files in %s', language => {
  const { invalidFileType, invalidZipFile } = translations[language].backup
  for (const extension of ['.json', '.zip', '.gcb']) expect(invalidFileType).toContain(extension)
  for (const extension of ['.zip', '.gcb']) expect(invalidZipFile).toContain(extension)
})
