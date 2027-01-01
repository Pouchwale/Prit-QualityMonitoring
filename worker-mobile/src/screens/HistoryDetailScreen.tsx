import React, { useCallback, useEffect, useState } from 'react'
import { View, ScrollView, Image } from 'react-native'
import { Text } from '../components/ui/Text'
import { LazyVideo } from '../components/LazyVideo'
import { fileUrl, getCheckRecord } from '../services/api'
import { friendlyMessage } from '../utils/friendlyError'
import { CheckBreakdown, CheckRecord, MediaFile, SubmittedValue } from '../types'
import { formatDuration, formatTime } from '../utils/format'
import { NavBar } from '../components/ui/NavBar'
import { SectionHeader } from '../components/ui/SectionHeader'
import { ListGroup } from '../components/ui/ListGroup'
import { StatusLabel } from '../components/ui/StatusLabel'
import { ErrorState, Loading } from '../components/ui/LoadState'
import { Icon } from '../components/ui/Icon'
import { formatDateTime } from '../utils/datetime'

interface Props {
  checkId: string
  onClose: () => void
}

const RESULT_STYLE: Record<SubmittedValue['result'], string> = {
  PASS: 'text-success',
  FAIL: 'text-missed',
  NA: 'text-ink-muted'
}

const RESULT_LABEL: Record<SubmittedValue['result'], string> = {
  PASS: 'Pass',
  FAIL: 'Out of range',
  NA: ''
}

const DetailRow: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
  <View className="min-h-[52px] flex-row items-center justify-between px-4 py-3">
    <Text className="text-[16px] text-ink-muted">{label}</Text>
    <View className="ml-4 flex-1 items-end">
      {typeof value === 'string' ? (
        <Text className="text-right text-[16px] text-ink">{value || '—'}</Text>
      ) : (
        value
      )}
    </View>
  </View>
)

/** The photos and videos of one parameter, or of the whole check. */
const MediaList: React.FC<{ media: MediaFile[]; compact?: boolean }> = ({ media, compact = false }) => {
  if (media.length === 0) return null
  return (
    <View className="gap-3">
      {media.map((m) =>
        m.kind === 'PHOTO' ? (
          <Image
            key={m.id}
            source={{ uri: fileUrl(m.url) }}
            className={`w-full rounded-xl bg-subtle ${compact ? 'h-44' : 'h-64'}`}
            resizeMode="cover"
            resizeMethod="resize"
          />
        ) : (
          <View key={m.id} className="overflow-hidden rounded-xl bg-surface">
            <LazyVideo uri={fileUrl(m.url)} />
            {m.durationSeconds != null ? (
              <Text className="bg-subtle px-3 py-2 text-[14px] text-ink-muted">Video · {formatDuration(m.durationSeconds)}</Text>
            ) : null}
          </View>
        )
      )}
    </View>
  )
}

const MediaBlock: React.FC<{ media: MediaFile[]; title: string }> = ({ media, title }) => {
  if (media.length === 0) return null
  return (
    <View>
      <SectionHeader title={title} />
      <MediaList media={media} />
    </View>
  )
}

/** One reading with its own evidence and, when it was skipped, the reason. A row of the Readings group. */
const ValueRow: React.FC<{ value: SubmittedValue; media: MediaFile[] }> = ({ value, media }) => (
  <View className="px-4 py-3.5">
    <View className="flex-row items-start justify-between">
      <Text className="flex-1 pr-3 text-[17px] font-semibold leading-[22px] text-ink">{value.parameterName}</Text>
      {value.notApplicable ? (
        <View className="rounded-full bg-subtle px-2.5 py-1">
          <Text className="text-[13px] font-semibold text-ink-secondary">Not applicable</Text>
        </View>
      ) : (
        <Text className="text-[17px] font-semibold text-ink">
          {value.value ?? '—'}
          {value.unit ? ` ${value.unit}` : ''}
        </Text>
      )}
    </View>

    <View className="mt-0.5 flex-row items-center justify-between">
      <Text className="flex-1 pr-3 text-[14px] text-ink-muted" numberOfLines={2}>
        {value.notApplicable ? (value.naReason ?? 'No reason recorded') : (value.rule ?? '')}
      </Text>
      {!value.notApplicable && value.result !== 'NA' ? (
        <View className="flex-row items-center">
          <View className={`mr-1.5 h-2 w-2 rounded-full ${value.result === 'PASS' ? 'bg-success' : 'bg-missed'}`} />
          <Text className={`text-[14px] font-medium ${RESULT_STYLE[value.result]}`}>{RESULT_LABEL[value.result]}</Text>
        </View>
      ) : null}
    </View>
    {value.notApplicable && value.naRemark ? <Text className="mt-1 text-[14px] text-ink-secondary">{value.naRemark}</Text> : null}

    {media.length > 0 ? (
      <View className="mt-3">
        <MediaList media={media} compact />
      </View>
    ) : null}
  </View>
)

const EXCEPTION_STATUS: Record<string, string> = {
  UNDER_REVIEW: 'Under review',
  ACKNOWLEDGED: 'Seen by supervisor',
  ACTION_TAKEN: 'Action taken',
  RESOLVED: 'Resolved'
}

/** Why an excused check does not count: the approved machine maintenance or breakdown. */
export function excusedNote(b: CheckBreakdown | null | undefined) {
  if (!b) return 'Excused – machine breakdown approved.'
  const by = b.decidedByName ? ` by ${b.decidedByName}` : ''
  return `Excused – machine ${b.kind === 'MAINTENANCE' ? 'maintenance' : 'breakdown'} approved${by}${b.decisionComment ? `: ${b.decisionComment}` : '.'}`
}

