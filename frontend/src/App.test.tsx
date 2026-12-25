// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const auth = vi.hoisted(() => {
  vi.stubEnv('VITE_SUPABASE_URL', 'http://auth.test')
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'public-test-key')
  return { emit: (_event: string, _session: unknown) => {}, refreshSession: vi.fn(), signOut: vi.fn() }
})
const session = (id: string) => ({ access_token: `token-${id}`, user: { id, email: `${id}@example.test` } })

vi.mock('@supabase/supabase-js', () => ({
  isAuthApiError: (error: { api?: boolean } | null) => Boolean(error?.api),
  createClient: () => ({ auth: {
    getSession: async () => ({ data: { session: session('user-a') }, error: null }),
    onAuthStateChange: (listener: typeof auth.emit) => {
      auth.emit = listener
      return { data: { subscription: { unsubscribe() {} } } }
    },
    refreshSession: auth.refreshSession, signOut: auth.signOut,
  } }),
}))

import App from './App'

const load = { id: 'step-1', action: 'load_csv', params: { filename: 'students.csv' } }
const filter = (column: string, operator: string, value: number) =>
  ({ id: 'step-2', action: 'filter_rows', params: { source_step: 'step-1', column, operator, value } })
type Reply = { status?: number; body: unknown }
type Handler = (body: any) => Reply | Promise<Reply>
let routes: Record<string, Handler>
let calls: { route: string; body: any }[]

function deferred() {
  let resolve!: (reply: Reply) => void
  return { promise: new Promise<Reply>(done => { resolve = done }), resolve }
}

beforeEach(() => {
  calls = []
  routes = {
    'GET /api/workflows': () => ({ body: { workflows: [] } }),
    'POST /api/workflows/validate': () => ({ body: { valid: true } }),
    'POST /api/workflows': () => ({ body: { workflow_id: 'w1' } }),
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const route = `${init.method} ${url.split('?')[0]}`
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ route, body })
    const reply = await routes[route](body)
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 })
  })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

const prompt = () => screen.findByLabelText('Describe the workflow you want to automate')
const runButton = () => screen.getByRole('button', { name: /Run workflow|Resume run/ }) as HTMLButtonElement
const approval = () => screen.getByRole('checkbox') as HTMLInputElement

async function openSample() {
  render(<App />)
  await prompt()
  fireEvent.click(screen.getByText('Analyze a spreadsheet'))
}
async function approve() {
  fireEvent.click(screen.getByText('Validate plan'))
  await screen.findByText('Plan verified')
  fireEvent.click(approval())
  expect(runButton().disabled).toBe(false)
}
function editStep(id: string, params: unknown) {
  fireEvent.click(screen.getByLabelText(`Edit ${id}`))
  fireEvent.change(screen.getByLabelText('PARAMETERS · JSON'), { target: { value: JSON.stringify(params) } })
  fireEvent.click(screen.getByText('Save changes'))
}

test('a plan that arrives late never replaces the plan under review', async () => {
  const slow = deferred()
  routes['POST /api/workflows/plan'] = () => slow.promise
  render(<App />)
  fireEvent.change(await prompt(), { target: { value: 'scores above 80' } })
  fireEvent.keyDown(await prompt(), { key: 'Enter', ctrlKey: true })
  fireEvent.keyDown(await prompt(), { key: 'Enter', ctrlKey: true })
  expect(calls.filter(call => call.route.endsWith('/plan'))).toHaveLength(1)
  fireEvent.click(screen.getByText('Analyze a spreadsheet'))
  await act(async () => slow.resolve({ body: { steps: [load, filter('score', 'gt', 80)] } }))
  await approve()
  expect(screen.getByText('Keep rows with score below 40')).toBeTruthy()
  expect(screen.queryByText('Keep rows with score above 80')).toBeNull()
})

test('editing an approved plan withdraws validation and approval', async () => {
  await openSample()
  await approve()
  editStep('step-2', filter('score', 'gte', 65).params)
  expect(screen.getByText('Keep rows with score at least 65')).toBeTruthy()
  expect(approval().checked).toBe(false)
  expect(runButton().disabled).toBe(true)
})

test('validation of an older version does not verify an edited plan', async () => {
  const slow = deferred()
  routes['POST /api/workflows/validate'] = () => slow.promise
  await openSample()
  fireEvent.click(screen.getByText('Validate plan'))
  editStep('step-2', { nonsense: 1 })
  await act(async () => slow.resolve({ body: { valid: true } }))
  await screen.findByText('Validate plan')
  expect(screen.queryByText('Plan verified')).toBeNull()
})

