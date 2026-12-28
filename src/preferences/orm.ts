/**
 * The ORM as this package uses it: three internal tables, read and written only here.
 *
 * The framework's `Model(table)` is typed for app models generated from a schema; this package's
 * tables are known only at run time, so the one audited cast below describes exactly the part of
 * the ORM API used (the same approach as `@strutvane/tags`). Values reach SQL only as bound
 * parameters, and the ORM adds the tenant scope (and PostgreSQL row-level security applies) when
 * the table has a tenant column.
 *
 * @module
 */
import { Model } from '@strutvane/framework/database'

/** A row as a model instance: its columns as properties, plus save and delete. */
export interface Row {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/**
 * The query builder methods this package uses.
 *
 * @example
 * await model.query().where('notifiable_id', '7').orderBy('id', 'asc').get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '>' | '=', value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<Row[]>
  first(): Promise<Row | undefined>
  count(): Promise<number>
}

/**
 * A table's model as this package uses it.
 *
 * @example
 * const preferences = rowModel('notification_preferences')
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The table's facts from the app's schema snapshot (throws when the table is unknown). */
  info(): { readonly columns: ReadonlyMap<string, unknown> }
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

const untyped = Model as unknown as UntypedModel

/**
 * The model for one of this package's tables.
 *
 * @example
 * rowModel('notification_push_subscriptions').query().count()
 */
export function rowModel(table: string): RowModel {
  return untyped(table)
}

/**
 * Is the table in the app's schema? (`false` before `node strut migrate`.)
 *
 * @example
 * if (!tableExists('notification_preferences')) logger.warn('…')
 */
export function tableExists(table: string): boolean {
  try {
    rowModel(table).info()
    return true
  } catch {
    return false
  }
}

/**
 * Does the table have `column` in the app's schema snapshot? `false` for an unknown table.
 *
 * @example
 * hasColumn('notification_preferences', 'tenant_id') // true once migrated with tenancy on
 */
export function hasColumn(table: string, column: string): boolean {
  try {
    return rowModel(table).info().columns.has(column)
  } catch {
    return false
  }
}

/**
 * A boolean column as stored by any engine (`true`, `1`, `'1'`, `'t'`).
 *
 * @example
 * truthy(1) // true
 */
export function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true'
}

/**
 * A timestamp column as an ISO string (engines return a `Date`, a string or a number), or
 * `undefined`.
 *
 * @example
 * isoOf(new Date(0)) // '1970-01-01T00:00:00.000Z'
 */
export function isoOf(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(
      value.includes('T') || value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`,
    )
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
  }
  return undefined
}
