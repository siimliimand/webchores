import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from './storage'
import {
  clearPlanCache,
  loadPlan,
  resolvePlan,
  savePlanCache,
  updateSettings,
  type DeviceSettings,
  type PlanCache,
} from './stores'

/**
 * The plan cache's hosted-route flag (add-hosted-ai-drafting task 3.1):
 * `hostedAiAvailable` rides the heartbeat reply into the cache, and the
 * picker's visibility rule follows it — hidden ONLY on a KNOWN false
 * (AI_VENDOR unset server-side); unknown (no cache, a lagging backend,
 * unpaired) stays visible, with the relay's 503 as the backstop.
 */

const ENTITLEMENTS = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }

describe('plan cache — hostedAiAvailable (route A visibility)', () => {
  beforeEach(() => setStorageDriver(new MemoryDriver()))

  const paired: DeviceSettings = { paired: true, deviceId: 'dev-1', deviceToken: 'tok' }

  test('resolvePlan: only a matching cache that explicitly says false hides the route', () => {
    expect(resolvePlan(paired, undefined).hostedAiAvailable).toBe(true) // never heartbeated → visible
    expect(
      resolvePlan(paired, { deviceId: 'dev-1', plan: 'free', entitlements: ENTITLEMENTS, at: '2026-12-10T00:00:00Z' }).hostedAiAvailable,
    ).toBe(true) // a lagging backend omitted the flag → visible
    expect(
      resolvePlan(paired, {
        deviceId: 'dev-1',
        plan: 'free',
        entitlements: ENTITLEMENTS,
        at: '2026-12-10T00:00:00Z',
        hostedAiAvailable: false,
      }).hostedAiAvailable,
    ).toBe(false) // the KNOWN off answer → hidden
    expect(
      resolvePlan(paired, {
        deviceId: 'dev-1',
        plan: 'free',
        entitlements: ENTITLEMENTS,
        at: '2026-12-10T00:00:00Z',
        hostedAiAvailable: true,
      }).hostedAiAvailable,
    ).toBe(true)
    // A cache from a PREVIOUS pairing never decides for the new one.
    expect(
      resolvePlan(paired, {
        deviceId: 'dev-old',
        plan: 'free',
        entitlements: ENTITLEMENTS,
        at: '2026-12-10T00:00:00Z',
        hostedAiAvailable: false,
      }).hostedAiAvailable,
    ).toBe(true)
    // Unpaired: the spec offers the route to every user (design decision 7).
    expect(resolvePlan({ paired: false }, undefined).hostedAiAvailable).toBe(true)
  })

  test('savePlanCache stores the flag when carried and keeps it when omitted', async () => {
    // loadPlan reads the PAIRED settings — pair the fake device first.
    await updateSettings({ paired: true, deviceId: 'dev-1', deviceToken: 'tok' } as Partial<DeviceSettings>)
    await savePlanCache('dev-1', 'free', ENTITLEMENTS, '2026-12-10T00:00:00Z', { hostedAiAvailable: false })
    expect((await loadPlan()).hostedAiAvailable).toBe(false)
    // A later contact WITHOUT the flag (a lagging backend) keeps the value.
    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-12-10T01:00:00Z')
    expect((await loadPlan()).hostedAiAvailable).toBe(false)
    // A contact that says true flips it (the route was switched on).
    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-12-10T02:00:00Z', { hostedAiAvailable: true })
    expect((await loadPlan()).hostedAiAvailable).toBe(true)
    await clearPlanCache()
    expect((await loadPlan()).hostedAiAvailable).toBe(true) // cache gone → unknown → visible
  })

  test('the flag rides a full cache shape without breaking older persisted records', () => {
    const legacy: PlanCache = { deviceId: 'dev-1', plan: 'solo', entitlements: ENTITLEMENTS, at: '2026-12-09T00:00:00Z' }
    // Older records (no flag) parse and read visible.
    expect(resolvePlan(paired, legacy).hostedAiAvailable).toBe(true)
  })
})
