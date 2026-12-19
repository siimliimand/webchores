/**
 * One workflow's page (decision 035): how it is doing and "Run now" on top,
 * then when it runs, then the less-used things as a menu, deletion last.
 *
 * - "When it runs" opens the ScheduleForm in place (decision 034).
 * - The success-email switch is never refused on a free plan; the plan
 *   prompt shows under it while it is on (add-billing task 4.2).
 * - Rename is a direct settings message, no AI (design decision 8).
 * - Deletion asks once more, and takes the recording and its stored values
 *   with it.
 */

import { useState } from 'react'
import { validateRenameName } from '../settings-logic'
import { planPrompt, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'
import { activeVersionOf, versionToReview, workflowState } from '../page-logic'
import { autonomyLabel, type WorkflowRow } from '../view-model'
import { FlagRunButton } from './FlagRunButton'
import { Icon } from './Icon'
import { GoogleDestinations } from './GoogleDestinations'
import { MemorySection } from './MemorySection'
import { Menu, MenuRow } from './Menu'
import { PageHead } from './PageHead'
import { ScheduleForm } from './ScheduleForm'
import { StandingAnswersForm } from './StandingAnswersForm'
import { RunButton, WorkflowRunArea, type RunControls } from './WorkflowRunArea'

export interface WorkflowDetailsProps extends RunControls {
  row: WorkflowRow
  onBack: () => void
  onApprove: (workflowId: string, version: number) => void
  /** Save when the workflow runs by itself (null = never); resolves to the refusal, or null. */
  onSetSchedule: (workflowId: string, cron: string | null) => Promise<string | null>
  onResumeSchedule: (workflowId: string) => void
  onToggleSuccessNotices: (workflowId: string, enabled: boolean) => void
  onHistory: (workflowId: string) => void
  onReadiness: (workflowId: string) => void
  onEdit: (workflowId: string) => void
  onRename: (workflowId: string, name: string) => void
  onDelete: (workflowId: string) => void
  /** Flags the last run; resolves to the error text, or null when recorded. */
  onFlagLastRun: (workflowId: string, runId: string, reason?: string) => Promise<string | null>
  planState?: PlanPanelState | null
}

/** What the autonomy level means for the user (add-ratings-and-autonomy). */
const LEVEL_WORDS: Record<number, string> = {
  0: 'you hear about every run until two have gone well',
  2: 'it has proven itself; a failed or wrong run sets it back one level',
  3: 'five clean runs in a row; you only hear about problems',
}

export function WorkflowDetails({
  row,
  onBack,
  onApprove,
  onSetSchedule,
  onResumeSchedule,
  onToggleSuccessNotices,
  onHistory,
  onReadiness,
  onEdit,
  onRename,
  onDelete,
  onFlagLastRun,
  planState = null,
  ...controls
}: WorkflowDetailsProps) {
  const [open, setOpen] = useState<'schedule' | 'rename' | 'delete' | 'standing' | null>(null)
  const [name, setName] = useState('')
  const toggle = (part: 'schedule' | 'rename' | 'delete' | 'standing'): void => setOpen(open === part ? null : part)

  const id = row.workflowId
  const state = workflowState(row)
  const active = activeVersionOf(row)
  const review = versionToReview(row)
  const noticesPrompt = planPrompt(planState, 'emailNotices')
  const validName = validateRenameName(name, row.name).ok

  return (
    <section className="workflow-details" aria-label={row.name}>
      <PageHead title={row.name} backLabel="Workflows" onBack={onBack} />

      <div className="card details-main">
        <p className={`workflow-state workflow-state--${state.tone}`}>{state.text}</p>
        {active !== null ? (
          <RunButton row={row} controls={controls} />
        ) : (
          review !== null && (
            <button type="button" className="btn btn--primary" onClick={() => onApprove(id, review)}>
              Review and approve
            </button>
          )
        )}
        <WorkflowRunArea row={row} controls={controls} />

        {active !== null && review !== null && (
          <p className="workflow-update">
            <span>A new version is ready. The one you approved stays in use until you approve this one.</span>
            <button type="button" className="btn btn--small btn--primary" onClick={() => onApprove(id, review)}>
              Review
            </button>
          </p>
        )}

        {row.schedulePaused && (
          <div className="paused-schedule" role="status">
            <p className="notice notice--warn">
              A run failed, so this workflow no longer runs by itself until you resume it. Runs you miss meanwhile are not made up for.
            </p>
            <button type="button" className="btn btn--primary" onClick={() => onResumeSchedule(id)}>
              Resume schedule
            </button>
          </div>
        )}

        <div className="last-run-line">
          <p className="last-run">
            {row.lastRun === null ? 'It has not run yet.' : `Last run: ${row.lastRun.statusLabel} · ${row.lastRun.whenLabel}.`}
            {row.lastRun?.detail !== undefined && ` ${row.lastRun.detail}`}
          </p>
          {row.lastRun?.runId !== undefined && (
            <FlagRunButton
              key={row.lastRun.runId}
              label="Was something wrong?"
              onFlag={(reason) => onFlagLastRun(id, row.lastRun?.runId ?? '', reason)}
            />
          )}
        </div>

        {row.attachmentHint !== undefined && <p className="muted">{row.attachmentHint}</p>}
      </div>

      {/* add-watch-workflows (task 3.4): read from the device's watch store. */}
      {row.watch !== undefined && (
        <div className="card watch-status" role="status">
          {row.watch.latestNewItems.length > 0 && (
            <>
              <strong>New items{row.watch.latestNewLabel !== null ? ` · ${row.watch.latestNewLabel}` : ''}</strong>
              <ul className="watch-new-items">
                {row.watch.latestNewItems.slice(0, 5).map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
              {row.watch.latestNewItems.length > 5 && <p className="muted">and {row.watch.latestNewItems.length - 5} more.</p>}
            </>
          )}
          {row.watch.baselineLabel !== null && <p className="muted">{row.watch.baselineLabel}.</p>}
          {row.watch.lastCheckLabel !== null && <p className="muted">{row.watch.lastCheckLabel}.</p>}
        </div>
      )}

      {/* add-workflow-memory (task 5.2): remembered values and collections. */}
      {active !== null && <MemorySection workflowId={id} version={active} runUnfinished={row.runNow !== undefined} />}
      {active !== null && <GoogleDestinations workflowId={id} version={active} />}

      <Menu title="When and how">
        <MenuRow
          icon="clock"
          label="Schedule"
          hint={
            active === null ? (
              'Approve the workflow first'
            ) : row.schedule !== undefined ? (
              <span data-schedule>{row.schedule.text}</span>
            ) : (
              'Off: it runs only when you start it'
            )
          }
          disabled={active === null}
          expanded={open === 'schedule'}
          onClick={() => toggle('schedule')}
        >
          {open === 'schedule' && (
            <ScheduleForm name={row.name} trigger={row.schedule?.trigger} longestPauseSeconds={row.longestPauseSeconds ?? 0} onSave={(cron) => onSetSchedule(id, cron)} onClose={() => setOpen(null)} />
          )}
        </MenuRow>
        <MenuRow
          icon="clock"
          label="When something is off"
          hint="What a run does if it finds nothing, or several things"
          expanded={open === 'standing'}
          onClick={() => toggle('standing')}
        >
          {open === 'standing' && <StandingAnswersForm workflowId={id} />}
        </MenuRow>
        <li>
          <label className="menu-row">
            <Icon name="mail" />
            <span className="menu-row-text">
              <span className="menu-row-label">Email me after every successful run</span>
              <span className="menu-row-hint">
                {planState?.paired === false
                  ? 'Emails need an account: see Settings, Account.'
                  : 'When off, only the first two send an email. Failures always do.'}
              </span>
            </span>
            <input type="checkbox" role="switch" className="switch" checked={row.successNotices} onChange={() => onToggleSuccessNotices(id, !row.successNotices)} />
          </label>
          {noticesPrompt !== null && row.successNotices && (
            <p className="notice notice--warn" role="note" data-plan-prompt="emailNotices">
              {noticesPrompt.text}
              {noticesPrompt.url !== null && (
                <>
                  {' '}
                  <a href={noticesPrompt.url} target="_blank" rel="noreferrer">
                    {UPGRADE_LINK_LABEL}
                  </a>
                </>
              )}
            </p>
          )}
        </li>
      </Menu>

      <Menu title="More">
        <MenuRow icon="edit" label="Change what it does" hint="Say in your own words what should be different" onClick={() => onEdit(id)} />
        <MenuRow icon="check" label="Checks" hint="What it must pass before it may run by itself" onClick={() => onReadiness(id)} />
        <MenuRow
          icon="history"
          label="Versions"
          hint={active === null ? 'None is in use yet' : `Version ${active} is in use. Compare, or go back to an earlier one`}
          onClick={() => onHistory(id)}
        />
        <MenuRow
          icon="rename"
          label="Rename"
          expanded={open === 'rename'}
          onClick={() => {
            setName(row.name)
            toggle('rename')
          }}
        >
          {open === 'rename' && (
            <form
              className="menu-form"
              data-rename-form
              onSubmit={(event) => {
                event.preventDefault()
                if (!validName) return
                onRename(id, name.trim())
                setOpen(null)
              }}
            >
              <input type="text" className="field-input" aria-label={`New name for ${row.name}`} value={name} onChange={(event) => setName(event.target.value)} />
              <div className="actions">
                <button type="submit" className="btn btn--primary" data-rename-save disabled={!validName}>
                  Save name
                </button>
                <button type="button" className="btn" onClick={() => setOpen(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </MenuRow>
        <MenuRow icon="trash" label="Delete" danger expanded={open === 'delete'} onClick={() => toggle('delete')}>
          {open === 'delete' && (
            <div className="menu-form">
              <p>This removes the workflow, its recording and its stored values from this computer. It cannot be undone.</p>
              <div className="actions">
                <button type="button" className="btn btn--release" onClick={() => onDelete(id)}>
                  Delete workflow
                </button>
                <button type="button" className="btn" onClick={() => setOpen(null)}>
                  Keep
                </button>
              </div>
            </div>
          )}
        </MenuRow>
      </Menu>

      {row.level !== undefined && LEVEL_WORDS[row.level] !== undefined && (
        <p className="muted details-level">
          <strong>{autonomyLabel(row.level)}:</strong> {LEVEL_WORDS[row.level]}.
        </p>
      )}
    </section>
  )
}
