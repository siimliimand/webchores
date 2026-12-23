/**
 * The card of a session the AI leads (add-ai-led-building): one question for
 * each step, "Yes" or "No", and the help card for everything else. It asks
 * only what a person can answer by looking at the page.
 */

import { useState, type ReactNode } from 'react'
import type { BuilderSessionStatus } from '../../../lib/protocol'
import * as api from '../api'
import { FINISH_LABEL } from '../builder-logic'
import { finishBuilding } from './BuilderPointing'
import type { RunBuilderAction } from './BuilderSteps'

type Led = NonNullable<BuilderSessionStatus['led']>

export const LED_WORKING = 'I am looking at the page…'
export const LED_LOOKING = 'I am looking at other items to see what they say. Nothing is added.'
export const LED_SHOW_ME = 'Let me show you'
export const LED_UNDO = 'Undo'
export const LED_HINT = 'Click the right place on the page, or write what you want, or both.'
export const LED_USE_PAGE = 'Let me use the page'
export const LED_GO_ON = 'Let the AI go on'
export const LED_STOP = 'Stop'
export const LED_STOPPING = 'Stopping…'
export const LED_ONLY_THIS = 'Only this one'
export const LED_SENT_NOTE = 'That step sent something to the site. Taking it back does not undo that.'
/** Lines of what the AI did that are shown without opening the list. */
const DONE_SHOWN = 6

/**
 * Halts the AI. It is never disabled by another call in progress: the call it
 * stops is exactly the one that keeps the panel busy.
 */
function StopButton({ run }: { run: RunBuilderAction }) {
  const [stopping, setStopping] = useState(false)
  return (
    <button
      type="button"
      className="btn btn--primary"
      data-led-stop
      disabled={stopping}
      onClick={() => {
        setStopping(true)
        void run(api.builderStop).finally(() => setStopping(false))
      }}
    >
      {stopping ? LED_STOPPING : LED_STOP}
    </button>
  )
}

/** What the AI did, oldest first. */
function DoneList({ done }: { done: NonNullable<Led['done']> }) {
  const line = (entry: (typeof done)[number], index: number) => (
    <li key={index} className={entry.changed === true ? 'notice notice--warn' : entry.tried === true ? 'muted' : undefined}>
      {entry.line}
    </li>
  )
  const earlier = done.slice(0, -DONE_SHOWN)
  return (
    <div data-led-done>
      {earlier.length > 0 && (
        <details>
          <summary>Earlier ({earlier.length})</summary>
          <ul>{earlier.map(line)}</ul>
        </details>
      )}
      <ul>{done.slice(-DONE_SHOWN).map(line)}</ul>
    </div>
  )
}

export function ledHelpHeading(help: Led['help'], noes: number): string {
  if (help?.items === true) return 'Please click two of the items on the page'
  if (noes >= 2) return 'Please click the right place on the page'
  switch (help?.reason) {
    case 'stopped':
      return 'Stopped. What should happen next?'
    case 'no':
      return 'What should be different?'
    case 'stuck':
      return help.looked === undefined ? 'I am not sure how to go on. Show me, or tell me what to do.' : `I can't find ${help.looked}. Show me where it is, or tell me what to do.`
    case 'take-over':
      return 'Show me the next step'
    case 'undo':
      return 'What was wrong with that step?'
    case 'change':
      return 'What should this step be?'
    case 'missing':
      return 'What is missing?'
    default:
      return 'What should happen next?'
  }
}

/** Which of the texts found count: the AI's are ticked, the user's ticks decide. */
function LedChoice({ led, busy, run, last }: { led: Led; busy: boolean; run: RunBuilderAction; last: ReactNode }) {
  const choice = led.choice as NonNullable<Led['choice']>
  const [ticked, setTicked] = useState(() => choice.texts.filter((entry) => entry.ticked).map((entry) => entry.text))
  return (
    <div className="card builder-proposal" data-led-question data-led-choice>
      {last}
      <h2 className="section-title">{led.question}</h2>
      <p className="muted">I ticked what I think fits. Change it if I am wrong.</p>
      {choice.texts.map((entry) => (
        <label key={entry.text} className="drafting-option">
          <input
            type="checkbox"
            checked={ticked.includes(entry.text)}
            disabled={busy}
            onChange={(event) => setTicked(event.target.checked ? [...ticked, entry.text] : ticked.filter((text) => text !== entry.text))}
          />{' '}
          {entry.text} <span className="muted">({entry.count})</span>
        </label>
      ))}
      <p className="muted">
        I looked at {choice.looked} {choice.looked === 1 ? 'item' : 'items'}.
        {choice.without > 0 && ` ${choice.without} of them ${choice.without === 1 ? 'does' : 'do'} not say it and will be left out.`}
      </p>
      <div className="actions">
        <button type="button" className="btn btn--primary" data-led-yes disabled={busy || ticked.length === 0} onClick={() => void run(() => api.builderApproveStep(undefined, undefined, ticked))}>
          Only these
        </button>
        <button type="button" className="btn" data-led-no disabled={busy} onClick={() => void run(() => api.builderRejectStep())}>
          Something is wrong
        </button>
      </div>
    </div>
  )
}

