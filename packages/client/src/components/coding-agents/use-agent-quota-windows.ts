import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentQuotaWindow } from './agent-manager-types'

const durationUnits = { s: 'second', m: 'minute', h: 'hour', d: 'day' } as const

function windowLabel(label: string, locale: string): string {
  // Keep provider/model names and translate just the reported window suffix.
  return label.replace(/(^|\s)(?:(\d+)([smhd])|(Month))$/, (_, space, count, suffix: keyof typeof durationUnits, month) => {
    const unit = month ? 'month' : durationUnits[suffix]
    return space + new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(month ? 1 : Number(count))
  })
}

export function useAgentQuotaWindows(source: () => AgentQuotaWindow[] | undefined) {
  const { t, locale } = useI18n()
  const genericLabels: Record<string, string> = {
    Quota: 'colQuota', Allowance: 'colQuota', Primary: 'quotaPrimary', Secondary: 'quotaSecondary',
  }
  return computed(() => {
    const percent = new Intl.NumberFormat(locale.value, { style: 'percent', maximumFractionDigits: 1 })
    return (source() || []).filter(win => Number.isFinite(win.usedPercent)).map(win => {
      const used = Math.round(Math.min(100, Math.max(0, win.usedPercent)) * 10) / 10
      const remaining = Math.round((100 - used) * 10) / 10
      const label = Object.hasOwn(genericLabels, win.label)
        ? t(`agentManager.${genericLabels[win.label]}`) : windowLabel(win.label, locale.value)
      return {
        ...win, label, remaining,
        remainingText: t('agentManager.quotaRemaining', { percent: percent.format(remaining / 100) }),
        usedText: t('agentManager.quotaUsed', { percent: percent.format(used / 100) }),
        tone: remaining <= 10 ? 'danger' : remaining <= 25 ? 'warning' : 'normal',
      }
    })
  })
}
