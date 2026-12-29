/**
 * The message builders: escaping (mention and link injection), limits per part, control
 * characters (bidi overrides included), safe links, and the payload sizes the services accept.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { escapeSlack, SLACK_LIMITS, SlackMessage } from '../src/messages/slack.ts'
import { asSmsMessage, MAX_SMS_LENGTH, SmsMessage } from '../src/messages/sms.ts'
import { escapeTeamsMarkdown, TEAMS_LIMITS, TeamsMessage } from '../src/messages/teams.ts'
import { WebPushMessage } from '../src/messages/web-push.ts'
import { MAX_PLAINTEXT } from '../src/push/crypto.ts'

const problemsOf = (result: { ok: boolean; problems?: readonly string[] }): readonly string[] =>
  result.ok ? [] : (result.problems ?? [])

describe('SlackMessage', () => {
  it('renders every block kind, escaped, with buttons in one actions block', () => {
    const result = new SlackMessage('Hi <@U123> & <!here>')
      .header('Head <b>')
      .section('*bold* <https://evil|click>')
      .fields(['a', 'b>'])
      .divider()
      .context('ctx &')
      .button('Open', 'https://app.example.com/1')
      .button('Two', 'https://app.example.com/2')
      .render('production')
    expect(result).toEqual({
      ok: true,
      body: {
        text: 'Hi &lt;@U123&gt; &amp; &lt;!here&gt;',
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: 'Head &lt;b&gt;', emoji: true } },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: '*bold* &lt;https://evil|click&gt;', verbatim: true },
          },
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: 'a', verbatim: true },
              { type: 'mrkdwn', text: 'b&gt;', verbatim: true },
            ],
          },
          { type: 'divider' },
          { type: 'context', elements: [{ type: 'mrkdwn', text: 'ctx &amp;', verbatim: true }] },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Open' },
                url: 'https://app.example.com/1',
              },
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Two' },
                url: 'https://app.example.com/2',
              },
            ],
          },
        ],
      },
    })
    expect(new SlackMessage('only text').render('production')).toEqual({
      ok: true,
      body: { text: 'only text' },
    })
  })

  it('lists every problem: empty, too long, control characters, bad links, too many parts', () => {
    const many = new SlackMessage('')
      .header('x'.repeat(SLACK_LIMITS.header + 1))
      .header('line\nbreak')
      .section('\u202Eevil')
      .fields([])
      .fields(Array.from({ length: 11 }, () => 'f'))
      .button('ok', 'javascript:alert(1)')
      .button('ok', 'http://app.example.com')
      .button('ok', `https://a.example.com/${'x'.repeat(3000)}`)
    expect(problemsOf(many.render('production'))).toEqual([
      'The text must be non-empty text.',
      'A header may have at most 150 characters (& < > count as 4 to 5 once escaped).',
      'A header contains control characters.',
      'A section contains control characters.',
      'Fields must list 1 to 10 items.',
      'Fields must list 1 to 10 items.',
      'A button URL must be an https address of at most 3000 characters.',
      'A button URL must be an https address of at most 3000 characters.',
      'A button URL must be an https address of at most 3000 characters.',
    ])
    // http links are fine for a local receiver in development.
    expect(new SlackMessage('x').button('ok', 'http://localhost:3000').render('local').ok).toBe(
      true,
    )
    const buttons = new SlackMessage('x')
    for (let i = 0; i < 26; i++) buttons.button('b', 'https://a.example.com')
    expect(problemsOf(buttons.render('production'))).toEqual([
      'A Slack message may have at most 25 buttons.',
    ])
    const blocks = new SlackMessage('x')
    for (let i = 0; i < 51; i++) blocks.divider()
    expect(problemsOf(blocks.render('production'))[0]).toContain('at most 50 blocks')
  })

  it('measures length after escaping, and refuses invisible characters in one-line text', () => {
    // 30 ampersands are 150 characters once escaped: the limit exactly. 31 are too many.
    expect(new SlackMessage('x').header('&'.repeat(30)).render('production').ok).toBe(true)
    expect(problemsOf(new SlackMessage('x').header('&'.repeat(31)).render('production'))).toEqual([
      'A header may have at most 150 characters (& < > count as 4 to 5 once escaped).',
    ])
    for (const invisible of ['\u200B', '\u200C', '\u200E', '\u200F', '\u061C', '\uFEFF'])
      expect(
        problemsOf(new SlackMessage('x').header(`pay${invisible}pal`).render('production')),
      ).toEqual(['A header contains control characters.'])
    // The zero-width joiner builds emoji sequences, so it stays allowed.
    expect(
      new SlackMessage('x').header('Team \u{1F468}\u200D\u{1F4BB}').render('production').ok,
    ).toBe(true)
  })

  it('never leaves a raw <, > or & in any text (property)', async () => {
    await fc.assert(
      fc.property(fc.string(), (text) => {
        const escaped = escapeSlack(text)
        expect(escaped.replaceAll(/&(amp|lt|gt);/g, '')).not.toMatch(/[<>&]/)
      }),
    )
  })
})

describe('TeamsMessage', () => {
  it('renders an Adaptive Card with facts and actions, Markdown escaped, labels kept', () => {
    const result = new TeamsMessage('Paid *now*')
      .text('See [this](https://evil)')
      .fact('Amount', '€_120_')
      .action('Open [x]', 'https://app.example.com/1')
      .render('production')
    expect(result.ok).toBe(true)
    const card = (
      result as unknown as { body: { attachments: { content: Record<string, unknown> }[] } }
    ).body.attachments[0]?.content
    expect(card?.['version']).toBe('1.4')
    expect(card?.['body']).toEqual([
      { type: 'TextBlock', text: 'Paid \\*now\\*', weight: 'Bolder', size: 'Medium', wrap: true },
      { type: 'TextBlock', text: 'See \\[this\\]\\(https://evil\\)', wrap: true },
      { type: 'FactSet', facts: [{ title: 'Amount', value: '€\\_120\\_' }] },
    ])
    expect(card?.['actions']).toEqual([
      { type: 'Action.OpenUrl', title: 'Open [x]', url: 'https://app.example.com/1' },
    ])
    const plain = new TeamsMessage('t').render('production')
    expect(JSON.stringify(plain)).not.toContain('actions')
  })

  it('lists problems and refuses an envelope over 28 KB', () => {
    const message = new TeamsMessage('')
    for (let i = 0; i < 21; i++) message.fact('k', 'v')
    for (let i = 0; i < 6; i++) message.action('l', 'javascript:x')
    message.action('a\u0000', 'https://a.example.com')
    const problems = problemsOf(message.render('production'))
    expect(problems[0]).toBe('The title must be non-empty text.')
    expect(problems).toContain(`A Teams message may have at most ${TEAMS_LIMITS.facts} facts.`)
    expect(problems).toContain(`A Teams message may have at most ${TEAMS_LIMITS.actions} actions.`)
    expect(problems).toContain('An action URL must be an https address.')
    expect(problems).toContain('An action label contains control characters.')
    const big = new TeamsMessage('t')
    for (let i = 0; i < 8; i++) big.text('x'.repeat(3999))
    expect(problemsOf(big.render('production'))).toEqual([
      `A Teams message may be at most ${TEAMS_LIMITS.bytes} bytes as JSON.`,
    ])
    expect(problemsOf(new TeamsMessage('t').text('y'.repeat(4001)).render('production'))).toEqual([
      'A text may have at most 4000 characters.',
    ])
  })

  it('escapes every Markdown character (property)', async () => {
    await fc.assert(
      fc.property(fc.string(), (text) => {
        const escaped = escapeTeamsMarkdown(text)
        expect(escaped.replaceAll(/\\./g, '')).not.toMatch(/[\\`*_{}[\]()#+\-.!|<>~]/)
      }),
    )
  })
})

describe('SmsMessage', () => {
  it('checks the text and the sender', () => {
    expect(new SmsMessage('Hi\tthere\nok').check()).toEqual({
      ok: true,
      content: 'Hi\tthere\nok',
      from: undefined,
    })
    expect(new SmsMessage('Hi').from('+15550000000').check()).toMatchObject({
      ok: true,
      from: '+15550000000',
    })
    expect(new SmsMessage('Hi').from('ACME Ltd').check()).toMatchObject({
      ok: true,
      from: 'ACME Ltd',
    })
    expect(problemsOf(new SmsMessage('  ').check())).toEqual(['The text must not be empty.'])
    expect(problemsOf(new SmsMessage('x'.repeat(MAX_SMS_LENGTH + 1)).check())).toEqual([
      'An SMS may have at most 1600 characters.',
    ])
    expect(problemsOf(new SmsMessage('a\u0007b').check())).toEqual([
      'The text contains control characters.',
    ])
    for (const sender of ['12345', 'TOOLONGSENDER', '+0123', 'a-b'])
      expect(problemsOf(new SmsMessage('x').from(sender).check()), sender).toHaveLength(1)
    const message = new SmsMessage('Hi').from('X1')
    expect([message.content, message.sender]).toEqual(['Hi', 'X1'])
  })

  it('accepts a message or a string from toSms()', () => {
    const message = new SmsMessage('a')
    expect(asSmsMessage(message)).toBe(message)
    expect(asSmsMessage('b')?.content).toBe('b')
    expect(asSmsMessage(1)).toBeUndefined()
  })
})

describe('trusted text', () => {
  it('sends Slack .mrkdwn() as written, still checked', () => {
    const result = new SlackMessage('t')
      .mrkdwn('<https://app.example.com|Open> *now*')
      .render('production')
    expect(JSON.stringify(result)).toContain('<https://app.example.com|Open> *now*')
    const bad = new SlackMessage('t').mrkdwn('').mrkdwn('x\u0007').mrkdwn('y'.repeat(3001))
    const refused = bad.render('production')
    expect(refused.ok).toBe(false)
    expect(JSON.stringify(refused)).toMatch(/non-empty.*control characters.*at most 3000/)
  })

  it('sends Teams .markdown() as written next to escaped .text()', () => {
    const result = new TeamsMessage('t')
      .text('[x](https://evil)')
      .markdown('[Open](https://app.example.com)')
      .render('production')
    const json = JSON.stringify(result)
    expect(json).toContain('[Open](https://app.example.com)')
    expect(json).toContain(JSON.stringify(escapeTeamsMarkdown('[x](https://evil)')).slice(1, -1))
    expect(new TeamsMessage('t').markdown('').render('production').ok).toBe(false)
  })
})

describe('WebPushMessage', () => {
  it('keeps a click URL on the app unless external links are allowed', () => {
    const rules = { appUrl: 'https://app.example.com' }
    expect(new WebPushMessage('t').url('/invoices/1').render('production', rules).ok).toBe(true)
    expect(
      new WebPushMessage('t').url('https://app.example.com/x').render('production', rules).ok,
    ).toBe(true)
    const away = new WebPushMessage('t').url('https://evil.example/x')
    expect(away.render('production', rules)).toMatchObject({ ok: false })
    expect(JSON.stringify(away.render('production', rules))).toContain('allowExternalUrls')
    expect(away.render('production', { ...rules, allowExternalUrls: true }).ok).toBe(true)
    // Without APP_URL only app paths pass.
    expect(away.render('production', {}).ok).toBe(false)
    expect(away.render('production', { appUrl: 'not a url' }).ok).toBe(false)
  })

  it('renders the payload and options', () => {
    const result = new WebPushMessage('Title')
      .body('Body\nline')
      .icon('/icon.png')
      .badge('https://cdn.example.com/b.png')
      .url('/invoices/1')
      .tag('inv-1')
      .data({ id: 1, nested: [true, null, 'x'] })
      .ttl(120)
      .urgency('high')
      .topic('invoice_1')
      .render('production')
    expect(result).toEqual({
      ok: true,
      payload: JSON.stringify({
        title: 'Title',
        body: 'Body\nline',
        icon: '/icon.png',
        badge: 'https://cdn.example.com/b.png',
        url: '/invoices/1',
        tag: 'inv-1',
        data: { id: 1, nested: [true, null, 'x'] },
      }),
      ttl: 120,
      urgency: 'high',
      topic: 'invoice_1',
    })
    expect(new WebPushMessage('t').render('production')).toEqual({
      ok: true,
      payload: '{"title":"t"}',
      ttl: undefined,
      urgency: 'normal',
      topic: undefined,
    })
  })

  it('lists every problem', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const bad = new WebPushMessage('')
      .body('\u2028')
      .tag('t'.repeat(101))
      .icon('javascript:alert(1)')
      .badge('//evil.example.com/x')
      .url('/a\\b')
      .ttl(-1)
      .urgency('urgent' as never)
      .topic('bad topic!')
      .data(cyclic as never)
    expect(problemsOf(bad.render('production'))).toEqual([
      'The title must be non-empty text.',
      'The body contains control characters.',
      'The tag may have at most 100 characters.',
      'The icon must be an https URL or an app path such as /invoices/42.',
      'The badge must be an https URL or an app path such as /invoices/42.',
      'The url must be an https URL or an app path such as /invoices/42.',
      'ttl must be a whole number of seconds from 0 to 2419200.',
      'urgency must be one of very-low, low, normal, high.',
      'topic must be 1 to 32 letters, digits, - or _.',
      'data must be plain JSON.',
    ])
    expect(
      problemsOf(new WebPushMessage('t'.repeat(201)).ttl(1.5).render('production')),
    ).toHaveLength(2)
    const big = new WebPushMessage('t').data({ blob: 'x'.repeat(MAX_PLAINTEXT) })
    expect(problemsOf(big.render('production'))).toEqual([
      `A push payload may be at most ${MAX_PLAINTEXT} bytes as JSON.`,
    ])
  })
})
