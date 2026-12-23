import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Page } from 'playwright'
import ts from 'typescript'

import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'

/**
 * PICK MODE + overlay, end to end in a real headless Chromium with the REAL
 * apps/extension build loaded (add-guided-builder task 2.4, the recorder
 * spec's "Pointing at Delete" scenario): enter pick mode on the fixture
 * portal, point at a Delete button — the button is selected, the highlight
 * is visible in the overlay's closed shadow root, and NOTHING is deleted:
 * the page never receives the click.
 *
 * HOW PICK MODE IS ENTERED — the honest seam, stated plainly: the builder
 * session (task group 3) and the panel's builder view with its "point at the
 * element" button (task group 4) DO NOT EXIST YET, and the rules for this
 * task forbid wiring into entrypoints/background/protocol. So there is no
 * panel button to click: this spec loads the REAL overlay + pick-mode
 * modules (`apps/extension/src/content/overlay.ts` + `pickMode.ts`,
 * TypeScript, transpiled here with the `typescript` package the e2e
 * workspace already depends on — both modules are deliberately import-free,
 * so the transpiled CommonJS needs no bundler) into the page through
 * `page.addScriptTag`, and calls `startPickMode(...)` directly — the exact
 * call the content-script integration will make. WHAT REMAINS to integrate
 * (and is NOT covered here): a content-script entrypoint owning one overlay
 * per frame, the panel → background → content message pair that starts and
 * stops pick mode ("Stop pointing"), and the picked element's outline-id
 * mapping into the builder session.
 *
 * World caveat, recorded for the integration task: this injection runs in
 * the page's MAIN world, while a content script runs in the ISOLATED world.
 * Event interception semantics are the same for both (the DOM event
 * propagation is shared; a window-capture listener sees events before a
 * target's own listeners in either world) — the recorder's capture pair
 * already relies on it. Note the intercepted set follows the design exactly
 * (pointerdown, mousedown, click, keydown): a page `mouseup` listener would
 * still fire — there is no default action to prevent on it.
 *
 * The "page" under test is the fixture portal's public /notices page plus a
 * Delete button the SPEC injects (the fixtures package has no destructive
 * control, and this task may not edit fixture files): its click listener
 * both increments a sentinel and removes the table — a deletion this test
 * proves never happens.
 *
 * Typing note: the e2e tsconfig has no DOM lib (base is ES2022-only) and
 * this task may not edit tsconfigs, so every page-side snippet here is a
 * STRING evaluate (`page.evaluate('…')` needs no types) instead of a typed
 * callback — a `/// <reference lib="dom"/>` was probed and REJECTED: the
 * lib is program-wide and it changes portal.spec.ts's typing. The page-side
 * contract is pinned at RUNTIME by the assertions below (missing hook,
 * wrong label text, wrong ring count — every one fails loudly).
 */

/* ------------------------------------------------------------------ */
/* Loading the real modules into the page                              */
/* ------------------------------------------------------------------ */

/** apps/extension/src/content — the modules under test. */
const CONTENT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'apps',
  'extension',
  'src',
  'content',
)

/**
 * Transpiles one import-free module to CommonJS. Both modules are written
 * with ZERO imports (documented in their headers) exactly so this works
 * without a bundler: the output references only its own `exports`.
 */
function transpileToCommonJs(name: string): string {
  const source = readFileSync(path.join(CONTENT_DIR, name), 'utf8')
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText
}

/** The boot script: both modules wrapped, the test hook exposed. */
function pickModeBootScript(): string {
  const overlayJs = transpileToCommonJs('overlay.ts')
  const pickModeJs = transpileToCommonJs('pickMode.ts')
  return `
;(function () {
  var overlayExports = {};
  (function (exports) { ${overlayJs} })(overlayExports);
  var pickExports = {};
  (function (exports) { ${pickModeJs} })(pickExports);
  window.__bwaPickTest = {
    createOverlay: overlayExports.createOverlay,
    startPickMode: pickExports.startPickMode,
  };
})();
`
}

/* ------------------------------------------------------------------ */
/* Shared steps                                                        */
/* ------------------------------------------------------------------ */

