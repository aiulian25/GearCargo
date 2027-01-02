import { categoryChoices, categoryLabelKey, NO_CATEGORY, UPLOAD_CATEGORIES } from '../../config/documentCategories'
import { ocrFailed, ocrFinished, ocrLabel } from '../../utils/ocrStatus'
import { mutationOptions } from '../../utils/mutationProtocol'
/**
 * VehicleDocuments — per-vehicle documents & receipts page with OCR text search
 *
 * Route: /vehicles/:vehicleId/search
 * Linked from VehicleDetail's "Search" action button.
 *
 * Features:
 *  - Debounced search box (300 ms) — queries GET /api/attachments?q=...&vehicle_id=X
 *  - Results show thumbnails, OCR badge (scanned / no-text / pending), OCR snippet
 *  - Tapping a result opens AttachmentViewer; tapping OCR badge auto-opens OCR panel
 *  - Infinite-scroll / "Load more" pagination
 *  - Empty states: no documents yet / no search results
 *  - PWA-optimised: touch targets ≥ 44 px, overscroll-contain, no modals
 *
 * Security:
 *  - All queries are scoped to the current user via the API (server-side enforcement)
 *  - `q` is sanitised on the server; the component never sets innerHTML
 */
import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { vehicleApi, attachmentApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { useReceiptRefresh } from '../../hooks/useReceiptConfirmation'
import { documentAction, documentActionLabel } from '../../utils/receiptReview'
import AttachmentViewer from '../../components/ui/AttachmentViewer'

// ── Icons ─────────────────────────────────────────────────────────────────────
const Icons = {
  back: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5M12 5l-7 7 7 7"/>
    </svg>
  ),
  search: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>
    </svg>
  ),
  clear: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
  scan: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="4 7 4 4 7 4"/><polyline points="4 17 4 20 7 20"/>
      <polyline points="17 4 20 4 20 7"/><polyline points="17 20 20 20 20 17"/>
      <line x1="4" y1="12" x2="20" y2="12"/>
    </svg>
  ),
  file: (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/>
    </svg>
  ),
  image: (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/>
      <polyline points="21 15 16 10 5 21"/>
    </svg>
  ),
  emptyBox: (
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" className="opacity-40">
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
      <polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>
    </svg>
  ),
  spinner: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
      <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
    </svg>
  ),
  upload: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
      <polyline points="17 8 12 3 7 8"/>
      <line x1="12" y1="3" x2="12" y2="15"/>
    </svg>
  ),
  edit: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4z"/>
    </svg>
  ),
  close: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
}

