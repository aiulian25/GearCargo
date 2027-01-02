import { categoryChoices, categoryLabelKey, NO_CATEGORY } from '../../config/documentCategories'
import { mutationOptions } from '../../utils/mutationProtocol'
import { ocrFailed, ocrLabel } from '../../utils/ocrStatus'
import { useCallback, useState, useEffect, useRef } from 'react'
import { attachmentApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import AttachmentExport from './AttachmentExport'
import ReceiptScanStatus from './ReceiptScanStatus'
import useReceiptScan from '../../hooks/useReceiptScan'

// Icons
const Icons = {
  close: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
  edit: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>
  ),
  file: (
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>
    </svg>
  ),
  zoomIn: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>
    </svg>
  ),
  zoomOut: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>
    </svg>
  ),
  chevronLeft: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="15 18 9 12 15 6"/>
    </svg>
  ),
  chevronRight: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 18 15 12 9 6"/>
    </svg>
  ),
  scan: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="4 7 4 4 7 4"/><polyline points="4 17 4 20 7 20"/>
      <polyline points="17 4 20 4 20 7"/><polyline points="17 20 20 20 20 17"/>
      <line x1="4" y1="12" x2="20" y2="12"/>
    </svg>
  ),
  copy: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
    </svg>
  ),
  chevronDown: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  ),
  chevronUp: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="18 15 12 9 6 15"/>
    </svg>
  ),
}

// Attachment categories

// Keyed by attachment and unmounted on close, including while a retry is pending.
function ScanPanel({ attachmentId }) {
  const { t } = useTranslation()
  const { scan, actOnScan } = useReceiptScan(attachmentId)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(scan.text)
      setCopied(true)
    } catch {
      // The text remains selectable when the clipboard is unavailable.
    }
  }

  return (
    <div className="bg-gray-900/80 border-t border-white/10 rounded-b-lg p-4 max-h-[min(30dvh,18rem)] overflow-y-auto">
      <div className="flex items-center justify-between mb-2">
        <span className="flex items-center gap-2 text-sm font-medium text-cyan-300">
          {Icons.scan}
          {t('attachments.ocrText')}
        </span>
        {scan?.text && (
          <button type="button" onClick={copy}
            className="flex items-center gap-1 text-xs text-gray-300 hover:text-white px-2 py-1 rounded-sm hover:bg-white/10">
            {Icons.copy}
            {copied ? t('attachments.ocrCopied') : t('attachments.copyText')}
          </button>
        )}
      </div>
      <ReceiptScanStatus scan={scan} actOnScan={actOnScan} />
      {scan?.text && <pre className="mt-2 text-xs text-gray-300 whitespace-pre-wrap break-words font-mono leading-relaxed">{scan.text}</pre>}
    </div>
  )
}

