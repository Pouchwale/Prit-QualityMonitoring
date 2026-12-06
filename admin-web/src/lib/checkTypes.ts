/**
 * The Check type filter's choices, the same on every page: related check types as one group (all
 * Lamination checks; Printing with White Viscosity, the ink checks of the print line), the others on
 * their own. A group's value holds all its ids, so choosing it filters by every check type in it,
 * inactive ones included. The filter sends the ids as "a,b,c", which the server reads as a list.
 */
const CHECK_TYPE_GROUPS: { label: string; match: RegExp }[] = [
  { label: 'Lamination', match: /lamination/i },
  { label: 'Printing + White Viscosity', match: /^printing$|white\s*viscosity/i }
]

export function checkTypeOptions(list: { id: string; name: string; isActive?: boolean }[]) {
  const groups = CHECK_TYPE_GROUPS.map((g) => ({ label: g.label, ids: list.filter((a) => g.match.test(a.name.trim())).map((a) => a.id) })).filter((g) => g.ids.length)
  const grouped = new Set(groups.flatMap((g) => g.ids))
  return [
    ...groups.map((g) => ({ value: g.ids.join(','), label: g.label })),
    ...list.filter((a) => !grouped.has(a.id)).map((a) => ({ value: a.id, label: a.isActive === false ? `${a.name} (inactive)` : a.name }))
  ]
}
