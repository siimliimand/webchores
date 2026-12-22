/**
 * The repair as the AI leads it (add-ai-led-building 7.3): "Fix it" starts with
 * the stored AI and no notes, the fix is one question, and "No" opens the help
 * card. What may apply itself is unchanged: "Yes" leads to the approval when
 * the rules ask for one.
 */

import { useState, type ReactNode } from 'react'

export const LED_REPAIR_SHOW = 'Show it myself'

export interface LedRepairProps {
  pane: 'idle' | 'thinking' | 'questions' | 'proposing'
  /** The step that no longer works, in plain words. */
  broken: string
  question: string
  questions: readonly string[]
  /** The text about what is sent, while it still has to be agreed to. */
  disclosure: readonly string[] | null
  details: ReactNode
  busy: boolean
  onAgree: () => void
  onYes: () => void
  /** The user's words about what is wrong; empty asks for another try. */
  onSend: (words: string) => void
  onAnswer: (words: string) => void
  onShow: () => void
  onBack: () => void
}

export function LedRepair({ pane, broken, question, questions, disclosure, details, busy, onAgree, onYes, onSend, onAnswer, onShow, onBack }: LedRepairProps) {
  const [no, setNo] = useState(false)
  const [words, setWords] = useState('')
  const show = (
    <button type="button" className="btn" data-repair-show disabled={busy} onClick={onShow}>
      {LED_REPAIR_SHOW}
    </button>
  )
  const box = (
    <textarea className="field-input builder-goal-input" data-repair-words aria-label="What you want" rows={3} value={words} onChange={(event) => setWords(event.target.value)} />
  )
  let card: ReactNode
  if (disclosure !== null) {
    card = (
      <>
        {disclosure.map((line) => (
          <p key={line}>{line}</p>
        ))}
        <div className="actions">
          <button type="button" className="btn btn--primary" data-repair-agree disabled={busy} onClick={onAgree}>
            Go on
          </button>
        </div>
      </>
    )
  } else if (pane === 'thinking' || (pane === 'idle' && busy)) {
    card = <p role="status">I am looking at the page…</p>
  } else if (pane === 'proposing' && !no) {
    card = (
      <>
        <h2 className="section-title">{question}</h2>
        <div className="actions">
          <button type="button" className="btn btn--primary" data-repair-yes disabled={busy} onClick={onYes}>
            Yes
          </button>
          <button type="button" className="btn" data-repair-no disabled={busy} onClick={() => setNo(true)}>
            No
          </button>
        </div>
      </>
    )
  } else {
    // "No", a question of the AI, or no fix found: words, showing it, or both.
    const asked = pane === 'questions'
    card = (
      <>
        <h2 className="section-title">
          {asked ? questions.join(' ') : pane === 'proposing' ? 'What should be different?' : "I could not fix it. Show me the step, or tell me what to do."}
        </h2>
        {box}
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            data-repair-send
            disabled={busy || words.trim() === ''}
            onClick={() => {
              if (asked) onAnswer(words.trim())
              else onSend(words.trim())
              setWords('')
              setNo(false)
            }}
          >
            Send
          </button>
          {show}
        </div>
        <p className="muted">Your run keeps waiting meanwhile.</p>
      </>
    )
  }
  return (
    <section className="drafting" aria-label="Fix a step">
      <button type="button" className="btn btn--link" onClick={onBack}>
        ← Back
      </button>
      <p data-repair-broken>{broken}</p>
      <div className="card">{card}</div>
      {details !== null && (
        <details className="drafting-sent">
          <summary>Details</summary>
          {details}
        </details>
      )}
    </section>
  )
}
