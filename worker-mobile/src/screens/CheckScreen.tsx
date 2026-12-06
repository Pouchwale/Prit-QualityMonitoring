import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkerFeatures } from '../worker/features'
import { View, ScrollView, Pressable, BackHandler, Platform, TextInput, Modal, useWindowDimensions } from 'react-native'
import { Text } from '../components/ui/Text'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { KeyboardAvoider, KeyboardAwareScrollView, useRevealInput, type KeyboardAwareScrollViewHandle } from '../utils/keyboard'
import { ApiError, endJob, getCheckForm, getCheckRecord, getTodayChecks, sendAhead, submitCheck, submitException } from '../services/api'
import { draftStorage } from '../services/storage'
import { loadRecentCodes, rememberRecentCode, type RecentCode } from '../services/recentCodes'
import { showDialog, showError, showMissingItems, showSuccess } from '../utils/dialog'
import type { DialogItem } from '../components/ui/AppDialog'
import { describeError } from '../utils/friendlyError'
import { useRefreshAt } from '../hooks/useAutoRefresh'
import { syncLocalAlerts } from '../services/notifications'
import { Capture, CheckForm, EvidenceUpload, ExceptionReasonRule, FormParameter, SubmitResult, SubmitValue } from '../types'
import { formatTime } from '../utils/format'
import { ITEM_CODE_ERROR, itemCodeError, splitItemCodes } from '../utils/itemCode'
import { NavBar } from '../components/ui/NavBar'
import { SectionHeader } from '../components/ui/SectionHeader'
import { ListGroup } from '../components/ui/ListGroup'
import { ActionBar } from '../components/ui/ActionBar'
import { Button } from '../components/ui/Button'
import { ACCENT, INK, PLACEHOLDER_COLOR, TextField } from '../components/ui/TextField'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Icon } from '../components/ui/Icon'
import { EmptyState, ErrorState, Loading } from '../components/ui/LoadState'
import { RadioMark } from '../components/RadioMark'
import { PassFailInput, hasMaterial, hasMeasures, materialAnswer, measureMissing, numberStatus, passFailAnswer } from '../components/ParameterField'
import { ParameterCard, needsPhoto, type NaChoice } from '../components/ParameterCard'
import { EvidenceField } from '../components/EvidenceField'
import { NaReasonSheet } from '../components/NaReasonSheet'
import { SubmitSuccess } from '../components/SubmitSuccess'
import { CameraModal } from '../components/CameraModal'
import { KIND_LABEL } from './JobScreen'
import { ContinueJobSheet } from '../components/ContinueJobSheet'

interface Props {
  checkId: string
  onClose: (submitted: boolean) => void
  /** "exception" opens the exception form straight away; otherwise the check form is shown. */
  startWith?: 'exception'
  /** Opens another check next, e.g. the Job End check after "End Job" or the next Job Start check. */
  onOpenCheck?: (checkId: string) => void
}

/** Which camera is open and which multipart field the capture belongs to. */
type CameraTarget = { mode: 'photo' | 'video'; field: string; label: string }

/** Whether Not Applicable may be chosen for this Item Code (IPQC Viscosity: FGLA / FGSL only, as the server checks). */
const naAllowedFor = (p: FormParameter, itemCode: string) =>
  p.allowNa && (!p.naItemCodes?.length || (splitItemCodes(itemCode).length > 0 && splitItemCodes(itemCode).every((c) => p.naItemCodes!.some((x) => c.startsWith(x)))))

/** Whether the Item Code takes this parameter off the form (White Viscosity on FGLA / FGSL items, as the server does). */
const skippedFor = (p: FormParameter, itemCode: string) => {
  const codes = splitItemCodes(itemCode)
  return !!p.skipItemCodes?.length && codes.length > 0 && codes.every((c) => p.skipItemCodes!.some((x) => c.startsWith(x)))
}

const photoField = (parameterId: string) => `photo:${parameterId}`
const videoField = (parameterId: string) => `video:${parameterId}`

/** Everything a parameter still needs, empty when it is complete. */
function whatIsMissing(p: FormParameter, value: string, na: NaChoice | null, media: Record<string, Capture>): string[] {
  if (!p.applicable) return []
  if (p.photoOnly) return needsPhoto(p) && !media[photoField(p.id)] ? ['Photo'] : []
  // Not Applicable still needs its photo for some parameters (IPQC Viscosity).
  if (na) return p.naNeedsPhoto && needsPhoto(p) && !media[photoField(p.id)] ? ['Photo'] : []
  const missing: string[] = []
  if (p.isRequired && p.type !== 'PHOTO' && !value.trim()) missing.push('Value')
  // A dropdown that asks for a material needs both halves before it counts as answered.
  else if (hasMaterial(p) && value.trim()) {
    const answer = materialAnswer(p, value)
    if (!answer.material) missing.push('Material')
    else if (!answer.option) missing.push('Value')
  }
  // A measured Pass / Fail (Pouch Size) needs every measurement and the answer.
  else if (hasMeasures(p) && value.trim()) missing.push(...measureMissing(p, value))
  if (needsPhoto(p) && !media[photoField(p.id)]) missing.push('Photo')
  if (p.requireVideo && !media[videoField(p.id)]) missing.push('Video')
  return missing
}

/**
 * Whether the worker has completed this parameter: answered it (a value, a photo or video, or
 * Not applicable) with nothing required still missing. An optional parameter left empty is not
 * "done", so it gets no green tick. A job-only parameter with no job is recorded as Not
 * Applicable automatically, so it counts towards the progress.
 */
function isDone(p: FormParameter, value: string, na: NaChoice | null, media: Record<string, Capture>): boolean {
  if (!p.applicable) return true
  if (p.photoOnly) return !!media[photoField(p.id)] || !needsPhoto(p)
  if (na) return whatIsMissing(p, value, na, media).length === 0
  const answered = !!value.trim() || !!media[photoField(p.id)] || !!media[videoField(p.id)]
  return answered && whatIsMissing(p, value, na, media).length === 0
}

/**
 * What the worker typed on a check not sent yet, kept on the phone while they work so closing the
 * app or leaving the check does not lose it. Photos and videos are not kept: they are taken again.
 */
interface CheckDraft {
  values: Record<string, string>
  na: Record<string, NaChoice>
  itemCode?: string
  jobNo?: string
  machineId?: string
  reason?: string | null
  remark?: string
}

function readDraft(raw: string | null): CheckDraft | null {
  if (!raw) return null
  try {
    const draft = JSON.parse(raw) as CheckDraft
    return draft && typeof draft === 'object' && draft.values && draft.na ? draft : null
  } catch {
    return null
  }
}

