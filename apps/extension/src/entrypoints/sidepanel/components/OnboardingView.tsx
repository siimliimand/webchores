/**
 * The first-run guide (task 2.1 of add-onboarding, spec "A first-run guide
 * explains the product's limits"): five skippable cards, one at a time with
 * a "card N of M" progress line —
 *
 * 1. intro — what version 1 does and does not do;
 * 2. when it runs — only while the computer and Chrome are on, catches up
 *    later;
 * 3. the profile question (design decision 2: a QUESTION, not a detector —
 *    YES reveals the dedicated-profile advice with its four costs and the
 *    Chrome Help link, NO the normal-profile answer; NOTHING about the
 *    answer is stored — local component state only);
 * 4. the first site — the recorder-style grant ("Allow on this site"):
 *    PURE sync validation first (onboardingSiteError), then the INJECTED
 *    `requestSiteAccess`; the card reports honestly inline either way and
 *    never navigates away;
 * 5. "what version 1 can do" — the LAST card, and the direct landing card
 *    for the write-refusal links (task 2.4, `startCard`).
 *
 * Navigation: `nextLabel` advances; `skipLabel` and `finishLabel` END the
 * guide — and BOTH mark it seen (decision 4), as does the "← Back to
 * workflows" link (leaving through it counts as a skip: the guide WAS
 * shown). The only write is `markOnboardingSeen()` (onboarding/state.ts),
 * through the injected StorageDriver — MemoryDriver-safe in tests; mounting
 * any card writes nothing.
 *
 * NO-NETWORK GUARANTEE (structural — spec: "no network request is made by
 * the guide"): this file imports NEITHER `#imports` NOR `../api`. The
 * vitest config does not resolve the WXT alias, so a violation would fail
 * this component's test import outright (the ApprovalDiff/ExportControl/
 * VersionHistory seam rule); OnboardingView.test.tsx pins the runtime side
 * by stubbing fetch and walking every card. The real browser permission
 * call lives in the thin wrapper, OnboardingGuide.tsx.
 *
 * Every word the user reads comes from `onboardingCopy` — except the two
 * answer buttons of the profile question (Yes / No), which copy.ts carries
 * no labels for; they are the module constants below.
 */

import { useState } from 'react'
import { onboardingCopy as copy } from '../../../onboarding/copy'
import { restrictedSiteFor, type RestrictedSitesList } from '../../../lib/restrictedSites'
import { normalizeOnboardingHost, onboardingSiteError } from '../../../onboarding/firstSite'
import { markOnboardingSeen } from '../../../onboarding/state'

/** The guide's cards, in order. The "what version 1 can do" card is LAST. */
const CARDS = ['intro', 'whenItRuns', 'profile', 'firstSite', 'whatVersion1CanDo'] as const
type GuideCard = (typeof CARDS)[number]

/** The profile question's answer buttons (copy.ts carries no labels for them). */
const PROFILE_YES = 'Yes'
const PROFILE_NO = 'No'

export interface OnboardingViewProps {
  /**
   * Absent = start from the first card (first run and Help reopen, spec
   * "Skipped and reopened"); 'whatVersion1CanDo' = land directly on that
   * card (the refusal links' target, task 2.4).
   */
  startCard?: 'whatVersion1CanDo'
  /** Called on finish AND skip (both mark the guide seen, decision 4). */
  onDone: () => void
  /** A first run (add-ai-led-building 3.4): one card, one button. Help shows the whole guide. */
  firstRun?: boolean
  /** The store build: the first-run card does not speak of showing a chore on a website. */
  storeBuild?: boolean
  /**
   * The first-site card's grant. Absent (tests, or a wrapper that cannot
   * ask) → the button still renders and its click reports the honest error
   * that access could not be requested. The host arrives NORMALIZED
   * (normalizeOnboardingHost).
   */
  requestSiteAccess?: (host: string) => Promise<boolean>
  /**
   * The bundled restricted-site list, loaded by the wrapper at mount (the
   * view stays free of `#imports`/api). When the typed host is on it, the
   * card shows the warning BEFORE any request and the Continue click is the
   * user gesture that requests access (no awaits before the request).
   */
  restrictedSites?: RestrictedSitesList
  /** Link to our terms of service for the warning (resolved by the wrapper). */
  termsUrl?: string
  /** The AI-led building is switched on: Help says how it works and what is sent. */
  ledBuilding?: boolean
}

/** One inline message of the first-site card (the RecordSection shape). */
interface SiteMessage {
  kind: 'info' | 'error'
  text: string
}

