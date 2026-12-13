const PAGE_SIZE = 1000

// PostgREST kapper hvert svar ved max_rows (standard 1000). Henter side for side til alle rader er lest.
// buildQuery må bruke { count: 'exact' } i select og ha en stabil sortering.
export async function fetchAllRows(buildQuery) {
  const rows = []
  let total = Infinity

  while (rows.length < total) {
    const { data, error, count } = await buildQuery().range(rows.length, rows.length + PAGE_SIZE - 1)
    if (error) return { data: null, error }
    if (data.length === 0) break
    rows.push(...data)
    total = count ?? 0
  }

  return { data: rows, error: null }
}
