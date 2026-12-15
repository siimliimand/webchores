/** A group of rows that each open something: the panel's way to keep less-used things one click away. */

import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon'

export function Menu({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="menu-group" aria-label={title}>
      {title !== undefined && <h2 className="section-title">{title}</h2>}
      <ul className="menu">{children}</ul>
    </section>
  )
}

export interface MenuRowProps {
  icon: IconName
  label: string
  /** What it is for, or its present value. */
  hint?: ReactNode
  onClick: () => void
  disabled?: boolean
  danger?: boolean
  /** Marks the row as needing a look. */
  mark?: boolean
  /** Set for rows that open in place instead of leading to another page. */
  expanded?: boolean
  /** What the row opened in place. */
  children?: ReactNode
}

export function MenuRow({ icon, label, hint, onClick, disabled = false, danger = false, mark = false, expanded, children }: MenuRowProps) {
  return (
    <li>
      <button type="button" className={`menu-row${danger ? ' menu-row--danger' : ''}`} onClick={onClick} disabled={disabled} aria-expanded={expanded}>
        <Icon name={icon} />
        <span className="menu-row-text">
          <span className="menu-row-label">{label}</span>
          {hint !== undefined && <span className="menu-row-hint">{hint}</span>}
        </span>
        {mark && <span className="nav-dot nav-dot--attention" role="img" aria-label="Needs a look" />}
        <span className={`menu-row-next${expanded === true ? ' menu-row-next--open' : ''}`}>
          <Icon name="next" />
        </span>
      </button>
      {children}
    </li>
  )
}