test('a failed run is fixed, approved again and resumed', async () => {
  const steps = [load, filter('missing', 'lt', 40)]
  const run = { run_id: 'r1-abcdefgh', status: 'failed', failed_step_id: 'step-2', definition: { steps }, results: { 'step-1': Array(8).fill({}) },
    logs: [{ step_id: 'step-2', action: 'filter_rows', status: 'failed', error: 'Unknown column: missing' }] }
  routes['POST /api/workflows/w1/runs'] = () => ({ body: run })
  routes['POST /api/runs/r1-abcdefgh/resume'] = body => ({ body: { ...run, status: 'succeeded', failed_step_id: null,
    definition: body.workflow, results: { 'step-1': Array(8).fill({}), 'step-2': Array(3).fill({}) } } })
  await openSample()
  await approve()
  fireEvent.click(runButton())
  fireEvent.click(await screen.findByText('Fix and resume'))
  expect((screen.getByLabelText('Edit step-1') as HTMLButtonElement).disabled).toBe(true)
  expect(runButton().disabled).toBe(true)
  editStep('step-2', filter('score', 'lt', 40).params)
  await approve()
  fireEvent.click(runButton())
  await screen.findByText('Your workflow is done.')
  const resumed = calls[calls.length - 1]
  expect(resumed.route).toBe('POST /api/runs/r1-abcdefgh/resume')
  expect(resumed.body.workflow.steps[1].params.column).toBe('score')
  // Matching rows come from the filter, not from the loaded file.
  expect(screen.getByText('MATCHING ROWS').parentElement!.textContent).toContain('3')
})

test('an expired token is refreshed and the request repeated once', async () => {
  let attempts = 0
  routes['POST /api/workflows/validate'] = () => ++attempts === 1 ? { status: 401, body: { detail: 'expired' } } : { body: { valid: true } }
  auth.refreshSession.mockResolvedValue({ data: { session: session('user-a') }, error: null })
  await openSample()
  await approve()
  expect(attempts).toBe(2)
})

test('a rejected refresh asks for sign-in and keeps the plan for that user only', async () => {
  routes['POST /api/workflows/validate'] = () => ({ status: 401, body: { detail: 'expired' } })
  auth.refreshSession.mockResolvedValue({ data: { session: null }, error: { api: true, status: 400 } })
  auth.signOut.mockImplementation(async () => auth.emit('SIGNED_OUT', null))
  await openSample()
  fireEvent.click(screen.getByText('Validate plan'))
  await screen.findByText(/Your session ended/)
  await act(async () => auth.emit('SIGNED_IN', session('user-a')))
  await screen.findByText('Keep rows with score below 40')
  await act(async () => auth.emit('SIGNED_OUT', null))
  await act(async () => auth.emit('SIGNED_IN', session('user-b')))
  expect((await prompt() as HTMLTextAreaElement).value).toBe('')
})

test('a failed workflow list is not shown as an empty one', async () => {
  routes['GET /api/workflows'] = () => ({ status: 503, body: { detail: 'down' } })
  render(<App />)
  await prompt()
  fireEvent.click(screen.getByText('My workflows'))
  await waitFor(() => screen.getByText(/could not be loaded/))
  expect(screen.queryByText('No saved workflows yet')).toBeNull()
})

test('saving a validated draft persists it without starting a run', async () => {
  await openSample()
  fireEvent.click(screen.getByText('Validate plan'))
  await screen.findByText('Plan verified')
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await screen.findByText('Draft saved in My workflows.')
  const saves = calls.filter(call => call.route === 'POST /api/workflows')
  expect(saves).toHaveLength(1)
  expect(saves[0].body.workflow.approved).toBe(false)
  expect(calls.some(call => call.route.endsWith('/runs'))).toBe(false)
  expect(runButton().disabled).toBe(true)
})

test('imported approval is discarded and the plan must be validated', async () => {
  render(<App />)
  await prompt()
  const file = Object.assign(new File(['{}'], 'plan.json'), {
    text: async () => JSON.stringify({ name: 'From a JSON file', approved: true, steps: [load, filter('score', 'gte', 65)] }),
  })
  fireEvent.change(screen.getByLabelText('Import workflow JSON file'), { target: { files: [file] } })
  await screen.findByText('Keep rows with score at least 65')
  expect(screen.getByDisplayValue('From a JSON file')).toBeTruthy()
  expect(approval().checked).toBe(false)
  expect(runButton().disabled).toBe(true)
  expect(calls.some(call => call.route === 'POST /api/workflows')).toBe(false)
})

test('a successful HTTP response cannot verify a rejected plan', async () => {
  routes['POST /api/workflows/validate'] = () => ({ body: { valid: false } })
  await openSample()
  fireEvent.click(screen.getByText('Validate plan'))
  await screen.findByText(/did not confirm/)
  expect(runButton().disabled).toBe(true)
})

test('clicking a word in the intro line keeps its colour, and clicking again releases it', async () => {
  const { container } = render(<App />)
  await prompt()
  fireEvent.click(container.querySelector('.topbar .brand')!)
  const word = await waitFor(() => {
    const found = [...container.querySelectorAll<HTMLElement>('.product-what span')].find(span => span.textContent === 'workflow ')
    expect(found).toBeTruthy()
    return found!
  })
  const shell = container.querySelector<HTMLElement>('.app-shell')!
  fireEvent.click(word)
  expect(shell.hasAttribute('data-wash')).toBe(true)
  expect(word.dataset.on).toBe('true')
  fireEvent.click(word)
  expect(shell.hasAttribute('data-wash')).toBe(false)
})
