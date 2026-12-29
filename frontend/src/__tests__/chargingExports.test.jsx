import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import BackupSettings from '../components/settings/BackupSettings'
import BackupImportResult from '../components/settings/BackupImportResult'
import ImportReview from '../components/settings/ImportReview'
import ReportChargingSummary from '../components/settings/ReportChargingSummary'
import ReportSharePreview from '../components/settings/ReportSharePreview'
import { formatEnergy, formatFee } from '../utils/chargingReport'

const api = vi.hoisted(() => ({
  getStatus: vi.fn(), getRecoveryStatus: vi.fn(), importCsv: vi.fn(), exportCsv: vi.fn(),
}))
vi.mock('../services/api', () => ({ backupApi: api, default: {} }))
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))

const preview = {
  currency: 'EUR', entry_counts: { charging: 5, total: 5 },
  totals: { charging: 6.2, grand_total: 6.2 },
  charging_summary: {
    metered_kwh: { charger: '20.000', supply: '7.123', unknown: '3.555' },
    estimated_kwh: '2.500', unknown_energy_count: 1,
    fixed_fees: [{ amount: '1.50', currency: 'GBP' }, { amount: '0.50', currency: 'EUR' }],
  },
}

function show(component, language = 'en') {
  localStorage.setItem('language', language)
  return render(<LanguageProvider><MemoryRouter>{component}</MemoryRouter></LanguageProvider>)
}

beforeEach(() => {
  vi.resetAllMocks()
  api.getRecoveryStatus.mockResolvedValue({ data: { maintenance: false } })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each(['en', 'ro', 'es'])('preserves fee currencies and energy bases only in the owner preview in %s', async language => {
  const { chargingReport, chargingComparison, financial, reportShare } = translations[language]
  show(<><ReportChargingSummary preview={preview} /><ReportSharePreview preview={preview} /></>, language)
  const region = await screen.findByRole('region', { name: chargingReport.title })
  const decimal = language === 'en' ? '.' : ','
  for (const [label, amount] of [
    [chargingComparison.charger, '20.000 kWh'], [chargingComparison.supply, '7.123 kWh'],
    [chargingComparison.unknown, '3.555 kWh'], [financial.estimated, '2.500 kWh'],
    [chargingReport.unknownCount, '1'], [chargingReport.total, '6.20 EUR'],
    [chargingReport.fees, '1.50 GBP'], [chargingReport.fees, '0.50 EUR'],
  ]) {
    const row = within(region).getByText(label).parentElement
    expect(row.textContent).toContain(amount.replace('.', decimal))
  }
  expect(region.textContent).toContain(chargingReport.feesHint)
  const publicRegion = screen.getByRole('region', { name: reportShare.previewTitle })
  expect(publicRegion.textContent).toContain(chargingReport.sharing)
  expect(publicRegion.textContent).not.toMatch(/kWh|GBP|1[.,]50/)
})

it('retains free sessions, withholds unknown prices and never invents energy from bill-only sessions', () => {
  const bill = { ...preview, totals: { charging: 0 }, charging_summary: { unknown_energy_count: 1 } }
  const view = show(<ReportChargingSummary preview={bill} />)
  expect(screen.getByText('0.00 EUR')).toBeTruthy()
  expect(screen.queryByText('0.000 kWh')).toBeNull()
  expect(screen.queryByText(translations.en.chargingReport.fees)).toBeNull()
  view.unmount()
  show(<ReportChargingSummary preview={{ ...bill, unpriced_count: 1, unpriced_fuel_count: 0 }} />)
  expect(screen.getByText(translations.en.financial.costUnknown)).toBeTruthy()
  expect(screen.queryByText('0.00 EUR')).toBeNull()
})

it('omits the owner breakdown for older servers and periods without charging', () => {
  show(<><ReportChargingSummary preview={{ ...preview, charging_summary: undefined }} />
    <ReportChargingSummary preview={{ ...preview, entry_counts: {} }} /></>)
  expect(screen.queryByRole('region')).toBeNull()
})

it('distinguishes partial charging totals and fees without a source currency', () => {
  show(<ReportChargingSummary preview={{ ...preview, unpriced_count: 1,
    charging_summary: { fixed_fees: [{ amount: '1.01', currency: null }] } }} />)
  expect(screen.getByText(translations.en.chargingChart.partial)).toBeTruthy()
  expect(screen.getByText('6.20 EUR')).toBeTruthy()
  expect(screen.getByText('1.01 ' + translations.en.financial.unknownCurrency)).toBeTruthy()
})

it('keeps tiny readings and cannot turn an absent value into a zero or assume a currency', () => {
  expect(formatEnergy('0.001', 'en')).toBe('0.001 kWh')
  expect(formatFee({ amount: '0.01', currency: null }, 'en', 'Unknown')).toBe('0.01 Unknown')
  for (const value of [null, undefined, 'invalid', '']) {
    expect(formatEnergy(value, 'en')).toBe('—')
    expect(formatFee({ amount: value, currency: 'USD' }, 'en', 'Unknown')).toBe('—')
  }
})

async function backup(status = {}) {
  api.getStatus.mockResolvedValue({ data: { ...status, available_backups: [], schedule: null } })
  const view = show(<BackupSettings />)
  const group = await screen.findByRole('group', { name: 'Data type' })
  return { group, file: view.container.querySelector('input[accept=".csv"]') }
}

function loadCharges(file) {
  const items = new File(['vehicle_id,date,energy_kwh\n8,2025-01-31,20.001'], 'charges.csv', { type: 'text/csv' })
  fireEvent.change(file, { target: { files: [items] } })
}

it('exports the selected type and applies the original preview even after a selector change', async () => {
  const { group, file } = await backup({ charging_writes_enabled: true })
  const charging = within(group).getByRole('button', { name: 'Charging' })
  fireEvent.click(charging)
  expect(charging.getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText(translations.en.csv.chargingHint)).toBeTruthy()
  const link = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:csv'), revokeObjectURL: vi.fn() })
  api.exportCsv.mockResolvedValue({ data: 'energy_kwh' })
  fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
  await waitFor(() => expect(link).toHaveBeenCalledOnce())
  expect(api.exportCsv).toHaveBeenCalledWith('charging')
  expect(link.mock.instances[0].download).toMatch(/^gearcargo_charging_.*\.csv$/)
  const requests = []
  api.importCsv.mockImplementation(async data => {
    requests.push(Object.fromEntries(data.entries()))
    return { data: data.get('preview') === 'true'
      ? { preview: { preview_token: 'keep', new_records: 1, records: [] } }
      : { new_records: 1, error_count: 0 } }
  })
  loadCharges(file)
  const review = await screen.findByRole('region', { name: 'Review import' })
  expect(review.textContent).toContain('CSV · Charging')
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ type: 'charging', preview: 'true' })
  fireEvent.click(within(group).getByRole('button', { name: 'Fuel' }))
  fireEvent.click(within(review).getByRole('button', { name: 'Apply import' }))
  await screen.findByText('Import completed')
  expect(requests[1]).toMatchObject({ type: 'charging', preview: 'false', preview_token: 'keep', merge_mode: 'merge' })
  expect(requests[1].file).toBe(requests[0].file)
})

