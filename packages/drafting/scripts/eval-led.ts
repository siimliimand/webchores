import { writeFileSync } from 'node:fs'
import { EVAL_DECISIONS } from '../eval/decisions'
import { HOLDOUT_DECISIONS } from '../eval/holdout'
import { formatReport, runEval, type EvalProvider } from '../src/ledEval'

/**
 * Asks a model for every decision of eval/decisions.ts and prints right, wrong and
 * unusable answers, requests and cost (add-ai-led-building task 1.4).
 *
 *   OPENROUTER_API_KEY=... pnpm --filter @bwa/drafting eval:led -- \
 *     --model <openrouter model id> --price-in 0.026 --price-out 0.26 [--holdout] [--json out.json]
 *
 * Requests go the way production sends them (EU host, zero data retention).
 * The key is read from the environment only; it is never printed or written. Only the
 * invented pages of eval/decisions.ts are sent: no user data leaves this machine.
 */

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const model = arg('model')
const key = process.env.OPENROUTER_API_KEY
if (model === undefined || key === undefined || key === '') {
  console.error('Usage: OPENROUTER_API_KEY=... eval-led --model <id> [--price-in USD/M] [--price-out USD/M] [--json file]')
  process.exit(2)
}

const provider: EvalProvider = {
  async send(turns) {
    const response = await fetch('https://eu.openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: turns.map((turn) => ({ role: turn.role, content: turn.content })), temperature: 0, provider: { zdr: true, data_collection: 'deny' } }),
    })
    if (!response.ok) throw new Error(`The model request failed with status ${response.status}`)
    const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } }
    return {
      text: body.choices?.[0]?.message?.content ?? '',
      ...(body.usage?.prompt_tokens !== undefined ? { inputTokens: body.usage.prompt_tokens } : {}),
      ...(body.usage?.completion_tokens !== undefined ? { outputTokens: body.usage.completion_tokens } : {}),
    }
  },
}

const report = await runEval(process.argv.includes('--holdout') ? HOLDOUT_DECISIONS : EVAL_DECISIONS, provider, { input: Number(arg('price-in') ?? 0), output: Number(arg('price-out') ?? 0) })
console.log(formatReport(report, model))
const out = arg('json')
if (out !== undefined) writeFileSync(out, JSON.stringify(report, null, 2), 'utf8')
