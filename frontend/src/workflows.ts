import sampleCsv from 'virtual:sprinix-sample'

export type Step = { id: string; action: string; params: Record<string, unknown> }
export type Row = Record<string, unknown>

export const maxSteps = 20
export const actions = ['load_csv', 'filter_rows', 'sort_rows', 'calculate_stats', 'generate_report', 'if_else'] as const
export const maxDraftBytes = 64 * 1024
const isRecord = (data: unknown): data is Row => Boolean(data) && typeof data === 'object' && !Array.isArray(data)

export function readDraft(text: string): { name: string; steps: Step[] } {
  if (new TextEncoder().encode(text).length > maxDraftBytes) throw new Error('Choose a JSON file smaller than 64 KB.')
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new Error('This file is not valid JSON.') }
  if (!isRecord(data)) throw new Error('Use a workflow JSON object with a steps array.')
  const workflow = isRecord(data.workflow) ? data.workflow : data
  const steps = workflow.steps
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > maxSteps) {
    throw new Error('A draft must have between 1 and 20 steps.')
  }
  return {
    name: typeof data.name === 'string' ? data.name.trim().slice(0, 120) : '',
    steps: steps.map((step: unknown, index) => {
      const id = `step-${index + 1}`
      if (!isRecord(step) || step.id !== id || !actions.some(action => step.action === action) || !isRecord(step.params)) {
        throw new Error(`Step ${index + 1} needs the ID "${id}", a supported action, and a parameters object.`)
      }
      return { id, action: step.action as string, params: step.params }
    }),
  }
}

export const demoRows = sampleCsv.trim().split(/\r?\n/).slice(1).map(line => {
  const [name, score] = line.split(',')
  return { name, score: Number(score) }
})

export function buildSample(threshold: number): Step[] {
  return [
    { id: 'step-1', action: 'load_csv', params: { filename: 'students.csv' } },
    { id: 'step-2', action: 'filter_rows', params: { source_step: 'step-1', column: 'score', operator: 'lt', value: threshold } },
    { id: 'step-3', action: 'calculate_stats', params: { source_step: 'step-1', column: 'score' } },
    { id: 'step-4', action: 'generate_report', params: { source_steps: ['step-2', 'step-3'], title: 'Class score report' } },
  ]
}

export function sampleResult(threshold: number) {
  return {
    rows: demoRows.filter(row => row.score < threshold),
    average: demoRows.reduce((sum, row) => sum + row.score, 0) / demoRows.length,
  }
}

export function downloadFile(data: BlobPart, type: string, filename: string) {
  const url = URL.createObjectURL(new Blob([data], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function textCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

export function rowsToCsv(rows: Row[], columns: string[]) {
  const escape = (value: unknown) => {
    const text = textCell(value)
    // Spreadsheet programs may execute formulas even inside quoted CSV cells.
    const safe = typeof value === 'string' && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text) ? "'" + text : text
    return `"${safe.replaceAll('"', '""')}"`
  }
  return [columns.map(escape), ...rows.map(row => columns.map(column => escape(row[column])))]
    .map(cells => cells.join(',')).join('\r\n')
}
