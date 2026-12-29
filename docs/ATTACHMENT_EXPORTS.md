# Download or forward an expense

Open the attachment from an expense, Documents or reconciliation. Check the
selected receipt and use the buttons at the **bottom of the viewer**.

- **Download** saves a clean copy. Attach the saved file to an email from
  your Downloads or Files folder.
- **Share file** opens your device's share sheet when the browser supports
  sharing that file type. Pick a mail or messaging app. If conversion took
  longer than the browser allows for a tap, tap **Share file** again when
  the copy is ready.

GearCargo passes a single file to the share sheet. It supplies no page URL,
subject, message or original filename. The browser's own page sharing,
long-press menus and PDF controls operate separately and can include a
link or save the original. The receiving app may also add its own signature
or message.

**Review the visible content before sending.** Clean copies still show
printed names, addresses, payment details, QR codes and other visible marks.
The buttons remove embedded metadata. They do not redact the receipt.

## What gets saved

| Upload | Downloaded copy |
| --- | --- |
| JPEG or an iPhone photo converted to JPEG on upload | `attachment.jpg`, re-encoded with orientation applied |
| PNG, GIF or WebP | `attachment.png`, using animated PNG for supported animations |
| PDF | `attachment.pdf`, rebuilt from images of the visible pages |
| DOC, DOCX, XLS, XLSX, ODT, ODS or ODP | `attachment.pdf`, rebuilt from the document's printable pages |

The new files exclude the original EXIF, GPS, camera details, comments,
author and document properties, embedded files and active links. GearCargo
does not add OCR text, expense fields or account details. The copies retain
format information needed to display the file, such as pixel dimensions and
animation timing. Devices may assign a new creation time to a saved file.

PDF copies have no searchable text, interactive forms or verifiable digital
signatures. Office pagination, fonts and spreadsheet print areas can affect
what appears on the page. Check the downloaded copy before forwarding it.
The original file, preview, OCR and backup remain unchanged.

## Availability and limits

Generating a copy requires an online session and access to the attachment.
Conversion runs on the server on demand. A failed conversion never sends
the original in its place. The service worker does not cache these exports.

- The normal upload limit is 10 MiB. Clean images are limited to 20 megapixels,
  12,000 pixels per side and 32 MiB of output. Animations must fit within the
  pixel limit across all frames and have at most 100 frames.
- PDF rendering uses 180 dpi, at most 20 pages, 8 megapixels per page,
  84 megapixels overall and 16 MiB of output. Office conversion first creates
  a temporary PDF of at most 10 MiB. Each stage has a 12-second deadline and
  uses the same limited processing slots as OCR.
- A busy renderer can be retried. Damaged, protected or oversized files may
  require a smaller, unprotected export from the source application.

## Self-hosting

Rebuild the application image to install the new dependencies. No database
migration or re-upload is needed. For a local Linux backend, install
`poppler-utils`, `fonts-liberation`, `libseccomp2`, `libreoffice-writer`,
`libreoffice-calc` and `libreoffice-impress`. The Debian Bookworm
`-nogui` packages omit a resource needed to render spreadsheets.

Office conversion uses LibreOfficeKit with a fresh profile, macros disabled,
filesystem restrictions and no network access. It requires Linux x86-64
with Landlock ABI 3 or later and seccomp available to the worker. On hosts
that cannot apply the restrictions, Office conversion stays unavailable.
Image and PDF exports work independently. The default LibreOffice program
directory is `/usr/lib/libreoffice/program`. For another trusted installation,
set `GEARCARGO_LIBREOFFICE_PROGRAM` to its absolute program directory.
