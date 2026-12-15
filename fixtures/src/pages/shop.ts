import { escapeHtml } from './html.js'
import { layout } from './layout.js'

/**
 * The "shop" page (add-workflow-memory task 7.1): a product list in numbered
 * pages, so collecting workflows can read page 1, then page 2, and meet an
 * empty page after the last one.
 *
 * Route (both mounts: `/shop` and `/drift/shop`):
 * - `GET /shop?page=N` — renders page N (N from 1). Pages 1…SHOP_PAGES hold
 *   SHOP_PAGE_SIZE product cards each; any higher page renders the list
 *   container with NO cards and the text "No more products" (the end of the
 *   data: the container is there, the rows are not).
 * - `GET /shop` — page 1.
 * - Invalid values (non-numeric, 0, repeated) are a 400, so a typo fails
 *   loudly instead of showing the wrong page.
 * - `GET /shop?page=N&broken=1` — renders the page WITHOUT the list container.
 *
 * Driving it from a collecting workflow:
 *     navigate to `/shop?page={{page}}`
 *     extract `role=listitem` within `{ "role": "list", "containsText": "Products" }`
 *     collect columns Name (`role=heading`) and Link (`role=link`, read link)
 * Each card is a `role=listitem` with one heading and one link whose address is
 * the product's own page, so `key: ["Link"]` makes a row unique.
 *
 * Determinism: product #K always reads `Product #K`, with the link
 * `/shop/product/K`, and the product numbers continue across pages (page 2
 * starts at SHOP_PAGE_SIZE + 1). No timestamps, no prices that change.
 */

/** Product cards per page. */
export const SHOP_PAGE_SIZE = 4

/** Pages that hold cards; every higher page is empty. */
export const SHOP_PAGES = 3

/** Parses the `page` query parameter: a whole number from 1, or null when invalid. */
export function parseShopPage(raw: unknown): number | null {
  if (raw === undefined) return 1
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
  const page = Number(raw)
  return page >= 1 ? page : null
}

/** The product numbers a page holds (empty past the last page). */
export function shopProductNumbers(page: number): number[] {
  if (page > SHOP_PAGES) return []
  return Array.from({ length: SHOP_PAGE_SIZE }, (_item, index) => (page - 1) * SHOP_PAGE_SIZE + index + 1)
}

export interface ShopPageOptions {
  base: string
  page: number
  /** When true the list container is missing entirely (broken-page branch). */
  broken?: boolean
}

export function shopPage(options: ShopPageOptions): string {
  const numbers = shopProductNumbers(options.page)
  const cards = numbers
    .map(
      (number) =>
        `    <div role="listitem" class="product-card"><h3>Product #${number}</h3><a href="${escapeHtml(options.base)}/shop/product/${number}">Details</a></div>`,
    )
    .join('\n')
  const list =
    options.broken === true
      ? ''
      : `  <div role="list" class="product-list">
    <h2>Products</h2>
${numbers.length === 0 ? '    <p class="hint">No more products</p>' : cards}
  </div>`

  const body = `  <h1>Shop</h1>
  <p id="shop-page" class="hint">Page ${options.page}</p>
${list}`

  return layout({ title: 'Shop', base: options.base, body })
}