export const CheckScreen: React.FC<Props> = ({ checkId, onClose, startWith, onOpenCheck }) => {
  const features = useWorkerFeatures()
  const [form, setForm] = useState<CheckForm | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [mode, setMode] = useState<'check' | 'exception'>(startWith === 'exception' ? 'exception' : 'check')
  const [camera, setCamera] = useState<CameraTarget | null>(null)
  const [sending, setSending] = useState(false)
  const [progress, setProgress] = useState(0)
  const [result, setResult] = useState<SubmitResult | null>(null)
  /** "Continue the job or end the job?" after a scheduled job check. */
  const [askJob, setAskJob] = useState(false)
  const [endingJob, setEndingJob] = useState(false)

  // Check form
  const [itemCode, setItemCode] = useState('')
  const [jobNo, setJobNo] = useState('')
  /** Item Codes / PO Nos. this worker sent this shift, offered with one tap (services/recentCodes.ts). */
  const [recentCodes, setRecentCodes] = useState<RecentCode[]>([])
  useEffect(() => {
    loadRecentCodes().then(setRecentCodes).catch(() => undefined)
  }, [])
  const [selectedMachineId, setSelectedMachineId] = useState('')
  const [machinesList, setMachinesList] = useState<{ id: string; name: string; code?: string }[]>([])
  const [machineModalOpen, setMachineModalOpen] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [na, setNa] = useState<Record<string, NaChoice>>({})
  /** Captures by multipart field name: `photo:<parameterId>`, `video:<parameterId>`, `photo`, `video`. */
  const [media, setMedia] = useState<Record<string, Capture>>({})
  const [naFor, setNaFor] = useState<FormParameter | null>(null)
  const [missing, setMissing] = useState<Record<string, string[]>>({})
  const [missingOverall, setMissingOverall] = useState<string[]>([])
  /** Guided mode: 0 = Check details, 1..N = one reading each, N+1 = Whole check evidence (when the check has it). */
  const [step, setStep] = useState(0)

  // Exception form
  const [reason, setReason] = useState<string | null>(null)
  const [remark, setRemark] = useState('')
  /** The reading the chosen reason asks for (e.g. White Viscosity: the viscosity), as typed. */
  const [readingValue, setReadingValue] = useState('')
  /** Pass or Fail, when the chosen reason asks for it (e.g. Registration). */
  const [exceptionResult, setExceptionResult] = useState<'PASS' | 'FAIL' | null>(null)
  /** Sending without it was tried: it is drawn as still needed. */
  const [resultMissing, setResultMissing] = useState(false)
  /** Readings typed earlier (before the app closed or the shift ended) were put back. */
  const [restoredDraft, setRestoredDraft] = useState(false)
  const [exceptionPhoto, setExceptionPhoto] = useState<Capture | null>(null)
  const [exceptionVideo, setExceptionVideo] = useState<Capture | null>(null)

  const scroller = useRef<KeyboardAwareScrollViewHandle | null>(null)
  const cardsTop = useRef(0)
  const cardY = useRef<Record<string, number>>({})
  /**
   * Set the moment a submit, an exception or End Job starts, before React re-renders: a quick
   * double tap must not send the same check (and its videos) twice.
   */
  const sendingRef = useRef(false)
  const endingRef = useRef(false)
  /** The draft is saved only after it was restored, and no more once the check was sent. */
  const draftReady = useRef(false)
  const draftDone = useRef(false)

  // The form configuration is always loaded fresh, so admin changes apply immediately.
  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const next = await getCheckForm(checkId)
      setForm(next)
      // A job's check uses the job's Item Code and PO No. (the server does too, whatever is sent);
      // other checks are filled in by the worker, starting from what the check already has.
      if (next.job) {
        setItemCode(next.job.itemCode ?? '')
        setJobNo(next.job.jobNo)
      } else {
        if (next.check.itemCode) setItemCode(next.check.itemCode)
        if (next.check.jobNo) setJobNo(next.check.jobNo)
      }
      if (next.check.machineId) setSelectedMachineId(next.check.machineId)
      setMachinesList(next.machines ?? [])

      // Opened again before it was sent: put back what the worker had typed.
      if (!draftReady.current) {
        const draft = readDraft(await draftStorage.get(checkId))
        if (draft) {
          const ids = new Set(next.parameters.filter((p) => p.applicable).map((p) => p.id))
          // Only parameters the form still has (an Admin may have changed it meanwhile).
          setValues(Object.fromEntries(Object.entries(draft.values).filter(([id]) => ids.has(id))))
          setNa(Object.fromEntries(Object.entries(draft.na).filter(([id]) => ids.has(id))))
          if (!next.job && !next.check.jobId) {
            if (draft.itemCode) setItemCode(draft.itemCode)
            if (draft.jobNo) setJobNo(draft.jobNo)
          }
          if (!next.check.machineId && draft.machineId && (next.machines ?? []).some((m) => m.id === draft.machineId)) {
            setSelectedMachineId(draft.machineId)
          }
          if (draft.reason && next.exceptionReasons.includes(draft.reason)) setReason(draft.reason)
          if (draft.remark) setRemark(draft.remark)
          setRestoredDraft(true)
        }
        draftReady.current = true
      }
    } catch (err) {
      const e = describeError(err, 'Could not open the check')
      setLoadError([e.message, e.next].filter(Boolean).join(' '))
    }
  }, [checkId])

  useEffect(() => {
    load()
  }, [load])

  // A locked check opens on this screen at its time.
  useRefreshAt(form && !form.check.canSubmit && form.check.status === 'PENDING' ? [form.check.scheduledAt] : [], load)

  // Keeps the typed readings and Not Applicable choices on the phone while the worker works
  // (shortly after the last change), so they are back if the app is closed or the check left.
  useEffect(() => {
    if (!draftReady.current || draftDone.current) return
    const timer = setTimeout(() => {
      if (draftDone.current) return
      const draft: CheckDraft = { values, na, itemCode, jobNo, machineId: selectedMachineId, reason, remark }
      const empty = !Object.values(values).some(Boolean) && !Object.keys(na).length && !reason && !remark
      if (empty) draftStorage.remove(checkId)
      else draftStorage.set(checkId, JSON.stringify(draft))
    }, 400)
    return () => clearTimeout(timer)
  }, [checkId, values, na, itemCode, jobNo, selectedMachineId, reason, remark])

  /** The check was sent: its draft is no longer needed. */
  const dropDraft = () => {
    draftDone.current = true
    draftStorage.remove(checkId)
  }

  /** QC checks ask for the PO No. only; IPQC checks ask for the Item Code as well. */
  const asksItemCode = form?.check.module !== 'QC'
  const poLabel = asksItemCode ? 'PO No. / Item Code' : 'PO No.'
  /** The Item Code the check is saved with: the job's during a job, otherwise the one typed. */
  const checkItemCode = form?.job ? (form.job.itemCode ?? '') : form?.check.jobId && form.check.jobNo ? (form.check.itemCode ?? '') : itemCode

  // A Not Applicable the Item Code no longer allows (changed to FGPO) is undone: the reading is needed.
  useEffect(() => {
    if (!form) return
    const blocked = form.parameters.filter((p) => na[p.id] && !naAllowedFor(p, checkItemCode)).map((p) => p.id)
    if (!blocked.length) return
    setNa((prev) => {
      const next = { ...prev }
      for (const id of blocked) delete next[id]
      return next
    })
  }, [form, na, checkItemCode])

  const hasInput = !!(
    Object.keys(media).length ||
    Object.keys(na).length ||
    Object.values(values).some(Boolean) ||
    (asksItemCode && itemCode) ||
    jobNo ||
    selectedMachineId ||
    reason ||
    remark ||
    readingValue ||
    exceptionResult ||
    exceptionPhoto ||
    exceptionVideo
  )

  const goBack = useCallback(() => {
    if (sending) return true
    if (result) {
      onClose(true)
      return true
    }
    // Opened as an exception: Back leaves; opened from the check form: Back returns to it.
    if (mode === 'exception' && startWith !== 'exception') {
      setMode('check')
      return true
    }
    if (hasInput) {
      // Typed readings are kept as a draft (above); only the photos and videos are not.
      const message = Object.keys(media).length || exceptionPhoto || exceptionVideo
        ? 'Your readings are kept on this phone for when you open it again, but the photos and videos will need to be taken again.'
        : 'Your readings are kept on this phone for when you open it again.'
      showDialog('Leave this check?', message, [
        { text: 'Stay', style: 'cancel' },
        { text: 'Leave', style: 'destructive', onPress: () => onClose(false) }
      ])
    } else {
      onClose(false)
    }
    return true
  }, [exceptionPhoto, exceptionVideo, hasInput, media, mode, onClose, result, sending, startWith])

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', goBack)
    return () => sub.remove()
  }, [goBack])

  const handleError = (title: string, err: unknown, retry?: () => void) => {
    showError(err, { title, onRetry: retry })
    // The check may have closed or changed on the server; reload its state.
    if (err instanceof ApiError && err.status === 409) load()
  }

  // The form follows the Item Code as it is typed: a Label / Sleeve item (FGLA, FGSL) has no White Viscosity.
  // The White Viscosity check (its only reading) keeps the photo, with no reading.
  const parameters = useMemo(
    () =>
      (form?.parameters ?? []).flatMap((p) =>
        !skippedFor(p, checkItemCode) ? [p] : p.skipKeepsPhoto ? [{ ...p, photoOnly: true }] : []
      ),
    [form, checkItemCode]
  )
  const skippedNames = (form?.parameters ?? []).filter((p) => skippedFor(p, checkItemCode) && !p.skipKeepsPhoto).map((p) => p.name)
  const doneCount = useMemo(
    () => parameters.filter((p) => isDone(p, values[p.id] ?? '', na[p.id] ?? null, media)).length,
    [parameters, values, na, media]
  )
  const selectedMachine = useMemo(
    () => machinesList.find((m) => m.id === selectedMachineId),
    [machinesList, selectedMachineId]
  )

  /**
   * Guided mode: one reading per screen. Only for a check with 2 or more readings; with 0 or 1 the
   * form is the one long page as before. Validation, photos, exceptions and submit are unchanged.
   */
  const guided = !!form && form.check.canSubmit && mode === 'check' && parameters.length >= 2
  const hasWholeStep = !!form && (form.activity.requirePhoto || form.activity.requireVideo)
  const lastStep = parameters.length + (hasWholeStep ? 1 : 0)
  const stepNow = Math.min(step, lastStep)
  const goStep = (n: number) => {
    setStep(Math.max(0, Math.min(n, lastStep)))
    scroller.current?.scrollTo({ y: 0, animated: false })
  }

  /** After a failed submit: jump to the first card that still needs something. */
  const scrollToFirst = (parameterId: string | null) => {
    const y = parameterId ? cardsTop.current + (cardY.current[parameterId] ?? 0) : 0
    scroller.current?.scrollTo({ y: Math.max(y - 16, 0), animated: true })
  }

  /**
   * After a submit failed with "already submitted" (409): the first try may have reached the server
   * with only its answer lost (Wi-Fi dropped). When the check is now done, that was this worker's
   * submission (the server only shows a worker their own checks), so it counts as sent.
   */
  const alreadyDone = async (err: unknown, result: 'COMPLETED' | 'EXCEPTION') => {
    if (!(err instanceof ApiError && err.status === 409)) return null
    try {
      const record = await getCheckRecord(checkId)
      return record.result === result || record.status === result ? record : null
    } catch {
      return null
    }
  }

  const sendCheck = async () => {
    if (!form || sendingRef.current) return
    const perParameter: Record<string, string[]> = {}
    for (const p of parameters) {
      const items = whatIsMissing(p, values[p.id] ?? '', na[p.id] ?? null, media)
      if (items.length) perParameter[p.id] = items
    }
    const overall: string[] = []
    // Same rule as the server: a manually started check does not ask for the PO No.
    if (form.activity.requireJobNo && form.check.submissionType !== 'MANUAL' && !jobNo.trim()) overall.push('PO No.')
    if (form.machineRequired !== false && !form.check.machineId && !selectedMachineId) overall.push('Machine')
    // A typed Item Code must have the standard format (a job's own Item Code is not typed here).
    if (asksItemCode && !form.job && !(form.check.jobId && form.check.jobNo) && itemCodeError(itemCode)) overall.push('Item Code')
    if (form.activity.requirePhoto && !media.photo) overall.push('Check photo')
    if (form.activity.requireVideo && !media.video) overall.push('Check video')

    setMissing(perParameter)
    setMissingOverall(overall)
    if (Object.keys(perParameter).length || overall.length) {
      const first = parameters.find((p) => perParameter[p.id])
      if (guided) {
        // Guided: open the step that still needs something (details, the first reading, or the whole check).
        const detailsBad = overall.some((o) => o === 'PO No.' || o === 'Machine' || o === 'Item Code')
        goStep(detailsBad ? 0 : first ? parameters.indexOf(first) + 1 : lastStep)
      } else {
        scrollToFirst(overall.length ? null : (first?.id ?? null))
      }
      explainMissing(perParameter, overall)
      return
    }

    const submitValues: SubmitValue[] = []
    for (const p of parameters) {
      if (!p.applicable || p.photoOnly) continue
      const choice = na[p.id]
      if (choice) {
        submitValues.push({
          parameterId: p.id,
          notApplicable: true,
          naReasonId: choice.reasonId,
          naRemark: choice.remark || null
        })
      } else if ((values[p.id] ?? '').trim()) {
        submitValues.push({ parameterId: p.id, value: values[p.id].trim() })
      }
    }
    // Photos and videos of a reading the Item Code took off the form are not sent.
    const shown = new Set(['photo', 'video', ...parameters.flatMap((p) => [photoField(p.id), videoField(p.id)])])
    const files: EvidenceUpload[] = Object.entries(media)
      .filter(([field]) => shown.has(field))
      .map(([field, capture]) => ({ field, capture }))

    sendingRef.current = true
    setSending(true)
    setProgress(0)
    try {
      const submitted = await submitCheck(
        checkId,
        {
          itemCode: asksItemCode ? itemCode.trim() : '',
          jobNo: jobNo.trim(),
          // Only a check without a machine of its own takes the machine the worker picked.
          machineId: form.check.machineId ? undefined : selectedMachineId,
          values: submitValues,
          media: files
        },
        setProgress
      )
      dropDraft()
      // Typed (not the job's): offered on the next check of this shift.
      if (!form.job && !(form.check.jobId && form.check.jobNo)) rememberRecentCode(asksItemCode ? itemCode : '', jobNo).catch(() => undefined)
      setResult(submitted)
      if (submitted.askContinue && submitted.job) setAskJob(true)
      // Checks may have been cancelled or moved by this submission: rebuild the local alerts.
      getTodayChecks()
        .then(syncLocalAlerts)
        .catch(() => undefined)
    } catch (err) {
      const record = await alreadyDone(err, 'COMPLETED')
      if (record) {
        dropDraft()
        setResult({
          ...record,
          nextDueAt: record.nextDueAt ?? null,
          notApplicableCount: record.values.filter((v) => v.notApplicable).length
        })
        resyncAlerts()
      } else {
        handleError('Could not submit the check', err, sendCheck)
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const resyncAlerts = () =>
    getTodayChecks()
      .then(syncLocalAlerts)
      .catch(() => undefined)

  /**
   * Before submitting: a popup lists what is still needed (each photo and video by parameter
   * name, then readings), with a Close button. The missing items are also marked on their cards.
   */
  const explainMissing = (perParameter: Record<string, string[]>, overall: string[]) => {
    const files: (DialogItem & { target: CameraTarget })[] = []
    const addFile = (mode: 'photo' | 'video', field: string, label: string) =>
      files.push({ label, detail: mode === 'photo' ? 'Photo required' : 'Video required', icon: mode === 'photo' ? 'camera-outline' : 'videocam-outline', target: { mode, field, label } })
    if (overall.includes('Check photo')) addFile('photo', 'photo', 'Check photo')
    if (overall.includes('Check video')) addFile('video', 'video', 'Check video')
    for (const p of parameters) {
      const needs = perParameter[p.id] ?? []
      if (needs.includes('Photo')) addFile('photo', photoField(p.id), p.name)
      if (needs.includes('Video')) addFile('video', videoField(p.id), p.name)
    }
    const readings: DialogItem[] = [
      ...(overall.includes('Machine') ? [{ label: 'Machine', detail: 'Select a machine for this check', icon: 'construct-outline' as const }] : []),
      ...(overall.includes('PO No.') ? [{ label: 'PO No.', detail: 'Enter the job number', icon: 'create-outline' as const }] : []),
      ...(overall.includes('Item Code') ? [{ label: 'Item Code', detail: ITEM_CODE_ERROR, icon: 'create-outline' as const }] : []),
      // A reading left empty, or one only partly answered (Pouch Size without its Gusset, a
      // dropdown without its material): named with what it still needs.
      ...parameters.flatMap((p) => {
        const needs = (perParameter[p.id] ?? []).filter((n) => n !== 'Photo' && n !== 'Video')
        if (!needs.length) return []
        return [{ label: p.name, detail: needs.includes('Value') ? 'Reading required' : `Still needed: ${needs.join(', ')}`, icon: 'create-outline' as const }]
      })
    ]
    const photos = files.filter((f) => f.target.mode === 'photo').length
    const videos = files.length - photos
    const count = [photos ? `${photos} photo${photos === 1 ? '' : 's'}` : null, videos ? `${videos} video${videos === 1 ? '' : 's'}` : null].filter(Boolean).join(' and ')
    showMissingItems({
      title: !files.length ? 'Some readings are missing' : !videos ? 'Photo required' : !photos ? 'Video required' : 'Photo and video required',
      message: files.length
        ? `This check needs ${count}${readings.length ? ' and the readings below' : ''} before it can be submitted.`
        : 'Fill in these readings before submitting the check.',
      items: [...files.map(({ target: _target, ...item }) => item), ...readings],
      next: files.length ? 'Take each one with the camera. Missing items are also marked in the form.' : 'The missing readings are marked in the form.'
    })
  }

  /** End Job from "Continue or end?": the Job End check opens next; with none, the job is completed. */
  const endJobNow = async () => {
    const job = result?.job
    if (!job || endingRef.current) return
    endingRef.current = true
    setEndingJob(true)
    try {
      const ended = await endJob(job.id)
      setAskJob(false)
      // Reminders of the job's withdrawn scheduled checks must not fire.
      getTodayChecks()
        .then(syncLocalAlerts)
        .catch(() => undefined)
      const first = ended.endChecks[0]
      if (first && onOpenCheck) onOpenCheck(first.id)
      else {
        showSuccess('Job completed', `PO No. ${job.jobNo} is completed.`)
        onClose(true)
      }
    } catch (err) {
      showError(err, { title: 'Could not end the job', onRetry: endJobNow })
    } finally {
      endingRef.current = false
      setEndingJob(false)
    }
  }

  /** The job's next open check for this worker (e.g. another check type's Job Start check), if any. */
  const nextJobCheck = result?.pendingJobChecks?.find((c) => c.id !== checkId && c.canSubmit && (c.kind === 'JOB_START' || c.kind === 'JOB_END'))

  const sendException = async () => {
    if (sendingRef.current) return
    const items: string[] = []
    // What this reason asks for (Check Types → Exception reasons), the same rules as the server.
    const rule = exceptionRule(reason, form?.exceptionReasonRules)
    const needPhoto = rule.photo === 'REQUIRED' && !exceptionPhoto
    const needVideo = rule.video === 'REQUIRED' && !exceptionVideo
    if (!reason) items.push('Reason')
    if (rule.remark && !remark.trim()) items.push('Remark')
    // A reading the reason asks for: a number above 0 with at most 2 decimals (the server checks the same).
    const readingError = rule.reading ? readingProblem(readingValue, rule.reading) : null
    if (readingError) items.push(rule.reading!.label)
    const needResult = rule.result && !exceptionResult
    if (needResult) items.push('Pass or Fail')
    setResultMissing(needResult)
    if (needPhoto) items.push('Photo')
    if (needVideo) items.push('Video')
    // Same rule and wording as the server (backend lib/validate.ts exceptionDetailsError).
    const needMachine = form?.machineRequired !== false && !form?.check.machineId && !selectedMachineId
    const machineProblem = isMachineReason(reason, form?.exceptionReasonRules)
    const needPoItem = !machineProblem && !jobNo.trim() && (!asksItemCode || !itemCode.trim())
    const badItemCode = asksItemCode && !machineProblem && !form?.job && !(form?.check.jobId && form?.check.jobNo) && !!itemCodeError(itemCode)
    const detailsMessage =
      needMachine && needPoItem
        ? `Machine Name and ${poLabel} are required for an Exception.`
        : needMachine
        ? 'Machine Name is required for an Exception.'
        : needPoItem
        ? `${poLabel} is required for an Exception.`
        : badItemCode
        ? ITEM_CODE_ERROR
        : null
    setMissingOverall([...(needMachine ? ['Machine'] : []), ...(needPoItem ? ['PO No. / Item Code'] : []), ...(badItemCode ? ['Item Code'] : [])])
    if (items.length || !reason || detailsMessage) {
      showMissingItems({
        title:
          detailsMessage && !items.length
            ? detailsMessage
            : items.length === 1 && !detailsMessage && (needPhoto || needVideo)
            ? needPhoto ? 'Photo required' : 'Video required'
            : 'Some details are missing',
        message: detailsMessage ?? 'An exception needs a reason and the evidence this reason asks for before it can be sent.',
        items: [
          ...(needMachine ? [{ label: 'Machine', detail: 'Select the machine', icon: 'construct-outline' as const }] : []),
          ...(needPoItem ? [{ label: poLabel, detail: asksItemCode ? 'Enter the PO No. or Item Code' : 'Enter the PO No.', icon: 'create-outline' as const }] : []),
          ...(badItemCode ? [{ label: 'Item Code', detail: ITEM_CODE_ERROR, icon: 'create-outline' as const }] : []),
          ...(!reason ? [{ label: 'Reason', detail: 'Choose why the check could not be done', icon: 'list-outline' as const }] : []),
          ...(rule.remark && !remark.trim() ? [{ label: 'Remark', detail: 'Describe the problem', icon: 'create-outline' as const }] : []),
          ...(readingError && rule.reading ? [{ label: readingTitle(rule.reading), detail: readingError, icon: 'speedometer-outline' as const }] : []),
          ...(needResult ? [{ label: `${reason} result`, detail: 'Choose Pass or Fail', icon: 'checkmark-circle-outline' as const }] : []),
          ...(needPhoto ? [{ label: 'Exception photo', detail: 'Photo required', icon: 'camera-outline' as const }] : []),
          ...(needVideo ? [{ label: 'Exception video', detail: 'Video required', icon: 'videocam-outline' as const }] : [])
        ],
        // With Pass or Fail still to choose, OK goes back to the form instead of on to the camera.
        fix: needResult
          ? undefined
          : needPhoto
          ? { text: 'Take Photo', icon: 'camera-outline', onPress: () => setCamera({ mode: 'photo', field: 'exception', label: 'Exception photo' }) }
          : needVideo
          ? { text: 'Record Video', icon: 'videocam-outline', onPress: () => setCamera({ mode: 'video', field: 'exception-video', label: 'Exception video' }) }
          : undefined
      })
      return
    }

    sendingRef.current = true
    setSending(true)
    setProgress(0)
    try {
      await submitException(
        checkId,
        {
          reason,
          remark: remark.trim(),
          // Only when the reason asks for it (a value typed for an earlier choice is left out).
          readingValue: rule.reading ? readingValue.trim() : undefined,
          result: rule.result ? (exceptionResult ?? undefined) : undefined,
          // Only the evidence this reason asks for (something taken for an earlier choice is left out).
          photo: rule.photo !== 'OFF' ? exceptionPhoto : null,
          video: rule.video !== 'OFF' ? exceptionVideo : null,
          // Not asked for a machine problem, so nothing typed earlier is sent with it.
          itemCode: machineProblem || !asksItemCode ? '' : itemCode.trim(),
          jobNo: machineProblem ? '' : jobNo.trim(),
          machineId: form?.check.machineId ? undefined : selectedMachineId
        },
        setProgress
      )
      dropDraft()
      if (!machineProblem && !form?.job && !(form?.check.jobId && form?.check.jobNo)) {
        rememberRecentCode(asksItemCode ? itemCode : '', jobNo).catch(() => undefined)
      }
      showSuccess('Exception recorded', 'The exception has been recorded.', () => onClose(true))
    } catch (err) {
      // The first try may have been recorded with only its answer lost.
      if (await alreadyDone(err, 'EXCEPTION')) {
        dropDraft()
        resyncAlerts()
        showSuccess('Exception recorded', 'The exception has been recorded.', () => onClose(true))
      } else {
        handleError('Could not send the exception', err, sendException)
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const onCaptured = (capture: Capture) => {
    if (!camera) return
    // Starts uploading now, while the worker fills in the rest: Submit then only sends the readings.
    sendAhead(camera.field === 'exception-video' || camera.field.startsWith('video') ? 'video' : 'photo', capture)
    if (camera.field === 'exception') {
      setExceptionPhoto(capture)
      setCamera(null)
      return
    }
    if (camera.field === 'exception-video') {
      setExceptionVideo(capture)
      setCamera(null)
      return
    }
    setMedia((prev) => ({ ...prev, [camera.field]: capture }))
    // This file is no longer missing.
    const [kind, parameterId] = camera.field.split(':')
    const item = kind === 'photo' ? 'Photo' : 'Video'
    if (parameterId) {
      setMissing((prev) => {
        const left = (prev[parameterId] ?? []).filter((m) => m !== item)
        const next = { ...prev }
        if (left.length) next[parameterId] = left
        else delete next[parameterId]
        return next
      })
    } else {
      setMissingOverall((prev) => prev.filter((m) => m !== `Check ${item.toLowerCase()}`))
    }
    setCamera(null)
  }

  if (!form) {
    return (
      <View className="flex-1 bg-canvas">
        <NavBar leftLabel="Back" onLeftPress={() => onClose(false)} />
        <View className="flex-1 px-5 pt-6">
          {loadError ? <ErrorState message={loadError} onRetry={load} /> : <Loading label="Opening the check…" />}
        </View>
      </View>
    )
  }

  const { check, activity, job } = form

  if (result) {
    const outOfRange = parameters.some((p) => {
      const raw = values[p.id]?.trim() ?? ''
      return p.type === 'PASS_FAIL' ? passFailAnswer(p, raw) === 'FAIL' : p.type === 'NUMBER' && numberStatus(p, raw) === 'out'
    })
    return (
      <>
        <SubmitSuccess
          result={result}
          activityName={activity.name}
          outOfRange={outOfRange}
          onDone={() => (nextJobCheck && onOpenCheck ? onOpenCheck(nextJobCheck.id) : onClose(true))}
          doneLabel={nextJobCheck ? `Next: ${KIND_LABEL[nextJobCheck.kind ?? 'SCHEDULED']}` : undefined}
        />
        {result.job && features.changeJobs ? (
          <ContinueJobSheet
            visible={askJob}
            jobNo={result.job.jobNo}
            itemCode={result.job.itemCode}
            ending={endingJob}
            onContinue={() => setAskJob(false)}
            onEnd={endJobNow}
          />
        ) : null}
      </>
    )
  }

  // Uploading with a percentage; once every byte is sent, the server is saving the check.
  const sendingLabel = progress >= 1 ? 'Saving…' : progress > 0 ? `Uploading… ${Math.round(progress * 100)}%` : 'Sending…'
  const startedBy = check.submissionType === 'MANUAL' ? 'Started by you' : `Due ${formatTime(check.scheduledAt)}`
  const showOverallEvidence = activity.requirePhoto || activity.requireVideo

  // The next photo/video to take, in form order: drawn in the accent tint so the next step is obvious.
  let nextStep: { parameterId: string; kind: 'photo' | 'video' } | null = null
  for (const p of parameters) {
    if (!p.applicable || (na[p.id] && !p.naNeedsPhoto)) continue
    if (needsPhoto(p) && !media[photoField(p.id)]) nextStep = { parameterId: p.id, kind: 'photo' }
    else if (na[p.id]) continue
    else if (p.requireVideo && !media[videoField(p.id)]) nextStep = { parameterId: p.id, kind: 'video' }
    if (nextStep) break
  }
  const jobNoMissing = missingOverall.includes('PO No.')
  const machineMissing = missingOverall.includes('Machine')
  /** A check type with no machine (e.g. Lamination): the machine row is left out. */
  const noMachine = form.machineRequired === false
  const machineDisplayText = selectedMachine
    ? `${selectedMachine.name}${selectedMachine.code ? ` (${selectedMachine.code})` : ''}`
    : ''
  /** The check's own machine: shown, never changed. Only a check without one lets the worker pick. */
  const ownMachineText = check.machineId
    ? `${check.machineName ?? 'Machine'}${check.machineCode ? ` (${check.machineCode})` : ''}`
    : null
  /** A job's check: its Item Code and PO No. are the job's, shown but not typed. */
  const jobFixed = job
    ? { itemCode: job.itemCode ?? '', jobNo: job.jobNo }
    : check.jobId && check.jobNo
    ? { itemCode: check.itemCode ?? '', jobNo: check.jobNo }
    : null
  const detailsHelp = jobFixed
    ? ownMachineText
      ? asksItemCode ? 'The Item Code, PO No. and machine come from the job.' : 'The PO No. and machine come from the job.'
      : asksItemCode ? 'The Item Code and PO No. come from the job. Select the machine for this quality check.' : 'The PO No. comes from the job. Select the machine for this quality check.'
    : ownMachineText || noMachine
    ? asksItemCode ? 'Enter the Item Code and PO No. for this quality check.' : 'Enter the PO No. for this quality check.'
    : asksItemCode ? 'Enter Item Code, PO No. and select Machine for this quality check.' : 'Enter PO No. and select Machine for this quality check.'
  /** Exceptions need the PO No. or the Item Code: either one clears the mark on both. */
  const poItemMissing = missingOverall.includes('PO No. / Item Code')
  const clearPoItem = (key: string) => setMissingOverall((prev) => prev.filter((m) => m !== key && m !== 'PO No. / Item Code'))
  /** Machine stopped / maintenance / breakdown: the exception form asks for the machine only. */
  const machineOnly = mode === 'exception' && isMachineReason(reason, form?.exceptionReasonRules)
  /** The typed Item Code is not in the standard format (marked after a submit attempt). */
  const itemCodeBad = missingOverall.includes('Item Code')

  /**
   * The department the check will be saved with: a typed Item Code's (FGSL -> Sleeve, from Department
   * Configuration), as the server decides on submit; otherwise the check's own. Never chosen by hand.
   */
  const typedCodes = asksItemCode && !jobFixed && !machineOnly ? splitItemCodes(itemCode) : []
  const departmentOf = (code: string) =>
    (form.itemCodeDepartments ?? []).filter((m) => code.startsWith(m.prefix.toUpperCase())).sort((a, b) => b.prefix.length - a.prefix.length)[0]
  // Several Item Codes must be of one department (the server refuses a mix): a mix is shown as such.
  const typedDepartments = [...new Set(typedCodes.map((c) => departmentOf(c)?.name).filter((n): n is string => !!n))]
  // What the typed Item Codes are (FGLA -> Label, FGSL -> Sleeve, FGPO -> Pouch), from Department Configuration.
  const typedProducts = [...new Set(typedCodes.map((c) => departmentOf(c)?.productName).filter((n): n is string => !!n))]
  const departmentShown = typedDepartments.length > 1 ? `Different departments (${typedDepartments.join(', ')})` : typedDepartments[0] ?? check.departmentName

  /** This shift's codes this form can use (a QC check asks the PO No. only: one chip per PO No.). */
  const shiftCodes = asksItemCode
    ? recentCodes
    : recentCodes.filter((c, i) => c.jobNo && recentCodes.findIndex((o) => o.jobNo === c.jobNo) === i)

  /** Item Code, PO No. and machine: the same rows on the check form and the exception form. */
  const detailsGroup = (
    <>
    <ListGroup>
      {machineOnly || !asksItemCode ? null : jobFixed ? (
        <LockedRow key="item" label="Item Code" value={jobFixed.itemCode || '—'} note="fixed by the job" />
      ) : (
        <InlineField
          key="item"
          label="Item Code"
          placeholder="FGPO123, FGPO234"
          value={itemCode}
          invalid={poItemMissing || itemCodeBad}
          onChangeText={(text) => {
            setItemCode(text)
            clearPoItem('Item Code')
          }}
          maxLength={60}
        />
      )}
      {machineOnly ? null : jobFixed ? (
        <LockedRow key="job" label="PO No." value={jobFixed.jobNo} note="fixed by the job" />
      ) : (
        <InlineField
          key="job"
          label="PO No."
          placeholder="Enter PO No."
          value={jobNo}
          invalid={jobNoMissing || poItemMissing}
          onChangeText={(text) => {
            setJobNo(text)
            clearPoItem('PO No.')
          }}
          maxLength={60}
        />
      )}
      {noMachine ? null : ownMachineText ? (
        <LockedRow key="machine" label="Machine" value={ownMachineText} note="the machine of this check" />
      ) : (
        <SelectRow
          key="machine"
          label="Machine"
          placeholder="Select Machine"
          value={machineDisplayText}
          invalid={machineMissing}
          onPress={() => setMachineModalOpen(true)}
        />
      )}
      {typedProducts.length ? (
        <LockedRow key="product" label="Product" value={typedProducts.join(', ')} note="set from the Item Code" />
      ) : null}
      {departmentShown ? (
        <LockedRow key="department" label="Department" value={departmentShown} note={typedDepartments.length ? 'set from the Item Code' : 'set by the check type'} />
      ) : null}
    </ListGroup>
    {itemCodeBad && !machineOnly && asksItemCode ? <Text className="mt-2 px-4 text-[13px] font-medium text-missed">{ITEM_CODE_ERROR}</Text> : null}
    {/* This shift's Item Codes / PO Nos.: one tap fills both; a new one is still typed above. */}
    {!machineOnly && !jobFixed && shiftCodes.length ? (
      <View className="mt-3 px-1">
        <Text className="mb-2 px-3 text-[13px] font-semibold uppercase tracking-[0.4px] text-ink-muted">Used this shift: tap to fill</Text>
        <View className="flex-row flex-wrap gap-2">
          {shiftCodes.map((c) => {
            const label = [asksItemCode ? c.itemCode : '', c.jobNo].filter(Boolean).join('  ·  ')
            const chosen = (!asksItemCode || c.itemCode === itemCode.trim().toUpperCase()) && c.jobNo === jobNo.trim()
            return (
              <Pressable
                key={`${c.itemCode}|${c.jobNo}`}
                onPress={() => {
                  if (asksItemCode) setItemCode(c.itemCode)
                  setJobNo(c.jobNo)
                  clearPoItem('Item Code')
                  clearPoItem('PO No.')
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen }}
                accessibilityLabel={`Use ${label}`}
                className={`min-h-[44px] justify-center rounded-full border-2 border-ink px-4 active:opacity-60 ${chosen ? 'bg-pw-pink' : 'bg-surface'}`}
              >
                <Text className={`text-[15px] font-semibold ${chosen ? 'text-white' : 'text-ink'}`}>{label}</Text>
              </Pressable>
            )
          })}
        </View>
      </View>
    ) : null}
    </>
  )

  return (
    <View className="flex-1 bg-canvas">
      {mode === 'check' || !check.canSubmit ? (
        <>
          <NavBar
            leftLabel="Back"
            onLeftPress={goBack}
            rightLabel={check.canSubmit && form.allowException !== false ? 'Exception' : undefined}
            onRightPress={() => setMode('exception')}
            rightTone="exception"
          />
          <View className="flex-1">
            <KeyboardAwareScrollView ref={scroller} className="flex-1" contentContainerClassName="px-5 pb-10">
              <View className="pb-6 pt-4">
                <View className="flex-row items-center gap-2 mb-1">
                  <View className={`px-2 py-0.5 rounded border ${check.module === 'QC' ? 'bg-indigo-50 border-indigo-200' : 'bg-blue-50 border-blue-200'}`}>
                    <Text className={`text-[12px] font-bold ${check.module === 'QC' ? 'text-indigo-700' : 'text-blue-700'}`}>
                      {check.module ?? 'IPQC'}
                    </Text>
                  </View>
                  <Text className="text-[14px] font-medium text-ink-muted">
                    {check.departmentName ?? check.machineName ?? ''}
                  </Text>
                </View>
                <Text className="mt-0.5 text-[28px] font-bold leading-[34px] tracking-[-0.5px] text-ink" accessibilityRole="header">
                  {activity.name}
                </Text>
                <Text className="mt-1 text-[15px] text-ink-secondary">{startedBy}</Text>
                {check.canSubmit && guided ? (
                  <View className="mt-5 items-center">
                    <View className="flex-row flex-wrap justify-center gap-2" accessibilityRole="tablist">
                      {parameters.map((p, i) => {
                        const current = stepNow === i + 1
                        const done = isDone(p, values[p.id] ?? '', na[p.id] ?? null, media)
                        return (
                          <Pressable
                            key={p.id}
                            onPress={() => goStep(i + 1)}
                            accessibilityRole="button"
                            accessibilityLabel={`Reading ${i + 1}: ${p.name}`}
                            accessibilityState={{ selected: current }}
                            className={`h-9 w-9 items-center justify-center rounded-full border-2 border-ink ${current ? 'bg-pw-pink' : done ? 'bg-pw-yellow' : 'bg-surface'}`}
                          >
                            <Text className={`text-[14px] font-bold ${current ? 'text-white' : 'text-ink'}`}>{i + 1}</Text>
                          </Pressable>
                        )
                      })}
                    </View>
                    <Text className="mt-2 text-[14px] font-medium text-ink-muted" accessibilityLiveRegion="polite">
                      {stepNow === 0 ? `Check details · ${doneCount} of ${parameters.length} readings done` : stepNow <= parameters.length ? `Reading ${stepNow} of ${parameters.length}` : 'Whole check'}
                    </Text>
                  </View>
                ) : null}
                {check.canSubmit && !guided && parameters.length > 0 ? (
                  <View className="mt-5">
                    <ProgressBar done={doneCount} total={parameters.length} label={`${doneCount} of ${parameters.length} done`} />
                  </View>
                ) : null}
              </View>

              {restoredDraft && check.canSubmit ? (
                <View className="mb-6 flex-row items-start rounded-xl bg-accent-soft px-3 py-2.5" accessibilityLiveRegion="polite">
                  <Icon name="refresh-outline" size={18} color="accent" />
                  <Text className="ml-2 flex-1 text-[15px] leading-[20px] text-ink">
                    Restored what you typed last time. Check it before you submit. Photos and videos are not kept, so take any again.
                  </Text>
                </View>
              ) : null}

              {!check.canSubmit ? (
                <EmptyState
                  icon="lock-closed-outline"
                  title={check.status === 'PENDING' ? `Locked until ${formatTime(check.scheduledAt)}` : 'This check is closed'}
                  message={check.message ?? undefined}
                />
              ) : (
                <View className="gap-7">
                  {!guided || stepNow === 0 ? <View>
                    <SectionHeader title="Check details" />
                    {detailsGroup}
                    <Text className="mt-2 px-4 text-[13px] text-ink-muted">{detailsHelp}</Text>
                    {skippedNames.length ? (
                      <Text className="mt-1 px-4 text-[13px] text-ink-muted" accessibilityLiveRegion="polite">
                        {`${skippedNames.join(', ')} is not needed for FGLA / FGSL items.`}
                      </Text>
                    ) : null}
                  </View> : null}

                  {parameters.length > 0 && (!guided || (stepNow >= 1 && stepNow <= parameters.length)) && (
                    <View onLayout={(e) => (cardsTop.current = e.nativeEvent.layout.y)}>
                      <SectionHeader title={guided ? `Reading ${stepNow} of ${parameters.length}` : 'Readings'} detail={guided ? undefined : `${parameters.length}`} />
                      <View className="gap-3">
                        {parameters.map((p, index) => guided && index !== stepNow - 1 ? null : (
                          <ParameterCard
                            key={p.id}
                            parameter={p}
                            index={index + 1}
                            value={values[p.id] ?? ''}
                            na={na[p.id] ?? null}
                            photo={media[photoField(p.id)] ?? null}
                            video={media[videoField(p.id)] ?? null}
                            done={isDone(p, values[p.id] ?? '', na[p.id] ?? null, media)}
                            missing={missing[p.id]}
                            highlight={nextStep?.parameterId === p.id ? nextStep.kind : null}
                            onLayout={(e) => (cardY.current[p.id] = e.nativeEvent.layout.y)}
                            onChange={(value) => {
                              setValues((prev) => ({ ...prev, [p.id]: value }))
                              setMissing((prev) => {
                                const left = (prev[p.id] ?? []).filter((m) => m !== 'Value')
                                const next = { ...prev }
                                if (left.length) next[p.id] = left
                                else delete next[p.id]
                                return next
                              })
                            }}
                            onCapture={(kind) =>
                              setCamera({
                                mode: kind,
                                field: kind === 'photo' ? photoField(p.id) : videoField(p.id),
                                label: p.name
                              })
                            }
                            naAllowed={naAllowedFor(p, checkItemCode)}
                            onMarkNa={() => setNaFor(p)}
                            onClearNa={() =>
                              setNa((prev) => {
                                const next = { ...prev }
                                delete next[p.id]
                                return next
                              })
                            }
                          />
                        ))}
                      </View>
                    </View>
                  )}

                  {showOverallEvidence && (!guided || stepNow === lastStep) && (
                    <View>
                      <SectionHeader title="Whole check" detail="Overall evidence" />
                      <View className="gap-3">
                        {activity.requirePhoto ? (
                          <EvidenceField
                            kind="photo"
                            capture={media.photo ?? null}
                            required
                            highlight={!nextStep}
                            onOpenCamera={() => setCamera({ mode: 'photo', field: 'photo', label: 'Check photo' })}
                          />
                        ) : null}
                        {activity.requireVideo ? (
                          <EvidenceField
                            kind="video"
                            capture={media.video ?? null}
                            required
                            highlight={!nextStep && (!activity.requirePhoto || !!media.photo)}
                            onOpenCamera={() => setCamera({ mode: 'video', field: 'video', label: 'Check video' })}
                          />
                        ) : null}
                      </View>
                    </View>
                  )}
                </View>
              )}
            </KeyboardAwareScrollView>

            {check.canSubmit && (
              <KeyboardAvoider>
                <ActionBar>
                {guided && stepNow > 0 ? (
                  <View className="mb-3">
                    <Button label="Back" variant="secondary" size="compact" icon="chevron-back" onPress={() => goStep(stepNow - 1)} disabled={sending} />
                  </View>
                ) : null}
                {guided && stepNow < lastStep ? (
                  <Button label="Next" onPress={() => goStep(stepNow + 1)} />
                ) : (
                  <Button label={sending ? sendingLabel : 'Submit'} onPress={sendCheck} loading={sending} />
                )}
                {sending ? (
                  <View className="mt-3">
                    <ProgressBar done={Math.round(progress * 100)} total={100} />
                  </View>
                ) : null}
                </ActionBar>
              </KeyboardAvoider>
            )}
          </View>
        </>
      ) : (
        <>
          <NavBar leftLabel="Back" onLeftPress={goBack} title="Exception" />
          <View className="flex-1">
            <KeyboardAwareScrollView className="flex-1" contentContainerClassName="px-5 pb-10">
              <View className="pb-6 pt-4">
                <Text className="text-[15px] font-medium text-ink-muted">
                  {[check.machineName, activity.name].filter(Boolean).join(' · ')}
                </Text>
                <Text className="mt-0.5 text-[28px] font-bold leading-[34px] tracking-[-0.5px] text-ink" accessibilityRole="header">
                  Can&apos;t do this check?
                </Text>
                <Text className="mt-1 text-[15px] text-ink-secondary">Tell us why and take a photo.</Text>
              </View>

              <View className="gap-7">
                <View>
                  <SectionHeader title="Reason" />
                  <ListGroup inset="radio">
                    {form.exceptionReasons.map((r) => {
                      const selected = reason === r
                      return (
                        <Pressable
                          key={r}
                          onPress={() => {
                            // An answer belongs to the reason it was given for.
                            if (r !== reason) setExceptionResult(null)
                            setResultMissing(false)
                            setReason(r)
                          }}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected }}
                          accessibilityLabel={r}
                          className="min-h-[56px] flex-row items-center px-4 py-3 active:bg-subtle"
                        >
                          <RadioMark selected={selected} />
                          <Text className={`ml-3 flex-1 text-[17px] text-ink ${selected ? 'font-semibold' : ''}`}>{r}</Text>
                        </Pressable>
                      )
                    })}
                  </ListGroup>
                </View>

                {/* Pass or Fail, when the reason asks for it (e.g. Registration): required. */}
                {exceptionRule(reason, form?.exceptionReasonRules).result ? (
                  <View>
                    <SectionHeader title={`${reason} result`} detail="Required" />
                    <PassFailInput
                      value={exceptionResult ?? ''}
                      forName={reason ?? ''}
                      onChange={(v) => {
                        setExceptionResult(v)
                        setResultMissing(false)
                      }}
                      invalid={resultMissing}
                    />
                    {resultMissing ? <Text className="mt-2 px-4 text-[14px] font-medium text-missed">Choose Pass or Fail</Text> : null}
                  </View>
                ) : null}

                <View>
                  <SectionHeader title={machineOnly && !noMachine ? 'Machine' : 'Check details'} detail={machineOnly && noMachine ? undefined : 'Required'} />
                  {detailsGroup}
                  <Text className="mt-2 px-4 text-[13px] text-ink-muted">
                    {machineOnly
                      ? noMachine ? 'No other details are needed for this reason.' : 'A machine problem: only the machine is needed.'
                      : jobFixed && ownMachineText
                      ? detailsHelp
                      : noMachine
                      ? asksItemCode ? 'PO No. or Item Code is required for an exception.' : 'PO No. is required for an exception.'
                      : asksItemCode ? 'Machine and PO No. or Item Code are required for an exception.' : 'Machine and PO No. are required for an exception.'}
                  </Text>
                </View>

                {/* The reading the reason asks for (e.g. White Viscosity → Viscosity in sec): required. */}
                {exceptionRule(reason, form?.exceptionReasonRules).reading ? (
                  <View>
                    <View className="mb-2 flex-row items-baseline justify-between px-4">
                      <Text className="text-[15px] font-semibold text-ink-muted">{readingTitle(exceptionRule(reason, form?.exceptionReasonRules).reading!)}</Text>
                      <Text className="text-[13px] text-ink-muted">Required</Text>
                    </View>
                    <TextField
                      variant="outlined"
                      placeholder="e.g. 21.5"
                      value={readingValue}
                      onChangeText={(text) => setReadingValue(text.replace(',', '.'))}
                      keyboardType="decimal-pad"
                      maxLength={9}
                      suffix={exceptionRule(reason, form?.exceptionReasonRules).reading!.unit ?? undefined}
                      invalid={!!readingValue && !!readingProblem(readingValue, exceptionRule(reason, form?.exceptionReasonRules).reading!)}
                      accessibilityLabel={readingTitle(exceptionRule(reason, form?.exceptionReasonRules).reading!)}
                    />
                    {readingValue && readingProblem(readingValue, exceptionRule(reason, form?.exceptionReasonRules).reading!) ? (
                      <Text className="mt-2 px-4 text-[14px] font-medium text-missed">{readingProblem(readingValue, exceptionRule(reason, form?.exceptionReasonRules).reading!)}</Text>
                    ) : null}
                  </View>
                ) : null}

                <View>
                  <View className="mb-2 flex-row items-baseline justify-between px-4">
                    <Text className="text-[15px] font-semibold text-ink-muted">Remark</Text>
                    <Text className="text-[13px] text-ink-muted">{exceptionRule(reason, form?.exceptionReasonRules).remark ? 'Required' : 'Optional'}</Text>
                  </View>
                  <TextField multiline variant="outlined" placeholder="What happened?" value={remark} onChangeText={setRemark} />
                </View>

                {/* The evidence this reason asks for (Check Types → Exception reasons): Off, Optional or Required. */}
                {exceptionRule(reason, form?.exceptionReasonRules).photo !== 'OFF' ? (
                  <View>
                    <SectionHeader title="Photo" detail={exceptionRule(reason, form?.exceptionReasonRules).photo === 'REQUIRED' ? 'Required' : 'Optional'} />
                    <EvidenceField
                      kind="photo"
                      capture={exceptionPhoto}
                      required={exceptionRule(reason, form?.exceptionReasonRules).photo === 'REQUIRED'}
                      highlight={!!reason}
                      onOpenCamera={() => setCamera({ mode: 'photo', field: 'exception', label: 'Exception photo' })}
                    />
                  </View>
                ) : null}
                {exceptionRule(reason, form?.exceptionReasonRules).video !== 'OFF' ? (
                  <View>
                    <SectionHeader title="Video" detail={exceptionRule(reason, form?.exceptionReasonRules).video === 'REQUIRED' ? 'Required' : 'Optional'} />
                    <EvidenceField
                      kind="video"
                      capture={exceptionVideo}
                      required={exceptionRule(reason, form?.exceptionReasonRules).video === 'REQUIRED'}
                      highlight={!!reason}
                      onOpenCamera={() => setCamera({ mode: 'video', field: 'exception-video', label: 'Exception video' })}
                    />
                  </View>
                ) : null}
              </View>
            </KeyboardAwareScrollView>

            <KeyboardAvoider>
              <ActionBar>
              <Button label={sending ? sendingLabel : 'Submit Exception'} onPress={sendException} loading={sending} />
              {sending ? (
                <View className="mt-3">
                  <ProgressBar done={Math.round(progress * 100)} total={100} />
                </View>
              ) : null}
              </ActionBar>
            </KeyboardAvoider>
          </View>
        </>
      )}

      <NaReasonSheet
        visible={naFor !== null}
        parameterName={naFor?.name ?? ''}
        reasons={form.naReasons}
        current={naFor ? (na[naFor.id] ?? null) : null}
        onCancel={() => setNaFor(null)}
        onConfirm={(choice) => {
          if (naFor) {
            setNa((prev) => ({ ...prev, [naFor.id]: choice }))
            setMissing((prev) => {
              const next = { ...prev }
              delete next[naFor.id]
              return next
            })
          }
          setNaFor(null)
        }}
      />

      <CameraModal
        visible={camera !== null}
        mode={camera?.mode ?? 'photo'}
        maxVideoSeconds={form.maxVideoSeconds}
        onCancel={() => setCamera(null)}
        onDone={onCaptured}
      />

      <MachinePickerModal
        visible={machineModalOpen}
        machines={machinesList}
        selectedId={selectedMachineId}
        onSelect={(id) => {
          setSelectedMachineId(id)
          setMissingOverall((prev) => prev.filter((m) => m !== 'Machine'))
          setMachineModalOpen(false)
        }}
        onClose={() => setMachineModalOpen(false)}
      />
    </View>
  )
}

/** One row of a grouped form: label on the left, the value typed on the right. */
const InlineField: React.FC<{
  label: string
  placeholder: string
  value: string
  onChangeText: (text: string) => void
  maxLength?: number
  invalid?: boolean
}> = ({ label, placeholder, value, onChangeText, maxLength, invalid = false }) => {
  const reveal = useRevealInput()
  const [focused, setFocused] = useState(false)
  return (
    <View className={`min-h-[56px] flex-row items-center px-4 ${focused ? 'bg-accent-soft' : ''}`}>
      <Text className={`w-[96px] text-[17px] ${invalid ? 'font-semibold text-missed' : 'text-ink'}`}>{label}</Text>
      <TextInput
        placeholder={placeholder}
        placeholderTextColor={PLACEHOLDER_COLOR}
        value={value}
        onChangeText={onChangeText}
        maxLength={maxLength}
        autoCapitalize="characters"
        autoCorrect={false}
        accessibilityLabel={label}
        onFocus={() => {
          setFocused(true)
          reveal?.()
        }}
        onBlur={() => setFocused(false)}
        // Android centres a fixed-height single-line input only when it is told to; without this
        // the text sits half out of the row and reads as "not visible" while typing.
        textAlignVertical="center"
        cursorColor={ACCENT}
        selectionColor={ACCENT}
        className="h-14 flex-1 py-0 text-right text-[17px] font-medium text-ink"
        // The colour is set here too: a TextInput that misses its class keeps the platform default.
        style={Platform.OS === 'web' ? ({ outlineStyle: 'none', minWidth: 0, color: INK } as object) : { color: INK }}
      />
    </View>
  )
}

/** Tappable row for selecting an option: label on left, value/placeholder on right, chevron. */
const SelectRow: React.FC<{
  label: string
  placeholder: string
  value: string
  invalid?: boolean
  onPress: () => void
}> = ({ label, placeholder, value, invalid = false, onPress }) => (
  <Pressable
    onPress={onPress}
    accessibilityRole="button"
    accessibilityLabel={`${label}: ${value || placeholder}`}
    className="min-h-[56px] flex-row items-center px-4 active:bg-subtle"
  >
    <Text className={`w-[96px] text-[17px] ${invalid ? 'font-semibold text-missed' : 'text-ink'}`}>{label}</Text>
    <Text
      className={`flex-1 text-right text-[17px] ${value ? 'font-medium text-ink' : 'text-ink-muted'}`}
      numberOfLines={1}
    >
      {value || placeholder}
    </Text>
    <View className="ml-2">
      <Icon name="chevron-forward" size={16} color="faint" />
    </View>
  </Pressable>
)

/** Bottom sheet modal for selecting a machine. */
export const MachinePickerModal: React.FC<{
  visible: boolean
  machines: { id: string; name: string; code?: string }[]
  selectedId: string
  onSelect: (machineId: string) => void
  onClose: () => void
}> = ({ visible, machines, selectedId, onSelect, onClose }) => {
  const insets = useSafeAreaInsets()
  const { height: windowHeight } = useWindowDimensions()
  const [search, setSearch] = useState('')

  useEffect(() => {
    if (visible) setSearch('')
  }, [visible])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return machines
    return machines.filter((m) => m.name.toLowerCase().includes(q) || (m.code && m.code.toLowerCase().includes(q)))
  }, [machines, search])

  const sheetHeight = Math.min(Math.max(windowHeight * 0.65, 420), windowHeight * 0.85)

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.5)' }}>
        {/* Backdrop tap dismiss */}
        <Pressable
          style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
          onPress={onClose}
          accessible={false}
        />

        <KeyboardAvoider>
          <View
            className="rounded-t-[28px] bg-canvas px-5 pt-3"
            style={{
              height: sheetHeight,
              paddingBottom: Math.max(insets.bottom, 16) + 8
            }}
          >
            {/* Handle */}
            <View className="mb-2 h-1.5 w-10 self-center rounded-full bg-line-strong" />

            {/* Header */}
            <View className="flex-row items-center pb-3">
              <Pressable
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                className="h-11 min-w-[72px] justify-center active:opacity-50"
              >
                <Text className="text-[17px] font-medium text-accent">Cancel</Text>
              </Pressable>
              <Text className="flex-1 text-center text-[18px] font-bold text-ink">Select Machine</Text>
              <View className="min-w-[72px]" />
            </View>

            {/* Search filter */}
            {machines.length > 2 && (
              <View className="mb-3 flex-row items-center rounded-xl bg-subtle px-3.5 py-2">
                <Icon name="search-outline" size={18} color="faint" />
                <TextInput
                  placeholder="Search machine name or code..."
                  placeholderTextColor={PLACEHOLDER_COLOR}
                  value={search}
                  onChangeText={setSearch}
                  autoCorrect={false}
                  clearButtonMode="while-editing"
                  cursorColor={ACCENT}
                  selectionColor={ACCENT}
                  className="font-body ml-2.5 flex-1 py-0 text-[16px] text-ink"
                  style={Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : undefined}
                />
              </View>
            )}

            {/* Scrollable Machine List */}
            <ScrollView
              className="flex-1"
              contentContainerStyle={{ paddingBottom: 24 }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={true}
            >
              <ListGroup inset="radio">
                {filtered.map((m) => {
                  const selected = m.id === selectedId
                  return (
                    <Pressable
                      key={m.id}
                      onPress={() => onSelect(m.id)}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={`${m.name}${m.code ? `, ${m.code}` : ''}`}
                      className={`min-h-[56px] flex-row items-center px-4 py-3 active:bg-subtle ${selected ? 'bg-accent-soft/40' : ''}`}
                    >
                      <RadioMark selected={selected} />
                      <View className="ml-3 flex-1">
                        <Text className={`text-[17px] text-ink ${selected ? 'font-semibold text-accent' : ''}`}>
                          {m.name}
                        </Text>
                        {m.code ? <Text className="mt-0.5 text-[13px] text-ink-muted">{m.code}</Text> : null}
                      </View>
                      {selected ? (
                        <View className="ml-2">
                          <Icon name="checkmark" size={18} color="accent" />
                        </View>
                      ) : null}
                    </Pressable>
                  )
                })}
                {filtered.length === 0 && (
                  <View className="py-12 items-center justify-center">
                    <Icon name="construct-outline" size={32} color="faint" />
                    <Text className="mt-2 px-6 text-center text-[15px] font-medium text-ink-muted">
                      {search ? 'No matching machines' : 'No machines are assigned to your department. Please contact the administrator.'}
                    </Text>
                  </View>
                )}
              </ListGroup>
            </ScrollView>
          </View>
        </KeyboardAvoider>
      </View>
    </Modal>
  )
}

