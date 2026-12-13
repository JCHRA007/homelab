import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from './supabaseClient'
import { fetchAllRows } from './fetchAllRows'

const REFRESH_MS = 60 * 60 * 1000
const COMPARE_ROWS_SHOWN = 12
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'mai', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'des']
// Fargen er fast per årstall, så et år beholder fargen når nye år kommer til.
// Når årene er flere enn fargene, tegnes de eldste med stiplet linje.
// Indeks = årstall % 6, så 2025 er blågrønn, 2026 blå, 2027 oransje og 2028 oker.
const YEAR_COLORS = ['#b8862b', '#6b7280', '#a4342a', '#2a9d8f', '#2a78d6', '#eb6834']
const BAR_COLOR = '#2a78d6'
const STATUS_COLOR = { ok: '#3d7a4f', warn: '#b8862b', down: '#a4342a' }

const pad = (n) => String(n).padStart(2, '0')
const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const parseDay = (s) => {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, m - 1, d)
}
const addDays = (d, n) => {
  const x = new Date(d)
  x.setDate(x.getDate() + n)
  return x
}
const daysBetween = (start, end) => Math.round((parseDay(end) - parseDay(start)) / 864e5) + 1
const fullDate = (s) => `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`
const shortDate = (s) => `${s.slice(8, 10)}.${s.slice(5, 7)}.`

const nf = (v, digits = 0) =>
  Number(v).toLocaleString('no-NO', { minimumFractionDigits: digits, maximumFractionDigits: digits })
const kwh = (v, digits = 0) => (v == null ? '—' : `${nf(v, digits)} kWh`)

