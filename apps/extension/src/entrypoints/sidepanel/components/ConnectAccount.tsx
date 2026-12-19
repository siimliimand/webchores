import { useEffect, useRef, useState } from 'react'
import { loadSettings } from '../../../lib/stores'
import { effectiveBackendOrigin } from '../account-logic'
import { openConnectPage, requestBackendAccess } from '../api'
import { NOT_CONNECTED_LINE } from '../connect-logic'

export const CREATE_ACCOUNT_LABEL = 'Create a free account'
export { NOT_CONNECTED_LINE }
export const CONNECT_OPENED_LINE = 'Finish in the tab that opened. This goes on by itself when your account is connected.'
export const CONNECT_REFUSED_LINE = 'WebChores needs your permission to reach its own website to connect the account.'

/**
 * "Create a free account" (add-ai-led-building 2.4): asks for access to our
 * server in the click, then opens `/connect` with a request the extension will
 * recognise. The session that stopped for want of an account is sent again by
 * the background once the account is connected.
 */
export function ConnectAccount() {
  const [notice, setNotice] = useState<string | null>(null)
  // Read ahead of the click: a permission prompt needs the click itself, with nothing awaited before it.
  const origin = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadSettings()
      .then((settings) => {
        if (!cancelled) origin.current = effectiveBackendOrigin(settings)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const connect = (): void => {
    const webOrigin = origin.current
    if (webOrigin === null) return
    void requestBackendAccess(webOrigin)
      .then(async (granted) => {
        if (!granted) {
          setNotice(CONNECT_REFUSED_LINE)
          return
        }
        await openConnectPage(webOrigin)
        setNotice(CONNECT_OPENED_LINE)
      })
      .catch(() => setNotice('The page could not be opened — try again.'))
  }

  return (
    <>
      <div className="actions">
        <button type="button" className="btn btn--primary" data-connect-account onClick={connect}>
          {CREATE_ACCOUNT_LABEL}
        </button>
      </div>
      {notice !== null && (
        <p className="muted" role="status">
          {notice}
        </p>
      )}
    </>
  )
}
