/**
 * The card the user works in while the session waits (add-pointing-led-steps):
 * point at one element, then choose an action for it or describe what should
 * happen. Nothing can be asked for without an element.
 */

import { useEffect, useState } from 'react'
import type { BuilderConditionIs, BuilderResultReply, BuilderSessionStatus } from '../../../lib/protocol'
import * as api from '../api'
import {
  DESCRIBE_LABEL,
  DESCRIBE_NOTE,
  DESCRIBE_SEND_LABEL,
  END_REPEAT_LABEL,
  FINISH_LABEL,
  LARGER_LABEL,
  LOOSE_CONTINUE_LABEL,
  LOOSE_GO_BACK_LABEL,
  MOVED_CONTINUE_LABEL,
  MOVED_GO_BACK_LABEL,
  POINT_FIRST_HEADING,
  POINT_HINT,
  POINT_NEXT_HEADING,
  POINT_OTHER_TAB_LABEL,
  POINT_PAUSED_HEADING,
  POINT_PAUSED_HINT,
  POINT_PAUSE_LABEL,
  POINT_RESUME_LABEL,
  SMALLER_LABEL,
  TRY_REPEAT_LABEL,
  movedNotice,
  pickActionsFor,
  pickedGroupChoiceView,
  pickedLine,
  suggestedValueName,
  type PickActionView,
} from '../builder-logic'
import type { RunBuilderAction } from './BuilderSteps'

const COMPARISON_CHOICES: Array<[BuilderConditionIs, string]> = [
  ['contains', 'contains'],
  ['not_contains', 'does not contain'],
  ['equals', 'equals'],
  ['not_equals', 'does not equal'],
  ['less', 'is less than'],
  ['less_or_equal', 'is at most'],
  ['greater', 'is more than'],
  ['greater_or_equal', 'is at least'],
  ['empty', 'is empty'],
  ['not_empty', 'is not empty'],
]

