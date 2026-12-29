import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import { widgetTitles } from '../../utils/dashboardLayout'

const control = 'btn btn-ghost h-11 w-10 shrink-0 px-0 focus-visible:ring-(--color-accent) scroll-my-24'

function MoveButton({ up, name, disabled, onClick }) {
  const { t } = useTranslation()
  const label = t(up ? 'dashboardLayout.moveUp' : 'dashboardLayout.moveDown', { name })
  return (
    <button type="button" className={control} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <svg aria-hidden="true" className={up ? 'size-5' : 'size-5 rotate-180'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 15l6-6 6 6" />
      </svg>
    </button>
  )
}

// Only the grip captures pointers. The rest of the list scrolls normally, and
// neither the garage nor its vehicle drag handlers participate in this list.
export default function WidgetOrder({ widgets, onChange }) {
  const { t } = useTranslation()
  const list = useRef(null)
  const focusAfterMove = useRef(null)
  const [drag, setDrag] = useState(null)

  useLayoutEffect(() => {
    if (focusAfterMove.current) {
      focusAfterMove.current.focus()
      focusAfterMove.current = null
    }
  }, [widgets])

  const move = (from, to) => {
    if (from === to || to < 0 || to >= widgets.length) return
    const next = [...widgets]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    focusAfterMove.current = list.current.children[from].querySelector('[data-widget-handle]')
    onChange(next, t('dashboardLayout.moved', {
      name: t(widgetTitles[item.id]), position: to + 1, count: widgets.length,
    }))
  }

  const begin = (event, index) => {
    if (drag || event.button !== 0 || event.isPrimary === false) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ pointerId: event.pointerId, from: index, to: index })
  }
  const track = event => {
    if (!drag || drag.pointerId !== event.pointerId) return
    const rows = Array.from(list.current.children)
    const index = rows.findIndex(row => event.clientY < row.getBoundingClientRect().bottom)
    const to = index < 0 ? rows.length - 1 : index
    if (drag.to !== to) setDrag({ ...drag, to })
  }
  const finish = event => {
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.type === 'pointerup') move(drag.from, drag.to)
    setDrag(null)
  }

  return (
    <ol ref={list} className="space-y-2 touch-manipulation">
      {widgets.map(({ id, visible }, index) => {
        const name = t(widgetTitles[id])
        const target = drag?.to === index && drag.from !== index
        const highlight = target && (index > drag.from
          ? 'shadow-[0_3px_var(--color-accent)]' : 'shadow-[0_-3px_var(--color-accent)]')
        return (
          <li key={id} data-widget-id={id}
            className={`flex items-center rounded-xl border border-(--color-border) py-2 pr-2 sm:pr-4 ${highlight || ''} ${drag?.from === index ? 'bg-(--color-accent)/15' : 'bg-(--color-bg-card)'}`}>
            <button type="button" data-widget-handle="" className={`${control} touch-none select-none cursor-grab active:cursor-grabbing`}
              aria-label={t('dashboardLayout.drag', { name })} aria-keyshortcuts="ArrowUp ArrowDown"
              onPointerDown={e => begin(e, index)} onPointerMove={track} onPointerUp={finish}
              onPointerCancel={finish} onLostPointerCapture={finish}
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                event.preventDefault()
                move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
              }}>
              <svg aria-hidden="true" className="size-5" viewBox="0 0 20 20" fill="currentColor">
                {[5, 10, 15].map(y => <g key={y}><circle cx="7" cy={y} r="1.5" /><circle cx="13" cy={y} r="1.5" /></g>)}
              </svg>
            </button>
            <label htmlFor={`show-${id}`} className="flex-1 min-w-0 content-center min-h-11 cursor-pointer text-sm font-medium wrap-break-word sm:text-base">
              {name}
            </label>
            <MoveButton up name={name} disabled={index === 0} onClick={() => move(index, index - 1)} />
            <MoveButton name={name} disabled={index === widgets.length - 1} onClick={() => move(index, index + 1)} />
            <label className="relative ml-1 grid size-11 shrink-0 cursor-pointer place-items-center sm:ml-4">
              <input id={`show-${id}`} type="checkbox" checked={visible} aria-label={name}
                className="peer absolute inset-0 size-full opacity-0 cursor-pointer scroll-my-24"
                onChange={() => onChange(widgets.map(w => w.id === id ? { ...w, visible: !visible } : w))} />
              <span aria-hidden="true" className="pointer-events-none h-6 w-11 rounded-full bg-slate-500 p-1 peer-checked:bg-(--color-accent) peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-(--color-accent)">
                <span className={`block size-4 rounded-full bg-white shadow-sm motion-safe:transition-transform ${visible ? 'translate-x-5' : ''}`} />
              </span>
            </label>
          </li>
        )
      })}
    </ol>
  )
}
