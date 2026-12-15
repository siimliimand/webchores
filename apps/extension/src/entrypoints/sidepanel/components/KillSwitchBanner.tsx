/**
 * Kill-switch banner (task 4.12): shown while the device is on hold
 * (`snapshot.held`). Nothing starts until the user resumes; the Resume
 * button sends `release-kill-switch` (App owns the send + refresh).
 */

export function KillSwitchBanner({ onRelease }: { onRelease: () => void }) {
  return (
    <section className="banner banner--hold" role="alert">
      <div>
        <strong>Everything is stopped.</strong>
        <p className="muted">No workflow runs until you resume. Waiting runs keep their tabs.</p>
      </div>
      <button type="button" className="btn btn--release" onClick={onRelease}>
        Resume
      </button>
    </section>
  )
}
