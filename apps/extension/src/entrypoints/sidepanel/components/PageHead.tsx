/** The top of a page below a tab: the way back, and where the user is. */

import { Icon } from './Icon'

export function PageHead({ title, backLabel, onBack }: { title: string; backLabel: string; onBack: () => void }) {
  return (
    <header className="page-head">
      <button type="button" className="btn btn--link back-link" onClick={onBack}>
        <Icon name="back" />
        {backLabel}
      </button>
      <h1>{title}</h1>
    </header>
  )
}
