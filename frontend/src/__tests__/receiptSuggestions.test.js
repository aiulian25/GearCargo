import { describe, expect, it } from 'vitest'
import { parseReceiptSuggestions } from '../utils/receiptSuggestions'
import { receiptExamples } from './fixtures/receiptSuggestions'

const fields = ['merchant', 'purchaseDate', 'totalPaid', 'currency', 'fuelVolume', 'unitPrice', 'category']

function values(suggestions) {
  return Object.fromEntries(Object.entries(suggestions).map(([key, { value, unit }]) =>
    [key, unit ? [value, unit] : value]))
}

describe('local receipt suggestions', () => {
  it.each(receiptExamples)('$lang — $name', ({ text, expected, review = [], omitted = [] }) => {
    const result = parseReceiptSuggestions(text)
    const wanted = { ...expected }
    for (const field of omitted) delete wanted[field]
    expect(values(result.suggestions)).toEqual(wanted)
    for (const field of review) expect(result.review[field]?.reason, field).toBeTruthy()
    const lines = text.split('\n')
    for (const [field, { evidence }] of Object.entries(result.suggestions)) {
      expect(result.review[field]).toBeUndefined()
      expect(evidence.text).toBe(lines[evidence.line - 1])
      expect(evidence.text.trim()).not.toBe('')
    }
  })

  it('measures incorrect suggestions, missed known fields and correct abstentions separately', () => {
    const counts = Object.fromEntries(fields.map(key => [key, { correct: 0, incorrect: 0, omitted: 0, blank: 0 }]))
    for (const { text, expected } of receiptExamples) {
      const found = values(parseReceiptSuggestions(text).suggestions)
      for (const field of fields) {
        const row = counts[field]
        if (!(field in found)) row[field in expected ? 'omitted' : 'blank']++
        else if (JSON.stringify(found[field]) === JSON.stringify(expected[field])) row.correct++
        else row.incorrect++
      }
    }
    // Keep the field counts in docs/RECEIPT_SUGGESTIONS.md reproducible.
    expect(counts).toEqual({
      merchant: { correct: 9, incorrect: 0, omitted: 0, blank: 12 },
      purchaseDate: { correct: 9, incorrect: 0, omitted: 0, blank: 12 },
      totalPaid: { correct: 16, incorrect: 0, omitted: 0, blank: 5 },
      currency: { correct: 16, incorrect: 0, omitted: 1, blank: 4 },
      fuelVolume: { correct: 7, incorrect: 0, omitted: 0, blank: 14 },
      unitPrice: { correct: 6, incorrect: 0, omitted: 0, blank: 15 },
      category: { correct: 13, incorrect: 0, omitted: 0, blank: 8 },
    })
  })

  it('matches the existing B03 synthetic receipt without inventing a merchant or deriving a price', () => {
    const text = 'GearCargo test receipt\n\nStation\n15 June 2026\n\nFuel 20 L\nTotal GBP 30.00'
    const { suggestions } = parseReceiptSuggestions(text)
    expect(values(suggestions)).toEqual({
      category: 'fuel', purchaseDate: '2026-06-15', fuelVolume: ['20', 'liters'], totalPaid: '30', currency: 'GBP',
    })
    expect(suggestions.totalPaid.evidence).toEqual({ line: 7, text: 'Total GBP 30.00' })
  })
})

