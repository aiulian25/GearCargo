// Synthetic OCR only. Language describes the example, not a parsing hint.
// Missing keys in expected mean the field must stay blank. Review identifies
// the subset with competing or ambiguous evidence rather than missing text.
// "omitted" records known ground truth that is unsafe to infer from the OCR.
export const receiptExamples = [
  {
    name: 'station heading, pump line and inclusive VAT', lang: 'en',
    text: `ORBIT SERVICE STATION
Mon 15 Jun 2026 09:17:42
Unleaded
Pump 2: 42.40 L @ £1.529/L
TOTAL £64.83
VAT 20% £10.81
CARD £64.83`,
    expected: { merchant: 'ORBIT SERVICE STATION', purchaseDate: '2026-06-15',
      totalPaid: '64.83', currency: 'GBP', fuelVolume: ['42.4', 'liters'],
      unitPrice: ['1.529', 'liters'], category: 'fuel' },
  },
  {
    name: 'US gallons and explicit dollar code', lang: 'en',
    text: `Merchant: North Jetty
Date: 2026-08-25
Diesel 10.00 US gal
USD 3.499/US gal
TOTAL PAID USD 34.99`,
    expected: { merchant: 'North Jetty', purchaseDate: '2026-08-25',
      totalPaid: '34.99', currency: 'USD', fuelVolume: ['10', 'gallons_us'],
      unitPrice: ['3.499', 'gallons_us'], category: 'fuel' },
  },
  {
    name: 'imperial units with a separate tender and change', lang: 'en',
    text: `Petrol 5.00 Imperial gallons
£6.790/Imperial gallon
TOTAL GBP 33.95
Cash 40.00
Change 6.05`,
    expected: { totalPaid: '33.95', currency: 'GBP', fuelVolume: ['5', 'gallons_uk'],
      unitPrice: ['6.79', 'gallons_uk'], category: 'fuel' },
  },
  {
    name: 'bare gallons, dollar sign and ambiguous day order', lang: 'en',
    text: `Date: 03/04/2026
Diesel 12.00 gal @ $3.50/gal
TOTAL $42.00`,
    expected: { totalPaid: '42', category: 'fuel' },
    review: ['purchaseDate', 'fuelVolume', 'unitPrice', 'currency'],
  },
  {
    name: 'parking without fuel', lang: 'en',
    text: `Merchant: Finch Quay
Parking ticket
Date 18/04/2026
Amount paid: £12.00`,
    expected: { merchant: 'Finch Quay', purchaseDate: '2026-04-18',
      totalPaid: '12', currency: 'GBP', category: 'parking' },
  },
  {
    name: 'competing final totals with the same currency', lang: 'en',
    text: `Subtotal 22.00
TOTAL GBP 26.40
TOTAL GBP 28.40`,
    expected: { currency: 'GBP' }, review: ['totalPaid'],
  },
  {
    name: 'grouped amount, discount and sales tax', lang: 'en',
    text: `Merchant: Yellow Finch Motors
Subtotal 1,200.00
Discount -50.00
Sales tax 84.56
Grand Total USD 1,234.56`,
    expected: { merchant: 'Yellow Finch Motors', totalPaid: '1234.56', currency: 'USD' },
  },
  {
    name: 'Romanian fuel with decimal commas and tax breakdown', lang: 'ro',
    text: `Comerciant: Steaua Dunării
Data: 27.05.2026
Motorină 30,00 L x 7,249 lei/L
TOTAL 217,47 LEI
TVA 37,74 LEI`,
    expected: { merchant: 'Steaua Dunării', purchaseDate: '2026-05-27',
      totalPaid: '217.47', currency: 'RON', fuelVolume: ['30', 'liters'],
      unitPrice: ['7.249', 'liters'], category: 'fuel' },
    // The synthetic purchase was in Romania, but the receipt could also be in MDL.
    omitted: ['currency'], review: ['currency'],
  },
  {
    name: 'Romanian thousands separator and written month', lang: 'ro',
    text: `Data: 8 martie 2026
Subtotal 1.100,50
Reducere -100,00
Total de plată: 1.000,50 RON`,
    expected: { purchaseDate: '2026-03-08', totalPaid: '1000.5', currency: 'RON' },
  },
  {
    name: 'two different purchase dates', lang: 'ro',
    text: `Data: 21.04.2026
Data: 22.04.2026
TOTAL 62,75 RON`,
    expected: { totalPaid: '62.75', currency: 'RON' }, review: ['purchaseDate'],
  },
  {
    name: 'parking with repeated equal totals', lang: 'ro',
    text: `Comerciant: Piața Arțarilor
Tichet parcare
Data 2026-02-24
TOTAL 15,00 lei
TOTAL 15,00 RON`,
    expected: { merchant: 'Piața Arțarilor', purchaseDate: '2026-02-24',
      totalPaid: '15', currency: 'RON', category: 'parking' },
  },
  {
    name: 'partial petrol scan without total', lang: 'ro',
    text: `Benzină 95
24,50 L x 7,200 RON/L`,
    expected: { fuelVolume: ['24.5', 'liters'], unitPrice: ['7.2', 'liters'],
      currency: 'RON', category: 'fuel' },
  },
  {
    name: 'tax and discount footer only', lang: 'ro',
    text: `SUBTOTAL 40,00
REDUCERE -4,00
TOTAL TVA 6,25
VĂ MULȚUMIM`,
    expected: {},
  },
  {
    name: 'unspecified quantity and unit price basis', lang: 'ro',
    text: `Motorină
Cantitate: 20,00
Preț unitar: 7,45
TOTAL 149,00 RON`,
    expected: { totalPaid: '149', currency: 'RON', category: 'fuel' },
    review: ['fuelVolume', 'unitPrice'],
  },
  {
    name: 'Spanish pump receipt with a discount', lang: 'es',
    text: `Comercio: Ruta Ámbar
Fecha: 23/09/2026
Gasóleo A 40,00 L x 1,599 €/L
Subtotal 63,96
Descuento -2,00
TOTAL A PAGAR 61,96 €
IVA incluido 10,75 €`,
    expected: { merchant: 'Ruta Ámbar', purchaseDate: '2026-09-23',
      totalPaid: '61.96', currency: 'EUR', fuelVolume: ['40', 'liters'],
      unitPrice: ['1.599', 'liters'], category: 'fuel' },
  },
  {
    name: 'Spanish written month and grouped amount', lang: 'es',
    text: `Fecha: 5 de abril de 2026
Base imponible 1 000,00
IVA 210,00
TOTAL 1 210,00 EUR`,
    expected: { purchaseDate: '2026-04-05', totalPaid: '1210', currency: 'EUR' },
  },
  {
    name: 'two totals in different currencies', lang: 'es',
    text: `Comercio: Sol de Cobre
TOTAL 54,00 EUR
TOTAL 58,80 USD`,
    expected: { merchant: 'Sol de Cobre' }, review: ['totalPaid', 'currency'],
  },
  {
    name: 'clipped receipt with no reliable amount', lang: 'es',
    text: `TICKET
Terminal 0021
IVA 21%
TOTAL
GRACIAS`,
    expected: {},
  },
  {
    name: 'parking with an invalid leap day', lang: 'es',
    text: `Comercio: Plaza de Hiedra
Aparcamiento
Fecha: 29/02/2025
Total pagado: 8,50 €`,
    expected: { merchant: 'Plaza de Hiedra', totalPaid: '8.5', currency: 'EUR', category: 'parking' },
    review: ['purchaseDate'],
  },
  {
    name: 'two different fuel products with a single payable total', lang: 'es',
    text: `Gasolina 95 20,00 L x 1,550 €/L
Gasóleo 10,00 L x 1,400 €/L
TOTAL 45,00 EUR`,
    expected: { totalPaid: '45', currency: 'EUR', category: 'fuel' },
    review: ['fuelVolume', 'unitPrice'],
  },
  {
    name: 'leap day and bare fuel volume', lang: 'es',
    text: `Fecha: 29/02/2024
Gasolina sin plomo 95
15,75 litros
TOTAL 24,90 EUR`,
    expected: { purchaseDate: '2024-02-29', totalPaid: '24.9', currency: 'EUR',
      fuelVolume: ['15.75', 'liters'], category: 'fuel' },
  },
]
