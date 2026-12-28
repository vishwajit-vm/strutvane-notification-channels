/**
 * The container tokens this package binds or reads.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { Fetcher } from './http/transport.ts'
import type { PreferenceGate } from './preferences/gate.ts'
import type { PreferenceStore } from './preferences/store.ts'
import type { NcSettings } from './settings.ts'
import type { SmsProvider } from './sms/provider.ts'

/**
 * The resolved settings (bound in `register()`).
 *
 * @example
 * app.make(NcSettingsToken).channels
 */
export const NcSettingsToken: Token<NcSettings> = token<NcSettings>(
  'strutvane.notification-channels.settings',
)

/**
 * The preference store: read or change a user's choices from app code.
 *
 * @example
 * await app.make(PreferenceStoreToken).setPreferences({ type: 'users', id: '7' }, [{ type: '*', channel: 'sms', enabled: false }])
 */
export const PreferenceStoreToken: Token<PreferenceStore> = token<PreferenceStore>(
  'strutvane.notification-channels.store',
)

/**
 * The preference gate: decides deliveries (and backs {@link respectsPreferences}).
 *
 * @example
 * await app.make(PreferenceGateToken).allows({ notifiable, tenantId, type, channel: 'mail' })
 */
export const PreferenceGateToken: Token<PreferenceGate> = token<PreferenceGate>(
  'strutvane.notification-channels.gate',
)

/**
 * Your own SMS provider: bind it here in a provider's `register()` and the `sms` channel uses it
 * instead of `SMS_DRIVER`.
 *
 * @example
 * app.container.value(SmsProviderToken, new MyProvider())
 */
export const SmsProviderToken: Token<SmsProvider> = token<SmsProvider>(
  'strutvane.notification-channels.sms-provider',
)

/**
 * The fetch the channels use (the framework's `safeFetch` unless bound): for tests that aim the
 * channels at a local receiver. Honoured only when `APP_ENV` is `local` or `testing`; in any other
 * environment the app refuses to boot with it bound, because it would replace the SSRF guard and
 * receive every credential the channels send.
 *
 * @example
 * app.container.value(NcFetcherToken, myRecordingFetch)
 */
export const NcFetcherToken: Token<Fetcher> = token<Fetcher>(
  'strutvane.notification-channels.fetcher',
)