describe('conservative decisions outside the scored corpus', () => {
  it.each(['', '  \n ', null, undefined, 123, {}, 'x'.repeat(10001)])('leaves absent or oversized text blank (case %#)', input => {
    expect(parseReceiptSuggestions(input)).toEqual({ suggestions: {}, review: {} })
  })

  it('reads the last line at the worker limit and never silently truncates a conflict', () => {
    const start = 'TOTAL EUR 150.00\n'
    const end = '\nTOTAL EUR 150.01'
    const text = start + '1'.repeat(10000 - start.length - end.length) + end
    const { suggestions, review } = parseReceiptSuggestions(text)
    expect(suggestions.totalPaid).toBeUndefined()
    expect(review.totalPaid.evidence.map(e => e.line)).toEqual([1, 3])
    expect(parseReceiptSuggestions(text + '0').suggestions).toEqual({})
  })

  it('preserves accents, spacing and line numbers in evidence while normalising amounts', () => {
    const line = '  TOTAL DE PLATĂ:\t1\u202f234,05 RON  '
    const result = parseReceiptSuggestions('Comerciant: Grădina Albă\r\n\r\n' + line)
    expect(result.suggestions.merchant.value).toBe('Grădina Albă')
    expect(result.suggestions.totalPaid).toEqual({ value: '1234.05', evidence: { line: 3, text: line } })
  })

  it.each(['1.234', '1,299', '1,23,456.00', '1.000.12', '£1£234.56', '20.00 5.00', '14.OO',
    '12.00 / 14.00', '1e4', '0', '-12,00', '100000000', '9.99%'])('declines unclear or unsupported total %s', raw => {
    const { suggestions, review } = parseReceiptSuggestions('Total ' + raw)
    expect(suggestions.totalPaid).toBeUndefined()
    expect(review.totalPaid).toBeTruthy()
  })

  it('keeps disagreements visible even when the first amount is repeated', () => {
    const { suggestions, review } = parseReceiptSuggestions('Total £29.99\nAmount due GBP 30.99\nPaid £29.99')
    expect(values(suggestions)).toEqual({ currency: 'GBP' })
    expect(review.totalPaid.reason).toBe('conflict')
  })

  it('keeps equal amounts in two different currencies out of the draft', () => {
    const { suggestions, review } = parseReceiptSuggestions('TOTAL 12 EUR\nTOTAL USD 12.00')
    expect(suggestions).toEqual({})
    expect(review.totalPaid.reason).toBe('conflict')
    expect(review.currency.reason).toBe('conflict')
  })

  it('does not promote a tax, a refund, a discount or a cash tender to an expense', () => {
    const text = 'Subtotal 60.00\nTax 10\nTOTAL VAT 10.00\nDescuento -5.00\nCash 100.00\nChange 45'
    expect(parseReceiptSuggestions(text).suggestions).toEqual({})
    expect(parseReceiptSuggestions('REFUND\nTOTAL £25.00').suggestions.totalPaid).toBeUndefined()
  })

  it.each(['Credit card expiry', 'Fecha de vencimiento', 'Valabil până la', 'Valid until', 'Due date'])(
    'ignores non-purchase dates after %s', label => {
      const { suggestions } = parseReceiptSuggestions('Parking ticket\n' + label + ':\n2026-12-31')
      expect(suggestions.purchaseDate).toBeUndefined()
    })

  it.each(['Date: 31/12/25', '02/29/2025', '2026-13-03', 'Fecha: 12-06-2026', 'Data: 31 aprilie 2026'])(
    'requires review of %s', date => {
      const { suggestions, review } = parseReceiptSuggestions(date)
      expect(suggestions.purchaseDate).toBeUndefined()
      expect(review.purchaseDate).toBeTruthy()
    })

  it('handles a clear US date, currency-qualified $ and a repeated printed total without arithmetic', () => {
    const text = '08/25/2026\nAug 25, 2026\nFuel 10.00 US gal @ $3.499/US gal\nTOTAL $32.50\nPaid USD 32.5'
    expect(values(parseReceiptSuggestions(text).suggestions)).toEqual({
      purchaseDate: '2026-08-25', currency: 'USD', totalPaid: '32.5', fuelVolume: ['10', 'gallons_us'],
      unitPrice: ['3.499', 'gallons_us'], category: 'fuel',
    })
  })

  it.each(['Discount £0.05/L', 'VAT 0.25 EUR/L', 'Reducere 0,43 lei/L', 'IVA 0,25 €/L', 'Fuel economy 7.3 L/100km',
    'Engine oil 2 L', 'Diesel exhaust fluid 2 L', 'AdBlue 1.00 EUR/L'])('ignores unrelated line %s', line => {
    const { suggestions } = parseReceiptSuggestions('Diesel 20 L\n' + line + '\nTotal GBP 30.00')
    expect(values(suggestions)).toEqual({ category: 'fuel', fuelVolume: ['20', 'liters'], totalPaid: '30', currency: 'GBP' })
  })

  it.each(['Fuel surcharge £3.00', 'Fuel oil filter', 'Engine oil 4 L', 'Unleaded 5.4 L/100 km'])(
    'does not identify %s as a purchased fuel volume', text => {
      const { suggestions } = parseReceiptSuggestions(text)
      expect(suggestions.fuelVolume).toBeUndefined()
      expect(suggestions.category).toBeUndefined()
    })

  it('does not read an octane rating as a currency', () => {
    const { suggestions } = parseReceiptSuggestions('95 RON Petrol 10 L @ 2.00/L\nTOTAL 20.00')
    expect(suggestions.currency).toBeUndefined()
    expect(suggestions.unitPrice.value).toBe('2')
  })

  it('rejects bare or inconsistent units and keeps the printed total', () => {
    for (const item of ['Fuel 10 kg @ 2.00/kg', 'Fuel 10 L @ 2.00/UK gal', 'Fuel 10.00 @ 2.00']) {
      const result = parseReceiptSuggestions(item + '\nTotal 20')
      expect(values(result.suggestions)).toEqual({ category: 'fuel', totalPaid: '20' })
      expect(result.review.fuelVolume).toBeTruthy()
      expect(result.review.unitPrice).toBeTruthy()
    }
  })

  it('never strips the leading digits of grouped fuel quantities and prices', () => {
    const { suggestions } = parseReceiptSuggestions('Diesel 1 234,50 L\nPrice 1 234,50 HUF/L')
    expect(suggestions.fuelVolume?.value).not.toBe('234.5')
    expect(suggestions.unitPrice?.value).not.toBe('234.5')
  })

  it('does not join two payments or carry a choice between parses', () => {
    const text = 'Merchant: Blue Pier\nTotal EUR 12.34\nMerchant: Red Pier\nTotal GBP 56.78'
    const first = parseReceiptSuggestions(text)
    expect(first.suggestions).toEqual({})
    expect(Object.keys(first.review).sort()).toEqual(['currency', 'merchant', 'totalPaid'])
    parseReceiptSuggestions('TOTAL GBP 1')
    expect(parseReceiptSuggestions(text)).toEqual(first)
  })
})

