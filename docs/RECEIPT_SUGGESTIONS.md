# Receipt suggestions from existing OCR text

[F01-B](../PERFORMANCE_AND_FEATURE_ROADMAP.md#f01-b--extract-conservative-receipt-suggestions)
adds a [local parser](../frontend/src/utils/receiptSuggestions.js) for a single receipt.
It works offline with text already available to the signed-in user. It has no
access to the account, attachment, network, clock, locale or storage. It cannot
start recognition, create an expense or change a record.

## Reviewing a saved receipt

After **Save receipt** on the share page, choose **Create expense** or
**View documents**. The file is already saved. You can also select **Create
expense** on an image or PDF in the vehicle’s Documents. A new upload clears
the current document search so the file appears while recognition runs.
Receipts, invoices, general documents, other and uncategorised files on
active vehicles are eligible. An unlinked file labelled as insurance can
only be used for a policy. **Open expense** takes you to a linked
record, including an insurance policy, even if the file label has changed.

The [review screen](../frontend/src/pages/vehicles/ReceiptReview.jsx)
shows the vehicle that owns the file and the original image or PDF.
Expand **Scanned Text** to check the wording. Compare the suggested fields
with the original, correct them or enter them manually while the scan is
pending or unavailable. Later results can fill untouched fields. They leave
corrections and deliberately cleared fields alone. A manual quantity needs
an explicit unit if the scan had not identified one when you typed it.

Choose **Fuel**, **Service**, **Repairs**, **Parking**, **Tax**, **Insurance**
or **Consumables**.
When several categories are available and the scan suggests more than one,
the choice stays blank. **Cancel** returns to the document
without creating an expense. Continuing checks the vehicle and file again
and passes the reviewed fields and saved document reference to the chosen form.

## Saving a reviewed fuel receipt

The fuel form keeps the reviewed values visible for comparison. It converts
the quantity and unit price between litres, US gallons and Imperial gallons
using your display preference. Enter missing volume in that unit. Leave an
unknown odometer or unit price blank. An ordinary manual entry still starts
with the account currency and the vehicle's latest reading.

Changing the quantity or unit price leaves the paid total alone. A warning
shows the calculated total and the difference, including a single cent.
For example, 15 L at 1.699 EUR/L comes to 25.49 EUR after rounding. Enter
25.48 EUR if that was the actual charge. The calculation uses the original
decimal values for fields you leave alone and the displayed units for
fields you change. Storage still uses two decimal places for litres and
three for price per litre. No currency conversion is applied.

Check the confirmation box and select **Save**. Any edit clears the check.
You can save offline once the form has loaded and the service worker is
active. **Saved on this device** means the draft is queued. **Synced**
confirms that the expense and link were saved together. See
[recovery and conflicts](RECEIPT_DRAFTS.md#reviewed-receipts-and-invoices).

## Saving a reviewed service invoice

Choose **Service** and check the date, workshop, final total, currency and
description. The scan recognises explicit service headings and labelled
fields in English, Romanian and Spanish. It can suggest a description from
a single labelled line. Enter additional work or corrections yourself.
Select **Continue to service form** and choose the service types. Enter the
next due date and warranty details only if you have confirmed them.

The final total is editable. Entering parts and labour leaves it unchanged.
For example, for €37.50 in parts, €62.50 in labour and €20 in VAT, confirm
€120 once, even if the invoice repeats it on the payment line. The form
keeps the reviewed currency. Any edit requires confirmation again.

**Cancel** at either step keeps the document without creating a service
or reminder. **Save** queues the service and the original document reference
together, including offline. Once **Synced** appears, you can select the
saved service when completing a workshop visit. Opening the invoice from
Documents now opens that expense.

## Saving a reviewed repair invoice

Check the workshop or merchant, date, repair description, final total and
currency. If the scan finds both service and repair labels, it shows the
conflicting text and leaves the category blank. Choose **Repairs** for a
repair or **Service** for maintenance. You can switch before continuing.
The review keeps service and repair descriptions separate. Only the
selected form receives the reviewed description.

Select **Continue to repair form**. Choose one or more repair types and
enter a description if it is missing. The final charge stays editable.
For a simple €42.75 receipt, leave parts and labour empty. For an invoice
with €37.50 in parts, €62.50 in labour and €20 VAT, keep €120 as the total
even if you enter the breakdown. Enter the cause and warranty information
only if you know them.

Confirm the repair details and select **Save**. Any edit clears confirmation.
Saving offline queues one repair with the existing document. **Synced**
confirms the link. Retrying reuses the same operation. No separate service
entry is created. **Cancel** keeps the original file in Documents.

## Saving a reviewed parking receipt

Check the parking location, payment date, final total and currency. A labelled
location takes priority over the operator. On a recognised parking ticket
without a location label, check the suggested merchant name and change or
clear it if needed. Conflicting or unreadable locations stay blank. You can
save without a location. Check the payment date against the ticket, especially
when it also lists a validity period.

Select **Continue to parking form** and choose a parking type. The scan never
sets a type, permit number, expiry or renewal. A one-off payment has no
schedule. For **Monthly Permit**, you can enter the number and expiry without
repeating the payment. To repeat it, select **Repeat this permit payment**,
enter an expiry on or after the payment date and choose a frequency. The
first repeat falls one period after expiry. Changing to a different type
clears the permit and renewal choices.

Confirm the details and select **Save**. Editing clears confirmation. Offline
saves queue one payment with the original ticket. Wait for **Synced** to
confirm the link. **Cancel** at either step keeps the document by itself.

## Saving a reviewed tax receipt

Choose **Tax** for a payment you have made. Check the optional description,
payment date, total and currency. The review gives a labelled payment date
priority over an invoice date. When only a renewal or due date is printed,
enter the payment date yourself. The tax line on a fuel receipt does not
make it a vehicle tax receipt.

Select **Continue to tax form** and choose the tax type. The form records a
paid expense. Use the ordinary tax form for an unpaid bill. Enter the validity
end or renewal date separately if known. A payment on 24 April 2026 can be
valid until 24 April 2027 without scheduling another charge.

Leave **Repeat this tax payment** off for a one-off, including when the
receipt mentions an annual renewal. Turning it on requires an end date on
or after payment and an explicit frequency. Saving then replaces any existing
schedule for this vehicle and tax type. A shorter instalment period can put
the next payment before the end of validity. Changing the tax type clears
the choice to repeat.

Confirm the details and select **Save**. An edit clears confirmation.
**Cancel** returns to the document without recording a payment. An offline
save queues the payment and its original document together. If the optional
insurance list is unavailable offline, a notice explains how to save without
a policy or reopen the receipt online to choose one. Existing tax edits
still require the policy list. **Synced** confirms that the file is linked.

## Saving a reviewed insurance document

Choose **Insurance** and compare the provider, premium per payment and currency
with the original document. A labelled premium can supply the amount. A
deductible, coverage limit or general invoice total cannot. If the document
quotes both monthly and annual premiums, enter the amount for the schedule
you actually pay. For example, choose **Monthly** for €12.50 per month or
**Annual** for €150 per year. Each gives a €150 annual cost. The policy
stores the original amount per payment.

Select **Continue to insurance form**. Choose the policy type and payment
frequency and enter both coverage dates. The end date can equal the start
date. Payment dates and printed renewal terms do not set these fields.
Auto-renewal starts off. Check the details and tick the confirmation box
before saving. Editing a field clears confirmation.

Saving attaches the original file to the policy in one operation. **Open
expense** then opens that policy. Cancelling leaves the document available
for later review. If you save offline, check **Sync status** after reconnecting.
See [draft recovery](RECEIPT_DRAFTS.md#reviewed-receipts-and-invoices) if
another tab has already used the document.

## Saving a reviewed consumable purchase

Choose **Consumables** and check the item description, purchase date, currency
and item total against the document. When the scan detects more than one
item, the description and item total start blank. Use the printed lines to
identify the purchase you want to record. Enter the total for all units of
that item, excluding other purchases. Check this amount even if the scan
missed a line.

For example, a €32.50 receipt lists a €20 filter and two wiper blades costing
€12.50 together. To track the blades, enter **Wiper blades** and **12.50**.
Select **Continue to consumable form**, choose the wiper type and set quantity
to **2**. Vehicle costs increase by €12.50 once. This saves one purchase and
links the original file to it. The remaining items are not entered automatically.

The purchase date also serves as the installation date. The odometer,
expected lifespan and warranty start blank. Enter only values you have
verified. Without lifespan limits the app shows **No estimate** and sends
no replacement alert. Check the confirmation box after editing. Cancelling
keeps the saved document available for another review. When offline, a
confirmed save waits for sync. See [draft recovery](RECEIPT_DRAFTS.md#reviewed-receipts-and-invoices).

## Refreshes and offline review

Only numeric identifiers appear in the URL. Browser history gets an opaque
reference to a one-use handoff in memory. Changing vehicle, document or
account discards the review. Reloading the share confirmation opens the
saved file. Reloading review starts over from the last available scan.
Reloading an expense form offers **View documents** and a fresh review.
Unsaved edits do not survive a reload.

Offline review requires the current session’s [private cache](PRIVATE_BROWSER_DATA.md)
to contain the vehicle header and attachment details. The preview and scan
depend on the corresponding cached responses. Reconnect for current link
status, new uploads and re-scans. Review adds no automatic writes.

Deploy the attachment reads before the client. Vehicle-filtered lists and
individual attachment reads return `expense_link`. A null value permits
review. A resolved link contains the parent kind and ID. A missing field
(older server or cache) or an unavailable link blocks creation until a
fresh read can establish the relationship. The individual read must also
return a matching `fuel_receipt_revision`, `service_receipt_revision`,
`repair_receipt_revision`, `parking_receipt_revision`, `tax_receipt_revision`,
`insurance_receipt_revision` or `consumable_receipt_revision` for the selected form.
No schema change is required.

## Reading the result

Pass the completed `ready` text from the [scan reader](OCR_QUEUE.md#receipt-scans-and-saved-documents)
to `parseReceiptSuggestions(text)`. The function returns two objects.

- `suggestions` contains proposed fields. Each has a `value` and
  `evidence: { line, text }` with the original one-based line number and
  unmodified line, including spacing. Counts include blank lines.
- `review` contains fields the parser withheld, with a `reason` and an array
  of evidence lines. Reasons include `conflict`, `unclear`, `unknownUnit`,
  `ambiguousCurrency` and `refund`. An absent field in both objects means
  the parser found no usable evidence for it. A field cannot appear in both.

For example, `Diesel 10 L\nTOTAL $32.50` suggests `fuel`, 10 litres and a
total of `"32.5"`. The dollar sign alone leaves the currency in review.
The numeric fields use decimal strings with a point and no redundant trailing
zeros. Both `fuelVolume` and `unitPrice` retain a `unit` of `liters`,
`gallons_us` or `gallons_uk`. The price is per printed unit.

Keep the result and evidence in account-bound memory. They can contain private
receipt details. Render the evidence as text and keep it out of browser history,
logs and URLs.

## Decisions and limits

- The parser recognises labelled merchants and workshops, a few station
  headings and explicit fuel, service, repair, parking, vehicle tax, insurance
  and consumable cues. A workshop name alone leaves the category blank. Conflicting work descriptions
  require review. Next service and warranty labels do not supply a service date.
- For a policy, `insuranceProvider` and `insurancePremium` use labelled lines
  in English, Romanian or Spanish. Conflicting providers or payment schedules
  require manual review. The parser never chooses a frequency or coverage dates.
- For consumables, the parser looks for labelled items, priced product lines
  and printed item counts. Multiple items give `consumableDescription` the
  review reason `multipleItems`. The form then requires a separate item amount.
  The invoice total remains available for other categories. Unlabelled items,
  damaged text and complex tables may require manual review.
- Calendar dates use `YYYY-MM-DD`. The parser recognises named months in
  English, Romanian and Spanish and checks numerical dates against the calendar.
  It leaves `03/04/2026` for review regardless of the device language.
- Final payment labels take precedence over tax, subtotal, discount, tender
  and change lines. Conflicting final amounts prevent a suggestion. A single
  separator followed by three digits in a total can mean grouping or a decimal.
  The parser declines it. It accepts explicitly grouped totals such as
  `1,234.56`, `1.234,56` and `1 234,56`. It never computes a total from a price
  and quantity or infers an unprinted price.
- Currency matching uses a limited list of codes and signs. A bare `$`, `¥`
  or `lei` needs a compatible, explicit currency code. Bare gallons and
  conflicting volume and price units need review. The parser performs no
  exchange or unit conversions.
- The [OCR workers](../backend/app/services/ocr_compute.py) return at most
  10,000 characters. Larger inputs yield no suggestions. A partial scan can
  still omit a line that would change the result. Users should verify the
  source before saving any field.

## Field counts

Run `npm test -- src/__tests__/receiptSuggestions.test.js` from `frontend/`.
The [tests](../frontend/src/__tests__/receiptSuggestions.test.js) compare all
seven original fields for each of [21 synthetic receipts](../frontend/src/__tests__/fixtures/receiptSuggestions.js),
seven per language. Separate cases cover service and repair descriptions,
mixed categories, repeated totals, parking locations, insurance providers
and premiums, single and multiple consumables, tax descriptions and
payment dates alongside printed permit or renewal dates outside these counts.
An incorrect suggestion includes a wrong unit or any
value supplied for an intentionally blank field. An omission means the
fixture has a known value and the parser withheld it. Correct blanks are
counted separately.

| Field | Correct suggestions | Incorrect suggestions | Omitted known values | Correct blanks |
| --- | ---: | ---: | ---: | ---: |
| Merchant | 9 | 0 | 0 | 12 |
| Purchase date | 9 | 0 | 0 | 12 |
| Total paid | 16 | 0 | 0 | 5 |
| Currency | 16 | 0 | 1 | 4 |
| Fuel volume and unit | 7 | 0 | 0 | 14 |
| Unit price and basis | 6 | 0 | 0 | 15 |
| Category | 13 | 0 | 0 | 8 |
| **All 147 decisions** | **76** | **0** | **1** | **70** |

The omitted currency was RON in the synthetic purchase. The OCR text says
only “lei”, which could also mean MDL. These results describe the fixed
examples. They do not measure OCR accuracy or performance on unseen receipts.
