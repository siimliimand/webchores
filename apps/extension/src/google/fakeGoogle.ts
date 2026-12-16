/* eslint-disable @typescript-eslint/no-explicit-any -- a fake server reads loosely typed request bodies */
/**
 * A fake Google server for tests (tasks 6.4, 7.2, 7.3, 7.7 of
 * add-condition-paths-tabs-and-google-files): the few Sheets and Docs calls the
 * client makes, with Google's all-or-nothing `batchUpdate`, and injected
 * failures: an HTTP status for the next call, or "applied, but the answer is lost".
 */
type Cell = string | number
interface FakeSheetFile {
  kind: 'sheet'
  title: string
  tabs: Array<{ id: number; title: string; rows: Cell[][] }>
  metadata: Map<string, string>
}
interface FakeDocFile {
  kind: 'doc'
  title: string
  text: string // without the final newline
  revision: number
  ranges: Map<string, { start: number; end: number }>
}
export type FakeFile = FakeSheetFile | FakeDocFile

export class FakeGoogle {
  readonly files = new Map<string, FakeFile>()
  readonly calls: Array<{ method: string; url: string }> = []
  readonly tokensSeen: string[] = []
  private statusFor: Array<{ when: (url: string, method: string) => boolean; status: number }> = []
  private loseAnswerOnce = false
  /** Called after the first read of a Doc: lets a test change the text "at the same moment". */
  onDocRead?: (doc: FakeDocFile) => void
  /** Tokens that are still valid. */
  validTokens = new Set<string>(['good'])

