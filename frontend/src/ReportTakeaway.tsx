import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { demoRows, downloadFile, sampleResult } from './workflows'
import { useScenePresence } from './useScenePresence'
import WaterMotion from './WaterMotion'

const short = (name: string) => `Row ${name.slice(-2)}`
const clamp = (value: number) => Math.min(1, Math.max(0, value))

// What the reader is tracing: nothing, the kept rows, the average, or one row.
type Trace = null | 'kept' | 'average' | string

export default function ReportTakeaway({ threshold, draftThreshold, hasRun, onStart }: { threshold: number; draftThreshold: number; hasRun: boolean; onStart: () => void }) {
  const section = useRef<HTMLElement>(null)
  const photo = useRef<HTMLImageElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const { near, ready } = useScenePresence(section)
  const [trace, setTrace] = useState<Trace>(null)
  const [torn, setTorn] = useState(false)
  const result = sampleResult(threshold)
  const total = demoRows.reduce((sum, row) => sum + row.score, 0)
  const stale = threshold !== draftThreshold
  const stamp = !hasRun ? 'Sample' : stale ? 'Previous run' : 'Run complete'

  // Fade only the skyline so the night backdrop remains opaque through fast scrolling.
  useEffect(() => {
    const node = section.current
    if (!node || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let frame = 0
    let lastArrival = ''
    const update = () => {
      frame = 0
      const night = clamp(1 - node.getBoundingClientRect().top / (window.innerHeight * .35))
      const arrival = night.toFixed(3)
      if (lastArrival === arrival) return
      lastArrival = arrival
      node.style.setProperty('--arrival', arrival)
      if (night > .3) node.dataset.in = 'true'
      else if (night === 0) node.dataset.in = 'false'
    }
    const wake = () => { frame ||= requestAnimationFrame(update) }
    update()
    window.addEventListener('scroll', wake, { passive: true })
    window.addEventListener('resize', wake)
    return () => { window.removeEventListener('scroll', wake); window.removeEventListener('resize', wake); cancelAnimationFrame(frame) }
  }, [])

  useEffect(() => {
    if (!torn) return
    const back = window.setTimeout(() => setTorn(false), 1800)
    return () => window.clearTimeout(back)
  }, [torn])

  const tracing = (value: Trace) => ({
    onMouseEnter: () => setTrace(value), onMouseLeave: () => setTrace(null),
    onFocus: () => setTrace(value), onBlur: () => setTrace(null), onClick: () => setTrace(value),
  })
  const traced = result.rows.find(row => row.name === trace)
  const explanation = trace === 'average' ? `${demoRows.map(row => row.score).join(' + ')} = ${total}, and ${total} ÷ ${demoRows.length} = ${result.average}`
    : trace === 'kept' ? `${result.rows.length} of ${demoRows.length} scores are below ${threshold}`
      : traced ? `${traced.score} comes from ${short(traced.name)} of students.csv`
        : 'Point at any number on the report to see the rows behind it. It follows the rule you set above.'

  // The printer and the file lean toward the pointer.
  function tilt(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    if (event.pointerType !== 'mouse' || !box.width) return
    event.currentTarget.style.setProperty('--x', `${(event.clientX - box.left) / box.width - .5}`)
    event.currentTarget.style.setProperty('--y', `${(event.clientY - box.top) / box.height - .5}`)
  }

  // The receipt can be pulled off by hand: it follows the pointer and comes away past 110px.
  const grab = useRef<number | null>(null)
  function pull(event: PointerEvent<HTMLDivElement>) {
    const sheet = paper.current
    if (grab.current === null || !sheet) return
    const far = Math.max(0, event.clientY - grab.current)
    sheet.style.setProperty('--pull', `${far}px`)
    sheet.toggleAttribute('data-held', far > 6)
  }
  function release(event: PointerEvent<HTMLDivElement>) {
    if (grab.current === null) return
    const far = event.type === 'pointerup' ? event.clientY - grab.current : 0
    grab.current = null
    paper.current?.removeAttribute('data-held')
    paper.current?.style.removeProperty('--pull')
    if (far > 110) takeIt()
  }
  function hold(event: PointerEvent<HTMLDivElement>) {
    if (torn || grab.current !== null || event.button !== 0) return
    grab.current = event.clientY
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function takeIt() {
    setTorn(true)
    downloadFile(JSON.stringify({ threshold, ...result }, null, 2), 'application/json', 'sprinix-browser-sample.json')
  }

  return <section id="report-preview" ref={section} className="takeaway" data-scene-active={near} aria-labelledby="close-heading">
    <div className="takeaway-pin" onPointerMove={tilt} onPointerLeave={event => { event.currentTarget.style.removeProperty('--x'); event.currentTarget.style.removeProperty('--y') }}>
      {ready && <>
        <img ref={photo} className="takeaway-photo" src="/washes/detroit.webp" decoding="async" alt="" />
        {near && <WaterMotion image={photo} />}
        <div className="planes" aria-hidden="true">{[0, 1, 2, 3].map(index => <span key={index}><img src="/washes/plane.webp" decoding="async" alt="" /></span>)}</div>
      </>}
      <h2 id="close-heading" className="sky-arc"><svg viewBox="0 0 1000 175">
        <defs>
          <linearGradient id="dusk-ink" gradientUnits="userSpaceOnUse" x1="0" x2="1000"><stop offset="0" stopColor="#c3bcff" /><stop offset=".5" stopColor="#ffe6d6" /><stop offset="1" stopColor="#ffb873" /></linearGradient>
          <path id="sky-arc" d="M24 162 Q500 14 976 162" />
        </defs>
        <text textAnchor="middle"><textPath href="#sky-arc" startOffset="50%">Take the result with you.</textPath></text>
      </svg></h2>
      <p className="takeaway-word" aria-hidden="true">{[...'YOURS'].map((letter, index) => <span key={letter} data-letter={letter} style={{ '--k': index } as CSSProperties}>{letter}</span>)}</p>
      <div className="takeaway-copy">
        <p aria-live="polite">{explanation}</p>
      </div>

        <div className="printer" aria-label={`${stamp} report for scores below ${threshold}`}>
        <div className="printer-head" aria-hidden="true" />
        <div className="paper-slot">
          <div ref={paper} className={torn ? 'paper is-torn' : 'paper'}>
            <h3>Class score report</h3>
            <p className="paper-meta"><span>students.csv</span><span className="paper-stamp">{hasRun && !stale && <span aria-hidden="true">✓ </span>}{stamp}</span></p>
            {stale && <p className="paper-run-notice">This report uses threshold {threshold}; your worksheet is set to {draftThreshold}. <a href="#product">Run the worksheet again</a> to refresh it.</p>}
            <ul>{result.rows.map(row => <li key={row.name}><button {...tracing(row.name)}><span>{short(row.name)}</span><span>{row.score}</span></button></li>)}</ul>
            <div className="paper-totals">
              <button {...tracing('kept')}><strong>{result.rows.length}</strong> rows below {threshold}</button>
              <button {...tracing('average')}><strong>{result.average}</strong> class average</button>
            </div>
            <p className="paper-bars" aria-hidden="true" />
            <div className="paper-grip" aria-hidden="true" title="Pull to download the report" onPointerDown={hold} onPointerMove={pull} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release} />
          </div>
        </div>
        <div className="take-actions">
          <button className="closing-studio" onClick={onStart}>Open Studio <span aria-hidden="true">→</span></button>
          <button className="tear" onClick={takeIt}>Download results <span aria-hidden="true">↓</span></button>
        </div>
      </div>
    </div>
  </section>
}