// ── Category label ─────────────────────────────────────────────────────────────
function CategoryBadge({ category }) {
  const colours = {
    receipt:  'bg-amber-500/15 text-amber-400',
    document: 'bg-blue-500/15 text-blue-400',
    photo:    'bg-green-500/15 text-green-400',
    manual:   'bg-purple-500/15 text-purple-400',
    invoice:  'bg-rose-500/15 text-rose-400',
  }
  const cls = colours[category] || 'bg-(--color-bg-tertiary) text-(--color-text-muted)'
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded-sm text-[10px] font-medium ${cls}`}>
      {category || 'file'}
    </span>
  )
}

// ── OCR Status badge ───────────────────────────────────────────────────────────
function OcrBadge({ attachment, onClick, t }) {
  if (ocrFailed(attachment) || !attachment.ocr_processed) {
    return (
      <span
        title={ocrLabel(attachment, t)}
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[10px] font-medium bg-gray-500/15 text-gray-400"
      >
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={attachment.ocr_state === 'running' ? 'animate-spin opacity-70' : 'opacity-70'}>
          <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
        </svg>
        {ocrLabel(attachment, t)}
      </span>
    )
  }
  if (!attachment.has_text) {
    return (
      <span
        title={t('vehicleDocuments.ocrNoText') || 'No text detected'}
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[10px] font-medium bg-gray-500/10 text-gray-500"
      >
        {t('vehicleDocuments.ocrNoText') || 'No text'}
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('vehicleDocuments.ocrOpen') || 'View scanned text'}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[10px] font-medium bg-purple-500/20 text-purple-400 hover:bg-purple-500/30 transition-colors touch-manipulation"
    >
      {Icons.scan}
      {t('vehicleDocuments.ocrScanned') || 'Scanned'}
    </button>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────
const REVISION_CONFLICT_CODE = 'REVISION_CONFLICT'
const LIST_ANCHOR_GONE_CODE = 'LIST_ANCHOR_GONE'
const HTTP_NOT_FOUND = 404
const MIN_SEARCH_LENGTH = 2

// The three things the edit dialog changes, as the form holds them.
function editableDetails(attachment) {
  return {
    description: attachment.description || '',
    category: attachment.category ?? NO_CATEGORY,
    expires_at: attachment.expires_at ? attachment.expires_at.split('T')[0] : '',
  }
}

function sameDetails(one, other) {
  return one.description === other.description && one.category === other.category && one.expires_at === other.expires_at
}

// What is saved now where it differs from the draft, in the dialog's own words.
function savedDifferences(saved, draft, t) {
  const now = editableDetails(saved)
  const shown = {
    category: [t('documents.category'), t(categoryLabelKey(now.category))],
    expires_at: [t('documents.expiryDate'), now.expires_at || t('documents.noExpiry')],
    description: [t('addFuel.notes'), now.description || t('documents.nothingSaved')],
  }
  return Object.keys(shown).filter((field) => now[field] !== draft[field])
    .map((field) => ({ label: shown[field][0], value: shown[field][1] }))
}

export default function VehicleDocuments() {
  const { id } = useParams()
  return <VehicleDocumentsPage key={id} vehicleId={id} />
}

function VehicleDocumentsPage({ vehicleId }) {
  const { formatDate } = useDateFormat()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { t } = useTranslation()

  const [vehicle, setVehicle] = useState(null)
  const [attachments, setAttachments] = useState([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadMoreFailed, setLoadMoreFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const searching = debouncedQ.length >= MIN_SEARCH_LENGTH

  // AttachmentViewer state
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerAttachments, setViewerAttachments] = useState([])
  const [viewerIndex, setViewerIndex] = useState(0)
  const [viewerShowOcr, setViewerShowOcr] = useState(false)

  const timerRef = useRef(null)
  const latestRequest = useRef(0)
  const linksRefresh = useReceiptRefresh(vehicleId, event => event.stage === 'linked')
  const [uploadedScanId, setUploadedScanId] = useState(null)
  // Read the list again: after an upload, or after an edit while searching (FIX-070).
  const [listRefresh, setListRefresh] = useState(0)
  const fileInputRef = useRef(null)
  const PER_PAGE = 20

  // Upload panel state
  const [showUpload, setShowUpload] = useState(false)
  const [uploadFile, setUploadFile] = useState(null)
  const [uploadPreview, setUploadPreview] = useState(null)
  const [uploadCategory, setUploadCategory] = useState('receipt')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')

  // F42 — edit-details modal (description / category / expiry date).
  const [editAtt, setEditAtt] = useState(null)   // the attachment being edited
  const [editForm, setEditForm] = useState({ description: '', category: 'document', expires_at: '' })
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState('')
  // FIX-223: the document as someone else saved it while this edit was open, shown beside the draft.
  const [editConflict, setEditConflict] = useState(null)

  // FIX-217: the attachment whose edit is open right now, for a save that answers after it was closed.
  const editTarget = useRef(null)
  // Counts what the person opened by hand. A link that answers after that must not replace it.
  const manualSelections = useRef(0)
  const openEdit = useCallback((a) => {
    manualSelections.current += 1
    editTarget.current = a
    setEditError('')
    setEditConflict(null)
    setEditSaving(false)
    setEditAtt(a)
    setEditForm(editableDetails(a))
  }, [])

  // A click outside the dialog closes an untouched edit; typed changes go only with Cancel or the close button.
  const editIsDirty = Boolean(editAtt) && !sameDetails(editForm, editableDetails(editAtt))

  const closeEdit = useCallback(() => {
    editTarget.current = null
    setEditAtt(null)
    setEditConflict(null)
  }, [])

  const saveEdit = useCallback(async () => {
    if (!editAtt) return
    // The dialog may be closed, or opened on another document, before a request answers.
    const isStillEditing = target => editTarget.current === target
    // The row this save is working on; replaced by the current one after a conflict.
    let editing = editAtt
    const showIfStillEditing = (target, message) => { if (isStillEditing(target)) setEditError(message) }

    // The save was refused because the document changed since it was opened: read it as it is now.
    const reviewChangedDocument = async (target, mayRetryQuietly) => {
      let current
      try {
        const response = await attachmentApi.get(target.id)
        current = response.data?.attachment || response.data
      } catch (readError) {
        const isGone = readError.response?.status === HTTP_NOT_FOUND
        if (isGone) setAttachments((prev) => prev.filter((x) => x.id !== target.id))
        showIfStillEditing(target, isGone ? t('documents.editGone') : t('documents.saveError'))
        return
      }
      setAttachments((prev) => prev.map((x) => (x.id === target.id ? { ...x, ...current } : x)))
      if (!isStillEditing(target)) return
      editTarget.current = current
      editing = current
      setEditAtt(current)
      // A finished scan changes the version and none of these fields: nothing was typed over.
      const onlyTheVersionChanged = sameDetails(editableDetails(current), editableDetails(target))
      if (onlyTheVersionChanged && mayRetryQuietly) {
        await submit(current, false)
        return
      }
      setEditConflict(current)
    }

    const submit = async (target, mayRetryQuietly) => {
      try {
        const res = await attachmentApi.update(target.id, {
          description: editForm.description || null,
          category: editForm.category || null,
          expires_at: editForm.expires_at || null,   // '' clears it (backend re-arms sentinel)
        }, { ...mutationOptions(target), _handlesConflict: true })
        const updated = res.data?.attachment || res.data
        setAttachments((prev) => prev.map((x) => (x.id === target.id ? { ...x, ...updated } : x)))
        // While searching, an edit can move the file into or out of the matches.
        if (searching) setListRefresh(n => n + 1)
        if (isStillEditing(target)) closeEdit()
      } catch (saveError) {
        const isConflict = saveError.response?.data?.code === REVISION_CONFLICT_CODE
        if (isConflict) await reviewChangedDocument(target, mayRetryQuietly)
        else showIfStillEditing(target, t('documents.saveError') || 'Could not save — please try again')
      }
    }

    setEditSaving(true)
    setEditError('')
    setEditConflict(null)
    await submit(editAtt, true)
    if (isStillEditing(editing)) setEditSaving(false)
  }, [editAtt, editForm, t, closeEdit, searching])

  // Load vehicle metadata once
  useEffect(() => {
    let active = true
    vehicleApi.getHeader(vehicleId)
      .then(r => { if (active) setVehicle(r.data) })
      .catch(() => { if (active) navigate('/vehicles') })
    return () => { active = false }
  }, [vehicleId, navigate])

  // Deep-link: ?open=<attachmentId> — auto-open the viewer for a specific file.
  // Search can select another file while this vehicle's page is already open.
  // We fetch the single attachment, open the viewer, then strip the param from
  // the URL so the browser back-button works naturally.
  const openId = parseInt(searchParams.get('open'), 10)
  useEffect(() => {
    if (!openId) return
    let active = true
    const selectionsAtStart = manualSelections.current

    attachmentApi.get(openId).then(res => {
      if (!active || manualSelections.current !== selectionsAtStart) return
      const att = res.data
      // Safety: only open if the attachment actually belongs to this vehicle
      if (att && att.vehicle_id === parseInt(vehicleId, 10)) {
        setViewerAttachments([att])
        setViewerIndex(0)
        setViewerShowOcr(false)
        setViewerOpen(true)
      }
    }).catch(() => {
      // Attachment not found or not owned by user — silently ignore
    }).finally(() => {
      if (!active) return
      // Clean the URL regardless of outcome
      setSearchParams(prev => {
        const next = new URLSearchParams(prev)
        next.delete('open')
        return next
      }, { replace: true })
    })
    return () => { active = false }
  }, [openId, vehicleId, setSearchParams])

  // Debounce query input → debouncedQ
  const handleQueryChange = (e) => {
    const v = e.target.value
    setQuery(v)
    clearTimeout(timerRef.current)
    // Only a changed search reads the list again, and that read replaces it: a space added or a search
    // cleared before it ran left the list empty beside a count of matches (FIX-070).
    timerRef.current = setTimeout(() => setDebouncedQ(v.trim()), 300)
  }

  const clearQuery = () => {
    clearTimeout(timerRef.current)
    setQuery('')
    setDebouncedQ('')
  }

  // FIX-224: the first window, or what follows the last file shown. "What follows this file" stays
  // right when files are added or removed meanwhile; a numbered page repeats one and skips another.
  const fetchAttachments = useCallback(async (afterId, q) => {
    const request = ++latestRequest.current
    const res = await attachmentApi.getAll({
      vehicleId,
      q: q.length >= MIN_SEARCH_LENGTH ? q : undefined,
      afterId: afterId ?? undefined,
      perPage: PER_PAGE,
    })
    if (request !== latestRequest.current) return
    const data = res.data
    if (afterId) {
      setAttachments(prev => [...prev, ...data.attachments.filter(added => !prev.some(shown => shown.id === added.id))])
    } else {
      setAttachments(data.attachments)
    }
    setTotal(data.total)
    setHasMore(data.has_more)
  }, [vehicleId])

  const loadFirstWindow = useCallback(async () => {
    const request = latestRequest.current + 1
    try {
      await fetchAttachments(null, debouncedQ)
    } catch {
      if (request === latestRequest.current) setError(t('vehicleDocuments.loadError') || 'Failed to load documents')
    }
  }, [fetchAttachments, debouncedQ, t])

  // New links can shift what belongs in the list. Read the first window of the same query again
  // and ignore any older answer that arrives after it.
  useEffect(() => {
    let active = true
    setLoadingMore(false)
    setLoadMoreFailed(false)
    setLoading(true)
    setError('')
    loadFirstWindow().finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [loadFirstWindow, linksRefresh, listRefresh])

  // A failed continuation leaves the files already shown and the button, which is the retry.
  const loadMore = async () => {
    const lastShown = attachments[attachments.length - 1]
    const request = latestRequest.current + 1
    setLoadingMore(true)
    setLoadMoreFailed(false)
    try {
      await fetchAttachments(lastShown.id, debouncedQ)
    } catch (loadError) {
      const lastShownIsGone = loadError.response?.data?.code === LIST_ANCHOR_GONE_CODE
      if (lastShownIsGone) await loadFirstWindow()
      else if (request === latestRequest.current) setLoadMoreFailed(true)
    }
    setLoadingMore(false)
  }

  // Open viewer
  const openViewer = (attachment, showOcr = false) => {
    manualSelections.current += 1
    setViewerAttachments([attachment])
    setViewerIndex(0)
    setViewerShowOcr(showOcr)
    setViewerOpen(true)
  }

  useEffect(() => () => clearTimeout(timerRef.current), [])

  // ── Upload helpers ─────────────────────────────────────────────────────────

  // Browser MIME reporting is unreliable for office/ODF files (often empty), so
  // we accept by MIME OR by extension. The server re-validates via magic bytes.
  const ALLOWED_TYPES = [
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif',
    'application/pdf',
    'application/msword', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
  ]
  const ALLOWED_EXT = /\.(jpe?g|png|gif|webp|heic|heif|pdf|docx?|xlsx?|od[tsp])$/i
  const MAX_FILE_SIZE = 10 * 1024 * 1024  // 10 MB

  const handleFileSelect = (file) => {
    if (!file) return
    if (file.size > MAX_FILE_SIZE) {
      setUploadError(t('vehicleDocuments.uploadFileTooLarge') || 'File too large. Max 10 MB.')
      return
    }
    if (!ALLOWED_TYPES.includes(file.type) && !ALLOWED_EXT.test(file.name || '')) {
      setUploadError(t('vehicleDocuments.uploadInvalidType') || 'Invalid file type.')
      return
    }
    setUploadError('')
    setUploadFile(file)
    // Inline preview only for browser-renderable images (not HEIC/office/ODF).
    const renderable = /^image\/(jpeg|png|gif|webp)$/.test(file.type)
    setUploadPreview(renderable ? URL.createObjectURL(file) : null)
  }

  const cancelUpload = () => {
    setShowUpload(false)
    setUploadFile(null)
    if (uploadPreview) URL.revokeObjectURL(uploadPreview)
    setUploadPreview(null)
    setUploadCategory('receipt')
    setUploadError('')
  }

  const handleUploadSubmit = async () => {
    if (!uploadFile || uploading) return
    setUploading(true)
    setUploadError('')
    try {
      const res = await attachmentApi.upload(uploadFile, { vehicleId, category: uploadCategory })
      const attachment = res.data?.attachment
      const ocrStatus = res.data?.ocr_status
      // Reset panel
      if (uploadPreview) URL.revokeObjectURL(uploadPreview)
      setShowUpload(false)
      setUploadFile(null)
      setUploadPreview(null)
      setUploadCategory('receipt')
      setUploading(false)
      // The upload may not match a previous search. Show it immediately,
      // including its review action while recognition is still pending.
      clearQuery()
      setListRefresh(n => n + 1)
      setUploadedScanId((attachment?.is_image || attachment?.is_pdf) && ocrStatus === 'pending' ? attachment.id : null)
    } catch {
      setUploadError(t('vehicleDocuments.uploadError') || 'Upload failed. Please try again.')
      setUploading(false)
    }
  }

  // Allow the review page to take over polling, even mid-request.
  useEffect(() => {
    if (!uploadedScanId) return
    const request = new AbortController()
    let timer
    let attempts = 0
    const MAX_ATTEMPTS = 20
    const poll = async () => {
      attempts++
      try {
        const res = await attachmentApi.getOcr(uploadedScanId, request.signal)
        if (request.signal.aborted) return
        const d = res.data
        if (ocrFinished(d)) {
          fetchAttachments(1, debouncedQ)
        } else if (attempts < MAX_ATTEMPTS) {
          timer = setTimeout(poll, 3000)
          return
        }
      } catch {
        // Stop polling on error
      }
      if (!request.signal.aborted) setUploadedScanId(null)
    }
    timer = setTimeout(poll, 3000)
    return () => {
      clearTimeout(timer)
      request.abort()
    }
  }, [uploadedScanId, fetchAttachments, debouncedQ])

  // Format file size
  const fmtSize = (bytes) => {
    if (!bytes) return ''
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`
    return `${(bytes / 1048576).toFixed(1)} MB`
  }

  const noResults = !loading && attachments.length === 0

  return (
    <div className="pb-6">
      {/* Header */}
      <div className="sticky top-0 z-30 bg-(--color-bg-secondary) border-b border-(--color-border) safe-top">
        <div className="flex items-center gap-3 px-4 h-14">
          <button
            onClick={() => navigate(`/vehicles/${vehicleId}`)}
            className="btn-icon shrink-0"
            aria-label={t('common.back') || 'Back'}
          >
            {Icons.back}
          </button>
          <div className="flex-1 min-w-0">
            <h1 className="text-base font-semibold leading-tight truncate">
              {t('vehicleDocuments.title') || 'Documents & Receipts'}
            </h1>
            {vehicle && (
              <p className="text-xs text-(--color-text-secondary) truncate">{vehicle.name}</p>
            )}
          </div>
          {!loading && (
            <span className="text-xs text-(--color-text-muted) shrink-0">
              {total} {t('vehicleDocuments.files') || 'files'}
            </span>
          )}
          <button
            type="button"
            onClick={() => setShowUpload(v => !v)}
            className={`btn-icon shrink-0 transition-colors ${showUpload ? 'text-(--color-accent)' : ''}`}
            aria-label={t('vehicleDocuments.upload') || 'Upload file'}
            title={t('vehicleDocuments.upload') || 'Upload file'}
          >
            {Icons.upload}
          </button>
        </div>

        {/* Search box */}
        <div className="px-4 pb-3">
          <div className="relative flex items-center">
            <span className="absolute left-3 text-(--color-text-muted) pointer-events-none">
              {Icons.search}
            </span>
            <input
              aria-label={t('vehicleDocuments.searchPlaceholder')}
              type="search"
              value={query}
              onChange={handleQueryChange}
              placeholder={t('vehicleDocuments.searchPlaceholder') || 'Search scanned text, filenames…'}
              className="w-full pl-9 pr-9 py-2.5 bg-(--color-bg-tertiary) border border-(--color-border) rounded-xl text-sm text-(--color-text-primary) placeholder-(--color-text-muted) outline-hidden focus:border-(--color-accent) transition-colors"
              maxLength={100}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            {query && (
              <button
                onClick={clearQuery}
                className="absolute right-3 text-(--color-text-muted) hover:text-(--color-text-primary) transition-colors touch-manipulation"
                aria-label={t('vehicleDocuments.clearSearch')}
              >
                {Icons.clear}
              </button>
            )}
          </div>
          {searching && !loading && (
            <p className="text-xs text-(--color-text-muted) mt-1.5 px-1">
              {total === 0
                ? (t('vehicleDocuments.noResults') || 'No documents match your search')
                : `${total} ${t('vehicleDocuments.resultsFor') || 'result(s) for'} "${debouncedQ}"`}
            </p>
          )}
        </div>
      </div>

      {/* Upload panel */}
      {showUpload && (
        <div className="px-4 pt-3 pb-1 border-b border-(--color-border) bg-(--color-bg-secondary)">
          <div className="card p-4 space-y-3">
            <p className="text-sm font-medium text-(--color-text-primary)">
              {t('vehicleDocuments.uploadTitle') || 'Upload File'}
            </p>

            {/* File picker */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,.heic,.heif,application/pdf,.doc,.docx,.xls,.xlsx,.odt,.ods,.odp"
              className="hidden"
              onChange={e => handleFileSelect(e.target.files?.[0])}
            />
            {uploadFile ? (
              <div className="flex items-center gap-3">
                {uploadPreview ? (
                  <img src={uploadPreview} alt="preview" className="w-14 h-14 rounded-lg object-cover shrink-0" />
                ) : (
                  <div className="w-14 h-14 rounded-lg bg-(--color-bg-tertiary) flex items-center justify-center shrink-0 text-(--color-text-muted)">
                    {Icons.file}
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-(--color-text-primary) truncate">{uploadFile.name}</p>
                  <button
                    type="button"
                    onClick={() => { setUploadFile(null); if (uploadPreview) URL.revokeObjectURL(uploadPreview); setUploadPreview(null) }}
                    className="text-xs text-(--color-text-muted) underline mt-0.5 touch-manipulation"
                  >
                    {t('common.change') || 'Change'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full flex flex-col items-center justify-center gap-2 py-6 rounded-xl border-2 border-dashed border-(--color-border) text-(--color-text-muted) hover:border-(--color-accent) hover:text-(--color-accent) transition-colors touch-manipulation"
              >
                {Icons.upload}
                <span className="text-sm">{t('vehicleDocuments.uploadChoose') || 'Tap to choose a file'}</span>
              </button>
            )}

            {/* Category selector */}
            <div>
              <label htmlFor="upload-category" className="text-xs text-(--color-text-muted) mb-1 block">
                {t('vehicleDocuments.categoryLabel') || 'Category'}
              </label>
              <select
                id="upload-category"
                value={uploadCategory}
                onChange={e => setUploadCategory(e.target.value)}
                className="w-full px-3 py-2 bg-(--color-bg-tertiary) border border-(--color-border) rounded-lg text-sm text-(--color-text-primary) outline-hidden focus:border-(--color-accent) transition-colors"
              >
                {UPLOAD_CATEGORIES.map(category => (
                  <option key={category} value={category}>{t(categoryLabelKey(category))}</option>
                ))}
              </select>
            </div>

            {uploadError && (
              <p className="text-xs text-red-400">{uploadError}</p>
            )}

            {/* Actions */}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={cancelUpload}
                disabled={uploading}
                className="flex-1 btn btn-sm"
              >
                {t('common.cancel') || 'Cancel'}
              </button>
              <button
                type="button"
                onClick={handleUploadSubmit}
                disabled={!uploadFile || uploading}
                className="flex-1 btn btn-sm btn-primary flex items-center justify-center gap-2 touch-manipulation"
              >
                {uploading && (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="animate-spin">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
                  </svg>
                )}
                {uploading
                  ? (t('vehicleDocuments.uploading') || 'Uploading…')
                  : (t('vehicleDocuments.uploadBtn') || 'Upload')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Content */}
      <div className="px-4 pt-4">
        {/* Loading skeleton */}
        {loading && (
          <div className="space-y-3">
            {[1, 2, 3, 4].map(i => (
              <div key={i} className="card flex items-center gap-3 animate-pulse">
                <div className="w-14 h-14 rounded-lg bg-(--color-bg-tertiary) shrink-0" />
                <div className="flex-1 space-y-2">
                  <div className="h-3.5 bg-(--color-bg-tertiary) rounded-sm w-2/3" />
                  <div className="h-2.5 bg-(--color-bg-tertiary) rounded-sm w-1/3" />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="card text-sm text-red-400 text-center py-6">{error}</div>
        )}

        {/* Empty state */}
        {!loading && !error && noResults && (
          <div className="flex flex-col items-center justify-center py-16 text-center gap-3">
            {Icons.emptyBox}
            <p className="text-sm font-medium text-(--color-text-secondary)">
              {searching
                ? (t('vehicleDocuments.noResults') || 'No documents match your search')
                : (t('vehicleDocuments.empty') || 'No documents yet')}
            </p>
            {!searching && (
              <p className="text-xs text-(--color-text-muted) max-w-xs">
                {t('vehicleDocuments.emptyHint') || 'Attach receipts and invoices to fuel, service, and repair entries to see them here.'}
              </p>
            )}
            {searching && (
              <button
                onClick={clearQuery}
                className="btn btn-sm mt-1"
              >
                {t('vehicleDocuments.clearSearch') || 'Clear search'}
              </button>
            )}
          </div>
        )}

        {/* Results list */}
        {!loading && !error && attachments.length > 0 && (
          <div className="space-y-2">
            {attachments.map((a) => {
              const filename = a.original_filename || a.filename
              const thumb = a.is_image ? a.view_url : null
              const action = vehicle?.id === Number(vehicleId) && documentAction(vehicle, a)

              return (
                <div key={a.id} className="card flex items-start gap-3 p-3">
                  {/* Thumbnail / Icon */}
                  <button
                    type="button"
                    onClick={() => openViewer(a, false)}
                    className="shrink-0 w-14 h-14 rounded-lg overflow-hidden bg-(--color-bg-tertiary) flex items-center justify-center text-(--color-text-muted) touch-manipulation"
                    aria-label={t('vehicleDocuments.openFile') || 'Open file'}
                  >
                    {thumb ? (
                      <img
                        src={thumb}
                        alt={filename}
                        className="w-full h-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      a.is_pdf
                        ? <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
                        : Icons.image
                    )}
                  </button>

                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    <button
                      type="button"
                      onClick={() => openViewer(a, false)}
                      className="text-left w-full group touch-manipulation"
                    >
                      <p className="text-sm font-medium text-(--color-text-primary) truncate group-hover:text-(--color-accent) transition-colors">
                        {filename}
                      </p>
                    </button>

                    {/* Meta row */}
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      {a.category && <CategoryBadge category={a.category} />}
                      <OcrBadge
                        attachment={a}
                        t={t}
                        onClick={(e) => { e.stopPropagation(); openViewer(a, true) }}
                      />
                      {/* F42 — expiry chip: amber within 30 days / overdue, else muted */}
                      {a.expires_at && (() => {
                        const days = Math.ceil((new Date(a.expires_at.replace(/-/g, '/')) - new Date()) / 86400000)
                        const soon = days <= 30
                        return (
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded-sm ${soon ? 'bg-amber-500/15 text-amber-500' : 'bg-(--color-bg-tertiary) text-(--color-text-muted)'}`}
                            title={(t('documents.expiresOn') || 'Expires {date}').replace('{date}', formatDate(a.expires_at))}
                          >
                            {(t('documents.expiresOn') || 'Expires {date}').replace('{date}', formatDate(a.expires_at))}
                          </span>
                        )
                      })()}
                      {a.file_size && (
                        <span className="text-[10px] text-(--color-text-muted)">
                          {fmtSize(a.file_size)}
                        </span>
                      )}
                      {a.created_at && (
                        <span className="text-[10px] text-(--color-text-muted)">
                          {formatDate(a.created_at)}
                        </span>
                      )}
                    </div>

                    {/* OCR snippet — highlighted match */}
                    {a.ocr_snippet && (
                      <p className="text-xs text-(--color-text-muted) mt-1.5 leading-relaxed line-clamp-2 font-mono">
                        {a.ocr_snippet}
                      </p>
                    )}
                    {action && (
                      <button type="button" onClick={() => navigate(action.path)}
                        className="btn btn-secondary min-h-11 mt-2 max-w-full whitespace-normal focus-visible:outline-2 focus-visible:outline-offset-2">
                        {t(documentActionLabel(action))}
                      </button>
                    )}
                  </div>

                  {/* F42 — edit details (category / expiry / description) */}
                  <button
                    type="button"
                    onClick={() => openEdit(a)}
                    className="shrink-0 p-2 rounded-lg text-(--color-text-muted) hover:text-(--color-text-primary) hover:bg-(--color-bg-tertiary) touch-manipulation"
                    aria-label={t('documents.editDetails') || 'Edit details'}
                    title={t('documents.editDetails') || 'Edit details'}
                  >
                    {Icons.edit}
                  </button>
                </div>
              )
            })}

            {/* Load more */}
            {hasMore && (
              <div className="pt-2 pb-4 text-center">
                {loadMoreFailed && <p role="alert" className="text-xs text-red-500 mb-2">{t('vehicleDocuments.loadMoreError')}</p>}
                <button
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="btn btn-sm"
                >
                  {loadingMore ? Icons.spinner : (t('vehicleDocuments.loadMore') || 'Load more')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* F42 — Edit details modal */}
      {editAtt && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4"
          role="dialog" aria-modal="true"
          onClick={() => !editSaving && !editIsDirty && closeEdit()}
        >
          <div
            className="w-full sm:max-w-md bg-(--color-bg-card) rounded-t-2xl sm:rounded-2xl border border-(--color-border) p-4 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{t('documents.editDetails') || 'Edit details'}</h3>
              <button type="button" onClick={closeEdit} className="btn-icon" aria-label={t('common.close') || 'Close'}>
                {Icons.close}
              </button>
            </div>

            <div>
              <label htmlFor="edit-document-category" className="block text-xs text-(--color-text-muted) mb-1">
                {t('documents.category') || 'Category'}
              </label>
              <select
                id="edit-document-category"
                value={editForm.category}
                onChange={(e) => setEditForm((f) => ({ ...f, category: e.target.value }))}
                className="input"
              >
                {categoryChoices(editAtt?.category ?? NO_CATEGORY).map(category => (
                  <option key={category} value={category}>{t(categoryLabelKey(category))}</option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="edit-document-expiry" className="block text-xs text-(--color-text-muted) mb-1">
                {t('documents.expiryDate') || 'Expiry date'}
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="edit-document-expiry"
                  type="date"
                  value={editForm.expires_at}
                  onChange={(e) => setEditForm((f) => ({ ...f, expires_at: e.target.value }))}
                  className="input flex-1"
                />
                {editForm.expires_at && (
                  <button
                    type="button"
                    onClick={() => setEditForm((f) => ({ ...f, expires_at: '' }))}
                    className="btn btn-secondary btn-sm shrink-0"
                  >
                    {t('documents.noExpiry') || 'No expiry'}
                  </button>
                )}
              </div>
            </div>

            <div>
              <label htmlFor="edit-document-description" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.notes') || 'Notes'}
              </label>
              <textarea
                id="edit-document-description"
                value={editForm.description}
                onChange={(e) => setEditForm((f) => ({ ...f, description: e.target.value }))}
                rows={2}
                className="input resize-none"
                placeholder={t('common.optional') || 'Optional'}
              />
            </div>

            {editError && <p className="text-xs text-red-500">{editError}</p>}
            {editConflict && (
              <div role="alert" className="text-xs text-red-500 space-y-1">
                <p>{t('documents.changedElsewhere')}</p>
                {savedDifferences(editConflict, editForm, t).map(({ label, value }) => (
                  <p key={label}>{label}: {value}</p>
                ))}
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <button type="button" onClick={closeEdit} disabled={editSaving} className="btn btn-secondary flex-1">
                {t('common.cancel') || 'Cancel'}
              </button>
              <button type="button" onClick={saveEdit} disabled={editSaving} className="btn btn-primary flex-1">
                {editSaving ? Icons.spinner : (t('common.save') || 'Save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Attachment Viewer */}
      <AttachmentViewer
        isOpen={viewerOpen}
        attachments={viewerAttachments}
        initialIndex={viewerIndex}
        initialShowOcr={viewerShowOcr}
        onClose={() => setViewerOpen(false)}
      />
    </div>
  )
}
