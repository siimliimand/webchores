/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { findGroup } from './similarItems'
import { isWebLink, paymentButtonName } from './paymentButton'

afterEach(() => {
  document.body.innerHTML = ''
})

function el(html: string, selector = '#x'): Element {
  document.body.innerHTML = html
  return document.querySelector(selector) as Element
}

describe('isWebLink', () => {
  it('is a link that leads to a web address, also from inside it', () => {
    expect(isWebLink(el('<a id="x" href="https://shop.example/pay">Pay now</a>'))).toBe(true)
    expect(isWebLink(el('<a id="x" href="/ad/5">Ad</a>'))).toBe(true)
    expect(isWebLink(el('<a href="/ad/5"><span id="x">Ad</span></a>'))).toBe(true)
    expect(isWebLink(el('<a id="x" href="/other#top">Ad</a>'))).toBe(true)
  })

  it('is not a link that runs the page’s own code', () => {
    for (const href of ['#', '#pay', '', 'javascript:pay()', 'mailto:a@b.example', `${document.URL}#pay`]) {
      expect(isWebLink(el(`<a id="x" href="${href}">Pay now</a>`)), href).toBe(false)
    }
    expect(isWebLink(el('<a id="x">Pay now</a>'))).toBe(false)
    expect(isWebLink(el('<a href="/pay"><button id="x">Pay now</button></a>'))).toBe(false)
  })
})

describe('paymentButtonName', () => {
  it.each([
    '<button id="x">Pay now</button>',
    '<button><span id="x">Pay now</span></button>',
    '<button id="x" aria-label="Pay now"><i></i></button>',
    '<button id="x" aria-label="Continue">Pay now</button>',
    '<input id="x" type="submit" value="Pay now">',
    '<a id="x" href="#">Pay now</a>',
    '<a id="x" href="javascript:void 0">Pay now</a>',
    '<div id="x" role="button">Pay now</div>',
    '<div id="x">Pay now</div>',
    '<button id="x"><img alt="Pay now"></button>',
  ])('finds the payment button in %s', (html) => {
    expect(paymentButtonName(el(html))).toBe('Pay now')
  })

  it.each([
    '<button id="x"><span>Pay</span><span>49 €</span></button>',
    '<button id="x"><div>Place</div><div>order</div></button>',
    '<button id="x">Place<br>order</button>',
    '<button id="x"><i class="material-icons">lock</i>Pay now</button>',
    '<button id="x"><i class="material-icons">lock</i>Pay</button>',
    '<button id="x"><span aria-hidden="true">x</span>Pay</button>',
    '<button id="x">Pay now<span class="sr-only">Opens a dialog</span></button>',
    '<button id="x">Pay<span hidden>Loading</span></button>',
    '<button id="x">Checkout<span class="badge">3</span></button>',
    '<button id="x"><b>P</b>ay now</button>',
    '<button id="x"><svg aria-label="Pay now"></svg></button>',
    '<button id="x"><span aria-label="Pay now"></span></button>',
    '<button id="x" title="Pay now"></button>',
    '<div id="x" role="button"><a>Pay now</a></div>',
    '<ul><li id="x" role="menuitem"><a href="javascript:pay()">Pay now</a></li></ul>',
    '<form><label id="x" for="b">Go</label><input id="b" type="submit" value="Pay now"></form>',
    '<div onclick="pay()">Pay <span id="x">49 €</span></div>',
  ])('is not misled by how the button is built: %s', (html) => {
    expect(paymentButtonName(el(html))).not.toBeNull()
  })

  it('reads a button whose words and whose real button are in different trees', () => {
    document.body.innerHTML = '<x-button><b>Pay</b> now</x-button><x-button>Show</x-button><button id="light"><x-label></x-label></button><x-pay aria-label="Pay now"></x-pay>'
    const inner = [...document.querySelectorAll('x-button, x-pay')].map((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = host.tagName === 'X-PAY' ? '<button><i></i></button>' : '<button><slot></slot></button>'
      return host.shadowRoot?.querySelector('button') as Element
    })
    ;(document.querySelector('x-label') as Element).attachShadow({ mode: 'open' }).innerHTML = '<span>Pay now</span>'
    expect(paymentButtonName(inner[0] as Element)).toBe('Pay now')
    expect(paymentButtonName(document.querySelector('x-button b') as Element)).toBe('Pay now')
    expect(paymentButtonName(inner[1] as Element)).toBeNull()
    expect(paymentButtonName(document.querySelector('#light') as Element)).toBe('Pay now')
    expect(paymentButtonName(inner[2] as Element)).toBe('Pay now')
  })

  it('shows no more than a name’s length', () => {
    expect(paymentButtonName(el(`<a id="x" href="#">Buy now ${'word '.repeat(60)}</a>`))?.length).toBe(80)
  })

  it.each([
    '<a id="x" href="/pay">Pay now</a>',
    '<button id="x">Payment history</button>',
    '<fieldset><legend>Payment</legend><button id="x">Show list</button></fieldset>',
    '<p>Payment due</p><button id="x">Download PDF</button>',
    '<div id="x">Blue shirt, 20 €<button>Buy now</button></div>',
    '<button id="x"></button>',
    '<a id="x" href="#/payment">Payment</a>',
    '<a id="x" href="#!/checkout">Checkout</a>',
    '<div id="x" role="tab">Payment</div>',
    '<details><summary id="x">Payment</summary></details>',
    '<label id="x"><input type="radio">Payment</label>',
    '<input id="x" type="checkbox" aria-label="Payment">',
    '<table><tr><td id="x">Payment</td></tr></table>',
    '<button id="x"><img alt="Payment"> Payment history</button>',
    '<button id="x" title="Payment">Details</button>',
    '<div id="x">Blue shirt <button><img alt="Buy now"></button></div>',
    '<button id="x"><span hidden>Pay now</span> Show</button>',
  ])('leaves %s alone', (html) => {
    expect(paymentButtonName(el(html))).toBeNull()
  })
})

describe('payment buttons in a group', () => {
  it('names the ones that are buttons, and no link', () => {
    document.body.innerHTML = '<ul><li><button id="a">Show</button></li><li><button>Pay now</button></li><li><button>Print</button></li></ul>'
    const buttons = findGroup(document, { include: [document.querySelector('#a') as Element] })
    expect(buttons?.count).toBe(3)
    expect(buttons?.paymentButtons).toEqual(['Pay now'])
    document.body.innerHTML = '<ul><li><a id="a" href="/1">Nurse</a></li><li><a href="/2">Pay now</a></li><li><a href="/3">Payment specialist</a></li></ul>'
    expect(findGroup(document, { include: [document.querySelector('#a') as Element] })?.paymentButtons).toEqual([])
  })
})