describe('independent receipt lines', () => {
  it('keeps the posted amount and original units on a pump ticket with discounts', () => {
    const text = 'Harbour Service Station\nWed 04 NOV 2026 15:05:32\nPump8: 30.21L @£1.699/L\nTOTAL £49.00\nTOTAL SAVED 2.33\nPaid by card'
    expect(values(parseReceiptSuggestions(text).suggestions)).toEqual({
      merchant: 'Harbour Service Station', purchaseDate: '2026-11-04', category: 'fuel',
      fuelVolume: ['30.21', 'liters'], unitPrice: ['1.699', 'liters'], totalPaid: '49', currency: 'GBP',
    })
  })

  it('uses explicitly labelled imperial gallons and a price with the unit first', () => {
    const text = 'Diesel\nUK gallons: 4.50\nPrice per UK gallon: GBP 6.799\nTotal £30.60'
    expect(values(parseReceiptSuggestions(text).suggestions)).toEqual({
      category: 'fuel', fuelVolume: ['4.5', 'gallons_uk'], unitPrice: ['6.799', 'gallons_uk'],
      currency: 'GBP', totalPaid: '30.6',
    })
  })

  it('never counts a price labelled like a volume as a fill', () => {
    const { suggestions, review } = parseReceiptSuggestions('Diesel\nUnit price: 1,23 L')
    expect(values(suggestions)).toEqual({ category: 'fuel' })
    expect(review.unitPrice.reason).toBe('unknownUnit')
  })

  it('declines quantities for duplicate fuel lines and competing categories', () => {
    for (const other of ['Diesel 20 L', 'Parking ticket']) {
      const { suggestions } = parseReceiptSuggestions('Diesel 20 L\n' + other + '\nTOTAL EUR 75')
      expect(suggestions.fuelVolume).toBeUndefined()
      expect(suggestions.totalPaid.value).toBe('75')
    }
    expect(parseReceiptSuggestions('Fuel\nParking').review.category.reason).toBe('conflict')
  })

  it.each(['TOTAL ¥ 12', 'TOTAL $12\nCurrency: GBP', 'TOTAL 12\nCurrency: ???', 'TOTAL 12 XXX',
    'TOTAL 12\nDiesel 10 L @ 1.2 GBP/L\nCurrency: EUR'])('flags unsupported or inconsistent currency markers in %s', text => {
    const { suggestions, review } = parseReceiptSuggestions(text)
    expect(suggestions.currency).toBeUndefined()
    expect(review.currency.reason).toBeTruthy()
  })

  it.each(['Fuel 20 qts', 'Fuel 20 ml', 'Fuel 20 oz', 'Diesel 20 ABC', 'Diesel 20.00'])('requires review for %s', text => {
    const { review } = parseReceiptSuggestions(text)
    expect(review.fuelVolume.reason).toBe('unknownUnit')
  })

  it('does not salvage a suffix from long runs of digits or grouped noise', () => {
    for (const noise of ['1'.repeat(9995), '123 '.repeat(2498)]) {
      const { suggestions } = parseReceiptSuggestions('Fuel\n' + noise)
      expect(values(suggestions)).toEqual({ category: 'fuel' })
    }
  })
})

