/**
 * Compact soft-limit curve editor for Settings → Context.
 *
 * The soft limit is not a number the operator pins at one window: it is a
 * non-linear share `r(W)` of the route's effective window, interpolated in
 * log2 space between `rMax` at `w0` and `rMin` at `w1` and shaped by `exponent`
 * (D3 §3). This editor plots that share (and the derived hard ceiling) over
 * 32k…2M on a log x-axis, exposes the two endpoints and the shape as numeric
 * controls, and lets the operator drag the endpoints directly. Markers show the
 * windows of the models actually in use with their resulting soft/hard tokens.
 *
 * The write path is the same fenced `parameters.context.budget` leaves the
 * host resolves per model step; this component only derives the display.
 */
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import css from './BudgetCurve.module.css'

/** Window range plotted by the curve (log x-axis). */
export const CURVE_MIN_WINDOW = 32_768
export const CURVE_MAX_WINDOW = 2_097_152

/** One model window marker. */
export interface CurveMarker {
  /** Short model/seat label. */
  label: string
  /** Effective input window in tokens. */
  window: number
}

/** The budget values the curve derives and edits. */
export interface CurveBudget {
  rMax: number
  rMin: number
  w0: number
  w1: number
  exponent: number
  /** Hard limit as a share of the window (dashed ceiling). */
  hardRatio: number
}

/** A partial curve edit. */
export type CurveEdit = Partial<Pick<CurveBudget, 'rMax' | 'rMin' | 'exponent' | 'hardRatio'>>

/** Translate seat of the shared context-settings namespace. */
type CurveT = TranslateNS<'settings.context'>

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** Soft share at one window (mirrors context-engine budgetRatio). */
export function curveRatio(budget: CurveBudget, window: number): number {
  if (window <= 0 || budget.w1 <= budget.w0) return budget.rMax
  const progress = clamp(Math.log2(window / budget.w0) / Math.log2(budget.w1 / budget.w0), 0, 1)
  return budget.rMax - (budget.rMax - budget.rMin) * Math.pow(progress, budget.exponent)
}

/** Resulting soft tokens at one window. */
export function curveSoft(budget: CurveBudget, window: number): number {
  return Math.round(window * curveRatio(budget, window))
}

/** Resulting hard tokens at one window (before the physical window cap). */
export function curveHard(budget: CurveBudget, window: number): number {
  return Math.round(window * budget.hardRatio)
}

/** X position (0…1) of one window on the log axis. */
function xOf(window: number): number {
  const min = Math.log2(CURVE_MIN_WINDOW)
  const max = Math.log2(CURVE_MAX_WINDOW)
  return clamp((Math.log2(window) - min) / (max - min), 0, 1)
}

/** Compact token label (`200K`, `1M`) through the platform formatter. */
function tokensLabel(tokens: number): string {
  return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(tokens)
}

/** Format a share as a whole percentage. */
function pct(value: number): number {
  return Math.round(value * 100)
}

const W = 320
const H = 96
const PAD_X = 8
const PAD_Y = 10

/** SVG x for a 0…1 fraction. */
const sx = (fraction: number): number => PAD_X + fraction * (W - PAD_X * 2)
/** SVG y for a share (0 at bottom). */
const sy = (share: number): number => H - PAD_Y - clamp(share, 0, 1) * (H - PAD_Y * 2)

/** Build the soft (and hard) polyline paths plus endpoint coordinates. */
function geometry(budget: CurveBudget): {
  softPath: string
  hardPath: string
  p0: { x: number; y: number }
  p1: { x: number; y: number }
} {
  const steps = 60
  const softPoints: string[] = []
  const hardPoints: string[] = []
  for (let index = 0; index <= steps; index += 1) {
    const window = CURVE_MIN_WINDOW * Math.pow(CURVE_MAX_WINDOW / CURVE_MIN_WINDOW, index / steps)
    const ratio = curveRatio(budget, window)
    const x = sx(index / steps)
    softPoints.push(`${String(x.toFixed(1))},${String(sy(ratio).toFixed(1))}`)
    hardPoints.push(`${String(x.toFixed(1))},${String(sy(Math.min(1, budget.hardRatio)).toFixed(1))}`)
  }
  return {
    softPath: `M${softPoints.join(' L')}`,
    hardPath: `M${hardPoints.join(' L')}`,
    p0: { x: sx(xOf(budget.w0)), y: sy(budget.rMax) },
    p1: { x: sx(xOf(budget.w1)), y: sy(budget.rMin) },
  }
}