function formatStamp(v) {
  if (!v) return '—'
  if (String(v).length === 10) return fullDate(v)
  return new Date(v).toLocaleString('no-NO', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

const shiftDays = (s, n) => dayStr(addDays(parseDay(s), n))

// Samme dato ett år tidligere. 29. februar blir 28. februar når året før ikke er skuddår.
function sameDayLastYear(s) {
  const [y, m, d] = s.split('-').map(Number)
  const lastDay = new Date(y - 1, m, 0).getDate()
  return `${y - 1}-${pad(m)}-${pad(Math.min(d, lastDay))}`
}

function sumRange(daily, start, end) {
  let total = 0
  let n = 0
  daily.forEach((r) => {
    if (r.day >= start && r.day <= end && r.kwh_homey != null) {
      total += Number(r.kwh_homey)
      n++
    }
  })
  return { total, n, expected: start > end ? 0 : daysBetween(start, end) }
}

// Dag og uke sammenlignes med samme ukedager 52 uker tilbake (helgene på hytta gjør ukedagen viktig).
// Måned og år sammenlignes med samme kalenderdatoer året før.
function computeStats(daily, today) {
  const end = dayStr(addDays(today, -1))
  const weekStart = dayStr(addDays(today, -((today.getDay() + 6) % 7)))
  const monthStart = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-01`
  const yearStart = `${today.getFullYear()}-01-01`

  const period = (key, label, start, prevStart, prevEnd, digits = 0) => ({
    key,
    label,
    digits,
    cur: sumRange(daily, start, end),
    prev: sumRange(daily, prevStart, prevEnd),
    prevStart,
    prevEnd,
  })

  return {
    end,
    periods: [
      period('day', 'I går', end, shiftDays(end, -364), shiftDays(end, -364), 1),
      period('week', 'Denne uken (man–søn)', weekStart, shiftDays(weekStart, -364), shiftDays(end, -364)),
      period('month', 'Denne måneden', monthStart, sameDayLastYear(monthStart), sameDayLastYear(end)),
      period('year', 'Hittil i år', yearStart, sameDayLastYear(yearStart), sameDayLastYear(end)),
    ],
  }
}

// Prosent vises bare når begge periodene har data for alle døgn, ellers blir sammenligningen misvisende.
function changeText({ cur, prev }) {
  if (cur.n !== cur.expected || prev.n !== prev.expected || prev.total <= 0) return ''
  const pct = Math.round(((cur.total - prev.total) / prev.total) * 100)
  if (pct === 0) return ' · ±0 %'
  return ` · ${pct > 0 ? '+' : '−'}${nf(Math.abs(pct))} %`
}

function dataStatus(daily, today) {
  const latest = daily.reduce((max, r) => (r.day > max ? r.day : max), '')
  if (!latest) return { label: 'Ukjent', status: 'warn', detail: 'Ingen data mottatt ennå.' }

  const yesterday = dayStr(addDays(today, -1))
  const dayBefore = dayStr(addDays(today, -2))
  const detail = `Siste døgn: ${fullDate(latest)}.`
  if (latest >= yesterday) return { label: 'Oppe', status: 'ok', detail }
  if (latest >= dayBefore) return { label: 'Forsinket', status: 'warn', detail }
  return { label: 'Ingen nye data', status: 'down', detail }
}

function useSession() {
  const [session, setSession] = useState(undefined) // undefined = ikke sjekket ennå

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session))
    const { data: listener } = supabase.auth.onAuthStateChange((_event, s) => setSession(s))
    return () => listener.subscription.unsubscribe()
  }, [])

  return session
}

function useHyttaData(enabled) {
  const [state, setState] = useState({ data: null, error: null })

  useEffect(() => {
    if (!enabled) {
      setState({ data: null, error: null })
      return
    }
    let active = true

    const load = async () => {
      const [daily, readings, compare] = await Promise.all([
        fetchAllRows(() =>
          supabase.from('hytta_energy_daily').select('day, kwh_homey', { count: 'exact' }).order('day')
        ),
        supabase.from('hytta_meter_readings').select('read_at, kwh').order('read_at'),
        supabase.from('hytta_meter_vs_homey').select('*').order('fra', { ascending: false }),
      ])
      if (!active) return
      const error = daily.error || readings.error || compare.error
      if (error) setState((s) => ({ ...s, error: error.message }))
      else setState({ data: { daily: daily.data, readings: readings.data, compare: compare.data }, error: null })
    }

    load()
    const interval = setInterval(load, REFRESH_MS)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [enabled])

  return state
}

const s = {
  card: {
    gridColumn: '1 / -1',
    border: '1px solid var(--border)',
    borderRadius: 6,
    padding: 20,
    background: '#fff',
  },
  head: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  title: { fontSize: 17, fontWeight: 600 },
  status: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-muted)' },
  muted: { color: 'var(--text-muted)' },
  toggle: {
    background: 'none',
    border: 'none',
    padding: 0,
    margin: '12px 0 0',
    color: 'var(--text-muted)',
    fontSize: 12,
    cursor: 'pointer',
  },
  sectionTitle: { fontSize: 12, fontWeight: 600, color: 'var(--text)', margin: '24px 0 4px' },
  th: { textAlign: 'left', fontWeight: 500, color: 'var(--text-muted)', padding: '6px 10px 6px 0', whiteSpace: 'nowrap' },
  td: { padding: '6px 10px 6px 0', whiteSpace: 'nowrap', borderTop: '1px solid var(--border)' },
}

function StatBlock({ label, value, sub, prevLabel, prevValue }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 600, whiteSpace: 'nowrap' }}>{value}</div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{sub}</div>
      {prevLabel && (
        <div style={{ marginTop: 8, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{prevLabel}</div>
          <div style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap' }}>{prevValue}</div>
        </div>
      )}
    </div>
  )
}

function KeyFigures({ daily, today }) {
  const { end, periods } = computeStats(daily, today)

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px 36px', margin: '16px 0 0' }}>
      {periods.map((p) => {
        const { cur, prev } = p
        const noDays = cur.expected === 0
        const range =
          p.prevStart === p.prevEnd ? shortDate(p.prevStart) : `${shortDate(p.prevStart)}–${shortDate(p.prevEnd)}`
        const prevValue =
          prev.n === 0
            ? 'ingen data'
            : `${kwh(prev.total, p.digits)}${prev.n < prev.expected ? ` (${prev.n} av ${prev.expected} døgn)` : ''}${changeText(p)}`

        return (
          <StatBlock
            key={p.key}
            label={p.label}
            value={noDays || cur.n === 0 ? '—' : kwh(cur.total, p.digits)}
            sub={p.key === 'day' ? shortDate(end) : noDays ? 'ingen døgn ennå' : `${cur.n} av ${cur.expected} døgn`}
            prevLabel={noDays ? null : `I fjor ${range}`}
            prevValue={prevValue}
          />
        )
      })}
    </div>
  )
}

const CHART_W = 560
const CHART_H = 180
const PAD = { top: 10, right: 10, bottom: 24, left: 56 }
const PLOT_W = CHART_W - PAD.left - PAD.right
const PLOT_H = CHART_H - PAD.top - PAD.bottom

function Axes({ maxLabel }) {
  return (
    <>
      <line x1={PAD.left} y1={PAD.top} x2={PAD.left} y2={CHART_H - PAD.bottom} stroke="var(--border)" strokeWidth="1" />
      <line x1={PAD.left} y1={CHART_H - PAD.bottom} x2={CHART_W - PAD.right} y2={CHART_H - PAD.bottom} stroke="var(--border)" strokeWidth="1" />
      <text x={PAD.left - 6} y={PAD.top + 4} fontSize="10" fill="var(--text-muted)" textAnchor="end">{maxLabel}</text>
      <text x={PAD.left - 6} y={CHART_H - PAD.bottom + 4} fontSize="10" fill="var(--text-muted)" textAnchor="end">0</text>
    </>
  )
}

function hoverIndexFor(e, svg, count, step) {
  const rect = svg.getBoundingClientRect()
  const x = ((e.clientX - rect.left) / rect.width) * CHART_W
  return Math.max(0, Math.min(count - 1, Math.floor((x - PAD.left) / step)))
}

function DailyBars({ daily, endStr }) {
  const [hover, setHover] = useState(null)
  const svgRef = useRef(null)

  const days = useMemo(() => {
    const byDay = new Map(daily.map((r) => [r.day, r.kwh_homey == null ? null : Number(r.kwh_homey)]))
    const end = parseDay(endStr)
    return Array.from({ length: 90 }, (_, i) => {
      const day = dayStr(addDays(end, i - 89))
      return { day, value: byDay.get(day) ?? null }
    })
  }, [daily, endStr])

  if (days.every((d) => d.value == null)) {
    return <p style={{ ...s.muted, fontSize: 13, margin: 0 }}>Ingen data siste 90 døgn.</p>
  }

  const maxV = Math.max(...days.map((d) => d.value ?? 0)) || 1
  const step = PLOT_W / days.length
  const barW = step * 0.7
  const hovered = hover != null ? days[hover] : null

  return (
    <div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        onMouseMove={(e) => setHover(hoverIndexFor(e, svgRef.current, days.length, step))}
        onMouseLeave={() => setHover(null)}
      >
        <Axes maxLabel={`${nf(maxV)} kWh`} />
        {days.map((d, i) => {
          const h = d.value == null ? 2 : Math.max(1, (d.value / maxV) * PLOT_H)
          return (
            <rect
              key={d.day}
              x={PAD.left + i * step + (step - barW) / 2}
              y={CHART_H - PAD.bottom - h}
              width={barW}
              height={h}
              fill={d.value == null ? 'var(--border)' : BAR_COLOR}
              opacity={hover === i ? 1 : 0.85}
            />
          )
        })}
        {[0, 44, 89].map((i) => (
          <text
            key={i}
            x={PAD.left + i * step + step / 2}
            y={CHART_H - 6}
            fontSize="10"
            fill="var(--text-muted)"
            textAnchor={i === 0 ? 'start' : i === 89 ? 'end' : 'middle'}
          >
            {shortDate(days[i].day)}
          </text>
        ))}
      </svg>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4, minHeight: 16 }}>
        {hovered ? `${fullDate(hovered.day)}: ${hovered.value == null ? 'ingen data' : kwh(hovered.value, 1)}` : ' '}
      </div>
    </div>
  )
}

function MonthlyLines({ daily, today }) {
  const [hover, setHover] = useState(null)
  const svgRef = useRef(null)

  const series = useMemo(() => {
    const byYear = {}
    daily.forEach((r) => {
      if (r.kwh_homey == null) return
      const year = r.day.slice(0, 4)
      const month = Number(r.day.slice(5, 7)) - 1
      byYear[year] ??= {}
      byYear[year][month] ??= { kwh: 0, n: 0 }
      byYear[year][month].kwh += Number(r.kwh_homey)
      byYear[year][month].n++
    })
    return Object.keys(byYear)
      .sort()
      .reverse()
      .map((year, i) => {
        const points = Object.entries(byYear[year])
          .map(([month, v]) => ({
            month: Number(month),
            kwh: v.kwh,
            n: v.n,
            dim: new Date(Number(year), Number(month) + 1, 0).getDate(),
          }))
          .sort((a, b) => a.month - b.month)
        return {
          year,
          color: YEAR_COLORS[Number(year) % YEAR_COLORS.length],
          dashed: i >= YEAR_COLORS.length,
          total: points.reduce((sum, p) => sum + p.kwh, 0),
          points,
        }
      })
  }, [daily])

  if (series.length === 0) {
    return <p style={{ ...s.muted, fontSize: 13, margin: 0 }}>Ingen data ennå.</p>
  }

  const step = PLOT_W / 11
  const maxV = Math.max(...series.flatMap((x) => x.points.map((p) => p.kwh))) || 1
  const xFor = (m) => PAD.left + m * step
  const yFor = (v) => PAD.top + PLOT_H - (v / maxV) * PLOT_H
  const currentYear = String(today.getFullYear())
  const currentMonth = today.getMonth()

  const hoverText =
    hover == null
      ? ' '
      : `${MONTHS[hover]}: ` +
        series
          .map((x) => {
            const p = x.points.find((q) => q.month === hover)
            if (!p) return null
            const note = p.n < p.dim ? ` (${p.n} av ${p.dim} døgn)` : ''
            return `${x.year} ${kwh(p.kwh)}${note}`
          })
          .filter(Boolean)
          .join(' · ')

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
        {series.map((x) => (
          <span key={x.year} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: x.color, display: 'inline-block' }} />
            {x.year} · {kwh(x.total)}
            {x.year === currentYear ? ' hittil' : ''}
          </span>
        ))}
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        onMouseMove={(e) => {
          const rect = svgRef.current.getBoundingClientRect()
          const x = ((e.clientX - rect.left) / rect.width) * CHART_W
          setHover(Math.max(0, Math.min(11, Math.round((x - PAD.left) / step))))
        }}
        onMouseLeave={() => setHover(null)}
      >
        <Axes maxLabel={`${nf(maxV)} kWh`} />
        {MONTHS.map((name, m) => (
          <text
            key={name}
            x={xFor(m)}
            y={CHART_H - 6}
            fontSize="10"
            fill="var(--text-muted)"
            textAnchor={m === 0 ? 'start' : m === 11 ? 'end' : 'middle'}
          >
            {name}
          </text>
        ))}
        {hover != null && (
          <line x1={xFor(hover)} y1={PAD.top} x2={xFor(hover)} y2={CHART_H - PAD.bottom} stroke="var(--text-muted)" strokeWidth="1" strokeDasharray="2,2" />
        )}
        {series.map((x) => (
          <g key={x.year}>
            <path
              d={x.points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xFor(p.month)} ${yFor(p.kwh)}`).join(' ')}
              fill="none"
              stroke={x.color}
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={x.dashed ? '5,4' : undefined}
            />
            {x.points.map((p) => {
              const partial = x.year === currentYear && p.month === currentMonth
              return (
                <circle
                  key={p.month}
                  cx={xFor(p.month)}
                  cy={yFor(p.kwh)}
                  r="3.5"
                  fill={partial ? '#fff' : x.color}
                  stroke={x.color}
                  strokeWidth="2"
                />
              )
            })}
          </g>
        ))}
      </svg>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4, minHeight: 16 }}>{hoverText}</div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Åpen sirkel = inneværende måned, ikke ferdig ennå.</div>
    </div>
  )
}

