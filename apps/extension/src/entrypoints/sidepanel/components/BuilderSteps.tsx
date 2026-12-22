/**
 * The confirmed steps as the workflow will run them (add-pointing-led-steps
 * design decision 9): numbered, the steps done for each item together in one
 * block, and a mark where the next step goes. Shown above every card of the
 * session; steps can be changed and removed, and repeats ended or tried only while the
 * session waits for the next element.
 */

import { useEffect, useState } from 'react'
import type { BuilderPathBlock, BuilderResultReply, BuilderSessionStatus, BuilderStepBlock, BuilderStepView } from '../../../lib/protocol'
import { siteFromInput } from '../../../lib/siteInput'
import * as api from '../api'
import {
  AFTER_CONDITION_PATH_LABEL,
  AFTER_CONDITION_SKIP_LABEL,
  END_PATH_LABEL,
  FIND_PATH_ITEM_LABEL,
  OPEN_TAB_LABEL,
  OPEN_TAB_SUBMIT_LABEL,
  FRONT_SITE_WHY,
  frontSiteLine,
  goToTabLabel,
  hostOfAddress,
  workingInTabLine,
  pathDoesNotFitLine,
  isPathBlock,
  END_REPEAT_LABEL,
  REMOVE_NO_LABEL,
  REMOVE_STEP_LABEL,
  CHANGE_STEP_LABEL,
  COMPARISON_CHOICES,
  SAVE_CHANGE_LABEL,
  SHOW_AGAIN_LABEL,
  SHOW_AGAIN_NOTE,
  valueNameProblem,
  REMOVE_YES_LABEL,
  REOPEN_LABEL,
  TRY_AGAIN_LABEL,
  TRY_RECOMMENDATION,
  TRY_REPEAT_LABEL,
  blockHeadline,
  blockStateLabel,
  OPEN_BLOCK_NOTE,
  isStepBlock,
  isWaitingForElement,
  nextStepMark,
  removeQuestionLine,
  stepFullLine,
  TRIAL_FIX_NOTE,
  pointAgainLabel,
  trialFixes,
  TRIAL_DONE_NOTE,
  trialWentWell,
  trialItemLine,
  trialSummary,
} from '../builder-logic'
import { CHANGE_SAVING_LABEL, NOTHING_READ_NOTE, SAVE_DATA_LABEL, unsavedNote } from '../saving-logic'
import { Icon, type IconName } from './Icon'

export type RunBuilderAction = (action: () => Promise<BuilderResultReply | null>) => Promise<void>

const STEP_ICONS: Record<BuilderStepView['kind'], IconName> = {
  tab: 'open',
  open: 'open',
  click: 'pointer',
  download: 'download',
  read: 'read',
  condition: 'filter',
  comparison: 'filter',
  row: 'table',
  type: 'rename',
  choose: 'workflows',
  tick: 'check',
  wait: 'clock',
  save: 'file',
}