export function OnboardingView({ startCard, onDone, requestSiteAccess, restrictedSites, termsUrl, firstRun = false, storeBuild = false, ledBuilding = false }: OnboardingViewProps) {
  const [cardIndex, setCardIndex] = useState<number>(
    startCard === 'whatVersion1CanDo' ? CARDS.indexOf('whatVersion1CanDo') : 0,
  )
  // Design decision 2: the profile answer is local state ONLY — nothing
  // about it is stored anywhere.
  const [profileAnswer, setProfileAnswer] = useState<'dedicated' | 'normal' | null>(null)
  const [siteInput, setSiteInput] = useState('')
  const [siteMessage, setSiteMessage] = useState<SiteMessage | null>(null)

  // Restricted-site warning: PURE and synchronous over the list cached at
  // mount, derived from the typed host — so by the time the user clicks, the
  // warning is already on screen and the click can request immediately.
  const siteHost = normalizeOnboardingHost(siteInput)
  const restrictedSite =
    restrictedSites !== undefined && onboardingSiteError(siteInput) === null ? restrictedSiteFor(siteHost, restrictedSites) : null

  const card: GuideCard = CARDS[cardIndex] ?? 'intro'
  const isLast = cardIndex === CARDS.length - 1

  /**
   * Ends the guide: finish, skip and Back all count (decision 4 — "marked
   * seen on finish or skip"; the guide WAS shown). onDone fires whichever
   * way the write settles, so the guide can never trap the user in it.
   */
  const endGuide = (): void => {
    void markOnboardingSeen().then(onDone, onDone)
  }

  const next = (): void => {
    setSiteMessage(null)
    setCardIndex((index) => Math.min(index + 1, CARDS.length - 1))
  }

  /**
   * The first-site click — mirrors RecordSection.tsx's onRecord: PURE sync
   * validation first, then the injected grant. No navigation away either
   * way; the card reports honestly inline.
   */
  const onAllowSite = (): void => {
    setSiteMessage(null)
    const error = onboardingSiteError(siteInput)
    if (error !== null) {
      setSiteMessage({ kind: 'error', text: error })
      return
    }
    const host = normalizeOnboardingHost(siteInput)
    if (requestSiteAccess === undefined) {
      // Honest: without the injected grant there is nothing to ask Chrome with.
      setSiteMessage({ kind: 'error', text: `Access to ${host} could not be requested — reopen the guide from Help to try again.` })
      return
    }
    void requestSiteAccess(host).then(
      (granted) => {
        if (granted !== true) {
          setSiteMessage({ kind: 'error', text: `Chrome did not grant access to ${host} — the site was not allowed.` })
          return
        }
        setSiteMessage({ kind: 'info', text: `Chrome granted access to ${host} — approve a workflow for it when you are ready.` })
      },
      (requestError: unknown) => {
        console.warn('[bwa/panel] onboarding permission request failed', requestError)
        setSiteMessage({ kind: 'error', text: 'The permission prompt failed — the site was not allowed.' })
      },
    )
  }

  if (firstRun) {
    return (
      <section className="onboarding" aria-label={copy.firstRun.title}>
        <div className="card onboarding-card">
          <h1 className="approval-title">{copy.firstRun.title}</h1>
          <p>{storeBuild ? copy.firstRun.storeBody : copy.firstRun.body}</p>
          <button type="button" className="btn btn--primary" onClick={endGuide}>
            {copy.firstRun.buttonLabel}
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="onboarding" aria-label={copy.guide.title}>
      <button type="button" className="btn btn--link" onClick={endGuide}>
        ← Back
      </button>

      <h1 className="approval-title">{copy.guide.title}</h1>
      <p className="muted" data-onboarding-progress>
        Card {cardIndex + 1} of {CARDS.length}
      </p>

      {card === 'intro' && (
        <div className="card onboarding-card">
          <h2 className="section-title">{copy.guide.intro.title}</h2>
          <p>{copy.guide.intro.readOnly}</p>
          <p>{copy.guide.intro.noPasswordsSeen}</p>
          <p>{copy.guide.intro.asksYouToSignIn}</p>
          {ledBuilding && (
            <>
              <h2 className="section-title">{copy.ledFlow.title}</h2>
              <p>{copy.ledFlow.leads}</p>
              <p>{copy.ledFlow.sent}</p>
              <p>{copy.ledFlow.tested}</p>
            </>
          )}
        </div>
      )}

      {card === 'whenItRuns' && (
        <div className="card onboarding-card">
          <h2 className="section-title">{copy.guide.whenItRuns.title}</h2>
          <p>{copy.guide.whenItRuns.onlyWhileOn}</p>
          <p>{copy.guide.whenItRuns.catchesUp}</p>
          <p>{copy.guide.whenItRuns.awaySummary}</p>
        </div>
      )}

      {card === 'profile' && (
        <div className="card onboarding-card">
          <h2 className="section-title">{copy.guide.profile.title}</h2>
          <p>{copy.profile.question}</p>
          <div className="row-actions">
            <button type="button" className="btn btn--primary btn--small" onClick={() => setProfileAnswer('dedicated')}>
              {PROFILE_YES}
            </button>
            <button type="button" className="btn btn--small" onClick={() => setProfileAnswer('normal')}>
              {PROFILE_NO}
            </button>
          </div>
          {profileAnswer === 'dedicated' && (
            <>
              <p>{copy.profile.dedicatedAnswer}</p>
              <ul className="onboarding-costs">
                <li>{copy.profile.costInstallAgain}</li>
                <li>{copy.profile.costSignInAgain}</li>
                <li>{copy.profile.costKeepWindowOpen}</li>
                <li>{copy.profile.costSingleSession}</li>
              </ul>
              <p>
                <a href={copy.profile.howToUrl} target="_blank" rel="noreferrer">
                  {copy.profile.howToLinkLabel}
                </a>
              </p>
            </>
          )}
          {/* The normal profile is what is recommended, unless the answer says otherwise. */}
          {profileAnswer !== 'dedicated' && <p>{copy.profile.normalAnswer}</p>}
        </div>
      )}

      {card === 'firstSite' && (
        <div className="card onboarding-card">
          <h2 className="section-title">{copy.guide.firstSite.title}</h2>
          <div className="row-actions onboarding-site-row">
            <input
              type="text"
              className="field-input"
              placeholder="Site, e.g. portal.supplier.example"
              aria-label="Site to allow"
              value={siteInput}
              onChange={(event) => setSiteInput(event.target.value)}
            />
            <button type="button" className="btn btn--primary btn--small" onClick={onAllowSite}>
              {restrictedSite !== null ? 'Allow anyway' : copy.firstSite.buttonLabel}
            </button>
            {restrictedSite !== null && (
              <button
                type="button"
                className="btn btn--small btn--hold"
                onClick={() => {
                  setSiteInput('')
                  setSiteMessage(null)
                }}
              >
                Cancel
              </button>
            )}
          </div>
          {restrictedSite !== null && (
            <div data-restricted-warning={restrictedSite.domain} role="alert">
              <p className="notice notice--warn">
                <strong>{restrictedSite.domain}</strong> is on this extension's list of sites whose terms restrict
                automated access — running a workflow here may break that site's rules.
                {restrictedSite.note !== undefined && <> {restrictedSite.note}</>}
              </p>
              <p className="muted">
                Source:{' '}
                <a href={restrictedSite.source} target="_blank" rel="noreferrer">
                  {restrictedSite.source}
                </a>
                {termsUrl !== undefined && (
                  <>
                    {' · '}
                    <a href={termsUrl} target="_blank" rel="noreferrer">
                      Read our terms of service
                    </a>
                  </>
                )}
              </p>
            </div>
          )}
          <p className="muted">{copy.firstSite.helperText}</p>
          {siteMessage !== null && (
            <p className={`notice notice--${siteMessage.kind === 'error' ? 'error' : 'ok'}`} role="status">
              {siteMessage.text}
            </p>
          )}
        </div>
      )}

      {card === 'whatVersion1CanDo' && (
        <div className="card onboarding-card">
          <h2 className="section-title">{copy.whatVersion1CanDo.title}</h2>
          <ul className="onboarding-costs">
            <li>{copy.whatVersion1CanDo.readsAndDownloads}</li>
            <li>{copy.whatVersion1CanDo.neverWrites}</li>
            <li>{copy.whatVersion1CanDo.oneSiteAtATime}</li>
            <li>{copy.whatVersion1CanDo.asksYouToSignIn}</li>
            <li>{copy.whatVersion1CanDo.nothingOnServers}</li>
          </ul>
        </div>
      )}

      <div className="row-actions">
        {isLast ? (
          <button type="button" className="btn btn--primary" onClick={endGuide}>
            {copy.guide.finishLabel}
          </button>
        ) : (
          <button type="button" className="btn btn--primary" onClick={next}>
            {copy.guide.nextLabel}
          </button>
        )}
        {/* Every card can be skipped (spec); skip ends the whole guide. */}
        <button type="button" className="btn" onClick={endGuide}>
          {copy.guide.skipLabel}
        </button>
      </div>
    </section>
  )
}