  addSheet(id: string, rows: Cell[][] = [], title = 'Ads'): FakeSheetFile {
    const file: FakeSheetFile = { kind: 'sheet', title, tabs: [{ id: 0, title: 'Sheet1', rows }], metadata: new Map() }
    this.files.set(id, file)
    return file
  }
  addDoc(id: string, text = ''): FakeDocFile {
    const file: FakeDocFile = { kind: 'doc', title: 'Notes', text, revision: 1, ranges: new Map() }
    this.files.set(id, file)
    return file
  }
  failNext(status: number, when: (url: string, method: string) => boolean = () => true): void {
    this.statusFor.push({ when, status })
  }
  /** The next write is applied, but the caller sees a lost connection. */
  loseNextAnswer(): void {
    this.loseAnswerOnce = true
  }
  sheet(id: string): FakeSheetFile {
    return this.files.get(id) as FakeSheetFile
  }
  doc(id: string): FakeDocFile {
    return this.files.get(id) as FakeDocFile
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    this.calls.push({ method, url })
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    const token = auth.replace(/^Bearer /, '')
    this.tokensSeen.push(token)
    if (!this.validTokens.has(token)) return json(401, { error: { status: 'UNAUTHENTICATED' } })
    const injected = this.statusFor.findIndex((entry) => entry.when(url, method))
    if (injected >= 0) {
      const [entry] = this.statusFor.splice(injected, 1)
      return json(entry!.status, { error: {} })
    }
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>)
    const result = this.handle(url, method, body)
    if (this.loseAnswerOnce && method === 'POST' && url.includes(':batchUpdate')) {
      this.loseAnswerOnce = false
      throw new TypeError('network lost')
    }
    return result
  }

  private nextId = 1
  private handle(url: string, method: string, body: Record<string, unknown> | undefined): Response {
    if (method === 'POST' && url === 'https://sheets.googleapis.com/v4/spreadsheets') {
      const id = `new-sheet-${this.nextId++}`
      const properties = (body?.properties as { title?: string } | undefined) ?? {}
      const file = this.addSheet(id, [], properties.title ?? 'Untitled')
      file.title = properties.title ?? 'Untitled'
      return json(200, { spreadsheetId: id })
    }
    if (method === 'POST' && url === 'https://docs.googleapis.com/v1/documents') {
      const id = `new-doc-${this.nextId++}`
      this.addDoc(id).title = String(body?.title ?? 'Untitled')
      return json(200, { documentId: id })
    }
    const sheets = /^https:\/\/sheets\.googleapis\.com\/v4\/spreadsheets\/([^/:?]+)(.*)$/.exec(url)
    if (sheets) return this.handleSheet(sheets[1]!, sheets[2]!, method, body)
    const docs = /^https:\/\/docs\.googleapis\.com\/v1\/documents\/([^/:?]+)(.*)$/.exec(url)
    if (docs) return this.handleDoc(docs[1]!, docs[2]!, method, body)
    return json(404, {})
  }

  private handleSheet(id: string, rest: string, method: string, body: Record<string, unknown> | undefined): Response {
    const file = this.files.get(id)
    if (file === undefined || file.kind !== 'sheet') return json(404, {})
    if (method === 'GET' && rest.startsWith('?fields=')) {
      return json(200, { properties: { title: file.title }, sheets: file.tabs.map((tab) => ({ properties: { sheetId: tab.id, title: tab.title } })) })
    }
    if (rest.startsWith('/values/') && method === 'GET') {
      const range = decodeURIComponent(rest.slice('/values/'.length))
      const title = /^'((?:[^']|'')*)'!/.exec(range)?.[1]?.replace(/''/g, "'")
      const tab = file.tabs.find((candidate) => candidate.title === title)
      if (tab === undefined) return json(400, { error: { message: 'Unable to parse range' } })
      const first = tab.rows[0]
      return json(200, first === undefined ? {} : { values: [first.map(String)] })
    }
    if (rest === '/developerMetadata:search') {
      const key = ((body?.dataFilters as Array<{ developerMetadataLookup: { metadataKey: string } }>)[0]!).developerMetadataLookup.metadataKey
      const value = file.metadata.get(key)
      return json(200, value === undefined ? {} : { matchedDeveloperMetadata: [{ developerMetadata: { metadataKey: key, metadataValue: value } }] })
    }
    if (rest === ':batchUpdate' && method === 'POST') {
      // All or nothing: validate first, then apply.
      const requests = body?.requests as Array<Record<string, any>>
      const staged: Array<() => void> = []
      for (const request of requests) {
        if (request.appendCells) {
          const tab = file.tabs.find((candidate) => candidate.id === request.appendCells.sheetId)
          if (tab === undefined) return json(400, { error: { message: 'No grid with id' } })
          const rows = request.appendCells.rows as Array<{ values: Array<{ userEnteredValue: { stringValue?: string; numberValue?: number } }> }>
          staged.push(() => {
            for (const row of rows) tab.rows.push(row.values.map((cell) => cell.userEnteredValue.numberValue ?? cell.userEnteredValue.stringValue ?? ''))
          })
        } else if (request.createDeveloperMetadata) {
          const meta = request.createDeveloperMetadata.developerMetadata
          if (file.metadata.has(meta.metadataKey)) return json(400, { error: { message: 'duplicate metadata' } })
          staged.push(() => file.metadata.set(meta.metadataKey, meta.metadataValue))
        } else if (request.updateDeveloperMetadata) {
          const key = request.updateDeveloperMetadata.dataFilters[0].developerMetadataLookup.metadataKey
          if (!file.metadata.has(key)) return json(400, { error: { message: 'no such metadata' } })
          staged.push(() => file.metadata.set(key, request.updateDeveloperMetadata.developerMetadata.metadataValue))
        } else {
          return json(400, { error: { message: 'unsupported request' } })
        }
      }
      for (const apply of staged) apply()
      return json(200, { spreadsheetId: id })
    }
    return json(404, {})
  }

  private handleDoc(id: string, rest: string, method: string, body: Record<string, unknown> | undefined): Response {
    const file = this.files.get(id)
    if (file === undefined || file.kind !== 'doc') return json(404, {})
    if ((rest === '' || rest.startsWith('?')) && method === 'GET') {
      const namedRanges: Record<string, { namedRanges: Array<{ name: string }> }> = {}
      for (const name of file.ranges.keys()) namedRanges[name] = { namedRanges: [{ name }] }
      const response = json(200, { revisionId: `r${file.revision}`, body: { content: [{ endIndex: file.text.length + 2 }] }, namedRanges })
      const hook = this.onDocRead
      this.onDocRead = undefined
      hook?.(file)
      return response
    }
    if (rest === ':batchUpdate' && method === 'POST') {
      const control = body?.writeControl as { requiredRevisionId?: string } | undefined
      if (control?.requiredRevisionId !== undefined && control.requiredRevisionId !== `r${file.revision}`) {
        return json(400, { error: { status: 'FAILED_PRECONDITION' } })
      }
      for (const request of body?.requests as Array<Record<string, any>>) {
        if (request.deleteNamedRange) file.ranges.delete(request.deleteNamedRange.name)
        else if (request.insertText) {
          const at = request.insertText.location.index as number
          const text = request.insertText.text as string
          file.text = file.text.slice(0, at - 1) + text + file.text.slice(at - 1)
        } else if (request.createNamedRange) {
          const range = request.createNamedRange.range
          file.ranges.set(request.createNamedRange.name, { start: range.startIndex, end: range.endIndex })
        }
      }
      file.revision += 1
      return json(200, {})
    }
    return json(404, {})
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function fakeAuth(google: FakeGoogle, token = 'good'): { token(): Promise<string>; drop(token: string): Promise<void>; dropped: string[] } {
  let current = token
  const dropped: string[] = []
  return {
    token: async () => current,
    drop: async (t) => {
      dropped.push(t)
      current = 'fresh'
      google.validTokens.add('fresh')
    },
    dropped,
  }
}
