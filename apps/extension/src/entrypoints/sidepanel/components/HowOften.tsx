import { dispatchSettingsMessage } from '../api'
import { settingsMessageFor } from '../settings-logic'
import { ScheduleForm } from './ScheduleForm'

export const HOW_OFTEN_HEADING = 'How often?'

/** Asked after the approval (add-ai-led-building 7.1): the existing schedule form. "Cancel" leaves it to "Run now". */
export function HowOften({ workflowId, name, onDone }: { workflowId: string; name: string; onDone: () => void }) {
  return (
    <ScheduleForm
      name={name}
      trigger={undefined}
      initial="never"
      heading={HOW_OFTEN_HEADING}
      onSave={async (cron) => {
        const reply = await dispatchSettingsMessage(settingsMessageFor({ kind: 'run-time', workflowId, cron }))
        if (reply === null) return 'The background did not answer — the schedule was not saved. Try again.'
        return reply.ok ? null : (reply.error ?? 'The schedule could not be saved.')
      }}
      onClose={onDone}
    />
  )
}
