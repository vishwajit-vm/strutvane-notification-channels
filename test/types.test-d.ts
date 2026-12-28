/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import type { Token } from '@strutvane/framework/core'
import { describe, expectTypeOf, it } from 'vitest'
import {
  ChannelDeliveryError,
  NcError,
  type NotificationChannelsErrorCode,
  type PackageChannel,
  type PushUrgency,
  SmsMessage,
  type SmsProvider,
  SmsProviderToken,
  WebPushMessage,
} from '../src/index.ts'

describe('public types', () => {
  it('error codes are a closed union', () => {
    // @ts-expect-error: not an error code
    const bad = new NcError('notification_channels_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<NotificationChannelsErrorCode>()
    // @ts-expect-error: retryable is required, so every thrower decides it
    const missing = new ChannelDeliveryError('notification_channels_timeout', 'sms', {})
    expectTypeOf(missing.retryable).toEqualTypeOf<boolean>()
  })

  it('channels and urgencies are closed unions', () => {
    expectTypeOf<PackageChannel>().toEqualTypeOf<'slack' | 'teams' | 'sms' | 'web-push'>()
    expectTypeOf<PushUrgency>().toEqualTypeOf<'very-low' | 'low' | 'normal' | 'high'>()
    // @ts-expect-error: not an urgency
    new WebPushMessage('t').urgency('urgent')
    // @ts-expect-error: ttl is a number of seconds
    new WebPushMessage('t').ttl('1h')
  })

  it('builders chain and keep their type', () => {
    expectTypeOf(new SmsMessage('x').from('+15550000000')).toEqualTypeOf<SmsMessage>()
    // @ts-expect-error: push data is plain JSON, not a function
    new WebPushMessage('t').data({ run: () => 1 })
  })

  it('an SMS provider binds to its token only with the full interface', () => {
    expectTypeOf(SmsProviderToken).toEqualTypeOf<Token<SmsProvider>>()
    const partial = { name: 'mine' }
    // @ts-expect-error: send() is missing
    const provider: SmsProvider = partial
    expectTypeOf(provider).not.toBeAny()
  })
})