export function BuilderPointing({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const moved = movedNotice(session)
  const picked = session.status === 'pick' ? session.picked : null
  const pointing = session.status === 'pick'
  const heading = moved !== null ? 'The page has changed' : picked !== null ? 'What should happen with it?' : !pointing ? POINT_PAUSED_HEADING : session.stepList.length === 0 ? POINT_FIRST_HEADING : POINT_NEXT_HEADING
  return (
    <div className="card builder-pick" data-pointing={pointing ? 'on' : 'paused'}>
      <h2 className="section-title">{heading}</h2>
      {session.changeRequest !== undefined && (
        <p className="muted" data-change-request>
          Your change: “{session.changeRequest}”
        </p>
      )}

      {moved !== null ? (
        <div className="notice notice--warn" role="alert" data-moved-notice>
          <p>{moved}</p>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void run(() => api.builderPickStart(false, 'go-back'))}>
              {MOVED_GO_BACK_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderPickStart(false, 'continue'))}>
              {MOVED_CONTINUE_LABEL}
            </button>
          </div>
        </div>
      ) : picked !== null ? (
        <PickedElement session={session} busy={busy} run={run} />
      ) : (
        <>
          <p className="muted">{pointing ? POINT_HINT : POINT_PAUSED_HINT}</p>
          <div className="actions">
            {pointing ? (
              <>
                <button type="button" className="btn" data-pause-pointing onClick={() => void run(api.builderPickStop)} disabled={busy}>
                  {POINT_PAUSE_LABEL}
                </button>
                <button type="button" className="btn btn--link" data-point-other-tab onClick={() => void run(() => api.builderPickStart())} disabled={busy}>
                  {POINT_OTHER_TAB_LABEL}
                </button>
              </>
            ) : (
              <button type="button" className="btn btn--primary" data-resume-pointing onClick={() => void run(() => api.builderPickStart())} disabled={busy}>
                {POINT_RESUME_LABEL}
              </button>
            )}
          </div>
        </>
      )}

      {session.stepList.length > 0 && picked === null && moved === null && (
        <div className="builder-finish">
          <LooseEnds session={session} busy={busy} run={run} />
          <div className="actions">
            <button type="button" className="btn" data-finish disabled={busy} onClick={() => void run(() => api.builderFinish())}>
              {FINISH_LABEL}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** The picked element: which one exactly, then an action or a description. */
function PickedElement({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const [text, setText] = useState('')
  const question = session.captionQuestion != null
  return (
    <>
      <p className="builder-picked" data-picked-line>
        {pickedLine(session.picked)}
      </p>
      <div className="actions">
        <button type="button" className="btn btn--small" data-pick-larger disabled={busy} onClick={() => void run(() => api.builderPickResize('larger'))}>
          {LARGER_LABEL}
        </button>
        <button type="button" className="btn btn--small" data-pick-smaller disabled={busy} onClick={() => void run(() => api.builderPickResize('smaller'))}>
          {SMALLER_LABEL}
        </button>
        <button type="button" className="btn btn--small" data-point-again disabled={busy} onClick={() => void run(() => api.builderPickStart())}>
          Point again
        </button>
      </div>
      <CaptionQuestion session={session} busy={busy} run={run} />
      {!question && (
        <>
          <PickedGroupChoice session={session} busy={busy} run={run} />
          <PickedActions session={session} busy={busy} run={run} />
          <label className="builder-describe">
            Or describe it. {DESCRIBE_LABEL}
            <textarea className="field-input" rows={2} placeholder="e.g. open the latest invoice" value={text} onChange={(event) => setText(event.target.value)} />
          </label>
          <p className="muted">{DESCRIBE_NOTE}</p>
          <div className="actions">
            <button type="button" className="btn btn--primary" data-describe disabled={busy || text.trim() === ''} onClick={() => void run(() => api.builderPickChoice(text.trim()))}>
              {DESCRIBE_SEND_LABEL}
            </button>
          </div>
        </>
      )}
    </>
  )
}

/** What is still open when the user wants to finish, each with the button that settles it. */
function LooseEnds({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  // "Go back" hides the notice until the list changes.
  const ends = session.looseEnds ?? []
  const key = ends.map((end) => end.text).join('|')
  const [hidden, setHidden] = useState('')
  if (ends.length === 0 || hidden === key) return null
  return (
    <div className="notice notice--warn" role="group" aria-label="Loose ends" data-loose-ends>
      <p>Before you finish:</p>
      <ul className="builder-loose">
        {ends.map((end, index) => (
          <li key={index}>
            <span>{end.text}</span>
            {end.action === 'end' && (
              <button type="button" className="btn btn--small" data-loose-end disabled={busy} onClick={() => void run(api.builderEndRepeat)}>
                {END_REPEAT_LABEL}
              </button>
            )}
            {end.action === 'try' && (
              <button type="button" className="btn btn--small" data-loose-try disabled={busy} onClick={() => void run(() => api.builderTryRepeat(end.repeatId))}>
                {TRY_REPEAT_LABEL}
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="actions">
        <button type="button" className="btn btn--primary" disabled={busy} onClick={() => setHidden(key)}>
          {LOOSE_GO_BACK_LABEL}
        </button>
        <button type="button" className="btn" data-finish-anyway disabled={busy} onClick={() => void run(() => api.builderFinish(true))}>
          {LOOSE_CONTINUE_LABEL}
        </button>
      </div>
    </div>
  )
}

/**
 * The choice while pointing (add-point-first-building 3.4): the element alone
 * or every similar one, with their number; when the element stands alone, a
 * way to point at a second example. The page shows the outlines.
 */
function PickedGroupChoice({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: RunBuilderAction
}) {
  if (session.picked === null) return null
  const view = pickedGroupChoiceView(session.pickedGroup)
  if (view === null) {
    return (
      <div className="builder-group" data-group-choice>
        <p className="muted" role="status">
          No similar elements were found. If you meant a list, choose “Select more like this” and click one more.
        </p>
        <div className="actions">
          <button type="button" className="btn btn--small" disabled={busy} onClick={() => void run(() => api.builderPickGroup('all'))}>
            Select more like this
          </button>
        </div>
      </div>
    )
  }
  return (
    <fieldset className="drafting-standing builder-group" data-group-choice>
      <legend>This element has others like it on the page.</legend>
      <label className="radio-row">
        <input type="radio" name="builder-group" checked={!view.chosen} disabled={busy} onChange={() => void run(() => api.builderPickGroup('only'))} />
        <span>{view.onlyLabel}</span>
      </label>
      <label className="radio-row">
        <input type="radio" name="builder-group" checked={view.chosen} disabled={busy || !view.choosable} onChange={() => void run(() => api.builderPickGroup('all'))} />
        <span>{view.allLabel}</span>
      </label>
      {view.chosen && (
        <p className="muted" role="status">
          Click an element in the page to add it, or one in the group to take it out.
        </p>
      )}
      {view.blockedNote !== null && <p className="notice">{view.blockedNote}</p>}
      {view.clickNote !== null && (
        <p className="notice" role="status" data-group-click-note>
          {view.clickNote}
        </p>
      )}
    </fieldset>
  )
}

/**
 * What fits the picked element (add-point-first-building 4.2): the step is made
 * on the device and goes through the same approval and checks as the AI's.
 */
function PickedActions({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: RunBuilderAction
}) {
  const [mode, setMode] = useState<'read' | 'read-rows' | 'condition' | 'condition-more' | null>(null)
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [is, setIs] = useState<BuilderConditionIs>('contains')
  const [asNumber, setAsNumber] = useState(false)
  const picked = session.picked
  const actions = pickActionsFor(picked, session.openRepeat !== null, session.pickedGroup?.count ?? 0, session.pickedPager === true, session.openCondition?.canAddMore === true)
  const suggested = suggestedValueName(session.pickedCaption)
  useEffect(() => {
    setMode(null)
    setName(suggested)
    setText('')
  }, [picked?.id, suggested])
  if (picked === null) return null
  if (actions.length === 0) {
    return (
      <p className="muted" data-pick-actions>
        Nothing can be done with this one by itself. Describe what to do below.
      </p>
    )
  }
  const choose = (kind: PickActionView['kind']): void => {
    if (kind === 'read' || kind === 'read-rows' || kind === 'condition' || kind === 'condition-more') setMode(kind)
    else void run(() => api.builderPickAction(kind))
  }
  return (
    <div className="builder-actions" data-pick-actions>
      <p className="muted">Choose what to do with it. No AI request is sent:</p>
      <div className="actions">
        {actions.map((action) => (
          <button key={action.kind} type="button" className="btn btn--small" disabled={busy} aria-pressed={mode === action.kind} onClick={() => choose(action.kind)}>
            {action.label}
          </button>
        ))}
      </div>
      {(mode === 'read' || mode === 'read-rows') && (
        <div className="actions">
          <input type="text" className="field-input" aria-label="Name of the value" placeholder="Name, e.g. price" value={name} onChange={(event) => setName(event.target.value)} />
          <button type="button" className="btn btn--primary btn--small" disabled={busy || name.trim() === ''} onClick={() => void run(() => api.builderPickAction(mode, { name }))}>
            Read it
          </button>
        </div>
      )}
      {(mode === 'condition' || mode === 'condition-more') && (
        <div className="actions" data-condition-form>
          <select
            className="field-input"
            aria-label="Comparison"
            value={is}
            onChange={(event) => {
              const next = event.target.value as BuilderConditionIs
              setIs(next)
              if (['less', 'less_or_equal', 'greater', 'greater_or_equal'].includes(next)) setAsNumber(true)
            }}
          >
            {COMPARISON_CHOICES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {is !== 'empty' && is !== 'not_empty' && <input type="text" className="field-input" aria-label="Value the page is compared with" value={text} onChange={(event) => setText(event.target.value)} />}
          {is !== 'empty' && is !== 'not_empty' && !['contains', 'not_contains'].includes(is) && (
            <label>
              <input type="checkbox" checked={asNumber} onChange={(event) => setAsNumber(event.target.checked)} /> Compare as numbers
            </label>
          )}
          <button
            type="button"
            className="btn btn--primary btn--small"
            disabled={busy || (is !== 'empty' && is !== 'not_empty' && text.trim() === '')}
            onClick={() => void run(() => api.builderPickAction('condition', { text, is, ...(asNumber && !['contains', 'not_contains', 'empty', 'not_empty'].includes(is) ? { as: 'number' as const } : {}), ...(mode === 'condition-more' ? { more: true } : {}) }))}
          >
            {mode === 'condition-more' ? 'Add the comparison' : 'Add the condition'}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * Words and picked element disagree (add-point-first-building 5.1): the words
 * name one caption, the element sits under another. The values are shown here
 * only; they are not sent anywhere.
 */
function CaptionQuestion({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: RunBuilderAction
}) {
  const question = session.captionQuestion
  if (question === undefined || question === null) return null
  const answer = async (caption: string): Promise<BuilderResultReply | null> => {
    const reply = await api.builderPickCaption(caption)
    return reply?.ok === true ? api.builderPickChoice(question.instruction) : reply
  }
  return (
    <div className="card builder-caption-question" role="group" aria-label="Which one do you mean?" data-caption-question>
      <p>
        <strong>Which one do you mean?</strong> Your words and the element you pointed at do not name the same field.
      </p>
      <div className="actions">
        {question.options.map((option) => (
          <button key={option.caption} type="button" className="btn" disabled={busy} onClick={() => void run(() => answer(option.caption))}>
            {option.caption}: {option.value}
          </button>
        ))}
      </div>
    </div>
  )
}
