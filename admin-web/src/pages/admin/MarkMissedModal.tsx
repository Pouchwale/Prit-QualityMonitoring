import React, { useEffect, useState } from 'react'
import type { QualityCheck } from '../../types'
import { api, errorText } from '../../lib/api'
import { formatDateTime } from '../../lib/format'
import { Modal } from '../../components/common/Modal'
import { Button } from '../../components/common/Button'
import { Field, TextArea } from '../../components/common/Form'

/** A submitted check that can be marked as missed (Super Admin only; the server checks again). */
export const canMarkMissed = (c: QualityCheck) => c.status === 'COMPLETED' || c.status === 'EXCEPTION'

/** A check the Super Admin marked as missed, whose marking can be undone. */
export const canUndoMissed = (c: QualityCheck) => c.status === 'MISSED' && !!c.markedMissed

/**
 * Super Admin: counts a submitted check as missed (e.g. a wrong photo) with a reason the worker sees,
 * or, for one already marked, puts its earlier status back (backend services/markMissed.ts).
 */
export const MarkMissedModal: React.FC<{ check: QualityCheck | null; onClose: () => void; onSaved: (undone: boolean) => void }> = ({ check, onClose, onSaved }) => {
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setReason('')
    setError(null)
  }, [check?.id])

  const undo = !!check && canUndoMissed(check)

  const save = async () => {
    if (!check || saving) return
    setSaving(true)
    setError(null)
    try {
      if (undo) await api.post(`/api/quality-checks/${check.id}/undo-missed`, {})
      else await api.post(`/api/quality-checks/${check.id}/mark-missed`, { reason: reason.trim() })
      onSaved(undo)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      isOpen={!!check}
      onClose={() => !saving && onClose()}
      title={undo ? 'Undo missed' : 'Mark as missed'}
      subtitle={check ? [check.code, check.activityName, check.machineName].filter(Boolean).join(' · ') : undefined}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant={undo ? 'primary' : 'danger'} onClick={save} loading={saving} disabled={!undo && reason.trim().length < 3}>
            {undo ? 'Undo Missed' : 'Mark as Missed'}
          </Button>
        </div>
      }
    >
      {check && (
        <div className="space-y-4 text-[14.5px] text-ink-secondary">
          <p>
            <span className="font-semibold text-ink">{check.workerName ?? check.submittedByName ?? 'Worker'}</span> · scheduled {formatDateTime(check.scheduledAt)}
          </p>
          {undo ? (
            <p>
              This check becomes {check.markedMissed?.fromStatus === 'EXCEPTION' ? 'an exception' : 'completed'} again and the score goes back. The worker gets a notification.
            </p>
          ) : (
            <>
              <p>This check will count as missed in the score and reports. The photos and readings are kept. The worker gets a notification and a popup in the app. You can undo this later.</p>
              <Field label="Reason (the worker sees this)" required>
                <TextArea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={300} placeholder="e.g. Wrong photo uploaded" autoFocus />
              </Field>
            </>
          )}
          {error ? <p className="text-missed">{error}</p> : null}
        </div>
      )}
    </Modal>
  )
}