function CompareTable({ compare, readings }) {
  const [showAll, setShowAll] = useState(false)
  const last = readings[readings.length - 1]
  const rows = showAll ? compare : compare.slice(0, COMPARE_ROWS_SHOWN)

  return (
    <div>
      {compare.length === 0 ? (
        <p style={{ ...s.muted, fontSize: 13, margin: '0 0 8px' }}>
          Sammenligningen trenger minst to måleravlesninger.
        </p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', fontSize: 13, width: '100%' }}>
            <thead>
              <tr>
                <th style={s.th}>Fra</th>
                <th style={s.th}>Til</th>
                <th style={{ ...s.th, textAlign: 'right' }}>Døgn</th>
                <th style={{ ...s.th, textAlign: 'right' }}>Måler</th>
                <th style={{ ...s.th, textAlign: 'right' }}>Homey</th>
                <th style={{ ...s.th, textAlign: 'right' }}>Døgn med data</th>
                <th style={{ ...s.th, textAlign: 'right' }}>Faktor</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.fra}-${r.til}`}>
                  <td style={s.td}>{formatStamp(r.fra)}</td>
                  <td style={s.td}>{formatStamp(r.til)}</td>
                  <td style={{ ...s.td, textAlign: 'right' }}>{r.dager == null ? '—' : nf(r.dager, 1)}</td>
                  <td style={{ ...s.td, textAlign: 'right' }}>{kwh(r.kwh_maaler, 1)}</td>
                  <td style={{ ...s.td, textAlign: 'right' }}>{kwh(r.kwh_homey, 1)}</td>
                  <td style={{ ...s.td, textAlign: 'right' }}>{r.dager_med_data ?? '—'}</td>
                  <td style={{ ...s.td, textAlign: 'right', fontWeight: 700, color: 'var(--text)' }}>
                    {r.faktor_maaler_per_homey == null ? '—' : nf(r.faktor_maaler_per_homey, 2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {compare.length > COMPARE_ROWS_SHOWN && (
        <button type="button" style={s.toggle} onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Vis bare de siste ▲' : `Vis alle ${compare.length} ▼`}
        </button>
      )}
      <p style={{ ...s.muted, fontSize: 12, margin: '8px 0 0' }}>
        Faktor = kWh målt ÷ kWh Homey. Over 1 betyr at måleren viser mer enn Homey ser.
        {last && (
          <> Siste avlesning: {kwh(last.kwh, 1)} ({formatStamp(last.read_at)}, tidspunktet er når bildet ble sendt).</>
        )}
      </p>
    </div>
  )
}

function LoginForm() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function handleSubmit(e) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    setBusy(false)
    if (error) setError(error.code === 'invalid_credentials' ? 'Feil e-post eller passord.' : error.message)
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12, alignItems: 'center' }}>
      <input type="email" placeholder="E-post" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />
      <input type="password" placeholder="Passord" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
      <button type="submit" disabled={busy}>Logg inn</button>
      {error && <span style={{ color: '#a4342a', fontSize: 13 }}>{error}</span>}
    </form>
  )
}

export function HyttaStromView({ session, state, today = new Date() }) {
  const [expanded, setExpanded] = useState(false)
  const { data, error } = state

  let info
  if (session === undefined) info = { label: 'Laster …', status: 'warn', detail: '' }
  else if (!session) info = { label: 'Krever innlogging', status: 'warn', detail: 'Logg inn for å se forbruket.' }
  else if (error) info = { label: 'Feil', status: 'down', detail: error }
  else if (!data) info = { label: 'Laster …', status: 'warn', detail: '' }
  else info = dataStatus(data.daily, today)

  const endStr = dayStr(addDays(today, -1))

  return (
    <div style={s.card}>
      <div style={s.head}>
        <span style={s.title}>Hytta strøm</span>
        <span style={s.status}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_COLOR[info.status], display: 'inline-block' }} />
          {info.label}
        </span>
      </div>
      <p style={{ ...s.muted, margin: 0 }}>
        Homey (@Hytta Pro) mot minusmåler.
        {info.detail ? <><br />{info.detail}</> : ''}
      </p>

      {session && data && <KeyFigures daily={data.daily} today={today} />}

      {(session === null || (session && data)) && (
        <button type="button" style={s.toggle} onClick={() => setExpanded((v) => !v)}>
          {session
            ? expanded ? 'Skjul grafer og tabell ▲' : 'Vis grafer og tabell ▼'
            : expanded ? 'Skjul ▲' : 'Logg inn ▼'}
        </button>
      )}

      {expanded && session === null && <LoginForm />}

      {expanded && session && data && (
        <div>
          <div style={s.sectionTitle}>kWh per døgn, siste 90 døgn</div>
          <DailyBars daily={data.daily} endStr={endStr} />
          <div style={s.sectionTitle}>kWh per måned</div>
          <MonthlyLines daily={data.daily} today={today} />
          <div style={s.sectionTitle}>Måler mot Homey</div>
          <CompareTable compare={data.compare} readings={data.readings} />
          <p style={{ ...s.muted, fontSize: 12, margin: '16px 0 0' }}>
            Innlogget som {session.user.email} ·{' '}
            <button type="button" style={{ ...s.toggle, margin: 0, textDecoration: 'underline' }} onClick={() => supabase.auth.signOut()}>
              Logg ut
            </button>
          </p>
        </div>
      )}
    </div>
  )
}

export default function HyttaStromCard() {
  const session = useSession()
  const state = useHyttaData(Boolean(session))
  return <HyttaStromView session={session} state={state} />
}