/** A value the worker cannot change here (fixed by the job or the check); `note` says why, for screen readers. */
const LockedRow: React.FC<{ label: string; value: string; note?: string }> = ({ label, value, note = 'fixed by the running job' }) => (
  <View className="min-h-[56px] flex-row items-center px-4" accessibilityLabel={`${label} ${value}, ${note}`}>
    <Text className="w-[96px] text-[17px] text-ink">{label}</Text>
    <Text className="flex-1 text-right text-[17px] font-semibold text-ink" numberOfLines={1}>
      {value}
    </Text>
    <View className="ml-2">
      <Icon name="lock-closed" size={15} color="faint" />
    </View>
  </View>
)

/**
 * What an exception reason asks for, as set in the admin panel and sent with the form. A server that does
 * not send these yet is followed by the old rules: a photo always, a remark for "Other", no video.
 */
function exceptionRule(reason: string | null, rules?: ExceptionReasonRule[]) {
  const rule = reason ? rules?.find((r) => r.label === reason) : undefined
  return {
    remark: rule?.requiresRemark ?? reason === 'Other',
    photo: rule?.photoEvidence ?? 'REQUIRED',
    video: rule?.videoEvidence ?? 'OFF',
    result: rule?.requiresResult ?? false,
    reading: rule?.readingLabel ? { label: rule.readingLabel, unit: rule.readingUnit ?? null } : null
  }
}

type ReadingRule = { label: string; unit: string | null }
/** "Viscosity (sec)". */
const readingTitle = (r: ReadingRule) => `${r.label}${r.unit ? ` (${r.unit})` : ''}`
/** Why a typed reading cannot be sent (the server's rule: a number above 0, at most 2 decimals), or null. */
function readingProblem(value: string, r: ReadingRule): string | null {
  const text = value.trim()
  if (!text) return `Enter the ${readingTitle(r)} value`
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(text) || Number(text) <= 0) return 'Enter a number above 0 with at most 2 decimals, e.g. 21.5'
  return null
}

/**
 * Whether the reason needs only the machine (no PO No. / Item Code): the Super Admin sets it per reason
 * and the server sends it with the form. A server without that setting is followed by the old name rule.
 */
function isMachineReason(reason: string | null, rules?: { label: string; requiresJobDetails: boolean }[]) {
  if (!reason) return false
  const rule = rules?.find((r) => r.label === reason)
  if (rule) return !rule.requiresJobDetails
  return /machine|maintenance|breakdown/i.test(reason)
}
