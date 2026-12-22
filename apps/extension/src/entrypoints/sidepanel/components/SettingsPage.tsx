/** Everything that is not a workflow or a run, one click each (decision 035). */

import type { DeliveryStatus } from '../../../lib/protocol'
import { accountNeedsLook } from '../page-logic'
import { AdvancedAi } from './AdvancedAi'
import { LedSwitch } from './LedSwitch'
import { GoogleSection } from './GoogleSection'
import { Menu, MenuRow } from './Menu'

declare const STORE_THIN: boolean

export interface SettingsPageProps {
  deliveryStatus: DeliveryStatus | null
  onOpenAccount: () => void
  onOpenFiles: () => void
  /** Absent in the store build, which has no recorder. */
  onOpenRecordings?: () => void
  onOpenGuide: () => void
}

export function SettingsPage({ deliveryStatus, onOpenAccount, onOpenFiles, onOpenRecordings, onOpenGuide }: SettingsPageProps) {
  const needsLook = accountNeedsLook(deliveryStatus)
  return (
    <>
      <Menu>
        <MenuRow
          icon="account"
          label="Account"
          hint={needsLook ? 'Something needs a look' : deliveryStatus?.paired === true ? 'This computer is connected' : 'Optional: emails, backup and your plan'}
          mark={needsLook}
          onClick={onOpenAccount}
        />
        <MenuRow icon="file" label="Workflow files" hint="Add a workflow from a file, or save yours to one" onClick={onOpenFiles} />
        {onOpenRecordings !== undefined && (
          <MenuRow icon="record" label="Recordings" hint="What was recorded while you built your workflows" onClick={onOpenRecordings} />
        )}
      </Menu>
      <GoogleSection />
      {!STORE_THIN && <AdvancedAi />}
      {!STORE_THIN && <LedSwitch />}
      <Menu>
        <MenuRow icon="help" label="How WebChores works" hint="The short guide from your first visit" onClick={onOpenGuide} />
      </Menu>
    </>
  )
}