const AttachmentViewer = ({ 
  attachments = [], 
  initialIndex = 0, 
  isOpen, 
  onClose,
  onUpdate,
  initialShowOcr = false,  // auto-open OCR panel when viewer opens
  // For single attachment view (backwards compatible)
  attachment = null,
}) => {
  const { t } = useTranslation()
  const viewer = useRef(null)
  const activeThumbnail = useRef(null)
  const editPanel = useRef(null)
  const [currentIndex, setCurrentIndex] = useState(initialIndex)
  const [zoom, setZoom] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  
  // Edit state
  const [showEditModal, setShowEditModal] = useState(false)
  // FIX-217: the document the open edit belongs to. A link that opens late can replace the document on
  // show; the draft and its save stay with the one Edit was pressed on, at the revision it had then.
  const [editTarget, setEditTarget] = useState(null)
  // Counts edits, so the answer to a save only closes or marks the edit that sent it.
  const editSession = useRef(0)
  const [editDescription, setEditDescription] = useState('')
  const [editCategory, setEditCategory] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  // OCR panel state
  const [showOcrPanel, setShowOcrPanel] = useState(false)
  // PDF blob URL — fetched via the authenticated API so the iframe never needs
  // to send a Bearer token (iframes can't set headers) and never hits the
  // frame-ancestors CSP restriction on the view endpoint.
  const [pdfBlobUrl, setPdfBlobUrl] = useState(null)

  // Handle single attachment or array
  const allAttachments = attachment ? [attachment] : attachments
  const currentAttachment = allAttachments[currentIndex]
  const currentScanId = currentAttachment?.id

  useEffect(() => {
    setCurrentIndex(initialIndex)
    setZoom(1)
    setLoading(true)
    setError(null)
  }, [initialIndex, isOpen])

  useEffect(() => {
    setShowOcrPanel(Boolean(isOpen && initialShowOcr && currentIndex === initialIndex))
  }, [currentIndex, currentScanId, initialIndex, isOpen, initialShowOcr])

  // PDF blob loader — runs whenever the viewer opens or the current attachment
  // changes.  Fetches the PDF through the regular authenticated Axios instance
  // (which sends the Bearer token in headers, something an <iframe> cannot do)
  // and hands a blob: URL to the iframe instead of the raw /api/…/view URL.
  // The blob URL is revoked on cleanup to avoid memory leaks.
  const previewId = isOpen && currentAttachment?.file_type === 'application/pdf' ? currentAttachment.id : null
  useEffect(() => {
    if (!previewId) return
    const request = new AbortController()
    let objectUrl = null
    setLoading(true)
    setError(null)
    attachmentApi.download(previewId, request.signal)
      .then(res => {
        if (request.signal.aborted) return
        objectUrl = URL.createObjectURL(res.data)
        setPdfBlobUrl(objectUrl)
      })
      .catch(() => {
        if (request.signal.aborted) return
        setLoading(false)
        setError(true)
      })
    return () => {
      request.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setPdfBlobUrl(null)
    }
  }, [previewId])

  // Keep Tab on the open panel, including when editing the file details.
  useEffect(() => {
    if (!isOpen) return
    const trigger = document.activeElement
    const panel = showEditModal ? editPanel.current : viewer.current
    if (!panel) return
    panel.querySelector('button')?.focus()
    const keepFocus = event => {
      if (event.key !== 'Tab') return
      const controls = panel.querySelectorAll('button:enabled, textarea, select, iframe')
      const first = controls[0]
      const last = controls[controls.length - 1]
      const leaving = event.shiftKey ? first : last
      const target = event.shiftKey ? last : first
      if (!panel.contains(document.activeElement) || document.activeElement === leaving) {
        event.preventDefault()
        target?.focus()
      }
    }
    document.addEventListener('keydown', keepFocus)
    return () => {
      document.removeEventListener('keydown', keepFocus)
      trigger?.focus()
    }
  }, [isOpen, showEditModal])

  // Leave the image unobstructed. The arrows stay beside the scrolling strip.
  const selectAttachment = useCallback(index => {
    if (index < 0 || index >= allAttachments.length || index === currentIndex) return
    setCurrentIndex(index)
    setZoom(1)
    setLoading(true)
    setError(null)
  }, [allAttachments.length, currentIndex])

  useEffect(() => {
    activeThumbnail.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [currentIndex, isOpen])

  const editIsDirty = Boolean(editTarget) && (editDescription !== (editTarget.description || '') ||
    editCategory !== (editTarget.category ?? NO_CATEGORY))

  // Handle keyboard navigation
  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (e) => {
      if (showEditModal) {
        // Escape leaves an untouched edit. Typed changes go only with Cancel or the close button.
        if (e.key === 'Escape' && !editIsDirty) setShowEditModal(false)
        return
      }
      switch (e.key) {
        case 'Escape':
          onClose()
          break
        case 'ArrowLeft':
          selectAttachment(currentIndex - 1)
          break
        case 'ArrowRight':
          selectAttachment(currentIndex + 1)
          break
        case '+':
        case '=':
          setZoom(prev => Math.min(prev + 0.25, 3))
          break
        case '-':
          setZoom(prev => Math.max(prev - 0.25, 0.5))
          break
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, currentIndex, selectAttachment, onClose, showEditModal, editIsDirty])

  if (!isOpen || !currentAttachment) return null

  const getFileType = () => {
    const type = currentAttachment.file_type || ''
    if (type.startsWith('image/')) return 'image'
    if (type === 'application/pdf') return 'pdf'
    if (type.includes('word') || type.includes('document')) return 'document'
    if (type.includes('excel') || type.includes('spreadsheet')) return 'spreadsheet'
    return 'other'
  }

  const fileType = getFileType()
  const name = currentAttachment.original_filename || currentAttachment.filename
  const viewUrl = attachmentApi.getViewUrl(currentAttachment.id)

  const handleOpenEdit = () => {
    editSession.current += 1
    setEditTarget(currentAttachment)
    setEditDescription(currentAttachment.description || '')
    setEditCategory(currentAttachment.category ?? NO_CATEGORY)
    setSaveError('')
    setIsSaving(false)
    setShowEditModal(true)
  }

  const handleSaveEdit = async () => {
    const target = editTarget
    const session = editSession.current
    const draft = { description: editDescription, category: editCategory || null }
    const isStillThisEdit = () => editSession.current === session
    setIsSaving(true)
    setSaveError('')

    try {
      const response = await attachmentApi.update(target.id, draft, mutationOptions(target))

      // Update the attachment in place
      if (response.data.attachment) {
        target.revision = response.data.attachment.revision
        target.description = response.data.attachment.description
        target.category = response.data.attachment.category
      }

      // Notify parent of update if callback provided
      if (onUpdate) {
        onUpdate(target.id, { revision: response.data.attachment?.revision, ...draft })
      }

      if (isStillThisEdit()) setShowEditModal(false)
    } catch (err) {
      if (isStillThisEdit()) {
        setSaveError(err.response?.data?.error || t('attachments.failedToUpdate') || 'Failed to update attachment')
      }
    } finally {
      if (isStillThisEdit()) setIsSaving(false)
    }
  }

  const renderContent = () => {
    switch (fileType) {
      case 'image':
        return (
          <div className="flex items-center justify-center h-full overflow-auto sm:p-2">
            <img
              src={viewUrl}
              alt={currentAttachment.original_filename || 'Attachment'}
              className="max-w-full max-h-full object-contain transition-transform duration-200"
              style={{ transform: `scale(${zoom})` }}
              onLoad={() => setLoading(false)}
              onError={() => {
                setLoading(false)
                setError(true)
              }}
            />
          </div>
        )
      
      case 'pdf':
        return (
          <div className="w-full h-full">
            {pdfBlobUrl && (
              <iframe
                // Hide the native toolbar where supported. Its save button
                // downloads the original rather than the clean copy below.
                src={`${pdfBlobUrl}#toolbar=0`}
                className="w-full h-full border-0"
                title={currentAttachment.original_filename || 'PDF Document'}
                onLoad={() => setLoading(false)}
                onError={() => {
                  setLoading(false)
                  setError(true)
                }}
              />
            )}
          </div>
        )
      
      case 'document':
      case 'spreadsheet':
      case 'other':
      default:
        return (
          <div className="flex flex-col items-center justify-center h-full p-4 text-center text-gray-300">
            {Icons.file}
            <p className="mt-4 max-w-full line-clamp-2 text-base wrap-anywhere">{name}</p>
            <p className="mt-2 text-sm text-gray-400">{t('attachments.previewNotAvailable')}</p>
          </div>
        )
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label={name}
      className="fixed inset-0 z-50 flex items-center justify-center safe-top safe-bottom safe-left safe-right bg-black/95">
      {/* Backdrop */}
      <div className="absolute inset-0" onClick={onClose} />

      {/* Content */}
      <div ref={viewer} className="relative w-full h-full min-w-0 flex flex-col max-w-6xl sm:max-h-[95dvh] sm:mx-4 sm:rounded-xl bg-gray-950 text-white overflow-hidden">
        <div className="flex flex-wrap items-center shrink-0 px-2 sm:px-4 py-1 sm:py-2 gap-x-2">
          <div className="flex flex-1 min-w-0 items-center gap-2 pl-1">
            <h3 className="truncate text-sm sm:text-base font-medium" title={name}>{name}</h3>
            {allAttachments.length > 1 && (
              <span className="shrink-0 text-gray-300 text-sm">
                {currentIndex + 1} / {allAttachments.length}
              </span>
            )}
            {currentAttachment.category && (
              <span className="shrink-0 max-w-[38%] truncate px-2 py-0.5 rounded-full text-xs bg-cyan-500/20 text-cyan-300">
                {t(`attachments.category.${currentAttachment.category}`) || currentAttachment.category}
              </span>
            )}
          </div>
          <button type="button" onClick={onClose}
            className="sm:order-last p-2.5 hover:bg-white/10 rounded-lg transition-colors"
            title={t('common.close')} aria-label={t('common.close')}>
            {Icons.close}
          </button>

          <div className={`flex items-center gap-1 ${fileType === 'image' ? 'w-full sm:w-auto' : 'max-sm:order-first'}`}>
            {/* Zoom controls for images */}
            {fileType === 'image' && (
              <>
                <button
                  onClick={() => setZoom(prev => Math.max(prev - 0.25, 0.5))}
                  className="p-3 hover:bg-white/10 rounded-lg transition-colors"
                  title={t('common.zoomOut') || 'Zoom Out'}
                >
                  {Icons.zoomOut}
                </button>
                <span className="text-sm text-gray-400 min-w-[50px] text-center">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  onClick={() => setZoom(prev => Math.min(prev + 0.25, 3))}
                  className="p-3 hover:bg-white/10 rounded-lg transition-colors"
                  title={t('common.zoomIn') || 'Zoom In'}
                >
                  {Icons.zoomIn}
                </button>
              </>
            )}
            
            {/* Edit button */}
            <button
              onClick={handleOpenEdit}
              className="ml-auto p-3 hover:bg-white/10 rounded-lg transition-colors"
              title={t('common.edit') || 'Edit'}
            >
              {Icons.edit}
            </button>

            {/* OCR and PDF text status */}
            {['image', 'pdf'].includes(fileType) && (
              <button
                type="button"
                aria-expanded={showOcrPanel}
                onClick={() => setShowOcrPanel(value => !value)}
                className={`p-3 rounded-lg transition-colors ${showOcrPanel ? 'bg-cyan-500/30 text-cyan-300' : 'hover:bg-white/10'}`}
                title={t('attachments.ocrText') || 'Scanned Text'}
              >
                {Icons.scan}
              </button>
            )}
          </div>
        </div>
        
        {/* Main content area */}
        <div className="flex-1 min-h-0 relative bg-gray-900 overflow-hidden">
          {/* Loading spinner */}
          {loading && ['image', 'pdf'].includes(fileType) && (
            <div className="absolute inset-0 flex items-center justify-center bg-gray-900/50 z-10">
              <div className="w-10 h-10 border-4 border-cyan-500 border-t-transparent rounded-full animate-spin" />
            </div>
          )}
          
          {/* Error message */}
          {error && (
            <div className="absolute inset-0 flex items-center justify-center bg-gray-900/50 z-10">
              <p className="text-red-300 text-center">{t('attachments.previewFailed')}</p>
            </div>
          )}
          
          {renderContent()}
        </div>

        {/* OCR Panel — slides in below the image when scan button is active */}
        {showOcrPanel && ['image', 'pdf'].includes(fileType) && (
          <ScanPanel key={`scan-${currentScanId}`} attachmentId={currentScanId} />
        )}

        {/* Thumbnail strip — multi-attachment navigation with OCR status badges */}
        {allAttachments.length > 1 && (
          <div className="flex items-center justify-between gap-1 px-1 bg-gray-900/70 border-t border-white/10">
            <button
              type="button"
              aria-label={t('common.previous')}
              onClick={() => selectAttachment(currentIndex - 1)}
              disabled={currentIndex === 0}
              className="shrink-0 p-2.5 rounded-full enabled:hover:bg-white/10 disabled:opacity-30"
            >
              {Icons.chevronLeft}
            </button>
            <div
              className="flex min-w-0 gap-2 px-1 py-2 overflow-x-auto overscroll-x-contain"
              style={{ scrollbarWidth: 'thin', scrollbarColor: '#4b5563 transparent' }}
              role="tablist"
              aria-label={t('attachments.stripLabel') || 'Attachments'}
            >
              {allAttachments.map((att, idx) => {
                const isActive = idx === currentIndex
                const isImage = att.file_type?.startsWith('image/')

                // OCR status — only meaningful for images
                let ocrBadge = null
                if (isImage) {
                  if (ocrFailed(att) || !att.ocr_processed) {
                    ocrBadge = (
                      <span
                        className="absolute top-0.5 right-0.5 w-4 h-4 flex items-center justify-center rounded-full bg-gray-900/80"
                        title={ocrLabel(att, t)}
                      >
                        {ocrFailed(att) ? '!' : att.ocr_state === 'running'
                          ? <span className="w-3 h-3 border border-cyan-400 border-t-transparent rounded-full animate-spin block" /> : '…'}
                      </span>
                    )
                  } else if (att.has_text) {
                    ocrBadge = (
                      <span
                        className="absolute top-0.5 right-0.5 w-4 h-4 flex items-center justify-center rounded-full bg-emerald-500 text-white text-[9px] font-bold leading-none"
                        title={t('attachments.ocrStatusScanned') || 'Scanned ✓'}
                        aria-label={t('attachments.ocrStatusScanned') || 'Scanned'}
                      >✓</span>
                    )
                  } else {
                    ocrBadge = (
                      <span
                        className="absolute top-0.5 right-0.5 w-4 h-4 flex items-center justify-center rounded-full bg-gray-600 text-gray-300 text-[9px] font-bold leading-none"
                        title={t('attachments.ocrStatusNoText') || 'No text'}
                        aria-label={t('attachments.ocrStatusNoText') || 'No text'}
                      >–</span>
                    )
                  }
                }

                return (
                  <button
                    key={att.id}
                    role="tab"
                    aria-selected={isActive}
                    ref={isActive ? activeThumbnail : null}
                    onClick={() => selectAttachment(idx)}
                    className={`relative shrink-0 w-14 h-14 rounded-lg overflow-hidden border-2 transition-all touch-manipulation ${
                      isActive
                        ? 'border-cyan-400 ring-1 ring-cyan-400/50'
                        : 'border-transparent hover:border-white/40'
                    }`}
                    title={att.original_filename || att.filename}
                    aria-label={att.original_filename || att.filename}
                  >
                    {isImage ? (
                      <img
                        src={attachmentApi.getViewUrl(att.id)}
                        alt=""
                        className="w-full h-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <div className="w-full h-full bg-gray-700 flex items-center justify-center text-gray-400">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                          <polyline points="14 2 14 8 20 8"/>
                        </svg>
                      </div>
                    )}
                    {ocrBadge}
                  </button>
                )
              })}
            </div>
            <button
              type="button"
              aria-label={t('common.next')}
              onClick={() => selectAttachment(currentIndex + 1)}
              disabled={currentIndex === allAttachments.length - 1}
              className="shrink-0 p-2.5 rounded-full enabled:hover:bg-white/10 disabled:opacity-30"
            >
              {Icons.chevronRight}
            </button>
          </div>
        )}

        <AttachmentExport key={currentAttachment.id} attachment={currentAttachment} />
      </div>
      
      {/* Edit Attachment Modal */}
      {showEditModal && (
        <div 
          className="fixed inset-0 z-60 flex items-center justify-center bg-black/70 p-4"
          onClick={() => !editIsDirty && setShowEditModal(false)}
        >
          <div ref={editPanel}
            className="bg-(--color-bg-card) rounded-2xl w-full max-w-md overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between p-4 border-b border-(--color-border)">
              <h3 className="text-base font-semibold text-(--color-text)">
                {t('attachments.editAttachment') || 'Edit Attachment'}
              </h3>
              <button 
                aria-label={t('common.close')}
                onClick={() => setShowEditModal(false)}
                className="p-1 hover:bg-(--color-bg-tertiary) rounded-lg transition-colors text-(--color-text-muted)"
              >
                {Icons.close}
              </button>
            </div>
            
            {/* Modal Content */}
            <div className="p-4 space-y-4">
              {saveError && (
                <div className="bg-red-500/10 border border-red-500/20 text-red-500 px-3 py-2 rounded-lg text-sm">
                  {saveError}
                </div>
              )}
              
              {/* Description */}
              <div>
                <label htmlFor="attachment-description" className="block text-xs text-(--color-text-muted) mb-1">
                  {t('common.description') || 'Description'}
                </label>
                <textarea
                  id="attachment-description"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  placeholder={t('attachments.descriptionPlaceholder') || 'Add a description...'}
                  className="input w-full min-h-[80px] resize-none"
                  rows={3}
                />
              </div>
              
              {/* Category */}
              <div>
                <label htmlFor="attachment-category" className="block text-xs text-(--color-text-muted) mb-1">
                  {t('common.category') || 'Category'}
                </label>
                <select
                  id="attachment-category"
                  value={editCategory}
                  onChange={(e) => setEditCategory(e.target.value)}
                  className="input w-full"
                >
                  {categoryChoices(editTarget?.category ?? NO_CATEGORY).map(category => (
                    <option key={category} value={category}>{t(categoryLabelKey(category))}</option>
                  ))}
                </select>
              </div>
              
              {/* File info (read-only) */}
              <div className="text-xs text-(--color-text-muted) p-3 wrap-anywhere bg-(--color-bg-tertiary) rounded-lg">
                <p><strong>{t('common.filename') || 'Filename'}:</strong> {editTarget.original_filename || editTarget.filename}</p>
                <p><strong>{t('common.size') || 'Size'}:</strong> {editTarget.file_size ? `${(editTarget.file_size / 1024).toFixed(1)} KB` : '-'}</p>
              </div>
            </div>
            
            {/* Modal Footer */}
            <div className="flex gap-3 p-4 border-t border-(--color-border)">
              <button
                onClick={() => setShowEditModal(false)}
                className="flex-1 btn btn-secondary"
                disabled={isSaving}
              >
                {t('common.cancel') || 'Cancel'}
              </button>
              <button
                onClick={handleSaveEdit}
                disabled={isSaving}
                className="flex-1 btn btn-primary"
              >
                {isSaving ? (t('common.saving') || 'Saving...') : (t('common.save') || 'Save')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default AttachmentViewer
