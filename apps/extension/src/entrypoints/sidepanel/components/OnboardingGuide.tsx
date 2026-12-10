/**
 * The guide's thin wrapper (task 2.1 of add-onboarding) — the ONE onboarding
 * file that touches the browser: it owns the REAL permission request the
 * first-site card makes, while OnboardingView stays free of `#imports` and
 * api.ts (the seam rule that keeps the guide Node-testable; see its header).
 *
 * THE GRANT (same user-gesture rule as RecordSection.tsx's onRecord, design
 * decision 8): the card's click is the gesture, so `requestSiteAccess` does
 * zero awaits of its own — it calls `autoGrantOrRequest` (the E2E_AUTO_GRANT
 * seam, lib/e2eGrant.ts) synchronously, which under the flag resolves `true`
 * immediately and otherwise invokes `browser.permissions.request` inline.
 * Origins are the per-scheme pair from `onboardingSitePair` — NEVER the
 * `*://` scheme (agents.md finding 1); the wrapper may import
 * `onboarding/` freely because it is NOT rendered by tests.
 */

import { browser } from '#imports'
import { autoGrantOrRequest } from '../../../lib/e2eGrant'
import { onboardingSitePair } from '../../../onboarding/firstSite'
import { OnboardingView } from './OnboardingView'

export interface OnboardingGuideProps {
  /** Rides through to OnboardingView (task 2.4's refusal links set it). */
  startCard?: 'whatVersion1CanDo'
  /** Called on finish AND skip (both mark the guide seen, decision 4). */
  onDone: () => void
}

export function OnboardingGuide({ startCard, onDone }: OnboardingGuideProps) {
  const requestSiteAccess = (host: string): Promise<boolean> =>
    typeof browser.permissions?.request === 'function'
      ? // E2E auto-grant seam (lib/e2eGrant.ts), same as the record click.
        autoGrantOrRequest(
          { origins: onboardingSitePair(host), permissions: [] },
          (request) => browser.permissions.request(request as Parameters<typeof browser.permissions.request>[0]),
        )
      : // Non-extension context (no permissions API): nothing can be asked,
        // so report granted like RecordSection does — nothing runs either way
        // until a workflow for the site is approved.
        Promise.resolve(true)
  return <OnboardingView startCard={startCard} onDone={onDone} requestSiteAccess={requestSiteAccess} />
}