export function BuilderSteps({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const waiting = isWaitingForElement(session)
  const mark = nextStepMark(session)
  const list = session.stepList
  if (list.length === 0 && mark === null) return null
  const inBlock = list.some((entry) => (isStepBlock(entry) || isPathBlock(entry)) && entry.open)
  const remove = (stepId: string): void => void run(() => api.builderRemoveStep(stepId, 'ask'))
  const next = mark === null ? null : <NextMark text={mark} />
  return (
    <section className="build-steps" aria-label="Steps" data-step-list>
      <h2 className="section-title">Steps</h2>
      <ol className="steps__list">
        {list.map((entry) =>
          isPathBlock(entry) ? (
            <PathBlock key={`${entry.conditionId}:${entry.side}`} block={entry} session={session} waiting={waiting} busy={busy} run={run} onRemove={remove} next={entry.open ? next : null} />
          ) : isStepBlock(entry) ? (
            <Block key={entry.repeatId} block={entry} session={session} waiting={waiting} busy={busy} run={run} onRemove={remove} next={entry.open ? next : null} />
          ) : (
            <StepRow key={entry.id} step={entry} {...(waiting ? { onRemove: remove, run } : {})} busy={busy} session={session} />
          ),
        )}
        {!inBlock && next}
      </ol>
      <SaveDataBar session={session} busy={busy} run={run} waiting={waiting} />
      <ConditionChoice session={session} busy={busy} run={run} />
      {session.led === undefined ? (
        <TabControls session={session} busy={busy} run={run} />
      ) : (
        waiting && (
          <details data-led-more>
            <summary>More</summary>
            <TabControls session={session} busy={busy} run={run} />
          </details>
        )
      )}
      {session.removeQuestion != null && (
        <div className="notice notice--warn" role="group" aria-label="Remove steps" data-remove-question>
          <p>{removeQuestionLine(session.removeQuestion)}</p>
          <ul>
            {session.removeQuestion.steps.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void run(() => api.builderRemoveStep(session.removeQuestion?.stepId ?? '', 'yes'))}>
              {REMOVE_YES_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderRemoveStep(session.removeQuestion?.stepId ?? '', 'no'))}>
              {REMOVE_NO_LABEL}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

/** "Save data": offered as soon as a value was read, and in an open repeat also before that, with a note about what is not saved. */
function SaveDataBar({ session, busy, run, waiting }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction; waiting: boolean }) {
  const hint = session.saveHint
  if (!waiting || hint == null || session.saving != null) return null
  return (
    <div className="steps__save" data-save-data>
      <button type="button" className="btn btn--small" data-save-data-button disabled={busy} onClick={() => void run(() => api.builderSaving({ do: 'open' }))}>
        {hint.saves ? CHANGE_SAVING_LABEL : SAVE_DATA_LABEL}
      </button>
      {hint.unsaved.length > 0 && (
        <span className="muted" data-unsaved>
          {unsavedNote(hint.unsaved)}
        </span>
      )}
      {hint.unsaved.length === 0 && !hint.saves && (
        <span className="muted" data-nothing-read>
          {NOTHING_READ_NOTE}
        </span>
      )}
    </div>
  )
}

/** One path of a condition: its own block, with the button that ends it while it is open. */
function PathBlock({
  block,
  session,
  waiting,
  busy,
  run,
  onRemove,
  next,
}: {
  block: BuilderPathBlock
  session: BuilderSessionStatus
  waiting: boolean
  busy: boolean
  run: RunBuilderAction
  onRemove: (stepId: string) => void
  next: React.ReactNode
}) {
  return (
    <li className="steps__block steps__block--path" data-path-block={`${block.conditionId}:${block.side}`} data-open={block.open ? 'true' : 'false'}>
      <p className="steps__head">
        <Icon name="filter" />
        <span>{block.name}</span>
      </p>
      <ol className="steps__list" aria-label={block.name}>
        {block.steps.map((step) => (
          <StepRow key={step.id} step={step} busy={busy} session={session} {...(waiting ? { onRemove, run } : {})} />
        ))}
        {block.steps.length === 0 && !block.open && (
          <li className="steps__row steps__row--muted">
            <span className="steps__text">Nothing happens</span>
          </li>
        )}
        {next}
      </ol>
      {waiting && block.open && session.openPath?.fits === false && (
        <div className="notice notice--warn" data-path-fit>
          <p>{pathDoesNotFitLine(block.name, session.openPath.canFind === true)}</p>
          {session.openPath.canFind === true && (
            <button type="button" className="btn btn--small" data-find-path-item disabled={busy} onClick={() => void run(() => api.builderFindPathItem())}>
              {FIND_PATH_ITEM_LABEL}
            </button>
          )}
        </div>
      )}
      {waiting && block.open && (
        <p className="steps__end">
          <button type="button" className="btn btn--small" data-end-path disabled={busy} onClick={() => void run(() => api.builderEndPath())}>
            {END_PATH_LABEL}
          </button>
        </p>
      )}
    </li>
  )
}

/** After a condition is confirmed: join, and what happens when it is not met. Only while no step follows it. */
export function ConditionChoice({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const open = session.openCondition
  if (open === undefined || open === null || !open.canChange || !isWaitingForElement(session)) return null
  return (
    <section className="build-steps" aria-label="What happens when the condition is not met" data-condition-choice>
      {open.comparisons.length > 1 && (
        <fieldset className="drafting-standing">
          <legend>The condition is met when</legend>
          <label className="drafting-option">
            <input type="radio" name="join" checked={open.join === 'all'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ join: 'all' }))} />
            <span>all of these are met</span>
          </label>
          <label className="drafting-option">
            <input type="radio" name="join" checked={open.join === 'any'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ join: 'any' }))} />
            <span>any of these is met</span>
          </label>
        </fieldset>
      )}
      <fieldset className="drafting-standing">
        <legend>If the condition is not met</legend>
        <label className="drafting-option">
          <input type="radio" name="otherwise" checked={open.otherwise === 'skip'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ otherwise: 'skip' }))} />
          <span>{AFTER_CONDITION_SKIP_LABEL}</span>
        </label>
        <label className="drafting-option">
          <input type="radio" name="otherwise" checked={open.otherwise === 'path'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ otherwise: 'path' }))} />
          <span>{AFTER_CONDITION_PATH_LABEL}</span>
        </label>
      </fieldset>
    </section>
  )
}

