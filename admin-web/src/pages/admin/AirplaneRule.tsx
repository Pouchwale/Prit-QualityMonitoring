import React, { useState } from 'react'
import { Plane } from 'lucide-react'
import { api, errorText } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { DataState } from '../../components/common/DataState'
import { Toggle } from '../../components/common/Form'
import { useToast } from '../../components/common/Toast'
import { Card, CardHeader } from '../../components/ui/Card'

/** Shifts page: the airplane mode rule for workers' phones (backend services/airplaneRule.ts). Saved at once. */
export const AirplaneRuleCard: React.FC<{ canEdit: boolean }> = ({ canEdit }) => {
  const notify = useToast()
  const { data, error, loading, reload } = useApi<{ enabled: boolean }>('/api/shifts/airplane-rule')
  const [saving, setSaving] = useState(false)

  const save = async (enabled: boolean) => {
    setSaving(true)
    try {
      await api.put('/api/shifts/airplane-rule', { enabled })
      notify('success', enabled ? 'Airplane mode is now required' : 'Airplane mode is no longer required', 'Phones follow within a minute.')
      reload()
    } catch (err) {
      notify('error', 'Could not save', errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<Plane className="w-4 h-4" />}
        title="Airplane mode"
        subtitle={data ? (data.enabled ? 'On: workers need Airplane mode to use the app' : 'Off: the app opens as before') : 'Workers need Airplane mode to use the app'}
        info="When on, the Android app (1.5.0 or newer) opens for a worker only while the phone is in Airplane mode with Wi-Fi on. Older apps, iPhones and browsers cannot read Airplane mode and are not stopped. Managers and Admins are not affected."
      />
      <DataState loading={loading} error={error} onRetry={reload} empty={data ? false : undefined}>
        <div className="p-4">
          <Toggle
            checked={!!data?.enabled}
            onChange={save}
            disabled={!canEdit || saving}
            label="Workers must turn on Airplane mode"
            description="Android app 1.5.0 or newer. Calls and SMS do not reach the phone in Airplane mode."
          />
        </div>
      </DataState>
    </Card>
  )
}
