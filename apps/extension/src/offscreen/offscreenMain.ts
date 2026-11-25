/**
 * The offscreen document's main (task 4.10).
 *
 * Always: the file-saver bridge (blob URLs for captured download bytes,
 * design.md decision 11 — service workers cannot create them).
 *
 * When the OFFSCREEN_HOST build flag is on (decision 5: service-worker host
 * first, offscreen document behind a flag), it additionally boots the
 * experimental runner host over the messaging bridge
 * (`host/offscreenBootstrap.ts`). The dynamic import sits behind the
 * compile-time define so the DEFAULT build dead-code-eliminates it and the
 * bootstrap never lands in any bundle.
 *
 * The entrypoint (`entrypoints/offscreen/main.ts`) passes the runtime slice;
 * this module stays importable from plain Node tests.
 */

import { startSaver, type SaverRuntime } from './saver'

declare const OFFSCREEN_HOST: boolean

export function runOffscreenMain(runtime: SaverRuntime): void {
  startSaver(runtime)
  if (typeof OFFSCREEN_HOST !== 'undefined' && OFFSCREEN_HOST) {
    void import('../host/offscreenBootstrap').then(
      (module) => module.bootOffscreenHost(),
      (error: unknown) => {
        console.error('[bwa] offscreen host bootstrap failed', error)
      },
    )
  }
}