it('permits preview and export only when charging writes are paused', async () => {
  const { group, file } = await backup({ charging_writes_enabled: false })
  fireEvent.click(within(group).getByRole('button', { name: 'Charging' }))
  expect(screen.getByRole('button', { name: 'Export CSV' }).disabled).toBe(false)
  api.importCsv.mockResolvedValue({ data: { preview: { new_records: 1 } } })
  loadCharges(file)
  const review = await screen.findByRole('region', { name: 'Review import' })
  expect(within(review).getByRole('alert').textContent).toContain(translations.en.csv.previewOnly)
  fireEvent.click(within(group).getByRole('button', { name: 'Fuel' }))
  expect(within(review).getByRole('button', { name: 'Apply import' }).disabled).toBe(true)
  expect(api.importCsv).toHaveBeenCalledOnce()
})

it('keeps fuel CSV available on older servers without the charging option', async () => {
  const { group } = await backup()
  expect(within(group).queryByRole('button', { name: 'Charging' })).toBeNull()
  expect(within(group).getByRole('button', { name: 'Fuel' }).getAttribute('aria-pressed')).toBe('true')
})

it.each(['en', 'ro', 'es'])('keeps accepted legacy reviews and rejected ambiguous rows distinct in %s', async language => {
  const { backup: labels, csv } = translations[language]
  const data = {
    review_count: 3, reviews: [{ row: 2, message_key: 'csv.reviewElectric' }],
    records: [{ kind: 'charging_entries', reason: 'source_changed', source_id: '9', archive_id: 9 }],
    error_count: 2, errors: [
      { row: 4, field: 'energy_kwh', message_key: 'csv.reviewCharging', error: 'Server error' },
      { row: 5, message_key: 'csv.restoreReviewedCharging', error: 'Server error' },
    ],
  }
  show(<><ImportReview preview={data} /><BackupImportResult result={data} /></>, language)
  const review = await screen.findByRole('region', { name: labels.importReview.title })
  const result = screen.getByRole('status')
  expect(review.textContent).toContain(labels.recordTypes.charging_entries)
  for (const section of [review, result]) {
    expect(section.textContent).toContain(labels.recordTypes.review_count)
    expect(section.textContent).toContain(csv.reviewElectric)
    expect(section.textContent).toContain(csv.reviewRows.replace('{rows}', '2'))
    expect(section.textContent).toContain(csv.reviewCharging)
    expect(section.textContent).toContain(csv.restoreReviewedCharging)
    expect(section.textContent).not.toContain('Server error')
  }
})

it('includes the next step when the backup has a count but no CSV row numbers', () => {
  show(<BackupImportResult result={{ review_count: 4, charging_entries: 2 }} />)
  expect(screen.getByText(translations.en.csv.reviewElectric)).toBeTruthy()
  expect(screen.getByText(translations.en.backup.recordTypes.charging_entries)).toBeTruthy()
})

it('separates a charging-history gap from a pending fuel review', () => {
  show(<ImportReview preview={{ review_count: 1, reviews: [{ row: 3, message_key: 'csv.reviewCoverage' }] }} />)
  expect(screen.getByText(translations.en.csv.reviewCoverage)).toBeTruthy()
  expect(screen.queryByText(translations.en.csv.reviewElectric)).toBeNull()
})

it('gives each ambiguous field a correction instead of a generic error', () => {
  const fields = ['measurement_point', 'distance_unit', 'amount', 'location_type']
  const errors = fields.map((field, index) => ({ row: index + 2, field, message_key: 'csv.reviewCharging' }))
  show(<ImportReview preview={{ errors, error_count: errors.length }} />)
  for (const key of ['checkBasis', 'checkDistance', 'checkCost', 'checkLocation']) {
    expect(screen.getByRole('region').textContent).toContain(translations.en.csv[key])
  }
})
