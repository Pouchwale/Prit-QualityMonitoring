import React, { useState } from 'react'
import { Printer } from 'lucide-react'
import { api, errorText } from '../../lib/api'
import { useApi } from '../../lib/useApi'
import { DataState } from '../../components/common/DataState'
import { Toggle } from '../../components/common/Form'
import { useToast } from '../../components/common/Toast'
import { Card, CardHeader } from '../../components/ui/Card'

interface MachineViscosity {
  id: string
  name: string
  viscosity: boolean
}

/** Shifts page: White Viscosity per printing machine (backend services/viscosityRule.ts). Saved at once. */
export const MachineViscosityCard: React.FC<{ canEdit: boolean }> = ({ canEdit }) => {
  const notify = useToast()
  const { data, error, loading, reload } = useApi<MachineViscosity[]>('/api/shifts/viscosity-machines')
  const [saving, setSaving] = useState(false)

  const save = async (machine: MachineViscosity, viscosity: boolean) => {
    setSaving(true)
    try {
      await api.put('/api/shifts/viscosity-machines', { machineId: machine.id, viscosity })
      notify('success', `${machine.name}: White Viscosity ${viscosity ? 'on' : 'off'}`, 'Tasks follow within a minute.')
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
        icon={<Printer className="w-4 h-4" />}
        title="White viscosity by machine"
        subtitle="Off: no viscosity task, no alert and no viscosity in the Printing check"
        info="IPQC workers pick their printing machine when they sign in. On a machine switched off here they get no White Viscosity. On FGLA and FGSL items White Viscosity is Not applicable on every machine: no photo, and it counts nowhere (not completed, not missed, not an exception)."
      />
      <DataState loading={loading} error={error} onRetry={reload} empty={data ? !data.length : undefined}>
        <div className="p-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {(data ?? []).map((m) => (
            <Toggle key={m.id} checked={m.viscosity} onChange={(on) => save(m, on)} disabled={!canEdit || saving} label={m.name} description={m.viscosity ? 'White viscosity on' : 'No viscosity'} />
          ))}
        </div>
      </DataState>
    </Card>
  )
}
