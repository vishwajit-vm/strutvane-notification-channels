/**
 * Web push on `node:crypto`, without a dependency (RFC-0038 §4.5):
 *
 * - **RFC 8291** (*Message Encryption for Web Push*, 2017): ECDH P-256 between a fresh sender key
 *   and the browser's `p256dh` key, HKDF-SHA-256 keyed with the browser's `auth` secret, then the
 *   RFC 8188 `aes128gcm` content coding in a single record of 4096 octets. A fresh ephemeral key
 *   and a fresh 16-byte salt per message, so no two messages share a key or nonce.
 * - **RFC 8292** (*VAPID*, 2017): an ES256 JWT `{ aud: <push service origin>, exp, sub }` signed with
 *   the app's key, sent as `Authorization: vapid t=<jwt>, k=<public key>`.
 *
 * Checked against the RFC 8291 Appendix A example in the tests (fixed key and salt), and by
 * decrypting with an independent implementation of the receiver side.
 *
 * @module
 */
import { createCipheriv, createECDH, createHmac, randomBytes, sign } from 'node:crypto'
import { fromBase64Url, publicKeyOf, toBase64Url, type VapidKeys } from './keys.ts'

/** The record size this package sends (RFC 8291 §4: push services must accept 4096 octets). */
export const RECORD_SIZE = 4096

/**
 * The largest plaintext: 4096 − 86 header − 16 tag − 1 padding delimiter (RFC 8291 §4: "at most,
 * 3993 octets of plaintext").
 */
export const MAX_PLAINTEXT = 3993

/** VAPID JWTs live this long (RFC 8292 allows at most 24 hours). */
export const VAPID_TTL_SECONDS: number = 12 * 60 * 60

/**
 * The browser's keys from `PushSubscription.toJSON().keys`, decoded and checked.
 *
 * @example
 * const keys = subscriptionKeys({ p256dh: '…', auth: '…' })
 */
export interface SubscriptionKeys {
  /** The browser's uncompressed P-256 point (65 bytes). */
  readonly p256dh: Buffer
  /** The browser's 16-byte authentication secret. */
  readonly auth: Buffer
}

/**
 * Decode and check subscription keys, or `undefined` when they are not a P-256 point on the curve
 * and a 16-byte secret.
 *
 * @example
 * subscriptionKeys({ p256dh: 'BCVx…', auth: 'BTBZ…' })
 */
export function subscriptionKeys(raw: {
  readonly p256dh: string
  readonly auth: string
}): SubscriptionKeys | undefined {
  const p256dh = fromBase64Url(raw.p256dh)
  const auth = fromBase64Url(raw.auth)
  if (p256dh === undefined || auth === undefined || auth.length !== 16) return undefined
  if (publicKeyOf(p256dh) === undefined) return undefined
  return { p256dh, auth }
}

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** HKDF-Expand for one block (L ≤ 32), which is all RFC 8291 needs. */
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length)
}

/**
 * What tests inject to reproduce a known vector; production never passes these.
 *
 * @example
 * encryptPayload(text, keys, { salt, senderPrivateKey })
 */
export interface EncryptOptions {
  readonly salt?: Uint8Array
  readonly senderPrivateKey?: Uint8Array
}

/**
 * Encrypt a push message for one subscription (RFC 8291 + RFC 8188 `aes128gcm`). Returns the
 * request body: the 86-octet header (salt, record size, sender public key) and the ciphertext.
 *
 * @throws RangeError when the plaintext is longer than {@link MAX_PLAINTEXT}
 * @example
 * const body = encryptPayload(Buffer.from('{"title":"Hi"}'), keys)
 */
export function encryptPayload(
  plaintext: Uint8Array,
  keys: SubscriptionKeys,
  options: EncryptOptions = {},
): Buffer {
  if (plaintext.length > MAX_PLAINTEXT)
    throw new RangeError(`A push payload may have at most ${MAX_PLAINTEXT} bytes.`)
  const sender = createECDH('prime256v1')
  if (options.senderPrivateKey === undefined) sender.generateKeys()
  else sender.setPrivateKey(options.senderPrivateKey)
  const senderPublic = sender.getPublicKey()
  const shared = sender.computeSecret(keys.p256dh)
  const salt = Buffer.from(options.salt ?? randomBytes(16))

  // RFC 8291 §3.4: IKM = HKDF(auth, ecdh_secret, "WebPush: info" 0x00 ua_public as_public, 32).
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'latin1'),
    keys.p256dh,
    senderPublic,
  ])
  const ikm = expand(hmac(keys.auth, shared), keyInfo, 32)
  // RFC 8188 §2.2–2.3: CEK and NONCE from PRK = HMAC(salt, IKM).
  const prk = hmac(salt, ikm)
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16)
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12)

  // One record, so it is the last one: the padding delimiter is 0x02 with no padding after it.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  const header = Buffer.alloc(16 + 4 + 1)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(senderPublic.length, 20)
  return Buffer.concat([header, senderPublic, ciphertext])
}

/**
 * The `Authorization` header for a push service (RFC 8292 §3): a JWT for the endpoint's origin,
 * valid for {@link VAPID_TTL_SECONDS}.
 *
 * @example
 * vapidAuthorization(new URL(endpoint).origin, keys, Date.now())
 */
export function vapidAuthorization(audience: string, keys: VapidKeys, nowMs: number): string {
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = toBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(nowMs / 1000) + VAPID_TTL_SECONDS,
        sub: keys.subject,
      }),
    ),
  )
  const input = `${header}.${claims}`
  const signature = sign('sha256', Buffer.from(input), {
    key: keys.signingKey,
    dsaEncoding: 'ieee-p1363',
  })
  return `vapid t=${input}.${toBase64Url(signature)}, k=${keys.publicKey}`
}