/** One submitted record: every reading with its evidence, plus the check details. */
export const HistoryDetailScreen: React.FC<Props> = ({ checkId, onClose }) => {
  const [record, setRecord] = useState<CheckRecord | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setRecord(await getCheckRecord(checkId))
    } catch (err) {
      setError(friendlyMessage(err))
    }
  }, [checkId])

  useEffect(() => {
    load()
  }, [load])

  const formatWhen = (iso: string | null) => formatDateTime(iso)

  // Evidence with no parameter is the overall check photo/video (or an older record).
  const overallMedia = record?.media.filter((m) => !m.parameterId) ?? []
  const naCount = record?.values.filter((v) => v.notApplicable).length ?? 0

  return (
    <View className="flex-1 bg-canvas">
      <NavBar leftLabel="History" onLeftPress={onClose} title="Record" />

      {!record ? (
        <View className="flex-1 px-5 pt-6">{error ? <ErrorState message={error} onRetry={load} /> : <Loading label="Loading record…" />}</View>
      ) : (
        <ScrollView className="flex-1" contentContainerClassName="px-5 pb-10">
          <View className="pb-6 pt-4">
            <Text className="text-[15px] font-medium text-ink-muted">{record.code}</Text>
            <Text className="mt-0.5 text-[28px] font-bold leading-[34px] tracking-[-0.5px] text-ink" accessibilityRole="header">
              {record.machineName ?? record.activityName}
            </Text>
            <Text className="mt-1 text-[17px] text-ink-secondary">{record.machineName ? record.activityName : record.departmentName}</Text>
            <View className="mt-2.5 flex-row flex-wrap items-center">
              <StatusLabel status={record.status} />
              {record.submissionType ? (
                <>
                  <Text className="mx-1.5 text-[14px] text-ink-muted">·</Text>
                  <Text className="text-[14px] text-ink-muted">
                    {record.submissionType === 'MANUAL' ? 'Manual' : 'Notification'}
                  </Text>
                </>
              ) : null}
              {naCount > 0 ? (
                <>
                  <Text className="mx-1.5 text-[14px] text-ink-muted">·</Text>
                  <Text className="text-[14px] text-ink-muted">{naCount} not applicable</Text>
                </>
              ) : null}
            </View>
          </View>

          <View className="gap-7">
            {record.missedReason ? (
              <View className="flex-row rounded-2xl bg-missed-bg px-4 py-3.5" accessibilityRole="summary">
                <Icon name="alert-circle" size={20} color="missed" />
                <Text className="ml-3 flex-1 text-[15px] leading-[21px] text-ink">Marked as missed by the Super Admin: {record.missedReason}</Text>
              </View>
            ) : null}

            {record.status === 'EXCUSED' ? (
              <View className="flex-row rounded-2xl bg-surface stamp-card px-4 py-3.5" accessibilityRole="summary">
                <Icon name="construct-outline" size={20} color="muted" />
                <Text className="ml-3 flex-1 text-[15px] leading-[21px] text-ink-secondary">{record.notNeeded ? 'Not counted: White Viscosity is not needed for this item or machine.' : excusedNote(record.breakdown)}</Text>
              </View>
            ) : null}

            {record.values.length > 0 ? (
              <View>
                <SectionHeader title="Readings" detail={`${record.values.length}`} />
                <ListGroup>
                  {record.values.map((v, index) => (
                    <ValueRow
                      key={`${v.parameterId ?? v.parameterName}-${index}`}
                      value={v}
                      media={record.media.filter((m) => v.parameterId && m.parameterId === v.parameterId)}
                    />
                  ))}
                </ListGroup>
              </View>
            ) : null}

            <MediaBlock media={overallMedia} title="Whole check" />
            {record.exception ? <MediaBlock media={record.exception.media} title="Exception evidence" /> : null}

            <View>
              <SectionHeader title="Details" />
              <ListGroup>
                <DetailRow label="Submitted" value={formatWhen(record.submittedAt)} />
                <DetailRow label="Scheduled" value={formatWhen(record.scheduledAt)} />
                {record.machineName ? <DetailRow label="Machine" value={`${record.machineName} (${record.machineCode})`} /> : null}
                <DetailRow label="Department" value={record.departmentName ?? '—'} />
                {record.shiftName ? <DetailRow label="Shift" value={record.shiftName} /> : null}
                {record.itemCode ? <DetailRow label="Item Code" value={record.itemCode} /> : null}
                {record.jobNo ? <DetailRow label="PO No." value={record.jobNo} /> : null}
                {record.submissionType ? (
                  <DetailRow label="Started by" value={record.submissionType === 'MANUAL' ? 'Manual' : 'Notification'} />
                ) : null}
                {record.nextDueAt ? <DetailRow label="Next check" value={formatTime(record.nextDueAt)} /> : null}
                <DetailRow label="Status" value={<StatusLabel status={record.status} />} />
              </ListGroup>
            </View>

            {record.exception ? (
              <View>
                <SectionHeader title="Exception" />
                <ListGroup>
                  <DetailRow label="Reason" value={record.exception.reason} />
                  {record.exception.reading ? <DetailRow label={record.exception.result ? 'Result' : 'Reading'} value={record.exception.reading} /> : null}
                  {record.exception.remark ? <DetailRow label="Remark" value={record.exception.remark} /> : null}
                  <DetailRow label="Status" value={record.exception.status === 'RESOLVED' ? 'Recorded' : (EXCEPTION_STATUS[record.exception.status] ?? record.exception.status)} />
                  {record.exception.resolutionNotes ? (
                    <DetailRow label="Supervisor note" value={record.exception.resolutionNotes} />
                  ) : null}
                </ListGroup>
              </View>
            ) : null}
          </View>
        </ScrollView>
      )}
    </View>
  )
}
