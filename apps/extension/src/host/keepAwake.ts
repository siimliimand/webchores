/**
 * Keep-awake during a run (task 5.3, baseline: "The computer is kept awake
 * only during a run").
 *
 * While a run is ACTIVE the extension holds a `chrome.power` keep-awake and
 * releases it when the run ends. The dep is injected (`PowerDep`) so tests
 * assert the acquire/release call sequence against a fake, exactly like the
 * other host seams; the background wires `browser.power` with the `system`
 * level (prevents system sleep on user inactivity — it never WAKES a
 * sleeping computer, which the baseline forbids).
 *
 * IDEMPOTENCE: `chrome.power` pairs requests and releases by count — a
 * double release without a matching request is a bug, so the wrapper tracks
 * the held state and only forwards the FIRST acquire / the matching release.
 * A second acquire is a no-op (one run slot, so the host cannot legitimately
 * hold two), and a release without a held request is dropped.
 */

/** The `chrome.power` slice the host uses (injected for tests). */
export interface PowerDep {
  requestKeepAwake(): void
  releaseKeepAwake(): void
}

export interface KeepAwake {
  /** Hold the keep-awake (when a run becomes ACTIVE). Idempotent. */
  acquire(): void
  /** Release the keep-awake (when the slot frees: terminal or waiting). Idempotent. */
  release(): void
  /** Test/debug seam: whether a request is currently held. */
  isHeld(): boolean
}

/** The no-op used when no power dep is wired (tests without the seam). */
const NOOP: PowerDep = { requestKeepAwake: () => undefined, releaseKeepAwake: () => undefined }

export function createKeepAwake(power: PowerDep | undefined): KeepAwake {
  const dep = power ?? NOOP
  let held = false
  return {
    acquire(): void {
      if (held) return
      held = true
      dep.requestKeepAwake()
    },
    release(): void {
      if (!held) return
      held = false
      dep.releaseKeepAwake()
    },
    isHeld: () => held,
  }
}
