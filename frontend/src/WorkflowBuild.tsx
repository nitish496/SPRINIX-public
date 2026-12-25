import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { demoRows, sampleResult } from './workflows'

const steps = [
  ['Draft the workflow', 'Start with a sample, import a draft, or try the optional planner.'],
  ['Review every action', 'Check the inputs and the order. Editing a step clears your approval.'],
  ['Inspect the run', 'Follow the execution log, search the output, and export the rows you need.'],
]
const threshold = 40
const clamp = (value: number) => Math.min(1, Math.max(0, value))

// Scrolling through the section builds the sample: rows rise, the rule cuts across, matches lift out.
export default function WorkflowBuild() {
  const section = useRef<HTMLElement>(null)
  // 1 is the finished build, which is what reduced motion shows.
  const [progress, setProgress] = useState(1)
  const [moving, setMoving] = useState(false)

  useEffect(() => {
    if (typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    setMoving(true)
    let frame = 0
    const measure = () => {
      frame = 0
      const element = section.current
      if (!element) return
      const box = element.getBoundingClientRect()
      const travel = box.height - window.innerHeight
      // Start building while the section is still coming into view.
      const lead = window.innerHeight * .5
      setProgress(clamp((lead - box.top) / (travel + lead)))
    }
    const queue = () => { if (!frame) frame = requestAnimationFrame(measure) }
    measure()
    window.addEventListener('scroll', queue, { passive: true })
    window.addEventListener('resize', queue)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', queue); window.removeEventListener('resize', queue) }
  }, [])

  const rise = clamp(progress / .3)
  const review = clamp((progress - .36) / .2)
  const run = clamp((progress - .66) / .22)
  const step = run > 0 ? 2 : review > 0 ? 1 : 0
  const result = sampleResult(threshold)

  return <section id="how-it-works" ref={section} className={`workflow-build${moving ? ' is-moving' : ''}`} aria-labelledby="process-heading">
    <div className="build-pin">
      <div className="build-copy">
        <h2 id="process-heading">From draft<br />to results</h2>
        <ol>{steps.map(([title, detail], index) => <li key={title} data-active={!moving || index === step}><h3>{title}</h3><p>{detail}</p></li>)}</ol>
      </div>
      <div className="build-stage" role="img" aria-label={`3D view of the sample: ${demoRows.length} rows, ${result.rows.length} scores below ${threshold}`}>
        <div className="build-board" style={{ '--turn': `${-46 + progress * 16}deg` } as CSSProperties}>
          {demoRows.map((row, index) => {
            const match = row.score < threshold
            const grow = clamp(rise * 1.7 - index * .1)
            const height = 6 + row.score * 1.7 * grow * (match ? 1 : 1 - run * .8)
            return <div key={row.name} className={`build-block${match && review > .5 ? ' is-match' : ''}${!match ? ' is-rest' : ''}`} style={{
              '--x': `${(index % 4) * 92}px`, '--y': `${Math.floor(index / 4) * 104}px`, '--h': `${height}px`,
              '--lift': `${match ? run * 96 : 0}px`, opacity: match ? 1 : 1 - run * .55,
            } as CSSProperties}>
              <i className="face-top">{row.score}</i><i className="face-front" /><i className="face-side" />
            </div>
          })}
          <div className="build-rule" style={{ opacity: review * (1 - run), transform: `translateZ(${6 + threshold * 1.7 + (1 - review) * 130}px)` }}><span>below {threshold}</span></div>
        </div>
        <p className="build-caption">{step === 2 ? <><strong>{result.rows.length}</strong> matching rows, class average <strong>{result.average}</strong></> : step === 1 ? <>Rule: keep scores below <strong>{threshold}</strong></> : <><strong>{demoRows.length}</strong> rows from students.csv</>}</p>
      </div>
    </div>
  </section>
}
