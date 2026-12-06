import { sql, type SQL, type AnyColumn } from 'drizzle-orm'

/**
 * Test accounts (users.is_test_account, e.g. TEST) are for trying the apps out: they never appear
 * in a report, a score, a dashboard figure or a report email. Every report query adds this
 * condition on the column holding the worker / user id; a row with no user (null) is kept.
 */
export const notTestAccount = (userIdColumn: AnyColumn | SQL): SQL =>
  sql`(${userIdColumn} is null or ${userIdColumn} not in (select id from users where is_test_account))`
