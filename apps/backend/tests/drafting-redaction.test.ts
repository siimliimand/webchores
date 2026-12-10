import { Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, type Account } from './helpers/sync-fixtures.js'
import { redactedRequestSerializer } from '../src/logging/redact.js'

/**
 * Log + storage redaction for /api/drafting/* (add-hosted-ai-drafting task
 * 2.4, privacy-compliance spec "Drafting content never rests on our
 * server"): a hosted request carrying a unique MARKER string in its turn
 * content leaves the marker in NO log line and NO database row.
 *
 * Layers pinned here:
 * - the request-log serializer drops bodies and headers (unit, no DB);
 * - the captured app logs carry no marker across the happy path, the
 *   validation-error path and the vendor path;
 * - every ai_usage row is marker-free, and the table's column TYPES have no
 *   free-text home for content (only the categorical vendor/model/purpose
 *   columns are text at all);
 * - the resolve-or-create workflows row (name = client id) is marker-free.
 */

const TURN = '/api/v1/drafting/turn'

function scriptedEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AI_VENDOR: 'scripted',
    AI_API_KEY: JSON.stringify(['ANSWER-1', 'ANSWER-2']),
    AI_MODEL: 'scripted-model',
    AI_INPUT_USD_PER_MTOK: '0.5',
    AI_OUTPUT_USD_PER_MTOK: '3',
    AI_MONTHLY_CAP_USD: '5',
    AI_WORKFLOW_DAILY_ATTEMPTS: '10',
    ...overrides,
  }
}

describe.skipIf(!hasTestDatabase)('drafting log + storage redaction', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }
  /** Every pino line the app wrote, decoded. */
  let logLines: string[]
  const MARKER = `MARKER-${Math.random().toString(36).slice(2)}-secret-page-text`

  beforeAll(async () => {
    db = await createTestDatabase('drafting_redaction')
    logLines = []
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString('utf8'))
        callback()
      },
    })
    app = await createTestApp(db, scriptedEnv({ LOG_LEVEL: 'info' }), stream)
    account = await createVerifiedAccount(app, db, 'redact@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('the request-log serializer drops bodies and headers (unit, no DB)', () => {
    const serialized = redactedRequestSerializer({
      method: 'POST',
      url: TURN,
      raw: { httpVersion: '1.1' },
      headers: { authorization: `Bearer ${MARKER}`, 'content-type': 'application/json' },
      body: { turns: [{ role: 'user', content: MARKER }] },
      ip: '10.0.0.1',
      id: 'req-1',
      socket: { remotePort: 54321 },
    } as unknown as Parameters<typeof redactedRequestSerializer>[0])
    expect(JSON.stringify(serialized)).not.toContain(MARKER)
    expect(JSON.stringify(serialized)).not.toContain('Bearer')
    expect(serialized.method).toBe('POST')
    expect(serialized.url).toBe(TURN)
    expect(serialized.requestId).toBe('req-1')
  })

  it('a marker in the recording travels the happy path and lands in no log line and no row', async () => {
    const response = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: {
        workflowClientId: 'wf-redact-1',
        purpose: 'draft',
        sessionId: '5b6c7d8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        turns: [
          { role: 'user', content: `Masked recording below.\n${MARKER}\n{{v1}}` },
          { role: 'assistant', content: 'ANSWER-0' },
        ],
      },
    })
    expect(response.statusCode).toBe(200)
    expect(await findMarker()).toBe(false)
  })

  it('a marker in a REFUSED request (validation error) is echoed nowhere', async () => {
    const response = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: {
        workflowClientId: 'wf-redact-2',
        purpose: 'draft',
        sessionId: 'not-a-uuid',
        turns: [{ role: 'user', content: `broken request ${MARKER}` }],
        extraField: MARKER,
      },
    })
    expect(response.statusCode).toBe(400)
    // The reply is the shaped error only — never the body's content.
    expect(response.body).not.toContain(MARKER)
    expect(await findMarker()).toBe(false)
  })

  it('ai_usage has no content column: its types are ids, counts and three categorical text columns', async () => {
    const result = await db.db.execute(sql`
      select column_name, data_type
      from information_schema.columns
      where table_name = 'ai_usage'
      order by column_name
    `)
    const columns = result.rows as Array<{ column_name: string; data_type: string }>
    const textColumns = columns.filter((column) => column.data_type === 'text').map((column) => column.column_name)
    // The EXACT text-column allowlist: account id (auth identity), purpose,
    // vendor and model are categorical — there is no free-text home for a
    // prompt or an answer in this table.
    expect(textColumns).toEqual(['account_id', 'model', 'purpose', 'vendor'])
  })

  /** True when the marker appears in any captured log line or any app table row. */
  async function findMarker(): Promise<boolean> {
    if (logLines.some((line) => line.includes(MARKER))) return true
    for (const table of ['ai_usage', 'workflows']) {
      const result = await db.db.execute(
        sql`select to_jsonb(t) as row from ${sql.identifier(table)} t where to_jsonb(t)::text like ${'%' + MARKER + '%'}`,
      )
      if (result.rows.length > 0) return true
    }
    return false
  }
})
