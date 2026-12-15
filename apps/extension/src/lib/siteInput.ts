import { hostnamePattern } from '@bwa/workflow-schema'

/**
 * The site a user typed (or pasted from the address bar) as a bare hostname:
 * "stripe.com", "https://invoice.stripe.com/i/1#x" and "stripe.com/i" all
 * work. Null when it names no site. Pure and synchronous: the panel calls it
 * inside the click, before `permissions.request`.
 */
export function siteFromInput(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    const host = url.hostname.toLowerCase()
    return host.includes('.') && hostnamePattern.test(host) ? host : null
  } catch {
    return null
  }
}