describe('consumable purchases', () => {
  it.each([
    ['Consumables receipt', 'Item: Cabin filter', 'Purchase date', 'Total EUR 12.50', 'Cabin filter'],
    ['Bon de consumabile', 'Produs: Ștergătoare', 'Data achiziției', 'Total 12,50 EUR', 'Ștergătoare'],
    ['Recibo de consumibles', 'Artículo: Filtro de aire', 'Fecha de compra', 'Total 12,50 €', 'Filtro de aire'],
    ['Consumables', 'Description: Front pads', 'Date', 'Total €12.50', 'Front pads'],
    ['Parts receipt', 'Item: Fuel filter EUR 12.50', 'Date', 'Total €12.50', 'Fuel filter'],
  ])('takes the item and purchase details from %s without predicting wear', (heading, item, date, total, description) => {
    const { suggestions } = parseReceiptSuggestions([
      heading, item, date + ': 2026-04-24', 'Lifespan: 3 months', 'Warranty: 12 months',
      'Replace after 10,000 km', 'Qty: 2', total,
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'consumable', consumableDescription: description,
      purchaseDate: '2026-04-24', totalPaid: '12.5', currency: 'EUR',
    })
    expect(suggestions.consumableDescription.evidence).toEqual({ line: 2, text: item })
  })

  it.each([
    'Item: Oil filter EUR 20.00\nItem: Wiper blades EUR 12.50',
    'ltem: Oil filter EUR 20.00\nItem: Wiper blades EUR 12.50',
    'Item: Oil filter\nItem: Oil filter',
    'Produs: Filtru\nProdus: Baterie',
    'Artículo: Filtro\nArtículo: Batería',
    'Wipers 2 x 9.75\nFilter 15.00',
    'Item: Cabin filter\nFitting EUR 20.00',
    'Item: Cabin filter\nItems: 2',
    '2 artículos\nArtículo: Filtro de aire',
  ])('requires an item and amount decision for %s', lines => {
    const { suggestions, review } = parseReceiptSuggestions('Consumables receipt\n' + lines + '\nTotal EUR 32.50')
    expect(suggestions.category.value).toBe('consumable')
    expect(suggestions.consumableDescription).toBeUndefined()
    expect(review.consumableDescription.reason).toBe('multipleItems')
    expect(review.consumableDescription.evidence).toHaveLength(2)
    expect(suggestions.currency.value).toBe('EUR')
  })

  it('does not count invoice totals, tender, VAT, discounts or a unit price as extra items', () => {
    const { suggestions, review } = parseReceiptSuggestions([
      'Consumables', 'Item: Cabin filter', 'Unit price 12.50', 'Subtotal 25.00', 'Discount 1.00',
      'VAT 4.00', 'Total EUR 24.00', 'Paid EUR 24.00', 'Cash 30.00', 'Change 6.00',
    ].join('\n'))
    expect(suggestions.consumableDescription.value).toBe('Cabin filter')
    expect(suggestions.totalPaid.value).toBe('24')
    expect(review).toEqual({})
  })

  it('preserves an ambiguous item for manual review and never derives the price from a line', () => {
    const { suggestions, review } = parseReceiptSuggestions('Consumables\nItem: ??? EUR 4.00')
    expect(suggestions.consumableDescription).toBeUndefined()
    expect(suggestions.totalPaid).toBeUndefined()
    expect(review.consumableDescription.reason).toBe('unclear')
  })

  it('does not treat an item label alone as proof of a consumable purchase', () => {
    const { suggestions } = parseReceiptSuggestions('Item: Lunch\nTotal EUR 12.50')
    expect(suggestions.category).toBeUndefined()
  })
})

