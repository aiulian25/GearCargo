import { Component } from 'react'
import { useTranslation } from '../contexts/LanguageContext'

function RouteLoadFailure({ fullscreen }) {
  const { t } = useTranslation()
  const placement = fullscreen ? 'min-h-screen flex flex-col items-center justify-center p-6' : 'p-6'
  return (
    <div role="alert" className={`${placement} text-center`}>
      <p className="text-sm mb-4">{t('common.pageLoadFailed')}</p>
      {/* The failed page cannot be imported again without a reload: React keeps the failed import. */}
      <button type="button" className="btn btn-primary min-h-11" onClick={() => window.location.reload()}>
        {t('common.retry')}
      </button>
    </div>
  )
}

/**
 * Keeps a page that could not be loaded from taking the app down with it. Without it the router
 * replaced everything, header and navigation included, with its own error page (FIX-150).
 * `resetKey` is the address: going to another page shows that page again.
 */
export default class RouteLoadBoundary extends Component {
  state = { failedAt: null }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    if (state.failed && state.failedAt === null) return { failedAt: props.resetKey }
    if (state.failed && state.failedAt !== props.resetKey) return { failed: false, failedAt: null }
    return null
  }

  render() {
    if (this.state.failed) return <RouteLoadFailure fullscreen={this.props.fullscreen} />
    return this.props.children
  }
}