/** Which tab is being worked in, the way to the other tabs, and "Open another tab…". Only while the session waits for an element. */
export function TabControls({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const [form, setForm] = useState<'closed' | 'address' | 'front'>('closed')
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [frontSite, setFrontSite] = useState<string | null>(null)
  useEffect(() => (form === 'front' ? api.watchFrontTabSite(setFrontSite) : undefined), [form])
  if (!isWaitingForElement(session)) return null
  const tabs = session.tabs
  const host = form === 'address' ? hostOfAddress(text) : form === 'front' ? (frontSite ?? siteFromInput(text)) : null
  const submit = (): void => {
    if (host === null) return
    // The permission prompt FIRST, before any await (it needs the live click).
    const access = api.requestBuilderSiteAccess(host)
    void access.then(() => {
      setForm('closed')
      setName('')
      setText('')
      return run(() => api.builderOpenTab(form === 'address' ? { name, url: text.trim() } : { name, site: host }))
    })
  }
  return (
    <section className="build-steps" aria-label="Tabs" data-tab-controls>
      {tabs != null && (
        <p data-active-tab>
          {workingInTabLine(tabs.active)}
          {tabs.names
            .filter((other) => other !== tabs.active)
            .map((other) => (
              <button key={other} type="button" className="btn btn--small" data-go-to-tab={other} disabled={busy} onClick={() => void run(() => api.builderGoToTab(other))}>
                {goToTabLabel(other)}
              </button>
            ))}
        </p>
      )}
      {form === 'closed' ? (
        <button type="button" className="btn btn--small" data-open-tab disabled={busy} onClick={() => setForm('address')}>
          {OPEN_TAB_LABEL}
        </button>
      ) : (
        <div data-open-tab-form>
          <label>
            Name of the tab
            <input type="text" className="field-input" placeholder="Prices" value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <fieldset className="drafting-standing">
            <label className="drafting-option">
              <input type="radio" name="tab-from" checked={form === 'address'} onChange={() => setForm('address')} />
              <span>From an address</span>
            </label>
            <label className="drafting-option">
              <input type="radio" name="tab-from" checked={form === 'front'} onChange={() => setForm('front')} />
              <span>From the tab I am looking at</span>
            </label>
          </fieldset>
          {form === 'front' && frontSite !== null ? (
            <p data-front-site>{frontSiteLine(frontSite)}</p>
          ) : (
            <label>
              {form === 'address' ? 'Address' : 'The tab’s site (see its address bar)'}
              <input type="text" className="field-input" placeholder={form === 'address' ? 'https://shop.example/prices' : 'shop.example'} value={text} onChange={(event) => setText(event.target.value)} />
            </label>
          )}
          {form === 'front' && frontSite === null && <p className="muted" data-front-why>{FRONT_SITE_WHY}</p>}
          <div className="actions">
            <button type="button" className="btn btn--primary" data-open-tab-submit disabled={busy || host === null || name.trim() === ''} onClick={submit}>
              {host !== null && !(form === 'front' && frontSite !== null) ? `${OPEN_TAB_SUBMIT_LABEL} (allow ${host})` : OPEN_TAB_SUBMIT_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setForm('closed')}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

function NextMark({ text }: { text: string }) {
  return (
    <li className="steps__row steps__row--next" aria-current="step" data-next-mark>
      <span className="steps__dot" aria-hidden="true" />
      <span className="steps__title">{text}</span>
    </li>
  )
}

function StepRow({ step, session, busy, onRemove, run }: { step: BuilderStepView; session: BuilderSessionStatus; busy: boolean; onRemove?: (stepId: string) => void; run?: RunBuilderAction }) {
  const [open, setOpen] = useState(false)
  const full = stepFullLine(step)
  const changeable = run !== undefined && (step.canChange === true || step.edit !== undefined)
  const inChange = session.change?.stepId === step.id
  return (
    <li className={inChange ? 'steps__row steps__row--changing' : 'steps__row'} data-step={step.id} {...(step.level !== undefined ? { 'data-level': step.level, style: { marginLeft: `${(step.level - 1) * 14}px` } } : {})} title={step.detail !== undefined ? `${step.title}: ${step.detail}` : step.title}>
      <span className="steps__number">{step.number}</span>
      <Icon name={STEP_ICONS[step.kind]} />
      <span className="steps__text">
        <span className="steps__title">{step.title}</span>
        {step.level !== undefined && (
          <span className="steps__detail" data-level-note>
            {`On each item inside the item above (level ${step.level})`}
          </span>
        )}
        {step.detail !== undefined && <span className="steps__detail">{step.detail}</span>}
      </span>
      {changeable && (
        <button
          type="button"
          className="steps__change"
          aria-label={`${CHANGE_STEP_LABEL}: ${full}`}
          title={CHANGE_STEP_LABEL}
          data-change-step={step.id}
          disabled={busy}
          {...(step.edit !== undefined ? { 'aria-expanded': open } : {})}
          onClick={() => (step.kind === 'row' ? void run(() => api.builderSaving({ do: 'open' })) : step.edit === undefined ? void run(() => api.builderChangeStep(step.id)) : setOpen((was) => !was))}
        >
          <Icon name="edit" />
        </button>
      )}
      {onRemove !== undefined && <RemoveButton label={`${REMOVE_STEP_LABEL}: ${full}`} busy={busy} onClick={() => onRemove(step.id)} id={step.id} />}
      {changeable && open && step.edit !== undefined && <StepEdit key={JSON.stringify(step.edit)} step={step} edit={step.edit} session={session} busy={busy} run={run} onDone={() => setOpen(false)} />}
    </li>
  )
}

/** What of a step is changed in place (no page, no AI request), and the way to another element. */
function StepEdit({ step, edit, session, busy, run, onDone }: { onDone: () => void; step: BuilderStepView; edit: NonNullable<BuilderStepView['edit']>; session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const comparison = edit.comparison
  const [text, setText] = useState(edit.name ?? edit.file ?? comparison?.value ?? '')
  const [is, setIs] = useState(comparison?.is ?? 'contains')
  const [decimal, setDecimal] = useState<'' | '.' | ','>(comparison?.decimal ?? '')
  const [error, setError] = useState<string | null>(null)
  const typed = text.trim()
  const needsText = comparison === undefined || (is !== 'empty' && is !== 'not_empty')
  const choice = COMPARISON_CHOICES.find((entry) => entry.is === is)
  // A comparison of size is about numbers; "equals" keeps what it was.
  const asNumber = choice?.number === true || (comparison?.as === 'number' && (is === 'equals' || is === 'not_equals'))
  const problem = edit.name !== undefined ? valueNameProblem(session, typed, step.id) : needsText && typed === '' ? 'Write something here.' : null
  const same = typed === (edit.name ?? edit.file ?? comparison?.value ?? '') && is === (comparison?.is ?? 'contains') && decimal === (comparison?.decimal ?? '')
  const save = async (): Promise<BuilderResultReply | null> => {
    const reply = await api.builderEditStep(
      step.id,
      edit.name !== undefined
        ? { name: typed }
        : edit.file !== undefined
          ? { file: typed }
          : { is, ...(needsText ? { text: typed } : {}), as: asNumber ? 'number' : 'text', ...(asNumber && decimal !== '' ? { decimal } : {}) },
    )
    if (reply?.ok === true) onDone()
    else setError(reply?.error ?? null)
    return reply
  }
  const problemId = `edit-problem-${step.id}`
  return (
    <form
      className="steps__edit"
      aria-label={`${CHANGE_STEP_LABEL} step ${step.number}`}
      data-edit-step={step.id}
      onSubmit={(event) => {
        event.preventDefault()
        void run(save)
      }}
    >
      {comparison !== undefined && (
        <label>
          The condition is met when the value
          <select className="field-input" value={is} onChange={(event) => setIs(event.target.value as typeof is)}>
            {COMPARISON_CHOICES.map((entry) => (
              <option key={entry.is} value={entry.is}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {needsText && (
        <label>
          {edit.name !== undefined ? 'Name of this value' : edit.file !== undefined ? 'File name' : 'The value to compare with'}
          <input type="text" className="field-input" value={text} aria-invalid={problem !== null} aria-describedby={problem !== null ? problemId : undefined} onChange={(event) => setText(event.target.value)} />
        </label>
      )}
      {asNumber && (
        <label>
          A number like 1.299 on the page
          <select className="field-input" value={decimal} onChange={(event) => setDecimal(event.target.value as typeof decimal)}>
            <option value="">is clear from the page</option>
            <option value=".">uses a decimal point (1.299)</option>
            <option value=",">uses a thousands sign (1299)</option>
          </select>
        </label>
      )}
      {(problem ?? error) !== null && (
        <p id={problemId} className="notice notice--warn" role="alert">
          {problem ?? error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn--primary btn--small" data-edit-save disabled={busy || problem !== null || same}>
          {SAVE_CHANGE_LABEL}
        </button>
        {step.canChange === true && (
          <button type="button" className="btn btn--small" data-show-again title={SHOW_AGAIN_NOTE} disabled={busy} onClick={() => void run(() => api.builderChangeStep(step.id))}>
            {SHOW_AGAIN_LABEL}
          </button>
        )}
      </div>
      {step.canChange === true && <p className="muted">{SHOW_AGAIN_NOTE}</p>}
    </form>
  )
}

function RemoveButton({ label, busy, onClick, id }: { label: string; busy: boolean; onClick: () => void; id: string }) {
  return (
    <button type="button" className="steps__remove" aria-label={label} title={REMOVE_STEP_LABEL} data-remove-step={id} disabled={busy} onClick={onClick}>
      <Icon name="close" />
    </button>
  )
}

function Block({
  block,
  session,
  waiting,
  busy,
  run,
  onRemove,
  next,
}: {
  block: BuilderStepBlock
  session: BuilderSessionStatus
  waiting: boolean
  busy: boolean
  run: RunBuilderAction
  onRemove: (stepId: string) => void
  next: React.ReactNode
}) {
  const trial = session.trial != null && session.trial.repeatId === block.repeatId ? session.trial : null
  const fixes = trial !== null ? trialFixes(trial, block.steps) : []
  const endStepId = block.endStepId
  const pagesStepId = block.pagesStepId
  return (
    <li className="steps__block" data-step-block={block.repeatId} data-open={block.open ? 'true' : 'false'}>
      <p className="steps__head">
        <Icon name="repeat" />
        <span>
          {blockHeadline(block)}
          <span className="steps__state" data-block-state>
            {!block.open && <Icon name="check" />}
            {blockStateLabel(block.open)}
          </span>
        </span>
        {waiting && pagesStepId !== undefined && <RemoveButton label={`${REMOVE_STEP_LABEL}: all result pages`} busy={busy} onClick={() => onRemove(pagesStepId)} id={pagesStepId} />}
      </p>
      <ol className="steps__list" aria-label={blockHeadline(block)}>
        {block.steps.map((step) => (
          <StepRow key={step.id} step={step} busy={busy} session={session} {...(waiting ? { onRemove, run } : {})} />
        ))}
        {next}
      </ol>
      {!block.open && (block.opensItems || endStepId !== undefined) && (
        <p className="steps__end">
          <Icon name="undo" />
          <span>{block.opensItems ? 'Then back to the list' : 'Then on after the list'}</span>
          {waiting && endStepId !== undefined && (
            <button type="button" className="btn btn--small" data-remove-step={endStepId} disabled={busy} onClick={() => onRemove(endStepId)}>
              {block.opensItems ? REOPEN_LABEL : 'Add more steps'}
            </button>
          )}
        </p>
      )}
      {block.triable && (block.tried || (waiting && !block.open)) && (
        <p className="steps__end" data-tried={block.tried ? 'true' : 'false'}>
          <Icon name={block.tried ? 'check' : 'help'} />
          <span>{block.tried ? 'Tried on other items' : 'Not tried on other items'}</span>
          {waiting && (!block.open || block.tried) && (
            <button type="button" className="btn btn--small" data-try-repeat disabled={busy} onClick={() => void run(() => api.builderTryRepeat(block.repeatId))}>
              {block.tried ? TRY_AGAIN_LABEL : TRY_REPEAT_LABEL}
            </button>
          )}
        </p>
      )}
      {trial !== null && (
        <div className="steps__trial" data-trial>
          <p>{trialSummary(trial)}</p>
          <ul>
            {trial.items.map((item) => (
              <li key={item.item}>{trialItemLine(item)}</li>
            ))}
          </ul>
          {waiting && !block.open && trialWentWell(trial) && (
            <p className="notice" data-trial-done>
              {TRIAL_DONE_NOTE}
            </p>
          )}
          {waiting && fixes.length > 0 && (
            <>
              <p className="muted">{TRIAL_FIX_NOTE}</p>
              <div className="actions">
                {fixes.map((step) => (
                  <button key={step.id} type="button" className="btn btn--small" data-point-again={step.id} title={`${stepFullLine(step)}. ${SHOW_AGAIN_NOTE}`} disabled={busy} onClick={() => void run(() => api.builderChangeStep(step.id))}>
                    {pointAgainLabel(step)}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {waiting && <RepeatPauses block={block} busy={busy} run={run} />}
      {waiting && block.open && <OpenBlockActions block={block} session={session} busy={busy} run={run} />}
    </li>
  )
}

const PAUSE_UNIT_CHOICES = ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months'] as const

/** The pause between items (and, with result pages, between pages) of a repeat: the default shown, a range the user may set. */
function RepeatPauses({ block, busy, run }: { block: BuilderStepBlock; busy: boolean; run: RunBuilderAction }) {
  const kinds: Array<'items' | 'pages'> = block.pages ? ['items', 'pages'] : ['items']
  return (
    <div className="steps__pauses" data-repeat-pauses={block.repeatId}>
      {kinds.map((which) => (
        <PauseFields key={which} which={which} block={block} busy={busy} run={run} />
      ))}
    </div>
  )
}

function PauseFields({ which, block, busy, run }: { which: 'items' | 'pages'; block: BuilderStepBlock; busy: boolean; run: RunBuilderAction }) {
  const set = block.pause?.[which]
  const fallback = which === 'items' ? { unit: 'seconds', min: 2, max: 6 } : { unit: 'seconds', min: 5, max: 15 }
  const shown = set ?? fallback
  const [min, setMin] = useState(String(shown.min))
  const [max, setMax] = useState(shown.max === undefined ? '' : String(shown.max))
  const [unit, setUnit] = useState<string>(shown.unit)
  const [problem, setProblem] = useState<string | null>(null)
  const label = which === 'items' ? 'Pause between items' : 'Pause between result pages'
  async function save(): Promise<void> {
    const low = Number(min)
    const high = max.trim() === '' ? undefined : Number(max)
    if (min.trim() === '' || !Number.isFinite(low) || (high !== undefined && !Number.isFinite(high))) {
      setProblem('Type the pause as numbers.')
      return
    }
    const reply = await run(() => api.builderRepeatPause(block.repeatId, which, { unit, min: low, ...(high !== undefined ? { max: high } : {}) }))
    void reply
    setProblem(null)
  }
  return (
    <div className="steps__pause" data-pause={which}>
      <span>{label}</span>
      <input type="number" min={0} aria-label={`${label}: lowest`} value={min} onChange={(event) => setMin(event.target.value)} disabled={busy} data-pause-min />
      <span>to</span>
      <input type="number" min={0} aria-label={`${label}: highest`} value={max} onChange={(event) => setMax(event.target.value)} disabled={busy} data-pause-max />
      <select aria-label={`${label}: unit`} value={unit} onChange={(event) => setUnit(event.target.value)} disabled={busy} data-pause-unit>
        {PAUSE_UNIT_CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {choice}
          </option>
        ))}
      </select>
      <button type="button" className="btn btn--small" disabled={busy} data-pause-save onClick={() => void save()}>
        Set
      </button>
      {set !== undefined && (
        <button type="button" className="btn btn--small" disabled={busy} data-pause-clear onClick={() => void run(() => api.builderRepeatPause(block.repeatId, which, null))}>
          Use the default
        </button>
      )}
      <span className="muted" data-pause-note>{set === undefined ? 'The default is used until you set one.' : 'Set by you.'}</span>
      {problem !== null && <span role="alert" data-pause-problem>{problem}</span>}
    </div>
  )
}

/** What the user does with an open repeat that is about no element: try it, save a row, end it. */
function OpenBlockActions({ block, busy, run }: { block: BuilderStepBlock; session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  return (
    <div className="steps__actions" data-open-repeat>
      <p className="muted" data-open-note>
        {OPEN_BLOCK_NOTE}
      </p>
      <div className="actions">
        {block.triable && !block.tried && (
          <button type="button" className="btn btn--small" data-try-repeat disabled={busy} onClick={() => void run(() => api.builderTryRepeat(block.repeatId))}>
            {TRY_REPEAT_LABEL}
          </button>
        )}
        <button type="button" className="btn btn--small" data-end-repeat disabled={busy} onClick={() => void run(api.builderEndRepeat)}>
          {END_REPEAT_LABEL}
        </button>
      </div>
      {block.triable && !block.tried && <p className="muted">{TRY_RECOMMENDATION}</p>}
    </div>
  )
}