describe('insurance documents', () => {
  it.each([
    ['Insurance policy', 'Provider: Finch Cover', 'Monthly premium: EUR 12.50', '12.5'],
    ['Motor insurance', 'Insurer: Finch Cover', 'Annual premium £150.00', '150'],
    ['Insurance policy', 'Insurance provider: Finch Cover', 'Premium (monthly): EUR 12.50', '12.5'],
    ['Insurance receipt', 'Insurer: Finch Cover', 'Premium per year: EUR 1,250.35', '1250.35'],
    ['Poliță de asigurare', 'Asigurător: Șofer Plus', 'Primă lunară: 12,50 EUR', '12.5'],
    ['Póliza de seguro', 'Aseguradora: Compañía Azul', 'Prima anual: 150,00 €', '150'],
  ])('preserves the provider and one printed premium for %s', (heading, provider, premium, amount) => {
    const { suggestions, review } = parseReceiptSuggestions([
      heading, provider, premium, 'Coverage start: 2026-04-24', 'Coverage end: 2027-04-23',
      'Deductible: 500', 'Coverage amount: 40000', 'Auto-renew: yes',
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'insurance', insuranceProvider: provider.split(': ')[1],
      insurancePremium: amount, currency: premium.includes('£') ? 'GBP' : 'EUR',
    })
    expect(suggestions.insurancePremium.evidence).toEqual({ line: 3, text: premium })
    expect(suggestions.insuranceProvider.evidence).toEqual({ line: 2, text: provider })
    expect(review).toEqual({})
  })

  it.each(['150', '12.50'])('leaves competing monthly and annual premiums for review (%s)', annual => {
    const { suggestions, review } = parseReceiptSuggestions(
      'Insurer: Oak\nProvider: Finch\nMonthly premium: EUR 12.50\nAnnual premium: EUR ' + annual)
    expect(values(suggestions)).toEqual({ category: 'insurance', currency: 'EUR' })
    expect(review.insurancePremium.reason).toBe('conflict')
    expect(review.insuranceProvider.reason).toBe('conflict')
  })

  it.each(['0', '-12.50', '1,250', '12.5O', '12.50 or 150'])('never substitutes the total for an unclear premium %s', raw => {
    const { suggestions, review } = parseReceiptSuggestions(
      'Insurance policy\nProvider: ???\nPremium: ' + raw + '\nTotal GBP 150')
    expect(values(suggestions)).toEqual({ category: 'insurance', totalPaid: '150', currency: 'GBP' })
    expect(review.insuranceProvider.reason).toBe('unclear')
    expect(review.insurancePremium.reason).toBe('unclear')
  })

  it('does not classify a provider or premium fuel as insurance', () => {
    const { suggestions } = parseReceiptSuggestions('Provider: Finch\nPremium unleaded\nTotal EUR 70')
    expect(suggestions.category?.value).not.toBe('insurance')
    expect(suggestions.insuranceProvider).toBeUndefined()
    expect(suggestions.insurancePremium).toBeUndefined()
  })

  it('keeps a separate insurance fee on a vehicle invoice out of the policy workflow', () => {
    const { suggestions } = parseReceiptSuggestions('Service invoice\nInsurance fee: EUR 25\nTotal EUR 75')
    expect(values(suggestions)).toEqual({ category: 'service', totalPaid: '75', currency: 'EUR' })
  })
})