/** Opens /notices, injects the destructive control (+ a no-op control and sentinels). */
async function openNoticesWithDeleteButton(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/notices`)
  await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
  await page.evaluate(`
    (() => {
      const main = window.document.querySelector('main');
      const del = window.document.createElement('button');
      del.id = 'delete-notice';
      del.type = 'button';
      del.textContent = 'Delete';
      del.addEventListener('click', () => {
        window.__deleteClicks = (window.__deleteClicks ?? 0) + 1;
        window.document.querySelector('.notices-table')?.remove();
      });
      const noop = window.document.createElement('button');
      noop.id = 'noop-control';
      noop.type = 'button';
      noop.textContent = 'No-op';
      noop.addEventListener('click', () => {
        window.__noopClicks = (window.__noopClicks ?? 0) + 1;
      });
      main?.append(del, noop);
    })()
  `)
}

/** Loads the real modules and starts pick mode with recording callbacks. */
async function startPick(page: Page): Promise<void> {
  await page.addScriptTag({ content: pickModeBootScript() })
  await page.evaluate(`
    (() => {
      const api = window.__bwaPickTest;
      if (api === undefined) throw new Error('the pick-mode test hook did not load');
      const overlay = api.createOverlay({ doc: window.document });
      window.__pickOverlay = overlay;
      window.__pickHandle = api.startPickMode({
        overlay,
        onPick: (element) => {
          window.__picked = (element.tagName + ' ' + (element.textContent ?? '').trim()).trim();
        },
        onCancel: () => {
          window.__pickCancelled = true;
        },
        onHoverChange: () => {},
      });
    })()
  `)
  // The overlay host is the arming proof (and the rAF the arming scheduled
  // has a frame to run in before the first real input event).
  await expect(page.locator('[data-bwa-overlay-host]')).toBeAttached()
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => resolve(null)))')
}

/** Arms a second pick session with a bare recorder (the restart scenarios). */
async function startPickAgain(page: Page, onCancelSetsCancelled: boolean): Promise<void> {
  await page.evaluate(`
    (() => {
      const api = window.__bwaPickTest;
      if (api === undefined) throw new Error('the pick-mode test hook vanished');
      window.__pickHandle = api.startPickMode({
        overlay: window.__pickOverlay,
        onPick: () => {},
        onCancel: () => { ${onCancelSetsCancelled ? 'window.__pickCancelled = true;' : ''} },
      });
    })()
  `)
  await expect(page.locator('[data-bwa-overlay-host]')).toBeAttached()
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => resolve(null)))')
}

/* ------------------------------------------------------------------ */
/* The assertions over the closed shadow root                          */
/* ------------------------------------------------------------------ */

/** The overlay's visible state, as this spec reads it. */
interface ShadowState {
  ringCount: number
  firstRingBorderWidth: string | null
  firstRingBorderColor: string
  labelText: string[]
  badgeText: string[]
  layerText: string
}

/** Reads the state from the overlay's CLOSED shadow root (a string evaluate). */
async function shadowState(page: Page): Promise<ShadowState> {
  return (await page.evaluate(`
    (() => {
      const overlay = window.__pickOverlay;
      const shadow = overlay === undefined ? null : overlay.debugShadowRoot();
      const rings = shadow === null ? [] : Array.from(shadow.querySelectorAll('[data-bwa-box]'));
      const labels = shadow === null ? [] : Array.from(shadow.querySelectorAll('[data-bwa-label]'));
      const badges = shadow === null ? [] : Array.from(shadow.querySelectorAll('[data-bwa-badge]'));
      const ringStyle = rings.length > 0 ? window.getComputedStyle(rings[0]) : null;
      return {
        ringCount: rings.length,
        firstRingBorderWidth: ringStyle === null ? null : ringStyle.borderWidth,
        firstRingBorderColor: ringStyle === null ? '' : ringStyle.borderTopColor,
        labelText: labels.map((label) => label.textContent ?? ''),
        badgeText: badges.map((badge) => badge.textContent ?? ''),
        layerText: shadow === null ? '' : (shadow.querySelector('[data-bwa-overlay-layer]')?.textContent ?? ''),
      };
    })()
  `)) as ShadowState
}

/** The Delete button's full identity (outerHTML, rect, computed style), as a string evaluate. */
function deleteButtonSnapshot(page: Page): Promise<{
  outerHTML: string
  rectJson: string
  borderWidth: string
  outlineWidth: string
  boxShadow: string
}> {
  return page.evaluate(`
    (() => {
      const del = window.document.getElementById('delete-notice');
      if (del === null) throw new Error('fixture broken');
      const style = window.getComputedStyle(del);
      return {
        outerHTML: del.outerHTML,
        rectJson: JSON.stringify(del.getBoundingClientRect()),
        borderWidth: style.borderWidth,
        outlineWidth: style.outlineWidth,
        boxShadow: style.boxShadow,
      };
    })()
  `) as Promise<{
    outerHTML: string
    rectJson: string
    borderWidth: string
    outlineWidth: string
    boxShadow: string
  }>
}

test.describe('extension pick mode', () => {
  test.setTimeout(120_000)

  /**
   * THE scenario (recorder spec "Pointing at Delete"): hover the Delete
   * button — the pick-hover highlight with "button Delete" shows in the
   * extension's own closed layer; click it — the page receives no click and
   * nothing is deleted; the click itself confirms the pick; Esc and stop() hand the
   * page its events back.
   */
  test('pointing at Delete selects it, the highlight shows, and nothing is deleted', async ({
    runnerExtension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const page = await runnerExtension.context.newPage()
    await openNoticesWithDeleteButton(page, origin)
    await startPick(page)

    /* ------------------------------------------------------------ */
    /* Hover: the pick-hover state, visible in the closed layer.     */
    /* ------------------------------------------------------------ */
    const deleteButton = page.getByRole('button', { name: 'Delete' })
    const box = await deleteButton.boundingBox()
    if (box === null) throw new Error('the Delete button has no bounding box')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

    // The hover label names role + accessible name (recorder spec "Hover label").
    await expect.poll(async () => (await shadowState(page)).labelText).toEqual(['button Delete'])
    // The host: fixed, pointer-transparent, closed shadow root; the ring drawn INSIDE it.
    const hostInfo = (await page.evaluate(`
      (() => {
        const host = window.document.querySelector('[data-bwa-overlay-host]');
        if (host === null) return null;
        const shadow = window.__pickOverlay === undefined ? null : window.__pickOverlay.debugShadowRoot();
        const ring = shadow === null ? null : shadow.querySelector('[data-bwa-box]');
        const hostStyle = window.getComputedStyle(host);
        return {
          position: hostStyle.position,
          pointerEvents: hostStyle.pointerEvents,
          closedRoot: host.shadowRoot === null,
          ringPointerEvents: ring === null ? null : window.getComputedStyle(ring).pointerEvents,
        };
      })()
    `)) as {
      position: string
      pointerEvents: string
      closedRoot: boolean
      ringPointerEvents: string | null
    }
    expect(hostInfo).toEqual({
      position: 'fixed',
      pointerEvents: 'none',
      closedRoot: true,
      ringPointerEvents: 'none',
    })
    const hoverState = await shadowState(page)
    expect(hoverState.ringCount).toBe(1)
    expect(hoverState.firstRingBorderWidth).toBe('2px')
    expect(hoverState.layerText).toBe('button Delete')

    /* ------------------------------------------------------------ */
    /* THE CLICK: real input events, intercepted whole.              */
    /* ------------------------------------------------------------ */
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)

    await expect.poll(() => page.evaluate('window.__deleteClicks ?? 0')).toBe(0)
    await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible() // nothing was deleted
    // The click IS the pick (the panel says "click an element"): the
    // button was selected and confirmed in one go.
    await expect.poll(() => page.evaluate('window.__picked ?? ""')).toBe('BUTTON Delete')
    // Pick mode stopped itself: the hover ring cleared, events reach the page.
    await expect.poll(async () => (await shadowState(page)).ringCount).toBe(0)
    await page.getByRole('button', { name: 'No-op' }).click() // sanity: this click lands
    await expect.poll(() => page.evaluate('window.__noopClicks ?? 0')).toBe(1)
    expect(await page.evaluate('window.__deleteClicks ?? 0')).toBe(0)

    /* ------------------------------------------------------------ */
    /* Esc: cancel, cleanup — then the page receives events again.   */
    /* ------------------------------------------------------------ */
    await startPickAgain(page, true)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate('window.__pickCancelled === true')).toBe(true)
    await page.getByRole('button', { name: 'No-op' }).click()
    await expect.poll(() => page.evaluate('window.__noopClicks ?? 0')).toBe(2)
    expect(await page.evaluate('window.__deleteClicks ?? 0')).toBe(0)

    /* ------------------------------------------------------------ */
    /* The panel's "Stop pointing" path: stop() — same guarantee.    */
    /* ------------------------------------------------------------ */
    await startPickAgain(page, false)
    await page.evaluate('window.__pickHandle?.stop()')
    await page.getByRole('button', { name: 'No-op' }).click()
    await expect.poll(() => page.evaluate('window.__noopClicks ?? 0')).toBe(3)
    // THE verdict of the whole scenario:
    expect(await page.evaluate('window.__deleteClicks ?? 0')).toBe(0)
    await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
  })

  /**
   * The overlay's other two states in a real browser, plus the real-Chrome
   * version of the "page layout unchanged" requirement: highlighting the
   * Delete button (proposal, then numbered matches) leaves the page element
   * byte-identical — computed style and rect included.
   */
  test('proposal and matches states render in the extension layer and leave the page element untouched', async ({
    runnerExtension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const page = await runnerExtension.context.newPage()
    await openNoticesWithDeleteButton(page, origin)

    const before = await deleteButtonSnapshot(page)

    await page.addScriptTag({ content: pickModeBootScript() })
    await page.evaluate(`
      (() => {
        const api = window.__bwaPickTest;
        if (api === undefined) throw new Error('the pick-mode test hook did not load');
        const overlay = api.createOverlay({ doc: window.document });
        window.__pickOverlay = overlay;
        const del = window.document.getElementById('delete-notice');
        if (del === null) throw new Error('fixture broken');
        overlay.setProposal(del, { step: 2, kind: 'click' });
        const rows = Array.from(window.document.querySelectorAll('.notices-table tbody tr')).slice(0, 3);
        overlay.setMultipleMatches(rows);
      })()
    `)

    // The rAF-driven redraw replaces the proposal with the matches state — wait for it…
    await expect.poll(async () => (await shadowState(page)).ringCount).toBe(3)
    const state = await shadowState(page)
    expect(state.firstRingBorderWidth).toBe('3px')
    expect(state.firstRingBorderColor.replace(/\s+/g, '')).toBe('rgb(180,83,9)') // amber
    expect(state.labelText).toEqual(['3 matches'])
    expect(state.badgeText).toEqual(['1', '2', '3'])

    // The page element: byte-identical after all that highlighting.
    const after = await deleteButtonSnapshot(page)
    expect(after).toEqual(before)
  })

  /**
   * A modal `<dialog>` is painted in the browser's top layer, above any
   * z-index. The highlight must still be painted over it — read from real
   * pixels, since the DOM looks the same either way.
   */
  test('the highlight shows over a modal dialog', async ({ runnerExtension, portal }) => {
    const page = await runnerExtension.context.newPage()
    await openNoticesWithDeleteButton(page, portalUrl(portal))
    await startPick(page)
    // Opened AFTER pointing started, as a page's own click or script would.
    await page.evaluate(`
      (() => {
        const dialog = window.document.createElement('dialog');
        const button = window.document.createElement('button');
        button.textContent = 'Apply';
        dialog.append(button);
        window.document.body.append(dialog);
        dialog.showModal();
      })()
    `)

    const box = await page.getByRole('button', { name: 'Apply' }).boundingBox()
    if (box === null) throw new Error('the Apply button has no bounding box')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(async () => (await shadowState(page)).labelText).toEqual(['button Apply'])

    // One pixel of the ring, just left of the button: the pick-hover blue.
    await expect
      .poll(async () => {
        const png = await page.screenshot({
          clip: { x: Math.floor(box.x) - 1, y: Math.round(box.y + box.height / 2), width: 1, height: 1 },
        })
        return page.evaluate(`
          (async () => {
            const bytes = Uint8Array.from(atob('${png.toString('base64')}'), (c) => c.charCodeAt(0));
            const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const context = new OffscreenCanvas(1, 1).getContext('2d');
            context.drawImage(bitmap, 0, 0);
            return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3)).join(',');
          })()
        `)
      })
      .toBe('29,78,216')
  })
})
