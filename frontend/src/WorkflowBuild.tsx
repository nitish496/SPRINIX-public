import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { demoRows, sampleResult } from './workflows'
import { useScenePresence } from './useScenePresence'

const steps = [
  ['Draft', 'Draft the workflow', 'Start with a sample, import a draft, or try the optional planner.'],
  ['Review', 'Review every action', 'Check the inputs and the order. Editing a step clears your approval.'],
  ['Run', 'Inspect the run', 'Follow the execution log, search the output, and export the rows you need.'],
]
const actions = ['Load the file', 'Filter the rows', 'Work out the average', 'Write the report']
const short = (name: string) => name.replace('Demo Student ', 'Row ')
const clamp = (value: number) => Math.min(1, Math.max(0, value))
// Eased 0 to 1 between two points of the scroll.
const ramp = (value: number, from: number, to: number) => { const t = clamp((value - from) / (to - from)); return t * t * (3 - 2 * t) }

// Scrolling drives one eased value: the words rise from behind the city, and two small cards follow the sample from file to report.
export default function WorkflowBuild({ threshold, reportThreshold, hasRun, onThreshold }: { threshold: number; reportThreshold: number; hasRun: boolean; onThreshold: (value: number) => void }) {
  const section = useRef<HTMLElement>(null)
  const { near, ready } = useScenePresence(section)
  const words = useRef<(HTMLParagraphElement | null)[]>([])
  const rail = useRef<HTMLElement>(null)
  const pin = useRef<HTMLDivElement>(null)
  const [step, setStep] = useState(0)
  const [moving, setMoving] = useState(false)
  const result = sampleResult(step === 2 ? reportThreshold : threshold)
  const stale = threshold !== reportThreshold
  const reportStatus = hasRun ? (stale ? 'Previous run' : 'Done') : 'Sample report'
  const status = ['Drafted', 'Waiting for your approval', reportStatus][step]

  useEffect(() => {
    const element = section.current
    if (!element || typeof window.matchMedia !== 'function') return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    setMoving(true)
    let frame = 0, shown = -1, last = 0
    let goal = 0, measure = true, lastStep = -1
    const target = () => {
      const box = element.getBoundingClientRect()
      const lead = window.innerHeight * .5
      return clamp((lead - box.top) / (box.height - window.innerHeight + lead))
    }
    const paint = (now: number) => {
      frame = 0
      if (measure) {
        goal = target()
        measure = false
      }
      if (shown === goal) return
      // Ease toward the most recent scroll position. Catch-up frames reuse the measured target.
      const ease = 1 - Math.pow(.006, Math.min(.05, (now - last) / 1000))
      last = now
      const next = shown < 0 ? goal : shown + (goal - shown) * ease
      shown = Math.abs(goal - next) < .001 ? goal : next
      const show = [1 - ramp(shown, .3, .4), Math.min(ramp(shown, .34, .44), 1 - ramp(shown, .62, .72)), ramp(shown, .66, .76)]
      words.current.forEach((word, index) => {
        if (!word) return
        word.style.transform = `translate3d(0,${(1 - show[index]) * 42}vh,0)`
        word.style.opacity = String(Math.min(1, show[index] * 2))
      })
      if (rail.current) rail.current.style.transform = `scaleX(${shown})`
      // The way out: fly through RUN into the night, where the report is waiting.
      pin.current?.style.setProperty('--fly', `${clamp((shown - .76) / .17)}`)
      pin.current?.toggleAttribute('data-flying', shown > .78)
      const stage = shown >= .68 ? 2 : shown >= .34 ? 1 : 0
      if (stage !== lastStep) {
        lastStep = stage
        setStep(stage)
      }
      if (shown !== goal) frame = requestAnimationFrame(paint)
    }
    const wake = () => {
      measure = true
      if (!frame) frame = requestAnimationFrame(paint)
    }
    window.addEventListener('scroll', wake, { passive: true })
    window.addEventListener('resize', wake)
    wake()
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', wake); window.removeEventListener('resize', wake) }
  }, [])

  const goTo = (index: number) => {
    if (!moving) {
      setStep(index)
      return
    }
    const element = section.current
    if (!element) return
    const lead = window.innerHeight * .5
    const at = [.26, .58, .755][index]
    window.scrollTo({ top: element.offsetTop - lead + at * (element.offsetHeight - window.innerHeight + lead), behavior: 'smooth' })
  }

  return <section id="how-it-works" ref={section} className={`workflow-build${moving ? ' is-moving' : ''}`} data-step={step} data-scene-active={near} aria-labelledby="process-heading">
    <div className="build-pin" ref={pin}>
      {ready && <img className="city-layer" src="/washes/warsaw.webp" decoding="async" alt="" />}
      <div className="city-words" aria-hidden="true">{steps.map(([word], index) => <p key={word} ref={node => { words.current[index] = node }}><b>{word}</b><i>{word}</i></p>)}</div>
      {ready && <img className="city-layer city-front" src="/washes/warsaw-city.webp" decoding="async" alt="" />}
      <header className="sky-head">
        <h2 id="process-heading">From draft to results</h2>
        <div className="sky-rail">
          <span aria-hidden="true"><i ref={rail} /></span>
          <ol>{steps.map(([word, title, detail], index) => <li key={word} data-active={index === step}><button type="button" aria-current={index === step ? 'step' : undefined} title={detail} onClick={() => goTo(index)}>{index + 1}. {title}</button></li>)}</ol>
          <ul className="sky-plan" aria-label={`Workflow actions: ${status}`}>{actions.map(action => <li key={action}>{action}</li>)}<li>{status}</li></ul>
        </div>
      </header>
      {step < 2 ? <div className="flow-card flow-file" key="file">
        <p>students.csv</p>
        <ul>{demoRows.map((row, index) => <li key={row.name} data-match={step === 1 && row.score < threshold} style={{ '--i': index } as CSSProperties}><span>{short(row.name)}</span><span>{row.score}</span></li>)}</ul>
        <small>{step === 1 ? `${result.rows.length} of ${demoRows.length} rows match` : `${demoRows.length} rows · name, score`}</small>
      </div> : <div className="flow-card flow-report" key="report">
        <p>class score report</p>
        <ul>{result.rows.map((row, index) => <li key={row.name} data-match style={{ '--i': index } as CSSProperties}><span>{short(row.name)}</span><span>{row.score}</span></li>)}</ul>
        <h3>Class average <strong>{result.average}</strong></h3>
        <small>{result.rows.length} of {demoRows.length} rows · scores below {reportThreshold}</small>
      </div>}
      <footer className="sky-controls">
        <label className="build-threshold">Move the rule<input type="range" min="0" max="100" aria-label="3D score threshold" value={threshold} onChange={event => onThreshold(Number(event.target.value))} /></label>
        <p className="build-caption" key={step}>{step === 2 ? <><em>{stale ? 'Rule changed.' : hasRun ? 'Run complete.' : 'Sample report.'}</em> {stale
          ? <>This report still shows scores below <strong>{reportThreshold}</strong>. Run the sample to update it.</>
          : <><strong>{result.rows.length}</strong> rows matched. Class average: <strong>{result.average}</strong>.</>}</> : step === 1 ? <><em>You set the rule.</em> Every student scoring below <strong>{threshold}</strong> is marked gold in the plan.</> : <><em>Your file goes in.</em> Here it is students.csv: eight students and their scores.</>}</p>
      </footer>
      <div className="fly-night" aria-hidden="true" />
      {/* The run itself: every score in the file rushes past on the way to the report. */}
      <div className="warp" aria-hidden="true">{Array.from({ length: 40 }, (_, index) => <span key={index} style={{ '--a': `${index * 137.5}deg`, '--d': 18 + (index * 37) % 46, '--s': (index % 8) / 8 } as CSSProperties}><b>{demoRows[index % demoRows.length].score}</b></span>)}</div>
    </div>
  </section>
}
