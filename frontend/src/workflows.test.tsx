// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import DemoWorkbench from './DemoWorkbench'
import ResultExplorer from './ResultExplorer'
import { buildSample, readDraft, rowsToCsv } from './workflows'

afterEach(cleanup)

test('the browser workbench computes real results and opens a matching unsigned draft', () => {
  const useDraft = vi.fn()
  render(<DemoWorkbench onUse={useDraft} />)
  fireEvent.change(screen.getByRole('slider', { name: 'Score below' }), { target: { value: '70' } })
  fireEvent.click(screen.getByRole('button', { name: 'Run sample' }))
  expect(screen.getByText('Matching rows').previousElementSibling?.textContent).toBe('5')
  expect(screen.getByText('Class average').previousElementSibling?.textContent).toBe('57')
  fireEvent.click(screen.getByRole('button', { name: 'Open in Studio' }))
  expect(useDraft).toHaveBeenCalledWith(buildSample(70), expect.stringContaining('below 70'))
  fireEvent.change(screen.getByRole('slider', { name: 'Score below' }), { target: { value: '0' } })
  expect(screen.getByText(/The rule changed to 0/)).toBeTruthy()
  expect(screen.getByText('Matching rows').previousElementSibling?.textContent).toBe('5')
  fireEvent.click(screen.getByRole('button', { name: 'Run sample' }))
  expect(screen.getByText('No rows match this threshold.')).toBeTruthy()
})

test('controlled run snapshots stay visible until the parent records a new run', () => {
  const onRun = vi.fn()
  render(<DemoWorkbench onUse={vi.fn()} threshold={70} runAt={40} onRun={onRun} />)
  fireEvent.click(screen.getByRole('button', { name: 'Results' }))
  expect(screen.getByText(/Score < 40/)).toBeTruthy()
  expect(screen.getByText(/The rule changed to 70/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Run sample' }))
  expect(onRun).toHaveBeenCalledWith(70)
})

test('the explorer paginates, searches every column, and resets when switching outputs', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ name: `Record ${i + 1}`, team: i === 15 ? 'North' : 'South' }))
  render(<ResultExplorer outputs={[{ id: 'step-1', label: 'All records', rows }, { id: 'step-2', label: 'Filtered records', rows: [] }]} />)
  expect(screen.getByText('20 of 20 rows · Page 1 of 2')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  expect(screen.getByText('Record 16')).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search rows' }), { target: { value: 'north' } })
  expect(screen.getByText('1 of 20 rows · Page 1 of 1')).toBeTruthy()
  expect(screen.queryByText('Record 1')).toBeNull()
  fireEvent.change(screen.getByLabelText('Output'), { target: { value: 'step-2' } })
  expect(screen.getByText('This step produced no rows.')).toBeTruthy()
  expect((screen.getByRole('button', { name: /Export CSV/ }) as HTMLButtonElement).disabled).toBe(true)
})

test('spreadsheet formula cells are neutralized and CSV escapes strings correctly', () => {
  expect(rowsToCsv([{ '=column': ' =HYPERLINK("a")', count: -2, note: 'a,"b"\nnext' }], ['=column', 'count', 'note']))
    .toBe('"\'=column","count","note"\r\n"\' =HYPERLINK(""a"")","-2","a,""b""\nnext"')
})

test('draft parser rejects unsupported actions and sequential id errors', () => {
  expect(() => readDraft('{"steps":[{"id":"step-1","action":"run_python","params":{}}]}')).toThrow(/supported action/)
  expect(() => readDraft(JSON.stringify({ steps: [{ ...buildSample(40)[0], id: 'step-4' }] }))).toThrow(/step-1/)
  expect(readDraft(JSON.stringify({ approved: true, steps: buildSample(65) }))).toEqual({ name: '', steps: buildSample(65) })
})
