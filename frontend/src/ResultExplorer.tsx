import { useState } from 'react'
import { downloadFile, rowsToCsv, textCell, type Row } from './workflows'

type Output = { id: string; label: string; rows: Row[] }
const pageSize = 12

export default function ResultExplorer({ outputs }: { outputs: Output[] }) {
  const [outputId, setOutputId] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const output = outputs.find(item => item.id === outputId) ?? outputs[0]
  if (!output) return null
  const columnSet = new Set<string>()
  for (const row of output.rows) for (const column of Object.keys(row)) columnSet.add(column)
  const columns = [...columnSet]
  const keyword = search.trim().toLocaleLowerCase()
  const filtered = keyword ? output.rows.filter(row => Object.values(row).some(value => textCell(value).toLocaleLowerCase().includes(keyword))) : output.rows
  const count = Math.max(1, Math.ceil(filtered.length / pageSize))
  const index = Math.min(page, count - 1)
  const displayed = filtered.slice(index * pageSize, (index + 1) * pageSize)
  return <section className="result-explorer" aria-labelledby="result-explorer-heading">
    <div className="explorer-heading"><h2 id="result-explorer-heading">Explore rows</h2><button className="secondary-button" disabled={!filtered.length} onClick={() => downloadFile(rowsToCsv(filtered, columns), 'text/csv;charset=utf-8', `sprinix-${output.id}.csv`)}>Export CSV <span aria-hidden="true">↓</span></button></div>
    <div className="explorer-tools">
      <label>Output<select value={output.id} onChange={e => { setOutputId(e.target.value); setSearch(''); setPage(0) }}>{outputs.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label>Search rows<input type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(0) }} placeholder="Search any column" /></label>
    </div>
    {displayed.length ? <div className="explorer-table-wrap"><table className="explorer-table"><thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead><tbody>{displayed.map((row, rowIndex) => <tr key={rowIndex}>{columns.map(column => <td key={column}>{Object.prototype.hasOwnProperty.call(row, column) ? textCell(row[column]) : ''}</td>)}</tr>)}</tbody></table></div> : <p className="explorer-empty">{search ? 'No matching rows.' : 'This step produced no rows.'}</p>}
    <div className="explorer-pagination"><span aria-live="polite">{filtered.length} of {output.rows.length} rows · Page {index + 1} of {count}</span><div><button className="quiet-button" disabled={!index} onClick={() => setPage(index - 1)}>Previous</button><button className="quiet-button" disabled={index >= count - 1} onClick={() => setPage(index + 1)}>Next</button></div></div>
  </section>
}