describe('vehicle tax receipts', () => {
  it.each([
    ['Road tax receipt', 'Tax description: Vehicle licence', 'Payment date: 2026-04-24', 'Amount paid: EUR 12.50', 'Renewal date'],
    ['Chitanță impozit auto', 'Descriere impozit: Impozit mașină', 'Data plății: 24.04.2026', 'Total achitat 12,50 EUR', 'Data reînnoirii'],
    ['Recibo del impuesto de circulación', 'Descripción del impuesto: Vehículo eléctrico', 'Fecha de pago: 24/04/2026', 'Total pagado 12,50 €', 'Fecha de renovación'],
  ])('uses payment evidence on %s and leaves the schedule to the user', (heading, label, paid, total, renew) => {
    const { suggestions, review } = parseReceiptSuggestions([
      heading, label, renew, '2027-04-24', paid, total, 'Frequency: annual', 'Valid until: 2027-05-01',
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'tax', taxDescription: label.split(': ')[1], purchaseDate: '2026-04-24', totalPaid: '12.5', currency: 'EUR',
    })
    expect(suggestions.taxDescription.evidence).toEqual({ line: 2, text: label })
    expect(suggestions.purchaseDate.evidence).toEqual({ line: 5, text: paid })
    expect(review).toEqual({})
  })

  it.each(['Renewal date', 'Next payment', 'Due date', 'Valid until', 'Data scadenței', 'Fecha de vencimiento'])(
    'never uses a standalone %s date as a payment', label => {
      const { suggestions } = parseReceiptSuggestions('Tax receipt\n' + label + ':\n2027-01-31\nTotal GBP 45')
      expect(values(suggestions)).toEqual({ category: 'tax', totalPaid: '45', currency: 'GBP' })
    })

  it('keeps a labelled payment distinct from the issue date, expiry and amount', () => {
    const { suggestions, review } = parseReceiptSuggestions([
      'Vehicle tax', 'Description: Diesel vehicle licence', 'Invoice date: 2026-01-10',
      'Paid on: 2026-01-31', 'Total GBP 155', 'Next payment: 2027-01-31',
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'tax', taxDescription: 'Diesel vehicle licence', purchaseDate: '2026-01-31', totalPaid: '155', currency: 'GBP',
    })
    expect(review).toEqual({})
  })

  it('reads a split payment date independently of a split renewal date', () => {
    const { suggestions } = parseReceiptSuggestions('Road tax receipt\nPayment date:\n2026-04-24\nNext due:\n2027-04-24')
    expect(suggestions.purchaseDate).toEqual({
      value: '2026-04-24', evidence: { line: 3, text: '2026-04-24' },
    })
  })

  it('does not substitute the issue date or skip over a renewal heading for a missing payment date', () => {
    const { suggestions, review } = parseReceiptSuggestions('Tax receipt\nInvoice date: 2026-04-01\nPayment date:\nRenew by:\n2027-04-24')
    expect(suggestions.purchaseDate).toBeUndefined()
    expect(review.purchaseDate.reason).toBe('unclear')
  })

  // FIX-227: a standalone date belongs to the heading above it, whatever digits that heading holds.
  it.each([
    ['a split invoice date before a renewal', ['Invoice date:', '2026-04-01', 'Renew by:', '2027-04-24']],
    ['a split Romanian invoice date', ['Data facturii:', '2026-04-01']],
    ['a split Spanish invoice date', ['Fecha de factura:', '2026-04-01']],
    ['a deadline with a duration', ['Due date (12 months):', '2027-04-24']],
    ['a deadline without a duration', ['Due date:', '2027-04-24']],
  ])('offers no payment date for %s on a tax receipt', (_name, lines) => {
    const { suggestions } = parseReceiptSuggestions(['Road tax receipt', ...lines, 'Total EUR 12.50'].join('\n'))
    expect(suggestions.purchaseDate).toBeUndefined()
  })

  it.each([
    ['parking validity', 'Parking ticket', 'Valid for (2 hours):'],
    ['a service warranty', 'Service invoice', 'Warranty (12 months):'],
  ])('offers no date for %s with a duration', (_name, kind, heading) => {
    const { suggestions } = parseReceiptSuggestions([kind, heading, '2027-04-01', 'Total EUR 12.50'].join('\n'))
    expect(suggestions.purchaseDate).toBeUndefined()
  })

  it('still prefers a split payment date after a split invoice date', () => {
    const { suggestions } = parseReceiptSuggestions(
      ['Road tax receipt', 'Invoice date:', '2026-04-01', 'Payment date:', '2026-04-24', 'Total EUR 12.50'].join('\n'))
    expect(suggestions.purchaseDate.value).toBe('2026-04-24')
  })

  it('reads a date after a line that carries its own renewal date', () => {
    const { suggestions } = parseReceiptSuggestions(['Service invoice', 'Next service 2027-04-01', '2026-04-01', 'Total EUR 80'].join('\n'))
    expect(suggestions.purchaseDate.value).toBe('2026-04-01')
  })

  it('withholds conflicting dates and descriptions even if valid-until is clear', () => {
    const { suggestions, review } = parseReceiptSuggestions([
      'Tax description: Vehicle licence', 'Tax description: Registration', 'Validity: 2027-01-31',
      'Date paid: 2026-01-31', 'Payment date: 2026-02-28',
    ].join('\n'))
    expect(values(suggestions)).toEqual({ category: 'tax' })
    expect(review.taxDescription.reason).toBe('conflict')
    expect(review.purchaseDate.reason).toBe('conflict')
  })

  it('keeps unclear fields blank and does not substitute a due date', () => {
    const { suggestions, review } = parseReceiptSuggestions('Tax receipt\nTax description: ???\nDate paid: 04/05/2026\nDue date: 2027-01-01')
    expect(values(suggestions)).toEqual({ category: 'tax' })
    expect(review.taxDescription.reason).toBe('unclear')
    expect(review.purchaseDate.reason).toBe('unclear')
  })

  it('does not classify an ordinary charge from the tax breakdown or an unrelated description', () => {
    const { suggestions } = parseReceiptSuggestions('Fuel\nDescription: Standard\nTax 2.00\nSales tax: 2.00\nVAT 20%\nTotal GBP 12')
    expect(values(suggestions)).toEqual({ category: 'fuel', totalPaid: '12', currency: 'GBP' })
  })

  it('leaves competing categories to the reviewer', () => {
    const { suggestions, review } = parseReceiptSuggestions('Parking ticket\nRoad tax receipt\nTotal GBP 12')
    expect(suggestions.category).toBeUndefined()
    expect(review.category.reason).toBe('conflict')
  })
})

