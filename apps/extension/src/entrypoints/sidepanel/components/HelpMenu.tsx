/**
 * The header's Help control (task 2.1 of add-onboarding, design decision 4
 * "Help reopens everything"): one link-style button next to the panel
 * title. App owns the routing — the callback opens the onboarding guide
 * from its FIRST card (spec "Skipped and reopened"), never on a focused
 * card. This module stays free of `#imports` / api.ts on purpose: a button
 * with a callback renders in any test harness (the ExportControl.tsx
 * precedent), and it ships in ALL builds (STORE_THIN included).
 */

export interface HelpMenuProps {
  /** Opens the guide (App routes to the onboarding screen). */
  onOpenHelp: () => void
}

export function HelpMenu({ onOpenHelp }: HelpMenuProps) {
  return (
    <button type="button" className="btn btn--link" onClick={onOpenHelp} aria-label="Help">
      Help
    </button>
  )
}
