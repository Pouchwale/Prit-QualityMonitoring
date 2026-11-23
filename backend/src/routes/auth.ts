import { Router, type Request } from 'express'
import { z } from 'zod'
import { eq, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, revokedTokens, shifts, users } from '../db/schema'
import {
  MOBILE_ACCESS_OFF,
  authenticate,
  shiftEndedError,
  hashPassword,
  passwordColumns,
  signTokens,
  verifyPassword,
  verifyRefreshToken,
  type ClientApp
} from '../lib/auth'
import { assertLoginAllowed, recordLoginFailure, recordLoginSuccess } from '../lib/loginLimiter'
import { chosenShiftWindow, offShiftMessage, recordShiftLogin, recordShiftLogout, shiftChoices, signInWindow, type SignInWindow } from '../services/workerShifts'
import { moveRemainingChecks } from '../services/shiftTaskCarry'
import { syncWorkerSchedules } from '../services/workerScheduleSync'
import { invalidateCheckGeneration } from '../services/checkGenerator'
import { HttpError, notFound } from '../lib/http'
import { audit } from '../lib/audit'
import { loadAccess } from '../lib/permissions'
import { masterLinkFor, verifyMasterLogin } from '../services/masterLogin'

export const authRouter = Router()

/** A bcrypt hash compared against when the employee ID does not exist (see /login). */
const dummyHash = hashPassword('not-a-real-password')

/** True when this refresh token was ended by signing out. */
async function isRevoked(jti: string | undefined) {
  if (!jti) return false
  const [row] = await db.select({ jti: revokedTokens.jti }).from(revokedTokens).where(eq(revokedTokens.jti, jti))
  return !!row
}

/** Removes revoked tokens that have expired anyway (called by the scheduler). */
export async function purgeExpiredRevokedTokens() {
  await db.delete(revokedTokens).where(lt(revokedTokens.expiresAt, new Date()))
}

export async function loadProfile(userId: string) {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      employeeId: users.employeeId,
      role: users.role,
      designation: users.designation,
      departmentName: departments.name,
      shiftName: shifts.name,
      shiftStartTime: shifts.startTime,
      shiftEndTime: shifts.endTime,
      voiceNotificationLanguage: users.voiceNotificationLanguage,
      workerQualityRole: users.workerQualityRole
    })
    .from(users)
    .leftJoin(departments, eq(users.departmentId, departments.id))
    .leftJoin(shifts, eq(users.shiftId, shifts.id))
    .where(eq(users.id, userId))
  if (!row) throw notFound('User')
  // The admin panel uses these to show only the pages and actions this user may use.
  // `actions`: view / create / edit / delete per module; `permissions`: the older one-word summary (mobile staff screens).
  return { ...row, ...(await loadAccess(row.id, row.role)) }
}

/**
 * The worker chose another shift at sign-in: it becomes their shift, their Check Schedules and the
 * Pending / Missed checks left from the previous shift move with it, all or nothing. It stays their
 * shift until they choose again, so on a day they do not sign in (or after a weekly off) their
 * checks are still created from the last shift they worked.
 */
async function applyShiftChoice(req: Request, worker: typeof users.$inferSelect, shiftId: string) {
  if (worker.shiftId === shiftId) return
  try {
    await db.transaction(async (tx) => {
      await tx.update(users).set({ shiftId }).where(eq(users.id, worker.id))
      await syncWorkerSchedules(tx, req, worker, shiftId)
      await moveRemainingChecks(tx, req, worker.id, worker.shiftId, shiftId)
      await audit(req, 'SELECT_SHIFT_AT_LOGIN', 'User', worker.id, { oldValue: { shiftId: worker.shiftId }, newValue: { shiftId } }, tx)
    })
  } catch (err) {
    if (err instanceof HttpError && err.status === 409) {
      throw new HttpError(409, 'Your checks could not be moved to this shift. Choose your previous shift or ask your supervisor.', 'SHIFT_CHOICE_FAILED')
    }
    throw err
  }
  invalidateCheckGeneration()
}

