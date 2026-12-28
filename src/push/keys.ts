/**
 * P-256 keys for web push: the app's VAPID key pair (RFC 8292) and the browser's subscription
 * keys (RFC 8291). All base64url, as browsers and `web-push` tools write them.
 *
 * Keys are checked strictly because a bad key fails late and quietly otherwise: a VAPID pair whose
 * halves don't match makes every push service answer 401/403, and a subscription key that is not
 * a point on the curve can't be used to encrypt anything.
 *
 * @module
 */
import { createECDH, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { configError } from '../errors.ts'

/** base64url without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/

/**
 * Decode base64url, or `undefined` when the text isn't base64url (padding `=` is tolerated).
 *
 * @example
 * fromBase64Url('AQID') // Uint8Array [1, 2, 3]
 */
export function fromBase64Url(text: string): Buffer | undefined {
  const bare = text.replace(/=+$/, '')
  if (bare.length === 0 || !BASE64URL.test(bare)) return undefined
  return Buffer.from(bare, 'base64url')
}

/**
 * Encode as base64url without padding.
 *
 * @example
 * toBase64Url(Buffer.from([1, 2, 3])) // 'AQID'
 */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/**
 * The public key of a P-256 point as a `KeyObject`, or `undefined` when the 65 bytes are not an
 * uncompressed point on the curve.
 *
 * @example
 * publicKeyOf(point)?.asymmetricKeyType // 'ec'
 */
export function publicKeyOf(point: Uint8Array): KeyObject | undefined {
  if (point.length !== 65 || point[0] !== 0x04) return undefined
  try {
    return createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: toBase64Url(point.subarray(1, 33)),
        y: toBase64Url(point.subarray(33, 65)),
      },
      format: 'jwk',
    })
  } catch {
    return undefined
  }
}

/**
 * The app's VAPID identity, checked.
 *
 * @example
 * const keys: VapidKeys = checkVapidKeys({ publicKey, privateKey, subject: 'mailto:ops@example.com' })
 */
export interface VapidKeys {
  /** The uncompressed public point (65 bytes), base64url: what browsers subscribe with. */
  readonly publicKey: string
  /** The signing key (never logged, never serialised). */
  readonly signingKey: KeyObject
  /** `mailto:` or `https:` contact for push services. */
  readonly subject: string
}

/**
 * Check a VAPID key pair and subject. The private key must be 32 bytes, the public key the
 * matching uncompressed point. Error messages name the `.env` key, never the value.
 *
 * @throws NcError `notification_channels_invalid_config`
 * @example
 * checkVapidKeys({ publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: 'mailto:ops@example.com' })
 */
export function checkVapidKeys(input: {
  readonly publicKey: string | undefined
  readonly privateKey: string | undefined
  readonly subject: string | undefined
}): VapidKeys {
  const hint = 'Run node strut notification-channels:vapid and copy both lines into .env.'
  if (input.publicKey === undefined || input.privateKey === undefined)
    throw configError(`web-push needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY. ${hint}`)
  const publicPoint = fromBase64Url(input.publicKey)
  const privateScalar = fromBase64Url(input.privateKey)
  if (publicPoint === undefined || publicKeyOf(publicPoint) === undefined)
    throw configError(`VAPID_PUBLIC_KEY is not a base64url P-256 public key. ${hint}`)
  if (privateScalar === undefined || privateScalar.length !== 32)
    throw configError(`VAPID_PRIVATE_KEY is not a base64url 32-byte P-256 private key. ${hint}`)
  let derived: Buffer
  try {
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(privateScalar)
    derived = ecdh.getPublicKey()
  } catch {
    throw configError(`VAPID_PRIVATE_KEY is not a valid P-256 private key. ${hint}`)
  }
  if (!derived.equals(publicPoint))
    throw configError(`VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not one key pair. ${hint}`)
  const subject = input.subject
  if (
    subject === undefined ||
    subject.length > 200 ||
    !URL.canParse(subject) ||
    !['mailto:', 'https:'].includes(new URL(subject).protocol)
  )
    throw configError(
      'VAPID_SUBJECT must be a mailto: address or an https: URL where push services can reach you (RFC 8292).',
    )
  const signingKey = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: toBase64Url(privateScalar),
      x: toBase64Url(publicPoint.subarray(1, 33)),
      y: toBase64Url(publicPoint.subarray(33, 65)),
    },
    format: 'jwk',
  })
  return Object.freeze({ publicKey: toBase64Url(publicPoint), signingKey, subject })
}

/**
 * A fresh VAPID key pair, base64url (what `notification-channels:vapid` prints).
 *
 * @example
 * const { publicKey, privateKey } = generateVapidKeys()
 */
export function generateVapidKeys(): { readonly publicKey: string; readonly privateKey: string } {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  // getPrivateKey() drops leading zero bytes (about 1 key in 256 comes out shorter), but VAPID
  // and JWK need the scalar as exactly 32 bytes: pad it back on the left.
  const scalar = Buffer.alloc(32)
  const raw = ecdh.getPrivateKey()
  raw.copy(scalar, 32 - raw.length)
  return { publicKey: toBase64Url(ecdh.getPublicKey()), privateKey: toBase64Url(scalar) }
}
