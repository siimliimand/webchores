/**
 * Ambient types for `jsdom`, which ships no type declarations (and the
 * workspace does not carry @types/jsdom). Only the surface the DOM-side
 * tests use is declared; the DOM globals themselves come from the DOM lib
 * that `locators.ts` references into the program. Full jsdom suite: task 3.12.
 */
declare module 'jsdom' {
  export interface JSDOMOptions {
    url?: string
    [key: string]: unknown
  }

  export class JSDOM {
    constructor(html?: string, options?: JSDOMOptions)
    readonly window: Window & typeof globalThis
  }
}
