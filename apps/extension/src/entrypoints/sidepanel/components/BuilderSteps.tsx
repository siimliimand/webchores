/**
 * The confirmed steps as the workflow will run them (add-pointing-led-steps
 * design decision 9): numbered, the steps done for each item together in one
 * block, and a mark where the next step goes. Shown above every card of the
 * session; steps can be changed and removed, and repeats ended or tried only while the
 * session waits for the next element.
 */

import { useState } from 'react'
import type { BuilderPathBlock, BuilderResultReply, BuilderSessionStatus, BuilderStepBlock, BuilderStepView } from '../../../lib/protocol'
import { siteFromInput } from '../../../lib/siteInput'
import * as api from '../api'
import {
  ADD_ROW_LABEL,
  AFTER_CONDITION_PATH_LABEL,
  AFTER_CONDITION_SKIP_LABEL,
  END_PATH_LABEL,
  FIND_PATH_ITEM_LABEL,
  OPEN_TAB_LABEL,
  OPEN_TAB_SUBMIT_LABEL,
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
  isStepBlock,
  isWaitingForElement,
  nextStepMark,
  removeQuestionLine,
  rowColumnsOf,
  savesRow,
  stepFullLine,
  trialItemLine,
  trialSummary,
} from '../builder-logic'
import { googleEnabled } from '../google-access'
import { CONNECT_EXPLAINER, WHEN_ROWS_ARE_ADDED } from '../google-logic'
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
      <ConditionChoice session={session} busy={busy} run={run} />
      <TabControls session={session} busy={busy} run={run} />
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
        <fieldset>
          <legend>The condition is met when</legend>
          <label>
            <input type="radio" name="join" checked={open.join === 'all'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ join: 'all' }))} /> all of these are met
          </label>
          <label>
            <input type="radio" name="join" checked={open.join === 'any'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ join: 'any' }))} /> any of these is met
          </label>
        </fieldset>
      )}
      <fieldset>
        <legend>When it is not met</legend>
        <label>
          <input type="radio" name="otherwise" checked={open.otherwise === 'skip'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ otherwise: 'skip' }))} /> {AFTER_CONDITION_SKIP_LABEL}
        </label>
        <label>
          <input type="radio" name="otherwise" checked={open.otherwise === 'path'} disabled={busy} onChange={() => void run(() => api.builderConditionChoice({ otherwise: 'path' }))} /> {AFTER_CONDITION_PATH_LABEL}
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
  if (!isWaitingForElement(session)) return null
  const tabs = session.tabs
  const host = form === 'address' ? hostOfAddress(text) : form === 'front' ? siteFromInput(text) : null
  const submit = (): void => {
    if (host === null) return
    // The permission prompt FIRST, before any await (it needs the live click).
    const access = api.requestBuilderSiteAccess(host)
    void access.then(() => {
      setForm('closed')
      setName('')
      setText('')
      return run(() => api.builderOpenTab(form === 'address' ? { name, url: text.trim() } : { name, site: text.trim() }))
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
          <fieldset>
            <label>
              <input type="radio" name="tab-from" checked={form === 'address'} onChange={() => setForm('address')} /> From an address
            </label>
            <label>
              <input type="radio" name="tab-from" checked={form === 'front'} onChange={() => setForm('front')} /> From the tab I am looking at
            </label>
          </fieldset>
          <label>
            {form === 'address' ? 'Address' : 'The tab’s site (see its address bar)'}
            <input type="text" className="field-input" placeholder={form === 'address' ? 'https://shop.example/prices' : 'shop.example'} value={text} onChange={(event) => setText(event.target.value)} />
          </label>
          <div className="actions">
            <button type="button" className="btn btn--primary" data-open-tab-submit disabled={busy || host === null || name.trim() === ''} onClick={submit}>
              {host !== null ? `${OPEN_TAB_SUBMIT_LABEL} (allow ${host})` : OPEN_TAB_SUBMIT_LABEL}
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
    <li className={inChange ? 'steps__row steps__row--changing' : 'steps__row'} data-step={step.id} title={step.detail !== undefined ? `${step.title}: ${step.detail}` : step.title}>
      <span className="steps__number">{step.number}</span>
      <Icon name={STEP_ICONS[step.kind]} />
      <span className="steps__text">
        <span className="steps__title">{step.title}</span>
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
          onClick={() => (step.edit === undefined ? void run(() => api.builderChangeStep(step.id)) : setOpen((was) => !was))}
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
  const endStepId = block.endStepId
  const pagesStepId = block.pagesStepId
  return (
    <li className="steps__block" data-step-block={block.repeatId} data-open={block.open ? 'true' : 'false'}>
      <p className="steps__head">
        <Icon name="repeat" />
        <span>{blockHeadline(block)}</span>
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
        </div>
      )}
      {waiting && block.open && <OpenBlockActions block={block} session={session} busy={busy} run={run} />}
    </li>
  )
}

