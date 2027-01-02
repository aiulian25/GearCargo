import { parseCalendarDate } from './dateFormat.js'

// The image and PDF workers both stop at 10,000 characters. Never pick a winner
// from a truncated prefix of a larger input that might contain a second total.
const MAX_CHARS = 10_000
const months = [
  'jan january ian ianuarie ene enero', 'feb february februarie febrero', 'mar march martie marzo',
  'apr april aprilie abr abril', 'may mai mayo', 'jun june iun iunie junio', 'jul july iul iulie julio',
  'aug august ago agosto', 'sep sept september septembrie septiembre', 'oct october octombrie octubre',
  'nov november noi noiembrie noviembre', 'dec december decembrie dic diciembre',
].flatMap((names, i) => names.split(' ').map(name => [name, i + 1]))
const monthNumber = new Map(months)

function isoDate(year, month, day) {
  const date = [year, month, day].map(n => String(n).padStart(2, '0')).join('-')
  return year >= 1900 && year <= 2100 && parseCalendarDate(date) ? date : null
}

const invoiceDateLabel = /^(?:invoice date|data facturii|fecha de factura)\b/
const carriesDate = /\d{1,4}[-/.]\d{1,2}[-/.]\d|\d{1,2} (?:de )?[a-z]+\.? (?:de )?\d{4}|[a-z]+\.? \d{1,2},? \d{4}/

// The line above a standalone date is its heading, unless that line holds a date of its own.
function headingAbove(previous = '') {
  return carriesDate.test(previous) ? '' : previous
}

const paymentLabel = /^(?:payment date|date (?:of payment|paid)|paid on|data platii|fecha de pago)\b *[:=-]? */

function purchaseDate(text) {
  const label = paymentLabel.test(text) ? paymentLabel : /^(?:(?:purchase|transaction|service|repair|invoice) date|date(?: of (?:purchase|service|repair))?|data(?: cumpararii| achizitiei| facturii| reviziei| interventiei| reparatiei)?|fecha(?: de (?:compra|factura|servicio|reparacion))?)\b *[:=-]? */
  const date = text.replace(label, '').replace(/^(?:mon|tue|wed|thu|fri|sat|sun)\b,? /, '')
    .replace(/ +\d{1,2}:\d{2}(?::\d{2})?(?: [ap]m)?$/, '')
  let m = date.match(/^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/)
  if (m) return isoDate(m[1], m[3], m[4])
  m = date.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/)
  if (m) {
    const [, first, , second, year] = m
    // Accept the only valid interpretation, or two identical ones (04/04).
    const a = isoDate(year, first, second)
    const b = isoDate(year, second, first)
    return a && b && a !== b ? null : a || b
  }
  m = date.match(/^(\d{1,2}) (?:de )?([a-z]+)\.? (?:de )?(\d{4})$/)
  if (m) return isoDate(m[3], monthNumber.get(m[2]), m[1])
  m = date.match(/^([a-z]+)\.? (\d{1,2}),? (\d{4})$/)
  if (m) return isoDate(m[3], monthNumber.get(m[1]), m[2])
  // A missing date has no evidence. A damaged or ambiguous one needs review.
  return label.test(text) || /^\d{1,4}[-/.]\d{1,2}[-/.]\d/.test(date) ? null : undefined
}