authRouter.post('/login', async (req, res) => {
  const body = z
    .object({
      employeeId: z.string().trim().min(1, 'Enter your employee ID'),
      password: z.string().min(1, 'Enter your password'),
      /** mobile: the app for every role. worker: older app versions (Workers only). admin: the web panel. */
      app: z.enum(['mobile', 'worker', 'admin']),
      /** This app can show the shift picker. Older apps leave it out and sign in on the worker's shift. */
      askShift: z.boolean().optional(),
      /** The shift the worker chose from the picker. */
      shiftId: z.string().uuid().optional()
    })
    .parse(req.body)

  // An account linked to GP3 Home signs in with its GP3 Home username or its Employee ID; both count
  // as one account for the failed-attempt limit.
  const masterLink = masterLinkFor(body.employeeId)
  const loginId = masterLink?.employeeId ?? body.employeeId
  const ip = req.ip ?? ''
  assertLoginAllowed(ip, loginId)

  const [user] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.employeeId}) = lower(${loginId})`)

  // An unknown employee ID takes as long as a wrong password, so the answer time does not tell
  // which employee IDs exist.
  let passwordOk = await verifyPassword(body.password, user?.passwordHash ?? (await dummyHash))
  // This app's own password still works; otherwise a linked Worker's GP3 Home password is checked there.
  if (!passwordOk && masterLink && user?.role === 'WORKER') passwordOk = await verifyMasterLogin(masterLink, body.password)
  if (!user || !passwordOk) {
    recordLoginFailure(ip, loginId)
    throw new HttpError(401, 'Wrong employee ID or password')
  }
  recordLoginSuccess(ip, loginId)
  if (!user.isActive) {
    throw new HttpError(403, 'Your account is disabled. Please contact your supervisor.')
  }
  if (body.app === 'worker' && (user.role !== 'WORKER' || !user.appAccess)) {
    throw new HttpError(403, 'This account cannot use the worker app. Please contact your supervisor.')
  }
  // The mobile app has no HOD screens: HODs use the web admin panel.
  if (body.app === 'mobile' && user.role === 'HOD') {
    throw new HttpError(403, 'HOD accounts sign in to the web admin panel.')
  }
  if (body.app === 'mobile' && !user.appAccess) {
    throw new HttpError(403, MOBILE_ACCESS_OFF)
  }
  if (body.app === 'admin' && user.role === 'WORKER') {
    throw new HttpError(403, 'This account cannot use the admin panel')
  }

  const app: ClientApp = body.app === 'admin' ? 'web' : 'mobile'

  const now = new Date()
  req.user = {
    id: user.id,
    name: user.name,
    employeeId: user.employeeId,
    role: user.role,
    app,
    ...(await loadAccess(user.id, user.role))
  }

  // Password is right: the worker now chooses a shift (answered without tokens), then signs in with it.
  let chosenWindow: SignInWindow | null = null
  if (user.role === 'WORKER' && app === 'mobile' && (body.askShift || body.shiftId)) {
    const choices = await shiftChoices(user.id, now)
    if (choices && !body.shiftId) return res.json({ needsShift: true, ...choices })
    if (choices && body.shiftId) {
      chosenWindow = choices.shifts.some((s) => s.id === body.shiftId) ? await chosenShiftWindow(user.id, body.shiftId, now) : null
      if (!chosenWindow) throw new HttpError(409, 'That shift cannot be chosen now. Please choose another.', 'SHIFT_NOT_OPEN')
      await applyShiftChoice(req, user, body.shiftId)
    }
  }

  // A worker's app sign-in belongs to their shift (services/workerShifts.ts): a shift they picked
  // lasts until it ends; without a pick, between shifts it waits for the next one.
  const shiftWindow: SignInWindow = chosenWindow ?? (user.role === 'WORKER' && app === 'mobile' ? await signInWindow(user.id, now) : { kind: 'none' })
  if (shiftWindow.kind === 'off') throw new HttpError(403, offShiftMessage(shiftWindow), 'SHIFT_NOT_STARTED')
  const shiftBlock = shiftWindow.kind === 'on' ? shiftWindow.block : null

  await db.update(users).set({ lastLoginAt: now }).where(eq(users.id, user.id))
  const shiftLogin = shiftBlock ? await recordShiftLogin(user.id, shiftBlock, now) : null
  await audit(req, 'LOGIN', 'User', user.id, {
    newValue: {
      app: body.app,
      ...(shiftBlock ? { shift: shiftBlock.shiftName, shiftStart: shiftBlock.start, autoLogoutAt: shiftBlock.end } : {})
    }
  })
  if (shiftLogin?.afterReminder) {
    await audit(req, 'LOGIN_AFTER_REMINDER', 'User', user.id, { newValue: { shift: shiftBlock!.shiftName, remindersSent: shiftLogin.remindersSent } })
  }

  const tokens = signTokens(user, app, shiftBlock?.end ?? null)
  res.json({ ...tokens, user: { ...(await loadProfile(user.id)), sessionEndsAt: tokens.sessionEndsAt } })
})

authRouter.post('/refresh', async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(1) }).parse(req.body)
  const payload = verifyRefreshToken(refreshToken)
  if (await isRevoked(payload.jti)) throw new HttpError(401, 'Session expired. Please sign in again.')

  const [user] = await db.select().from(users).where(eq(users.id, payload.sub))
  if (!user || !user.isActive || user.tokenVersion !== payload.ver) {
    throw new HttpError(401, 'Session expired. Please sign in again.')
  }
  const app: ClientApp = payload.app ?? (user.role === 'WORKER' ? 'mobile' : 'web')
  if (app === 'mobile' && !user.appAccess) throw new HttpError(401, MOBILE_ACCESS_OFF)

  // A sign-in tied to a shift ends with it; a refresh never extends it.
  if (payload.sx && Date.now() >= payload.sx * 1000) throw shiftEndedError()
  let sessionEndsAt = payload.sx ? new Date(payload.sx * 1000) : null
  // A worker's sign-in from before shift sign-in existed is tied to the shift now, or ends.
  if (!payload.sx && user.role === 'WORKER' && app === 'mobile') {
    const window = await signInWindow(user.id)
    if (window.kind === 'off') throw shiftEndedError()
    if (window.kind === 'on') {
      sessionEndsAt = window.block.end
      await recordShiftLogin(user.id, window.block)
    }
  }
  res.json(signTokens(user, app, sessionEndsAt))
})

authRouter.get('/me', authenticate, async (req, res) => {
  // sessionEndsAt: when a worker's shift (and so this sign-in) ends; the app logs out then.
  res.json({ ...(await loadProfile(req.user!.id)), sessionEndsAt: req.user!.sessionEndsAt ?? null })
})

/**
 * Signing out ends this device's session: the app sends its refresh token, which is revoked, so a
 * copy of it can no longer be used. It works with an expired access token too (the refresh token
 * itself proves who is signing out); the short-lived access token runs out on its own.
 */
authRouter.post('/logout', async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(1).optional() }).parse(req.body ?? {})
  if (refreshToken) {
    let payload: ReturnType<typeof verifyRefreshToken> | null = null
    try {
      payload = verifyRefreshToken(refreshToken)
    } catch {
      // Already expired or not a token: nothing to revoke.
    }
    if (payload?.jti && payload.exp) {
      await db
        .insert(revokedTokens)
        .values({ jti: payload.jti, userId: payload.sub, expiresAt: new Date(payload.exp * 1000) })
        .onConflictDoNothing()
      const [user] = await db.select().from(users).where(eq(users.id, payload.sub))
      if (user) {
        if (user.role === 'WORKER') await recordShiftLogout(user.id)
        req.user = { id: user.id, name: user.name, employeeId: user.employeeId, role: user.role, app: payload.app ?? 'web', ...(await loadAccess(user.id, user.role)) }
        await audit(req, 'LOGOUT', 'User', user.id)
      }
    }
  }
  res.status(204).end()
})

/**
 * Password management is Super Admin only: the Super Admin changes their own password here and
 * sets other users' passwords on the Users screen. Every other role is refused, whatever the UI shows.
 */
authRouter.post('/change-password', authenticate, async (req, res) => {
  if (req.user!.role !== 'SUPER_ADMIN') {
    await audit(req, 'CHANGE_PASSWORD_DENIED', 'User', req.user!.id)
    throw new HttpError(403, 'Only the Super Admin can change passwords')
  }
  const body = z
    .object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(6, 'Password must be at least 6 characters')
    })
    .parse(req.body)

  const [user] = await db.select().from(users).where(eq(users.id, req.user!.id))
  if (!user || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
    throw new HttpError(400, 'Current password is wrong')
  }
  const [updated] = await db
    .update(users)
    .set({ ...(await passwordColumns(body.newPassword)), tokenVersion: user.tokenVersion + 1 })
    .where(eq(users.id, user.id))
    .returning()
  await audit(req, 'CHANGE_PASSWORD', 'User', user.id)
  res.json(signTokens(updated, req.user!.app))
})
