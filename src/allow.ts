/**
 * The rules for `http.allow`, the only way past the SSRF guard: internal ranges or hosts a webhook
 * may reach on purpose.
 *
 * Checked at boot, so a typo stops the app instead of failing every send later, and so an entry
 * can't quietly switch the guard off:
 *
 * - a CIDR range no wider than /8 (IPv4) or /32 (IPv6): `0.0.0.0/0` or `::/0` would allow everything;
 * - never a range that touches the cloud metadata or link-local ranges (`169.254.0.0/16`,
 *   `fe80::/10`, `fd00:ec2::/32`, and IPv4-mapped `169.254.x.x`): reaching the metadata service is
 *   what SSRF attacks are after, and no webhook lives there;
 * - or an exact host name, never a wildcard: the framework doesn't check the address of an allowed
 *   host, so `*.com` would let any name that resolves to `169.254.169.254` through.
 *
 * @module
 */
import { BlockList, isIP } from 'node:net'
import { HOST_PATTERN } from './hosts.ts'

type Family = 'ipv4' | 'ipv6'

/** Ranges an allow entry may never overlap. */
const FORBIDDEN: readonly (readonly [string, number, Family])[] = Object.freeze([
  ['169.254.0.0', 16, 'ipv4'],
  ['fe80::', 10, 'ipv6'],
  ['fd00:ec2::', 32, 'ipv6'],
  ['::ffff:a9fe:0', 112, 'ipv6'],
  // Azure's platform endpoint, which the framework doesn't refuse yet (src/http/resolver.ts).
  ['168.63.129.16', 32, 'ipv4'],
])

function subnet(address: string, prefix: number, family: Family): BlockList {
  const list = new BlockList()
  list.addSubnet(address, prefix, family)
  return list
}

/** Do two ranges overlap? Two prefixes overlap exactly when one holds the other's network address. */
function overlaps(address: string, prefix: number, family: Family): boolean {
  const own = subnet(address, prefix, family)
  return FORBIDDEN.some(
    ([network, bits, kind]) =>
      kind === family &&
      (own.check(network, kind) || subnet(network, bits, kind).check(address, kind)),
  )
}

/**
 * What is wrong with one `http.allow` entry, or `undefined` when it is acceptable.
 *
 * @example
 * allowProblem('10.1.2.0/24') // undefined
 * allowProblem('0.0.0.0/0') // 'wider than /8'
 */
export function allowProblem(entry: string): string | undefined {
  const slash = entry.indexOf('/')
  const address = slash === -1 ? entry : entry.slice(0, slash)
  const version = isIP(address)
  if (version === 0) {
    if (slash !== -1) return 'not a valid CIDR range'
    return HOST_PATTERN.test(entry) && !entry.includes('*')
      ? undefined
      : 'neither a CIDR range nor an exact host name (wildcards are not allowed)'
  }
  const family: Family = version === 4 ? 'ipv4' : 'ipv6'
  const max = version === 4 ? 32 : 128
  const min = version === 4 ? 8 : 32
  const prefixText = slash === -1 ? String(max) : entry.slice(slash + 1)
  if (!/^[0-9]{1,3}$/.test(prefixText) || Number(prefixText) > max) return 'not a valid CIDR range'
  const prefix = Number(prefixText)
  if (prefix < min) return `wider than /${min}`
  if (overlaps(address, prefix, family))
    return 'overlapping the metadata or link-local ranges (169.254.0.0/16, fe80::/10, fd00:ec2::/32)'
  return undefined
}
