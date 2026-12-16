import { describe, expect, test } from 'vitest'
import { hashIdentity, identitiesOf } from './items'

const read = (items: Array<{ link?: string; text: string }>) => identitiesOf({ matched: true, items })
const ids = (items: Array<{ link?: string; text: string }>) => read(items).map((i) => i.id)

describe('item identities', () => {
  test('the link tells items apart, not the place or the text', () => {
    const before = ids([{ link: 'https://a.ee/ad/1', text: 'x' }, { link: 'https://a.ee/ad/2', text: 'y' }])
    const after = ids([{ link: 'https://a.ee/ad/0', text: 'new' }, { link: 'https://a.ee/ad/2', text: 'changed' }, { link: 'https://a.ee/ad/1', text: 'x' }])
    expect(after[1]).toBe(before[1])
    expect(after[2]).toBe(before[0])
    expect(after[0]).not.toBe(before[0])
  })
  test('a part after # does not change the identity', () => {
    expect(ids([{ link: 'https://a.ee/ad/1#top', text: '' }])).toEqual(ids([{ link: 'https://a.ee/ad/1', text: '' }]))
  })
  test('without a link the text decides, and equal ones are counted', () => {
    const got = ids([{ text: 'same' }, { text: 'same' }, { text: 'other' }])
    expect(new Set(got).size).toBe(3)
    expect(got[0]).toBe(ids([{ text: 'same' }])[0])
  })
  test('what is kept is a hash, never the link or text', () => {
    expect(hashIdentity('https://a.ee/ad/1')).not.toContain('a.ee')
  })
})
