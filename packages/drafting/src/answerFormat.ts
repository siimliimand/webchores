/**
 * The answer format contract (design.md decision 3): the model replies with
 * ONE fenced JSON object — a workflow document plus at most three questions,
 * or the questions alone when it cannot draft yet. Shared verbatim by the
 * schema guide (`guide.ts`), the prompt builder (`prompt.ts`) and every
 * feedback turn (`turn.ts`), so all three state the same contract.
 */
export const ANSWER_FORMAT_CONTRACT = [
  'ANSWER FORMAT — follow exactly:',
  'Reply with ONE fenced code block labelled json and no text outside it:',
  '```json',
  '{ "workflow": { ... }, "questions": [ "..." ] }',
  '```',
  '- "workflow" is one workflow document that validates against the schema guide above.',
  '- "questions" holds your own questions, at most THREE — never more.',
  '- If you cannot produce a valid draft yet, reply with the questions alone and no workflow key:',
  '  { "questions": [ "..." ] }.',
].join('\n')
