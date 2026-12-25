import { useState } from 'react'
import { buildSample, demoRows, downloadFile, sampleResult, type Step } from './workflows'

const tabs = ['Data', 'Plan', 'Results'] as const
type Tab = (typeof tabs)[number]

export default function DemoWorkbench({ onUse, threshold: shared, onThreshold, runAt: sharedRunAt, onRun }: { onUse: (steps: Step[], instruction: string) => void; threshold?: number; onThreshold?: (value: number) => void; runAt?: number | null; onRun?: (threshold: number) => void }) {
  const [own, setOwn] = useState(40)
  const threshold = shared ?? own
  const setThreshold = onThreshold ?? setOwn
  const [tab, setTab] = useState<Tab>('Data')
  const [ownRunAt, setOwnRunAt] = useState<number | null>(null)
  const runAt = sharedRunAt === undefined ? ownRunAt : sharedRunAt
  const runIsStale = runAt !== null && runAt !== threshold
  const steps = buildSample(threshold)
  const result = runAt === null ? null : sampleResult(runAt)
  const plan = ['Read students.csv', `Keep scores below ${threshold}`, 'Calculate the class average', 'Prepare a report']
  return <section className="demo-workbench" aria-label="Interactive workflow demo">
    <div className="demo-sheet">
      <header className="demo-head">
        <div><h2>Class score report</h2><span>students.csv</span></div>
        <nav className="demo-tabs" aria-label="Preview panels">
          {tabs.map(panel => <button key={panel} type="button" aria-controls="demo-panel" aria-pressed={tab === panel} onClick={() => setTab(panel)}>{panel}</button>)}
        </nav>
      </header>
      <div className="demo-body" id="demo-panel">
        <div className="demo-pane" key={tab}>
          {tab === 'Data' && <><div className="demo-title"><h3>Sample dataset</h3><span>{demoRows.length} rows</span></div><table className="demo-table"><thead><tr><th scope="col">Name</th><th scope="col">Score</th></tr></thead><tbody>{demoRows.slice(0, 4).map(row => <tr key={row.name}><td>{row.name}</td><td><span className="demo-score"><span aria-hidden="true" className="score-track"><i style={{ width: `${row.score}%` }} /></span><strong>{row.score}</strong></span></td></tr>)}</tbody></table></>}
          {tab === 'Plan' && <><div className="demo-title"><h3>Execution plan</h3><span>{plan.length} steps</span></div><ol className="demo-plan">{plan.map((step, index) => <li key={step}><span aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>{step}</li>)}</ol></>}
          {tab === 'Results' && <div className="demo-results" aria-live="polite">{result ? <><div className="demo-title"><h3>Sample results</h3><span>Score &lt; {runAt}</span></div>{runIsStale && <p className="demo-run-notice" role="status">The rule changed to {threshold}. Run the sample again to refresh these results.</p>}<div className="demo-metrics"><div><strong>{result.rows.length}</strong><span>Matching rows</span></div><div><strong>{result.average}</strong><span>Class average</span></div></div><div className="demo-matches">{result.rows.length ? result.rows.map(row => <span key={row.name}>{row.name.replace('Demo ', '')} <b>{row.score}</b></span>) : <p>No rows match this threshold.</p>}</div></> : <><h3>No sample run yet</h3><p>Set a score threshold and run the sample to see the results.</p></>}</div>}
        </div>
      </div>
    </div>
    <aside className="demo-controls">
      <div className="demo-control-title">
        <h3>Flag low scores</h3>
        <label htmlFor="score-threshold">Score below</label>
      </div>
      <div className="threshold-control">
        <output htmlFor="score-threshold">{threshold}</output>
        <input id="score-threshold" type="range" min="0" max="100" value={threshold} onChange={event => setThreshold(Number(event.target.value))} />
      </div>
      <button className="primary-button demo-run" onClick={() => { if (onRun) onRun(threshold); else if (sharedRunAt === undefined) setOwnRunAt(threshold); setTab('Results') }}>Run sample <span aria-hidden="true">→</span></button>
      <div className="demo-tools">
        <button className="text-link" onClick={() => downloadFile(JSON.stringify({ name: 'Class score report', approved: false, steps }, null, 2), 'application/json', 'sprinix-sample.json')}>Export draft <span aria-hidden="true">↓</span></button>
        <button className="text-link" onClick={() => onUse(steps, `Read students.csv, find scores below ${threshold}, and create a class report.`)}>Open in Studio <span aria-hidden="true">↗</span></button>
      </div>
    </aside>
  </section>
}
