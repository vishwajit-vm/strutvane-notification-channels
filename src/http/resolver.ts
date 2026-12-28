/**
 * The package's own DNS lookup for outgoing requests (RFC-0038 §4.1, like RFC-0035 §6.1).
 *
 * - **c-ares, not `dns.lookup`:** `dns.promises.Resolver` queries the name servers itself, off the
 *   libuv threadpool, so a slow name server can't block the app's file and crypto work, and it
 *   takes a timeout (`dns.lookup` has none). One try, A and AAAA in parallel.
 * - **Inside the deadline:** the timeout is at most min(5 s, `http.timeoutMs` / 3) and never more
 *   than what is left of the attempt, so DNS is part of the per-attempt budget (the framework's
 *   client deadline doesn't cover DNS yet: RFC-0038 §11 gap 13).
 * - **Extra refused addresses:** the framework refuses private, loopback, link-local and metadata
 *   ranges; this package also refuses the cloud host-agent address it doesn't list yet
 *   (`168.63.129.16`, Azure's platform endpoint *(unverified: from Microsoft's documentation, not
 *   re-read for this release)*), until the framework adds it (RFC-0035 §11 gap 16).
 *
 * The transport resolves once per attempt and hands the answer to `safeFetch`, which checks every
 * address against its own set and connects to the first: one resolution, so the answer can't change
 * between the check and the connection.
 *
 * @module
 */
import { promises as dns } from 'node:dns'
import { BlockList, isIP } from 'node:net'

/** The longest a DNS lookup may take. */
export const MAX_DNS_TIMEOUT_MS = 5000

/** Addresses refused on top of the framework's set. */
export const EXTRA_REFUSED: readonly string[] = Object.freeze(['168.63.129.16'])

const refused = new BlockList()
for (const address of EXTRA_REFUSED) {
  refused.addAddress(address, 'ipv4')
  const [a = 0, b = 0, c = 0, d = 0] = address.split('.').map(Number)
  const high = ((a << 8) | b).toString(16)
  const low = ((c << 8) | d).toString(16)
  // The same address embedded in IPv6: IPv4-mapped, IPv4-compatible, NAT64 (RFC 6052 well-known
  // prefix) and 6to4 (RFC 3056, the whole /48 the address owns).
  refused.addAddress(`::ffff:${high}:${low}`, 'ipv6')
  refused.addAddress(`::${high}:${low}`, 'ipv6')
  refused.addAddress(`64:ff9b::${high}:${low}`, 'ipv6')
  refused.addSubnet(`2002:${high}:${low}::`, 48, 'ipv6')
}

/**
 * Is `address` one this package refuses on top of the framework's set?
 *
 * @example
 * isExtraRefused('168.63.129.16') // true
 */
export function isExtraRefused(address: string): boolean {
  const version = isIP(address)
  if (version === 0) return false
  return refused.check(address, version === 4 ? 'ipv4' : 'ipv6')
}

/**
 * The DNS timeout for an attempt: min(5 s, `timeoutMs` / 3), at least 100 ms.
 *
 * @example
 * dnsTimeout(10_000) // 3333
 */
export function dnsTimeout(timeoutMs: number): number {
  return Math.max(100, Math.min(MAX_DNS_TIMEOUT_MS, Math.floor(timeoutMs / 3)))
}

/** The part of `dns.promises.Resolver` a lookup uses (tests pass a fake). */
export interface ResolverLike {
  resolve4(hostname: string): Promise<string[]>
  resolve6(hostname: string): Promise<string[]>
  cancel(): void
}

/**
 * Resolve `hostname` to its A and AAAA addresses with c-ares, one try, within `timeoutMs`. Throws
 * when neither family answers (the caller maps it to a retryable network failure).
 *
 * @example
 * await resolveHost('hooks.slack.com', 3000) // ['52.…', '2600:…']
 */
export async function resolveHost(
  hostname: string,
  timeoutMs: number,
  make: (options: { timeout: number; tries: number }) => ResolverLike = (options) =>
    new dns.Resolver(options),
): Promise<readonly string[]> {
  const resolver = make({ timeout: timeoutMs, tries: 1 })
  const timer = setTimeout(() => resolver.cancel(), timeoutMs + 50)
  try {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ])
    const addresses = [
      ...(v4.status === 'fulfilled' ? v4.value : []),
      ...(v6.status === 'fulfilled' ? v6.value : []),
    ]
    if (addresses.length === 0) {
      const reason = v4.status === 'rejected' ? v4.reason : undefined
      throw reason instanceof Error ? reason : new Error('no addresses')
    }
    return addresses
  } finally {
    clearTimeout(timer)
  }
}
