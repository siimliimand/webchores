/**
 * When a workflow runs by itself (decision 034): never, or every day, week
 * or month at a time. A direct setting on the workflow's row — no AI.
 */

import { useState } from 'react'
import type { ScheduleTrigger } from '@bwa/workflow-schema'
import { LAST_MONTH_DAY, WEEKDAYS, choiceOf, cronOf, type ScheduleChoice } from '../../../lib/scheduleChoice'

export interface ScheduleFormProps {
  name: string
  trigger: ScheduleTrigger | undefined
  /** The longest single pause of the workflow's repeats, in seconds (0: none). */
  longestPauseSeconds?: number
  /** Resolves to the refusal, or null once saved. */
  onSave: (cron: string | null) => Promise<string | null>
  onClose: () => void
  /** In place of "When should … run?". */
  heading?: string
  /** What the first choice is when the workflow has no schedule. */
  initial?: ScheduleChoice['every']
}

const EVERY: Array<{ value: ScheduleChoice['every']; label: string }> = [
  { value: 'never', label: 'Only when I press “Run now”' },
  { value: 'day', label: 'Every day' },
  { value: 'week', label: 'Every week' },
  { value: 'month', label: 'Every month' },
]

/** The shortest time between two runs of a setting (a month counts as its shortest, 28 days). */
export function intervalSeconds(every: ScheduleChoice['every']): number {
  return every === 'day' ? 86_400 : every === 'week' ? 7 * 86_400 : every === 'month' ? 28 * 86_400 : Number.POSITIVE_INFINITY
}

function pauseLength(seconds: number): string {
  if (seconds >= 86_400) return `${Math.round(seconds / 86_400)} day(s)`
  if (seconds >= 3_600) return `${Math.round(seconds / 3_600)} hour(s)`
  return `${Math.round(seconds / 60)} minute(s)`
}

export function pauseWarning(seconds: number, every: ScheduleChoice['every']): string {
  const word = every === 'day' ? 'day' : every === 'week' ? 'week' : 'month'
  return `This workflow can pause for ${pauseLength(seconds)} between items, which is longer than one ${word}. A run that is still going when the next one is due makes that one be skipped, and the panel says which run it waited for.`
}

export function ScheduleForm({ name, trigger, longestPauseSeconds = 0, onSave, onClose, heading, initial }: ScheduleFormProps) {
  const current = choiceOf(trigger)
  const [every, setEvery] = useState<ScheduleChoice['every']>(initial ?? current?.every ?? 'month')
  const [time, setTime] = useState(current !== null && current.every !== 'never' ? current.time : '09:00')
  const [weekday, setWeekday] = useState(current?.every === 'week' ? current.weekday : 1)
  const [day, setDay] = useState(current?.every === 'month' ? current.day : 1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const cron =
    every === 'never' ? null : cronOf(every === 'day' ? { every, time } : every === 'week' ? { every, time, weekday } : { every, time, day })
  const ownWindow = trigger?.lateRunDays !== undefined || trigger?.lateRunHours !== undefined
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const movesZone = trigger !== undefined && trigger.timezone !== zone
  const incomplete = every !== 'never' && cron === null

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const refusal = await onSave(cron)
    setBusy(false)
    if (refusal === null) onClose()
    else setError(refusal)
  }

  return (
    <div className="on-demand-form card schedule-form" aria-label={`When ${name} runs`}>
      <h3 className="section-title">{heading ?? `When should “${name}” run?`}</h3>
      {current === null && <p className="notice notice--warn">It has its own schedule ({trigger?.cron}), which this form cannot show. Saving replaces it.</p>}
      <div className="on-demand-fields">
        <label className="on-demand-field">
          <span>Run</span>
          <select className="field-input" value={every} onChange={(event) => setEvery(event.target.value as ScheduleChoice['every'])}>
            {EVERY.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {every === 'week' && (
          <label className="on-demand-field">
            <span>Day of the week</span>
            <select className="field-input" value={weekday} onChange={(event) => setWeekday(Number(event.target.value))}>
              {WEEKDAYS.map((label, value) => (
                <option key={label} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {every === 'month' && (
          <label className="on-demand-field">
            <span>Day of the month</span>
            <select className="field-input" value={day} onChange={(event) => setDay(Number(event.target.value))}>
              {Array.from({ length: LAST_MONTH_DAY }, (_, index) => index + 1).map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        )}
        {every !== 'never' && (
          <label className="on-demand-field">
            <span>Time</span>
            <input className="field-input" type="time" value={time} onChange={(event) => setTime(event.target.value)} />
          </label>
        )}
      </div>
      {every !== 'never' && (
        <p className="muted">
          Your computer must be on, with Chrome open.
          {!ownWindow && ' If it was off, the missed run starts when you return: until the next one is due, and at most 7 days late.'}
          {movesZone && ` The time is in your computer’s timezone (${zone}); until now it was in ${trigger.timezone}.`}
        </p>
      )}
      {every !== 'never' && longestPauseSeconds > intervalSeconds(every) && (
        <p className="notice notice--warn" data-pause-warning role="status">
          {pauseWarning(longestPauseSeconds, every)}
        </p>
      )}
      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="button" className="btn btn--primary" disabled={busy || incomplete} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}