describe('parking receipts', () => {
  it.each([
    ['Parking ticket', 'Location: Finch Quay', 'Payment date: 2026-04-24', 'Amount paid: EUR 12.50'],
    ['Tichet parcare', 'Locație: Piața Unirii', 'Data plății: 24.04.2026', 'Total de plată: 12,50 EUR'],
    ['Aparcamiento', 'Ubicación: Estación Norte', 'Fecha de pago: 24/04/2026', 'Total pagado: 12,50 €'],
  ])('recognises %s without using the permit dates or renewal terms', (heading, place, payment, total) => {
    const { suggestions, review } = parseReceiptSuggestions([
      heading, 'Merchant: Payment Operator', place, payment, total,
      'Permit number: 21000', 'Valid from', '2026-05-01', 'Valid until: 2026-06-01', 'Renewal: Monthly',
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'parking', merchant: 'Payment Operator', parkingLocation: place.split(': ')[1],
      purchaseDate: '2026-04-24', totalPaid: '12.5', currency: 'EUR',
    })
    expect(suggestions.parkingLocation.evidence).toEqual({ line: 3, text: place })
    expect(review).toEqual({})
  })

  it.each(['???', '?? Street', '�', '1234', 'N/A', '', 'X'.repeat(256)])(
    'withholds an unreadable or unsupported parking location (case %#)', location => {
      const { suggestions, review } = parseReceiptSuggestions('Parking location: ' + location + '\nTotal GBP 5')
      expect(suggestions.parkingLocation).toBeUndefined()
      expect(suggestions.category.value).toBe('parking')
      expect(review.parkingLocation.reason).toBe('unclear')
    })

  it('leaves competing locations blank and never substitutes a validity date for payment', () => {
    const { suggestions, review } = parseReceiptSuggestions([
      'Car park: West Gate', 'Parking location: East Gate', 'Válido desde', '2026-06-18', 'Renovación', '2026-07-18',
    ].join('\n'))
    expect(values(suggestions)).toEqual({ category: 'parking' })
    expect(review.parkingLocation.reason).toBe('conflict')
  })

  it('does not treat an address alone as a parking category or use it as fuel data', () => {
    const { suggestions } = parseReceiptSuggestions('Location: Diesel Lane\nTotal USD 5')
    expect(suggestions.category).toBeUndefined()
    expect(suggestions.fuelVolume).toBeUndefined()
  })
})

describe('repair invoice review', () => {
  it.each([
    ['Repair invoice', 'Workshop: North End', 'Repair date: 2026-04-24', 'Repair description: Fuel pump replacement'],
    ['Factură de reparații', 'Atelier: Nord Auto', 'Data reparației: 24.04.2026', 'Descriere reparație: Înlocuit pompa de apă'],
    ['Factura de reparación', 'Taller: Motor Norte', 'Fecha de reparación: 24/04/2026', 'Descripción de la reparación: Cambio de bomba'],
  ])('reads %s without adding the breakdown, tax or repeated payment', (heading, workshop, date, work) => {
    const { suggestions, review } = parseReceiptSuggestions([
      heading, workshop, date, work, 'Total parts EUR 37.50', 'Total labour EUR 62.50',
      'Subtotal EUR 100.00', 'VAT EUR 20.00', 'Invoice total EUR 120.00', 'Paid EUR 120.00',
    ].join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'repair', merchant: workshop.split(': ')[1], purchaseDate: '2026-04-24',
      repairDescription: work.split(': ')[1], totalPaid: '120', currency: 'EUR',
    })
    expect(suggestions.repairDescription.evidence.line).toBe(4)
    expect(review).toEqual({})
  })

  it('uses explicit repair wording with or without line items and preserves the description', () => {
    const simple = parseReceiptSuggestions('Repair: Tyre puncture\nTotal GBP 22.50')
    expect(values(simple.suggestions)).toEqual({
      category: 'repair', repairDescription: 'Tyre puncture', totalPaid: '22.5', currency: 'GBP',
    })
    const itemised = parseReceiptSuggestions('Work performed: Replace front pads\nRepair invoice\nParts 30\nLabour 25')
    expect(values(itemised.suggestions)).toEqual({ category: 'repair', repairDescription: 'Replace front pads' })
  })

  it.each([
    'Service invoice\nRepair description: Brakes',
    'Repair invoice\nService description: Oil change',
    'Service & repair invoice', 'Repair / maintenance receipt',
    'Factură de service și reparații', 'Factura de mantenimiento y reparación',
  ])('withholds a mixed workshop category for %s', cue => {
    const { suggestions, review } = parseReceiptSuggestions(cue + '\nTotal EUR 35')
    expect(suggestions.category).toBeUndefined()
    expect(review.category.reason).toBe('conflict')
    expect(suggestions.totalPaid.value).toBe('35')
  })

  it('withholds conflicting repair descriptions, without classifying a shop name alone', () => {
    const { suggestions, review } = parseReceiptSuggestions('Repair: Light\nRepair: Mirror')
    expect(values(suggestions)).toEqual({ category: 'repair' })
    expect(review.repairDescription.reason).toBe('conflict')
    expect(parseReceiptSuggestions('Merchant: Service & Repair Garage\nParts 10\nLabour 20').suggestions.category).toBeUndefined()
  })
})