/** What the user does with an open repeat that is about no element: try it, save a row, end it. */
function OpenBlockActions({ block, session, busy, run }: { block: BuilderStepBlock; session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const [rowOpen, setRowOpen] = useState(false)
  const [file, setFile] = useState('items.csv')
  const [address, setAddress] = useState(true)
  const [to, setTo] = useState<'csv' | 'google_sheet' | 'google_doc'>('csv')
  const columns = rowColumnsOf(block)
  const canSaveRow = !savesRow(session.stepList)
  return (
    <div className="steps__actions" data-open-repeat>
      <div className="actions">
        {canSaveRow && (
          <button type="button" className="btn btn--small" aria-expanded={rowOpen} data-add-row-toggle disabled={busy} onClick={() => setRowOpen((open) => !open)}>
            {ADD_ROW_LABEL}
          </button>
        )}
        {block.triable && !block.tried && (
          <button type="button" className="btn btn--small" data-try-repeat disabled={busy} onClick={() => void run(() => api.builderTryRepeat(block.repeatId))}>
            {TRY_REPEAT_LABEL}
          </button>
        )}
        <button type="button" className="btn btn--small" data-end-repeat disabled={busy} onClick={() => void run(api.builderEndRepeat)}>
          {END_REPEAT_LABEL}
        </button>
      </div>
      {canSaveRow && rowOpen && (
        <div className="steps__row-form" data-add-row>
          {googleEnabled() && (
            <label>
              Where the rows go
              <select className="field-input" data-row-destination value={to} onChange={(event) => setTo(event.target.value as typeof to)}>
                <option value="csv">A file in Downloads (CSV)</option>
                <option value="google_sheet">A Google Sheet</option>
                <option value="google_doc">A Google Doc</option>
              </select>
            </label>
          )}
          <label>
            {to === 'csv' ? 'File name' : 'Name of these rows'}
            <input type="text" className="field-input" value={file} onChange={(event) => setFile(event.target.value)} />
          </label>
          <label className="radio-row">
            <input type="checkbox" checked={address} onChange={(event) => setAddress(event.target.checked)} />
            <span>The address of the page</span>
          </label>
          {to !== 'csv' && (
            <p className="muted" data-google-row-note>
              {CONNECT_EXPLAINER} You choose the file on the workflow’s page after the workflow is made. {WHEN_ROWS_ARE_ADDED}
            </p>
          )}
          <p className="muted">
            {columns.length > 0
              ? `Also saved: ${columns.join(', ')}.`
              : 'Nothing is read in this repeat yet, so only the address can be saved. To save other values, point at them and read them first.'}
          </p>
          <div className="actions">
            <button type="button" className="btn btn--primary btn--small" disabled={busy || file.trim() === '' || (!address && columns.length === 0)} onClick={() => void run(() => api.builderAddRow(file.trim(), address, to === 'csv' ? undefined : to))}>
              Add the row
            </button>
          </div>
        </div>
      )}
      {block.triable && !block.tried && <p className="muted">{TRY_RECOMMENDATION}</p>}
    </div>
  )
}
