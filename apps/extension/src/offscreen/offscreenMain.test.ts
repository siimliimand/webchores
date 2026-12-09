/**
 * Unit tests for the offscreen main's pure screenshot-mask geometry
 * (task 2.9 of add-recorder). The canvas call sites need a real page; these
 * tests pin the pure draw plan: the ≤480px downscale, never-upscale rule and
 * the rect scaling into the target space.
 */

import { describe, expect, test } from 'vitest'
import { MASKED_SCREENSHOT_MAX_WIDTH, planScreenshotMask } from './offscreenMain'

describe('planScreenshotMask', () => {
  test('keeps scale 1 for screenshots already within the width budget', () => {
    const plan = planScreenshotMask(400, 300, [{ x: 10, y: 20, width: 160, height: 48 }])
    expect(plan).toEqual({
      scale: 1,
      width: 400,
      height: 300,
      scaledRects: [{ x: 10, y: 20, width: 160, height: 48 }],
    })
  })

  test('downscales to the width budget and scales the rects into the target space', () => {
    const plan = planScreenshotMask(960, 720, [
      { x: 100, y: 200, width: 160, height: 48 },
      { x: 5, y: 5, width: 7, height: 9 },
    ])
    expect(plan.scale).toBeCloseTo(MASKED_SCREENSHOT_MAX_WIDTH / 960)
    expect(plan.width).toBe(480)
    expect(plan.height).toBe(360)
    expect(plan.scaledRects[0]).toEqual({ x: 50, y: 100, width: 80, height: 24 })
    // Sub-pixel dims round, never collapse to zero.
    expect(plan.scaledRects[1]).toEqual({ x: 3, y: 3, width: 4, height: 5 })
  })

  test('degenerate inputs degrade to a 1×1 canvas honestly', () => {
    const plan = planScreenshotMask(0, 0, [])
    expect(plan).toEqual({ scale: 1, width: 1, height: 1, scaledRects: [] })
  })
})
