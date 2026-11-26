/**
 * The two-piece navigation plumbing for the hand-rolled router: a context
 * carrying App's `navigate` function, and a `Link` that renders a real
 * anchor (middle-click / new-tab still work) but intercepts plain clicks.
 * Thin renderer — every routing decision lives in lib/router.ts.
 */

import { createContext, useContext, type MouseEvent, type ReactNode } from 'react'

export type NavigateFn = (to: string, opts?: { replace?: boolean }) => void

const NavigateContext = createContext<NavigateFn>(() => {})

export function NavigateProvider({ navigate, children }: { navigate: NavigateFn; children: ReactNode }) {
  return <NavigateContext.Provider value={navigate}>{children}</NavigateContext.Provider>
}

export function useNavigate(): NavigateFn {
  return useContext(NavigateContext)
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const navigate = useNavigate()
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    // Let the browser handle modified clicks (new tab, download, …).
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(to)
  }
  return (
    <a href={to} onClick={onClick} className={className}>
      {children}
    </a>
  )
}
