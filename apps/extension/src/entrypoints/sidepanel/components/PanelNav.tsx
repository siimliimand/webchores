/** The three tabs at the bottom of the panel (decision 035). */

import type { Tab } from '../page-logic'
import { Icon, type IconName } from './Icon'

const TABS: Array<{ tab: Tab; label: string; icon: IconName }> = [
  { tab: 'home', label: 'Workflows', icon: 'workflows' },
  { tab: 'activity', label: 'Activity', icon: 'activity' },
  { tab: 'settings', label: 'Settings', icon: 'settings' },
]

export interface PanelNavProps {
  current: Tab
  onOpen: (tab: Tab) => void
  /** How many things wait for the user; they are all on the Workflows tab. */
  needsYou: number
  /** A run is under way. */
  running: boolean
  /** Something on the Settings tab needs a look. */
  settingsMark: boolean
}

export function PanelNav({ current, onOpen, needsYou, running, settingsMark }: PanelNavProps) {
  return (
    <nav className="panel-nav" aria-label="Pages">
      {TABS.map(({ tab, label, icon }) => (
        <button key={tab} type="button" className="panel-nav-item" aria-current={current === tab ? 'page' : undefined} onClick={() => onOpen(tab)}>
          <span className="panel-nav-icon">
            <Icon name={icon} />
            {tab === 'home' && needsYou > 0 && (
              <span className="nav-count" title="Waiting for you">
                {needsYou}
              </span>
            )}
            {tab === 'activity' && running && <span className="nav-dot nav-dot--busy" role="img" aria-label="Running now" />}
            {tab === 'settings' && settingsMark && <span className="nav-dot nav-dot--attention" role="img" aria-label="Needs a look" />}
          </span>
          {label}
        </button>
      ))}
    </nav>
  )
}