export function LedCard({ session, busy, run }: { session: BuilderSessionStatus; busy: boolean; run: RunBuilderAction }) {
  const [words, setWords] = useState('')
  const led = session.led as Led
  const proposal = session.proposal
  // While the AI works, a click on these waits until what runs has ended; "Stop" is the way to halt it.
  const last = (
    <>
      {led.done !== undefined && led.done.length > 0 && <DoneList done={led.done} />}
      {led.last !== null && (
        <p className="muted" data-led-last>
          Done: {led.last.line}{' '}
          <button type="button" className="btn btn--link" data-led-undo disabled={busy || session.status === 'running'} onClick={() => void run(() => api.builderLed('undo'))}>
            {LED_UNDO}
          </button>
          {led.onlyThisOne === true && (
            <button type="button" className="btn btn--link" data-led-only-this-one disabled={busy || session.status === 'running'} onClick={() => void run(() => api.builderLed('only-this-one'))}>
              {LED_ONLY_THIS}
            </button>
          )}
        </p>
      )}
      {led.last?.sent === true && <p className="notice notice--warn">{LED_SENT_NOTE}</p>}
    </>
  )
  const showMe = (
    <button type="button" className="btn btn--link" data-led-show-me disabled={busy || session.status === 'running'} onClick={() => void run(() => api.builderLed('show-me'))}>
      {LED_SHOW_ME}
    </button>
  )

  if (session.status === 'approval' && led.question !== null) {
    if (led.ask === 'finished') {
      return (
        <div className="card builder-proposal" data-led-question data-led-finished>
          {last}
          <h2 className="section-title">{led.question}</h2>
          <div className="actions">
            <button type="button" className="btn btn--primary" data-led-finish disabled={busy} onClick={() => void run(finishBuilding(session, true))}>
              {FINISH_LABEL}
            </button>
            <button type="button" className="btn" data-led-no disabled={busy} onClick={() => void run(() => api.builderRejectStep())}>
              Something is missing
            </button>
          </div>
        </div>
      )
    }
    if (led.ask === 'onlyWhen' && led.choice !== undefined) return <LedChoice key={led.choice.texts.map((entry) => entry.text).join('|')} led={led} busy={busy} run={run} last={last} />
    if (led.ask === 'pay') {
      return (
        <div className="card builder-proposal" data-led-question data-led-pay>
          {last}
          <h2 className="section-title">{led.question}</h2>
          {led.say !== '' && <p className="muted">{led.say}</p>}
          <div className="actions">
            <button type="button" className="btn btn--primary" data-led-yes disabled={busy} onClick={() => void run(() => api.builderApproveStep())}>
              Yes, press it
            </button>
            <button type="button" className="btn" data-led-no disabled={busy} onClick={() => void run(() => api.builderRejectStep())}>
              No
            </button>
          </div>
        </div>
      )
    }
    // Every item or only this one: the other choice than the AI's (spec "Repeating for every item is the user's choice").
    const repeatable = proposal !== null && (proposal.kind === 'click' || proposal.kind === 'download')
    const onlyThis = repeatable && proposal.each !== undefined
    const all = repeatable && proposal.each === undefined ? proposal.similar : undefined
    const approve = (each?: boolean) => () => {
      // Chrome asks for the site or for downloads only inside a click, so the request comes first.
      const access =
        proposal?.leavesTo !== undefined
          ? api.requestBuilderSiteAccess(proposal.leavesTo)
          : (proposal?.kind === 'download' || proposal?.kind === 'save_page') && session.needsDownloads === true
            ? api.requestDownloadsAccess()
            : Promise.resolve(true)
      void run(async () => {
        await access
        return each === undefined ? api.builderApproveStep() : api.builderApproveStep(undefined, each)
      })
    }
    return (
      <div className="card builder-proposal" data-led-question>
        {last}
        <h2 className="section-title">{led.question}</h2>
        {led.say !== '' && <p className="muted">{led.say}</p>}
        {proposal?.leavesTo !== undefined && <p className="notice">This opens another site: {proposal.leavesTo}</p>}
        <div className="actions">
          <button type="button" className="btn btn--primary" data-led-yes disabled={busy} onClick={approve()}>
            Yes
          </button>
          <button type="button" className="btn" data-led-no disabled={busy} onClick={() => void run(() => api.builderRejectStep())}>
            {led.ask === 'nextPages' ? 'Only this page' : 'No'}
          </button>
          {onlyThis && (
            <button type="button" className="btn" data-led-only-this disabled={busy} onClick={approve(false)}>
              Only this one
            </button>
          )}
          {all !== undefined && (
            <button type="button" className="btn" data-led-all disabled={busy} onClick={approve(true)}>
              All {all.count} items
            </button>
          )}
          {showMe}
        </div>
      </div>
    )
  }

  // Only a step whose check failed is asked about again (design decision 2).
  const result = session.status === 'confirm' ? session.stepResult : null
  if (result !== null) {
    const found = result.checks.locatorUnique && result.checks.noOpenEffectQuestion
    return (
      <div className="card builder-confirm" data-led-failed>
        {last}
        <h2 className="section-title">{found ? 'Did this work?' : "I can't find that place again. Please click it on the page."}</h2>
        <p className="muted">{result.resultLine}</p>
        {found && !result.checks.expectedMet && <p className="notice notice--warn">The page does not show what I expected.</p>}
        <div className="actions">
          {found && (
            <button type="button" className="btn btn--primary" data-led-yes disabled={busy} onClick={() => void run(() => api.builderConfirmStep(true))}>
              Yes
            </button>
          )}
          <button type="button" className="btn" data-led-no disabled={busy} onClick={() => void run(() => api.builderRejectStep())}>
            {found ? 'No' : 'Show the place'}
          </button>
          {showMe}
        </div>
      </div>
    )
  }

  if (session.status !== 'pick' && session.status !== 'next-step') {
    return (
      <div className="card" data-led-working role="status">
        {last}
        <p>{led.looking === true ? LED_LOOKING : LED_WORKING}</p>
        <div className="actions">
          <StopButton run={run} />
          {showMe}
        </div>
      </div>
    )
  }

  const pointing = session.status === 'pick'
  const picked = pointing ? (session.picked ?? null) : null
  const send = () =>
    void run(async () => {
      const reply = await api.builderLed('send', words)
      if (reply?.ok === true) setWords('')
      return reply
    })
  return (
    <div className="card builder-pick" data-led-help data-pointing={pointing ? 'on' : 'paused'}>
      {last}
      <h2 className="section-title">{ledHelpHeading(led.help, led.noes)}</h2>
      {led.help?.reason === 'stopped' && led.help.looked !== undefined && <p data-led-stopped>{led.help.looked}</p>}
      {led.help?.tried !== undefined && (
        <p className="muted" data-led-tried>
          I tried: {led.help.tried}
        </p>
      )}
      <p className="muted">{pointing ? LED_HINT : 'Use the page as you need. Then let the AI go on, or show it the next step.'}</p>
      {picked !== null && (
        <p className="notice" data-led-picked>
          You are pointing at “{picked.name}”.
        </p>
      )}
      <textarea className="field-input builder-goal-input" data-led-words aria-label="What you want" rows={3} value={words} onChange={(event) => setWords(event.target.value)} />
      <div className="actions">
        <button type="button" className="btn btn--primary" data-led-send disabled={busy || (words.trim() === '' && picked === null)} onClick={send}>
          Send
        </button>
        {pointing ? (
          <button type="button" className="btn" data-led-use-page disabled={busy} onClick={() => void run(api.builderPickStop)}>
            {LED_USE_PAGE}
          </button>
        ) : (
          <button type="button" className="btn" data-led-point disabled={busy} onClick={() => void run(() => api.builderPickStart())}>
            Point at the page
          </button>
        )}
        <button type="button" className="btn" data-led-go-on disabled={busy} onClick={() => void run(() => api.builderLed('go-on'))}>
          {LED_GO_ON}
        </button>
      </div>
      {session.stepCount > 0 && (
        <div className="actions">
          <button type="button" className="btn btn--link" data-led-finish disabled={busy} onClick={() => void run(finishBuilding(session))}>
            {FINISH_LABEL}
          </button>
        </div>
      )}
    </div>
  )
}
