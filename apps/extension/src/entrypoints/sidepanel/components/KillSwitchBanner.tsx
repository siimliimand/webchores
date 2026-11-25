/**
 * Kill-switch banner (task 4.12): shown while the device is on hold
 * (`snapshot.held`). Nothing starts until the user releases; the Release
 * button sends `release-kill-switch` (App owns the send + refresh).
 */

export function KillSwitchBanner({ onRelease }: { onRelease: () => void }) {
  return (
    <section className="banner banner--hold" role="alert">
      <div>
        <strong>Runs are on hold.</strong>
        <p className="muted">Nothing will start until you release the hold. Waiting runs keep their tabs.</p>
      </div>
      <button type="button" className="btn btn--release" onClick={onRelease}>
        Release
      </button>
    </section>
  )
}