describe('service invoice review', () => {
  it.each([
    ['Service invoice', 'Workshop: North End', 'Invoice date: 2026-04-24', 'Service description: Oil and filter change', 'Invoice total: EUR 120.00'],
    ['Factură de service', 'Atelier: Nord Auto', 'Data facturii: 24.04.2026', 'Lucrări efectuate: Schimb de ulei și filtru', 'Total de plată: 120,00 EUR'],
    ['Factura de mantenimiento', 'Taller: Motor Norte', 'Fecha de factura: 24/04/2026', 'Descripción del servicio: Cambio de aceite y filtro', 'Total factura 120,00 €'],
  ])('recognises %s and only the final charge', (heading, workshop, date, work, total) => {
    const lines = [heading, workshop, date, work, 'Parts EUR 37.50', 'Labour EUR 62.50',
      'Subtotal EUR 100.00', 'VAT EUR 20.00', total, 'Total paid EUR 120', 'Next service', '2027-04-24',
      'Warranty: 12 months', 'Warranty expires: 2028-04-24']
    const { suggestions, review } = parseReceiptSuggestions(lines.join('\n'))
    expect(values(suggestions)).toEqual({
      category: 'service', merchant: workshop.split(': ')[1], purchaseDate: '2026-04-24',
      serviceDescription: work.split(': ')[1], totalPaid: '120', currency: 'EUR',
    })
    expect(suggestions.serviceDescription.evidence).toEqual({ line: 4, text: work })
    expect(suggestions.totalPaid.evidence.line).toBe(9)
    expect(review).toEqual({})
  })

  it('leaves competing descriptions, dates and payment amounts for review', () => {
    const { suggestions, review } = parseReceiptSuggestions([
      'Maintenance invoice', 'Work performed: Inspection', 'Work performed: Oil change',
      'Invoice date: 2026-01-04', 'Service date: 2026-01-03', 'Total GBP 10', 'Paid GBP 12',
    ].join('\n'))
    expect(values(suggestions)).toEqual({ category: 'service', currency: 'GBP' })
    for (const field of ['serviceDescription', 'purchaseDate', 'totalPaid']) expect(review[field].reason).toBe('conflict')
  })

  it('does not infer a category from a workshop, guess a total or propose intervals', () => {
    const { suggestions } = parseReceiptSuggestions([
      'Garage: El Prado', 'Parts EUR 20', 'Labour EUR 10', 'Warranty', '2029-03-31',
      'Next service date: 2027-02-15', '10,000 km', 'Subtotal EUR 30',
    ].join('\n'))
    expect(values(suggestions)).toEqual({ merchant: 'El Prado' })
  })

  it('withholds the category on mixed invoices and ignores fuel measurements in a service description', () => {
    const text = 'Service invoice\nService description: Diesel filter, oil 4 L\nDiesel 10 L\nTotal GBP 80'
    const { suggestions, review } = parseReceiptSuggestions(text)
    expect(suggestions.serviceDescription.value).toBe('Diesel filter, oil 4 L')
    expect(suggestions.fuelVolume).toBeUndefined()
    expect(suggestions.category).toBeUndefined()
    expect(review.category.reason).toBe('conflict')
  })
})