/** One numeric control with a local draft committed on blur/Enter. */
function CurveNumber({
  label,
  value,
  min,
  max,
  step,
  suffix,
  onCommit,
  onSettled,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  suffix: string
  onCommit: (value: number) => void
  /** Called after a committed value, so a debounced write can flush on blur. */
  onSettled?: (() => void) | undefined
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = (): void => {
    if (draft === null) return
    const raw = Number(draft)
    setDraft(null)
    if (!Number.isFinite(raw)) return
    onCommit(clamp(raw, min, max))
    onSettled?.()
  }
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <span className={css.fieldInputWrap}>
        <input
          type="number"
          className={css.fieldInput}
          aria-label={label}
          value={draft ?? String(value)}
          min={min}
          max={max}
          step={step}
          onChange={(event) => { setDraft(event.target.value) }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
        />
        <span className={css.fieldSuffix}>{suffix}</span>
      </span>
    </label>
  )
}

/**
 * Render the curve editor.
 * @param props.budget - live budget values.
 * @param props.markers - windows of the models in use.
 * @param props.t - settings.context translate.
 * @param props.onChange - fenced partial write.
 * @param props.onReset - restore the shipped curve.
 */
export function BudgetCurve({
  budget,
  markers,
  t,
  onChange,
  onCommit,
  onReset,
}: {
  budget: CurveBudget
  markers: readonly CurveMarker[]
  t: CurveT
  onChange: (edit: CurveEdit) => void
  /** Flush the debounced write when a drag ends or a field blurs. */
  onCommit?: (() => void) | undefined
  onReset: () => void
}) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [drag, setDrag] = useState<'max' | 'min' | null>(null)
  const geo = geometry(budget)

  const shareFromPointer = (clientY: number): number => {
    const rect = svgRef.current?.getBoundingClientRect()
    if (rect === undefined || rect.height === 0) return 0
    // The SVG scales uniformly; map the pointer into the 0 0 W H viewBox.
    const local = ((clientY - rect.top) / rect.height) * H
    return clamp((H - PAD_Y - local) / (H - PAD_Y * 2), 0, 1)
  }

  const startDrag = (which: 'max' | 'min') => (event: ReactPointerEvent<SVGCircleElement>): void => {
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setDrag(which)
  }
  const move = (event: ReactPointerEvent<SVGSVGElement>): void => {
    if (drag === null) return
    const share = shareFromPointer(event.clientY)
    if (drag === 'max') onChange({ rMax: share })
    else onChange({ rMin: share })
  }
  const end = (): void => {
    if (drag !== null) { setDrag(null); onCommit?.() }
  }

  const soft = curveSoft(budget, 1_048_576)
  return (
    <section className={css.curve} aria-label={t('curveTitle')}>
      <div className={css.curveHead}>
        <span className={css.curveTitle}>{t('curveTitle')}</span>
        <button type="button" className={css.curveReset} onClick={onReset} title={t('softLimitReset')} aria-label={t('softLimitReset')}>
          ↺
        </button>
      </div>
      <p className={css.curveHint}>{t('curveHint')}</p>
      <svg
        ref={svgRef}
        className={css.plot}
        viewBox={`0 0 ${String(W)} ${String(H)}`}
        role="img"
        aria-label={t('curveAria', { soft: pct(budget.rMin) })}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={end}
      >
        <line className={css.grid} x1={PAD_X} y1={sy(0.65)} x2={W - PAD_X} y2={sy(0.65)} />
        <line className={css.grid} x1={PAD_X} y1={sy(0.4)} x2={W - PAD_X} y2={sy(0.4)} />
        <line className={css.grid} x1={PAD_X} y1={sy(0.2)} x2={W - PAD_X} y2={sy(0.2)} />
        <path d={geo.hardPath} className={css.hardLine} />
        <path d={geo.softPath} className={css.softLine} />
        {markers.map((marker) => {
          const x = sx(xOf(marker.window))
          const y = sy(curveRatio(budget, marker.window))
          return (
            <g key={`${marker.label}:${String(marker.window)}`} className={css.marker}>
              <line className={css.markerLine} x1={x} y1={PAD_Y} x2={x} y2={H - PAD_Y} />
              <circle className={css.markerDot} cx={x} cy={y} r={2.6} />
            </g>
          )
        })}
        <circle
          className={`${css.handle} ${drag === 'max' ? css.handleActive : ''}`}
          cx={geo.p0.x}
          cy={geo.p0.y}
          r={4.5}
          data-handle="max"
          onPointerDown={startDrag('max')}
        />
        <circle
          className={`${css.handle} ${drag === 'min' ? css.handleActive : ''}`}
          cx={geo.p1.x}
          cy={geo.p1.y}
          r={4.5}
          data-handle="min"
          onPointerDown={startDrag('min')}
        />
      </svg>
      <div className={css.markerLegend}>
        {markers.map(marker => (
          <span key={`${marker.label}:${String(marker.window)}:legend`} className={css.markerItem} data-testid="curve-marker">
            <span className={css.markerLabel}>{marker.label}</span>
            <span className={css.markerValue}>{t('curveMarkerTokens', {
              soft: tokensLabel(curveSoft(budget, marker.window)),
              hard: tokensLabel(curveHard(budget, marker.window)),
            })}</span>
          </span>
        ))}
      </div>
      <div className={css.fields}>
        <CurveNumber
          label={t('curveAt64k')}
          value={pct(budget.rMax)}
          min={1}
          max={100}
          step={1}
          suffix="%"
          onCommit={value => onChange({ rMax: value / 100 })}
          onSettled={onCommit}
        />
        <CurveNumber
          label={t('curveAt1M')}
          value={pct(budget.rMin)}
          min={1}
          max={100}
          step={1}
          suffix="%"
          onCommit={value => onChange({ rMin: value / 100 })}
          onSettled={onCommit}
        />
        <CurveNumber
          label={t('curveHard')}
          value={pct(budget.hardRatio)}
          min={10}
          max={100}
          step={1}
          suffix="%"
          onCommit={value => onChange({ hardRatio: value / 100 })}
          onSettled={onCommit}
        />
        <CurveNumber
          label={t('curveShape')}
          value={Number(budget.exponent.toFixed(2))}
          min={0.1}
          max={4}
          step={0.05}
          suffix="exp"
          onCommit={value => onChange({ exponent: value })}
          onSettled={onCommit}
        />
      </div>
      <div className={css.readout}>{t('curveReadout', { soft: tokensLabel(soft), pct: pct(budget.rMin) })}</div>
    </section>
  )
}