// Return canonical strings without rounding. A single punctuation mark with
// three trailing digits is ambiguous for money, but normal for pump prices.
function decimal(raw, field) {
  const money = field === 'totalPaid' || field === 'insurancePremium'
  let value = raw
  if (money && /^\d{1,3}([., ])\d{3}(?:\1\d{3})*(?:[.,]\d{1,2})?$/.test(raw)) {
    const separator = raw.match(/[., ]/)[0]
    if (separator !== ' ' && !raw.includes(separator === ',' ? '.' : ',')) return null
    value = raw.replaceAll(separator, '')
  }
  if (!/^\d{1,8}(?:[.,]\d{1,3})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split(/[.,]/)
  if (money && fraction.length > 2) return null
  const integer = whole.replace(/^0+(?=\d)/, '')
  const digits = fraction.replace(/0+$/, '')
  if (integer === '0' && !digits) return null
  return digits ? integer + '.' + digits : integer
}

const totalLabel = /^(?:(?:grand|invoice) total|total(?: paid| due| de plata| achitat| a pagar| pagado| pago| factura| final)?|amount (?:paid|due)|paid(?! by\b)|importe total|suma de plata|de plata|achitat)\b *[:=]? */
const excludedTotal = /^(?:parts|labou?r|piese|manopera|piezas|mano de obra|vat|tax|tva|iva|impuestos?|discount|savings|saved|reducer[ei]|descuento|change|rest|items|articole|unidades|litres?|litros?|litri|before tax|sin iva|fara tva)\b/
const currencyToken = /(?:us\$|ca\$|au\$|[£€$¥]|gbp|eur|usd|ron|mdl|lei|cad|aud|nzd|chf|pln|huf|czk|bgn|sek|nok|dkk|mxn|jpy|cny)/
const amountLine = new RegExp(String.raw`^(${currencyToken.source})? *(\d[\d., ]*) *(${currencyToken.source})?$`)
const currencyLabel = /^(?:currency|moneda|divisa|valuta)\b *[:=]? */
const currencyCode = new RegExp(`^${currencyToken.source}$`)
const refund = /^(?:refund|returned|void|rambursare|retur|anulat|reembolso|devolucion|anulado)\b/
const otherDate = /\b(?:expiry|expiration|expires|valid(?: from| until| through| to|ity)?|due date|next due|renewal|renew by|next payment|next service|service due|warranty|valabil[ao]?|valabilitate|reinnoir(?:e|ii)|expira|expirare|scadent(?:a|ei)|urmatoarea plata|urmatoarea revizie|garantie|vencimiento|caducidad|valid[oa]|validez|renovacion|proximo pago|proximo servicio|proxima revision|garantia)\b/
const signs = { '£': 'GBP', '€': 'EUR', 'us$': 'USD', 'ca$': 'CAD', 'au$': 'AUD' }
const ambiguous = {
  '$': ['USD', 'CAD', 'AUD', 'NZD', 'MXN'],
  '¥': ['JPY', 'CNY'],
  lei: ['RON', 'MDL'],
}

const fuel = /\b(?:fuel|petrol|diesel|unleaded|gasoline|gasolina|gasoil|gasoleo|benzina|motorina|carburant|combustibil|sin plomo)\b/
const pump = /^(?:pump|pompa|surtidor) *#?\d+\b/
const parking = /\b(?:parking|car park|parcare|parcarii|aparcamiento|estacionamiento|parquing)\b/
// An ordinary receipt's VAT or sales tax breakdown is not a tax payment.
const taxHeading = /^(?:(?:road|vehicle|motor vehicle|car) tax|tax (?:payment|receipt)|(?:chitanta (?:de |pentru )?)?(?:impozit auto|taxa de drum)|chitanta (?:de )?(?:impozit|taxa)|(?:recibo (?:del? )?)?impuesto (?:de circulacion|sobre vehiculos)|recibo del impuesto)\b/
const taxLabel = /^(?:tax description|descrierea? (?:impozit(?:ului)?|taxa|taxei)|descripcion del impuesto) *[:=-] */
const descriptionLabel = /^(?:description|descriere|descripcion) *[:=-] */
const consumableHeading = /^(?:consumables?|(?:bon|factura)(?: de)? consumabile|consumabile|(?:recibo|factura) de consumibles|consumibles)\b/
// A scanned capital I can become a lowercase l in "Item".
const itemLabel = /^(?:[il]tem(?: description)?|product|part|consumable|articol|produs|piesa|articulo|producto|pieza)(?: *#? *\d+)? *[:=-] */
const partName = /\b(?:t[iy]res?|batter(?:y|ies)|wipers?|brake (?:pads?|discs?)|filters?|coolant|spark plugs?|anvelop[ae]|baterie|stergatoare|filtru|placute de frana|neumaticos?|bateria|limpiaparabrisas|filtro|pastillas de freno)\b/
const itemCount = /^(?:(?:items|products|articole|produse|articulos|productos) *[:=]? *(\d+)|(\d+) (?:items|products|articole|produse|articulos|productos))\b/
const nonItem = /^(?:sub ?total|discount|savings|vat|tax|sales tax|change|cash|card|tender|unit price|price|parts|labou?r|reducere|tva|rest|numerar|pret|descuento|iva|cambio|efectivo|precio)\b/
const insuranceHeading = /^(?:insurance$|(?:motor|car|auto|vehicle) insurance|insurance (?:policy|certificate|document|invoice|receipt)|polita de asigurare|asigurare auto|poliza de seguro|seguro de (?:auto|coche|vehiculo))\b/
const insurerLabel = /^(?:insurance provider|insurance company|insurer|asigurator(?:ul)?|compania de asigurari|aseguradora?|compania de seguros) *[:=-] */
const providerLabel = /^(?:provider|furnizor|proveedor) *[:=-] */
const period = /monthly|quarterly|semi[- ]?annual|annual|yearly|one[- ]time/
const periodicPremium = new RegExp(String.raw`^(?:(?:${period.source}|insurance) premium\b|premium (?:\((?:${period.source})\)|per (?:month|year)\b)|prima (?:lunara|mensual|trimestriala|trimestral|semestriala?|anuala?|unica|de asigurare|de seguro)\b) *[:=]? *`)
const premiumLabel = /^(?:premium|prima)\b *[:=]? */
const locationLabel = /^(?:parking(?: location)?|car park|location|parcare|locatie(?: parcare)?|locul parcarii|ubicacion(?: del aparcamiento)?|lugar de estacionamiento|aparcamiento|estacionamiento) *[:=-] */
const merchantLabel = /^(?:merchant|vendor|seller|workshop|garage|comerciant|vanzator|furnizor|atelier|comercio|establecimiento|vendedor|taller) *[:=-] */
// A workshop name, invoice number or parts list alone says nothing about
// the type of expense. Look for explicit headings and labelled work.
const workshopHeading = /^(?:(?:service|maintenance|repairs?)(?: *(?:and|&|\/|\+|-) *(?:service|maintenance|repairs?))? (?:invoice|receipt)|(?:factura|bon|recibo) (?:de )?(?:service|revizie|mantenimiento|servicio|reparatie|reparatii|reparacion|reparaciones))\b/
const serviceWord = /\b(?:service|maintenance|revizie|mantenimiento|servicio)\b/
const repairWord = /\b(?:repairs?|reparatie|reparatii|reparacion|reparaciones)\b/
const serviceLabel = /^(?:service(?: description| performed)?|descriere serviciu|descripcion del servicio) *[:=-] */
const repairLabel = /^(?:repairs?(?: description| performed| carried out)?|(?:descrierea? )?(?:reparatie|reparatiei|reparatii)|(?:descripcion de la )?reparacion|reparaciones realizadas) *[:=-] */
const workLabel = /^(?:work performed|descriere lucrare|lucrari efectuate|trabajos realizados) *[:=-] */
const stationHeading = /^(?:[a-z][a-z &'.-]+ (?:service station|filling station|fuel station|gas station)|(?:gasolinera|estacion de servicio|benzinaria) [a-z][a-z &'.-]+)$/

// Only product lines are eligible. A discount or a tax can itself be priced
// per litre. A fuel economy figure, an additive and an oil change are not fills.
const notProduct = /\b(?:discount|savings|vat|tax|reducere|tva|iva|descuento|surcharge|oil|ulei|aceite|water|apa|agua|adblue|exhaust fluid|filter|economy|consumption|consum|consumo)\b|\/ *100 *km\b/
const unit = /(?:lit(?:re|er)s?|litros?|litri|litru|l|(?:(?:us|uk|imp(?:erial)?)\.? *)?gal(?:lon)?s?)\b/
// Match grouped values as one token so we can decline them without extracting
// their suffix. Bound the repetitions even for a full page of OCR digits.
const measure = /\d{1,8}(?: \d{3}){0,2}(?:[.,]\d{1,3})?/
const per = /(?:\/|per |por ) */
const quantity = new RegExp(String.raw`(?:^|[ :])(${measure.source}) *(${unit.source})`, 'g')
const price = new RegExp(String.raw`(?:^|[ :@×x])(${currencyToken.source})? *(${measure.source}) *(${currencyToken.source})? *${per.source}(${unit.source})`, 'g')
const volumeLabel = /^(?:volume|quantity|qty|cantitate|volum|volumen|cantidad)\b/
const priceLabel = /^(?:unit price|price|pret(?: unitar)?|precio(?: unitario)?)\b/
const volumeFirst = new RegExp(String.raw`^(${unit.source}) *[:=]? *(\d+(?:[.,]\d+)?)$`)
const priceFirst = new RegExp(String.raw`${priceLabel.source} *${per.source}(${unit.source}) *[:=]? *(.+)$`)

// Only strip an explicit price. Keep model numbers such as "Battery 096".
const itemPrice = new RegExp(String.raw`\s+(?:\d{1,5}\s*[x×]\s*)?(?:${currencyToken.source}\s*\d{1,8}(?:[.,]\d{1,2})?|\d{1,8}(?:[.,]\d{1,2})?\s*${currencyToken.source}|\d{1,8}[.,]\d{2})$`, 'i')

function readConsumables(rows, { offer, review }) {
  const heading = rows.find(row => consumableHeading.test(row.text))
  const workshop = rows.some(row => workshopHeading.test(row.text))
  if (heading) offer('category', 'consumable', heading.evidence)
  const items = []
  let count
  for (const { text, evidence } of rows) {
    const number = text.match(itemCount)
    if (number && Number(number[1] || number[2]) > 1) count = evidence
    const labelled = itemLabel.test(text) || (heading && descriptionLabel.test(text))
    const part = partName.test(text)
    if (!labelled && (nonItem.test(text) || totalLabel.test(text) || merchantLabel.test(text)
      || otherDate.test(text) || (!itemPrice.test(text) && !(heading && part)))) continue
    const raw = labelled ? evidence.text.slice(evidence.text.search(/[:=-]/) + 1) : evidence.text
    const name = raw.trim().replace(itemPrice, '').trim()
    // An ordinary merchant or item label alone cannot determine the category.
    if (!workshop && (part || /^consumable *[:=-]/.test(text))) offer('category', 'consumable', evidence)
    if (items.length < 2 && (labelled || /\p{L}{2}/u.test(name))) {
      items.push({ name, evidence, identified: labelled || part || heading })
    }
  }
  // Do not choose the first product, even if the second line looks identical.
  // Keep the invoice total available to other workflows (e.g. a full repair).
  if (count || items.length > 1) {
    const evidence = items.slice(0, 2).map(item => item.evidence)
    if (count && evidence.length < 2) evidence.push(count)
    review.consumableDescription = { reason: 'multipleItems', evidence }
  } else if (items[0]?.identified) {
    const [{ name, evidence }] = items
    offer('consumableDescription', /\p{L}{2}/u.test(name) && !/[?\uFFFD]/u.test(name) ? name : null, evidence)
  }
}

function volumeUnit(token) {
  if (token.startsWith('l')) return 'liters'
  if (token.startsWith('us')) return 'gallons_us'
  if (/^(uk|imp)/.test(token)) return 'gallons_uk'
  return null
}

function readFuel({ text, evidence }, { offer, flag, currency }) {
  function measured(field, raw, token) {
    const unit = volumeUnit(token)
    if (!unit) flag(field, 'unknownUnit', evidence)
    else offer(field, decimal(raw, field), evidence, unit)
  }
  function rate(before, raw, after, unit) {
    measured('unitPrice', raw, unit)
    currency(before, evidence)
    currency(after, evidence)
  }

  const labelledPrice = text.match(priceFirst)
  if (labelledPrice) {
    const amount = labelledPrice[2].match(amountLine)
    if (amount) rate(amount[1], amount[2].trim(), amount[3], labelledPrice[1])
    else flag('unitPrice', 'unclear', evidence)
    return
  }
  const labelledVolume = text.match(volumeFirst)
  if (labelledVolume) {
    measured('fuelVolume', labelledVolume[2], labelledVolume[1])
    return
  }

  const volumes = priceLabel.test(text) ? [] : [...text.matchAll(quantity)]
  const prices = [...text.matchAll(price)]
  for (const [, raw, token] of volumes) measured('fuelVolume', raw, token)
  for (const [, before, raw, after, token] of prices) rate(before, raw, after, token)

  // Do not infer a missing rate denominator from a quantity, or vice versa.
  const pair = /^\D*\d.*(?:@|×| x ) *[£€$]?\d/.test(text)
  const unidentified = fuel.test(text) && /\d(?: *[a-z]{1,5})?$/.test(text)
    && !prices.length && !/\b(?:95|97|98|99|100|e5|e10|b7|b10)$/.test(text)
  if (!volumes.length && (pair || volumeLabel.test(text) || unidentified)) {
    flag('fuelVolume', 'unknownUnit', evidence)
  }
  if (!prices.length && (pair || priceLabel.test(text) || /\d *\/[a-z]/.test(text))) {
    flag('unitPrice', 'unknownUnit', evidence)
  }
}

/**
 * Read the completed OCR text only. Every suggestion carries the original
 * one-based source line. Missing fields are absent. Evidence that cannot be
 * resolved safely goes into review and cannot be overwritten by later lines.
 */
export function parseReceiptSuggestions(text) {
  const suggestions = {}
  const review = {}
  const result = { suggestions, review }
  if (typeof text !== 'string' || text.length > MAX_CHARS * 2
    || (text.length > MAX_CHARS && Array.from(text).length > MAX_CHARS)) return result

  function flag(field, reason, evidence) {
    if (review[field]) return
    const previous = suggestions[field]?.evidence
    review[field] = { reason, evidence: previous ? [previous, evidence] : [evidence] }
    delete suggestions[field]
  }

  function offer(field, value, evidence, unit) {
    if (review[field]) return
    if (value == null) return flag(field, 'unclear', evidence)
    const current = suggestions[field]
    // Identical final totals can confirm a payment. Two identical fills may
    // represent two line items, so one volume cannot stand for both.
    if (current && (value !== current.value || unit !== current.unit || field === 'fuelVolume')) {
      return flag(field, 'conflict', evidence)
    }
    if (!current) suggestions[field] = unit ? { value, unit, evidence } : { value, evidence }
  }

  const rows = text.split(/\r\n?|\n/).map((raw, index) => ({
    evidence: { line: index + 1, text: raw },
    text: raw.trim().replace(/\s+/g, ' ').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(),
  })).filter(row => row.text)
  readConsumables(rows, { offer, review })

  const uncertainSigns = new Map()
  function currency(marker, evidence) {
    if (!marker) return
    if (ambiguous[marker]) uncertainSigns.set(marker, evidence)
    else offer('currency', signs[marker] || marker.toUpperCase(), evidence)
  }

  const products = []
  const work = []
  const dates = []
  const taxDocument = rows.some(({ text }) => taxHeading.test(text) || taxLabel.test(text))
  // "Provider" is generic and "premium" can be a fuel grade. Only accept
  // those labels in a policy context, including when the heading comes last.
  const insuranceDocument = rows.some(({ text }) => insuranceHeading.test(text)
    || insurerLabel.test(text) || periodicPremium.test(text))
    || (rows.some(({ text }) => providerLabel.test(text)) && rows.some(({ text }) => /^(?:premium|prima) *[:=]/.test(text)))
  let premiumPeriod
  let serviceEvidence, repairEvidence
  let firstTotal
  for (const [index, row] of rows.entries()) {
    const { text, evidence } = row
    if (insuranceDocument) {
      if (insurerLabel.test(text) || providerLabel.test(text)) {
        offer('category', 'insurance', evidence)
        const name = evidence.text.slice(evidence.text.search(/[:=-]/) + 1).trim()
        const readable = name.length <= 255 && /\p{L}{2}/u.test(name) && !/[?\uFFFD]/u.test(name)
          && !/^(?:n\/?a|unknown|unreadable|necunoscut[ăa]?|desconocid[ao])$/i.test(name)
        offer('insuranceProvider', readable ? name : null, evidence)
        continue
      }
      const label = text.match(periodicPremium) || text.match(premiumLabel)
      if (label) {
        offer('category', 'insurance', evidence)
        const amount = text.slice(label[0].length).match(amountLine)
        // Never choose between payment schedules or derive a premium from
        // a deductible, a sum insured or a generic invoice total.
        const printedLabel = label[0].replace(/[ :=]+$/, '')
        if (premiumPeriod && printedLabel !== premiumPeriod) flag('insurancePremium', 'conflict', evidence)
        premiumPeriod = printedLabel
        if (amount) {
          currency(amount[1], evidence)
          currency(amount[3], evidence)
        }
        offer('insurancePremium', amount && decimal(amount[2].trim(), 'insurancePremium'), evidence)
        continue
      }
      if (insuranceHeading.test(text)) {
        offer('category', 'insurance', evidence)
        continue
      }
    }
    if (taxLabel.test(text) || (taxDocument && descriptionLabel.test(text))) {
      const description = evidence.text.slice(evidence.text.search(/[:=-]/) + 1).trim()
      if (taxLabel.test(text)) offer('category', 'tax', evidence)
      const readable = /\p{L}{2}/u.test(description) && !/[?\uFFFD]/u.test(description)
      offer('taxDescription', readable ? description : null, evidence)
      continue
    }
    if (taxHeading.test(text)) {
      offer('category', 'tax', evidence)
      continue
    }
    // A place name can contain product words. Only the label identifies a
    // parking ticket, and an operator's name cannot resolve a damaged location.
    const place = text.match(locationLabel)
    if (place) {
      if (parking.test(place[0])) offer('category', 'parking', evidence)
      const location = evidence.text.slice(evidence.text.search(/[:=-]/) + 1).trim()
      const readable = location.length <= 255 && /\p{L}{2}/u.test(location) && !/[?\uFFFD]/u.test(location)
        && !/^(?:n\/?a|unknown|unreadable|necunoscut[ăa]?|desconocid[ao])$/i.test(location)
      offer('parkingLocation', readable ? location : null, evidence)
      continue
    }
    if (otherDate.test(text)) continue
    if (refund.test(text)) {
      flag('totalPaid', 'refund', evidence)
      continue
    }
    if (workshopHeading.test(text)) {
      if (serviceWord.test(text)) serviceEvidence ??= evidence
      if (repairWord.test(text)) repairEvidence ??= evidence
      continue
    }
    const kind = repairLabel.test(text) ? 'repair' : serviceLabel.test(text) ? 'service' : null
    if (kind || workLabel.test(text)) {
      const description = evidence.text.slice(evidence.text.search(/[:=-]/) + 1).trim()
      if (kind === 'repair') repairEvidence ??= evidence
      if (kind === 'service') serviceEvidence ??= evidence
      work.push({ kind, description, evidence })
      continue
    }
    const label = text.match(merchantLabel)
    if (label || (index === 0 && stationHeading.test(text))) {
      const name = label ? evidence.text.slice(evidence.text.search(/[:=-]/) + 1).trim() : evidence.text.trim()
      if (name.length <= 100 && /\p{L}{2}/u.test(name)) offer('merchant', name, evidence)
      continue
    }

    // OCR may place the payment on the line below its label. Don't consume
    // another labelled date or skip over a renewal heading to find it.
    if (taxDocument && paymentLabel.test(text) && !text.replace(paymentLabel, '')) {
      const next = rows[index + 1]
      const date = next && /^\d/.test(next.text) ? purchaseDate(next.text) : null
      dates.push({ date, evidence: date ? next.evidence : evidence, payment: true })
      continue
    }
    const date = purchaseDate(text)
    if (date !== undefined) {
      const payment = paymentLabel.test(text)
      // A date on a line of its own belongs to the heading above it. Digits in that heading, such as a
      // duration, used to detach the date from a renewal or invoice heading and offer it as paid (FIX-227).
      const heading = /^\d/.test(text) ? headingAbove(rows[index - 1]?.text) : ''
      const isInvoiceDate = taxDocument && (invoiceDateLabel.test(text) || invoiceDateLabel.test(heading))
      if (isInvoiceDate) continue
      if (payment || !otherDate.test(heading)) dates.push({ date, evidence, payment })
      continue
    }

    const total = text.match(totalLabel)
    if (total) {
      const rest = text.slice(total[0].length)
      if (excludedTotal.test(rest)) continue
      const amount = rest.match(amountLine)
      if (!amount) {
        flag('totalPaid', 'unclear', evidence)
        if (/[a-z£€$¥]/.test(rest)) flag('currency', 'unclear', evidence)
        continue
      }
      currency(amount[1], evidence)
      currency(amount[3], evidence)
      firstTotal ??= evidence
      offer('totalPaid', decimal(amount[2].trim(), 'totalPaid'), evidence)
      // Two printed amounts in different currencies are competing totals
      // even if their numeric parts happen to match.
      if (firstTotal !== evidence && review.currency?.reason === 'conflict') {
        flag('totalPaid', 'conflict', evidence)
      }
      continue
    }
    if (currencyLabel.test(text)) {
      const code = text.replace(currencyLabel, '')
      if (currencyCode.test(code)) currency(code, evidence)
      else flag('currency', 'unclear', evidence)
      continue
    }
    if (notProduct.test(text)) continue
    const fuelLine = fuel.test(text) || (pump.test(text) && unit.test(text))
    if (fuelLine) offer('category', 'fuel', evidence)
    if (parking.test(text)) offer('category', 'parking', evidence)
    if (fuelLine || priceLabel.test(text) || volumeLabel.test(text)
      || volumeFirst.test(text) || /^(?:[\d£€$@]|[a-z]{3} *\d)/.test(text)) {
      products.push(row)
    }
  }

  if (serviceEvidence && repairEvidence) {
    // A combined heading can supply both cues on the same line.
    const evidence = [...new Set([serviceEvidence, repairEvidence])].sort((a, b) => a.line - b.line)
    delete suggestions.category
    review.category = { reason: 'conflict', workshop: true, evidence }
  } else if (serviceEvidence || repairEvidence) {
    offer('category', repairEvidence ? 'repair' : 'service', repairEvidence || serviceEvidence)
  }
  // A tax notice may include both its invoice date and the day it was paid.
  // Only an explicit payment label gets priority, never a renewal or deadline.
  const paidTax = suggestions.category?.value === 'tax' && dates.some(item => item.payment)
  for (const { date, evidence, payment } of dates) {
    if (!paidTax || payment) offer('purchaseDate', date, evidence)
  }
  // A generic "work performed" line can precede the invoice heading.
  for (const { kind, description, evidence } of work) {
    const value = /\p{L}{2}/u.test(description) ? description : null
    if (kind === 'service' || (!kind && (!repairEvidence || serviceEvidence))) offer('serviceDescription', value, evidence)
    if (kind === 'repair' || (!kind && (!serviceEvidence || repairEvidence))) offer('repairDescription', value, evidence)
  }
  if (suggestions.category?.value === 'fuel') {
    for (const row of products) readFuel(row, { offer, flag, currency })
    const { fuelVolume, unitPrice } = suggestions
    if (fuelVolume && unitPrice && fuelVolume.unit !== unitPrice.unit) {
      flag('fuelVolume', 'conflict', unitPrice.evidence)
      flag('unitPrice', 'conflict', fuelVolume.evidence)
    }
  }
  for (const [marker, evidence] of uncertainSigns) {
    if (!ambiguous[marker].includes(suggestions.currency?.value)) flag('currency', 'ambiguousCurrency', evidence)
  }
  return result
}
