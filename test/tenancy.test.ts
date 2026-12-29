/**
 * Reading `config/tenancy.ts` as text (`src/install/tenancy.ts`): every shape an app can have,
 * the JSON shape create-strutvane writes included (acceptance A-16).
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_TENANT_COLUMN, readTenancy, withoutComments } from '../src/install/tenancy.ts'

describe('readTenancy', () => {
  it.each([
    ['bare key', 'export default { enabled: true }'],
    ['double-quoted key (create-strutvane JSON)', 'export default {\n  "enabled": true\n}'],
    ['single-quoted key', "export default { 'enabled': true }"],
    ['template-quoted key', 'export default { `enabled`: true }'],
    ['spaces and line breaks', 'export default {\n\tenabled\n  :\n   true ,\n}'],
    ['after other keys', "export default { column: 'tenant_id', enabled: true }"],
  ])('reads enabled: true with a %s', (_shape, source) => {
    expect(readTenancy(source).enabled).toBe(true)
  })

  it.each([
    ['bare key', 'export default { enabled: false }'],
    ['quoted key', 'export default { "enabled": false, "column": "tenant_id" }'],
  ])('reads enabled: false with a %s', (_shape, source) => {
    expect(readTenancy(source).enabled).toBe(false)
  })

  it('says nothing when the value is computed, missing, or only in a comment', () => {
    expect(readTenancy('export default { enabled: env.bool("TEAMS") }').enabled).toBeUndefined()
    expect(readTenancy('export default {}').enabled).toBeUndefined()
    expect(readTenancy('// enabled: true\nexport default { enabled: false }').enabled).toBe(false)
    expect(readTenancy('/* "enabled": true */ export default {}').enabled).toBeUndefined()
    expect(readTenancy('export default { enabledFor: true }').enabled).toBeUndefined()
  })

  it('tells a computed value apart from a missing one', () => {
    expect(readTenancy('export default { enabled: env.bool("TEAMS") }').computed).toBe(true)
    expect(readTenancy('export default { "enabled": process.env.TEAMS === "1" }').computed).toBe(
      true,
    )
    expect(readTenancy('export default {}').computed).toBe(false)
    expect(readTenancy('// enabled: env.x\nexport default {}').computed).toBe(false)
    expect(readTenancy('export default { "enabled": true }').computed).toBe(false)
  })

  it('reads the tenant column with the key bare or quoted, else the default', () => {
    expect(readTenancy("export default { enabled: true, column: 'team_id' }").column).toBe(
      'team_id',
    )
    expect(readTenancy('export default { "enabled": true, "column": "org_id" }').column).toBe(
      'org_id',
    )
    expect(readTenancy('export default { enabled: true }').column).toBe(DEFAULT_TENANT_COLUMN)
  })

  it('never takes an unsafe column name', () => {
    expect(readTenancy('export default { "column": "x\'); drop" }').column).toBe(
      DEFAULT_TENANT_COLUMN,
    )
    expect(readTenancy('export default { column: "Team-Id" }').column).toBe(DEFAULT_TENANT_COLUMN)
  })
})

describe('withoutComments', () => {
  it('drops block and line comments and keeps // inside a quoted URL', () => {
    expect(withoutComments('a /* x */ b // y\nc')).toBe('a  b \nc')
    expect(withoutComments("url: 'https://example.com'")).toBe("url: 'https://example.com'")
  })
})
