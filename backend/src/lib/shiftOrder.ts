const names = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Shift lists read A, B, C…: active shifts first, then by name. */
export const byShiftName = <T extends { name: string; isActive?: boolean }>(a: T, b: T) =>
  Number(b.isActive ?? true) - Number(a.isActive ?? true) || names.compare(a.name, b.name)
