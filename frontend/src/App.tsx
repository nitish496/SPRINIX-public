import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createClient, isAuthApiError, type Session } from '@supabase/supabase-js'

type Step = { id: string; action: string; params: Record<string, unknown> }
type WorkflowLog = { step_id: string; action: string; status: string; error?: string }
type Run = { run_id: string; status: string; failed_step_id: string | null; definition: { steps: Step[] }; results: Record<string, unknown>; logs: WorkflowLog[] }
type RunSummary = { run_id: string; status: string; created_at: string }
type SavedPlan = { id: string; name: string; steps: string }
type SavedWorkflow = { workflow_id: string; name: string; updated_at?: string }
type View = 'home' | 'auth' | 'studio'
type StudioPage = 'prompt' | 'review' | 'running' | 'results' | 'workflows' | 'settings'

const brandName = 'SPRINIX'
const brandMotto = 'DESCRIBE. AUTOMATE. ACHIEVE.'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null
const apiBase = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

const sampleSteps: Step[] = [
  { id: 'step-1', action: 'load_csv', params: { filename: 'students.csv' } },
  { id: 'step-2', action: 'filter_rows', params: { source_step: 'step-1', column: 'score', operator: 'lt', value: 40 } },
  { id: 'step-3', action: 'calculate_stats', params: { source_step: 'step-1', column: 'score' } },
  { id: 'step-4', action: 'generate_report', params: { source_steps: ['step-2', 'step-3'], title: 'Class score report' } },
]

const maxSteps = 20

const actionNames: Record<string, string> = {
  load_csv: 'Read the spreadsheet',
  filter_rows: 'Filter rows',
  sort_rows: 'Sort rows',
  calculate_stats: 'Calculate statistics',
  generate_report: 'Create a report',
  if_else: 'Check a condition',
}

const comparisons: Record<string, string> = {
  lt: 'below', lte: 'at most', eq: 'equal to', ne: 'not equal to', gte: 'at least', gt: 'above', contains: 'containing',
}

// Say what this step will do, so that approval is based on the real settings.
function describeStep({ action, params }: Step): string {
  const known = (...values: unknown[]) => values.every(value => ['string', 'number', 'boolean'].includes(typeof value))
  const condition = (params.condition ?? {}) as Record<string, unknown>
  if (action === 'load_csv' && known(params.filename)) return `Read ${params.filename}`
  if (action === 'filter_rows' && known(params.column, params.value) && comparisons[String(params.operator)])
    return `Keep rows with ${params.column} ${comparisons[String(params.operator)]} ${params.value}`
  if (action === 'sort_rows' && known(params.column, params.direction)) return `Sort by ${params.column}, ${params.direction === 'desc' ? 'descending' : 'ascending'}`
  if (action === 'calculate_stats' && known(params.column)) return `Calculate statistics for ${params.column}`
  if (action === 'generate_report' && known(params.title)) return `Create a report: ${params.title}`
  if (action === 'if_else' && known(condition.field, condition.value) && comparisons[String(condition.operator)])
    return `Check for ${condition.field} ${comparisons[String(condition.operator)]} ${condition.value}`
  return actionNames[action] || action
}

class ConnectionError extends Error {}

async function send(path: string, token: string, body?: unknown): Promise<Response> {
  try {
    return await fetch(`${apiBase}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // A sleeping free-tier backend can need about a minute to wake up.
      signal: AbortSignal.timeout(90_000),
    })
  } catch {
    throw new ConnectionError('Could not reach the SPRINIX service. Check your connection and try again.')
  }
}

async function apiFetch(path: string, session: Session, body?: unknown): Promise<Response> {
  let response = await send(path, session.access_token, body)
  if (response.status === 401 && supabase) {
    // Refused before anything ran, so it is safe to repeat with a fresh token.
    const { data, error } = await supabase.auth.refreshSession()
    if (error?.name === 'AuthRetryableFetchError') throw new ConnectionError('Could not reach the sign-in service. Try again in a moment.')
    // Supabase keeps a session that looks unexpired locally even when its refresh
    // is rejected, so end it here; the SIGNED_OUT handler then asks for sign-in.
    if (isAuthApiError(error) && error.status !== 429) await supabase.auth.signOut({ scope: 'local' })
    if (data.session) response = await send(path, data.session.access_token, body)
  }
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({})) as { detail?: unknown }
    if (typeof detail === 'string') throw new Error(detail)
    const messages = Array.isArray(detail) ? detail.map(item => item?.msg).filter(Boolean) : []
    throw new Error(messages.length ? `The request is not valid: ${messages.join('; ')}.` : `Request failed (${response.status}).`)
  }
  return response
}

async function apiRequest<T>(path: string, session: Session, body?: unknown): Promise<T> {
  return await (await apiFetch(path, session, body)).json() as T
}

function Icon({ name }: { name: string }) {
  const icons: Record<string, string> = {
    spark: '✦', arrow: '↗', bolt: 'ϟ', data: '▤', search: '⌕', report: '▧', lock: '◈', home: '⌂',
    clock: '◷', settings: '⚙', user: '●', check: '✓', back: '←', file: '▤', branch: '⑂',
  }
  return <span aria-hidden="true" className="icon">{icons[name] || '◇'}</span>
}

function FlowMark() {
  return <span className="brand-mark" aria-hidden="true"><i /><b /></span>
}

function RobotIllustration() {
  const [imageFailed, setImageFailed] = useState(false)
  if (!imageFailed) return <img
    className="robot-art robot-art-image"
    src="https://lh3.googleusercontent.com/aida-public/AB6AXuD2yaaDJp51D8pWEwxueqcWHZysX2nAgSIgpemx6OZk6RSZzTAeXq4Lv9-gK52ESld7Q5g9FrrsSQi4wfHl8hW5-jXBJo8ObHyUaJ1iqNjx-wCnc15GKJWglZFOp809kkD5B8lh0XHYTKnbVn2im0ACMUT_UpHqcD0CnWPLhtyHmOzHkKLHjOhZoBSjwEdYWJc4IAM_1p46NRfONV0N6TXDkXxTKJCrg-gxFRpljZFB6l0xuxns63Mn7DKeWSMqFiANjr8"
    alt="SPRINIX floating robot assistant"
    onError={() => setImageFailed(true)}
  />
  return <svg className="robot-art" viewBox="0 0 300 300" role="img" aria-label="Sprinix helper robot">
    <defs>
      <radialGradient id="robot-halo"><stop stopColor="#ff7a30" stopOpacity=".3"/><stop offset="1" stopColor="#ff7a30" stopOpacity="0"/></radialGradient>
      <linearGradient id="robot-shell" x1=".2" y1="0" x2=".8" y2="1"><stop stopColor="#565350"/><stop offset=".48" stopColor="#201f1d"/><stop offset="1" stopColor="#090a09"/></linearGradient>
      <linearGradient id="robot-face" x1="0" y1="0" x2="1" y2="1"><stop stopColor="#252728"/><stop offset="1" stopColor="#080909"/></linearGradient>
    </defs>
    <circle cx="150" cy="150" r="135" fill="url(#robot-halo)" />
    <ellipse cx="150" cy="245" rx="70" ry="14" fill="#000" opacity=".55" />
    <path d="M94 168c-6 39 5 75 31 84 22 8 54-3 74-25l-13-79z" fill="url(#robot-shell)" stroke="#736052" strokeOpacity=".45" strokeWidth="2" />
    <path d="M100 123c0-40 23-67 57-67 36 0 55 30 50 67l-6 34c-2 15-13 26-28 28l-37 4c-17 2-31-9-33-25z" fill="url(#robot-shell)" stroke="#8c705d" strokeOpacity=".55" strokeWidth="2" />
    <path d="M111 115c0-28 19-48 45-48 29 0 45 22 42 49l-4 27c-1 12-10 20-22 22l-34 3c-13 1-24-7-25-20z" fill="url(#robot-face)" stroke="#161819" strokeWidth="3" />
    <ellipse cx="137" cy="124" rx="6" ry="9" fill="#ffb693"/><ellipse cx="174" cy="120" rx="6" ry="9" fill="#ffb693"/>
    <path d="M146 148q10 8 19-2" fill="none" stroke="#d7b4a1" strokeWidth="3" strokeLinecap="round" />
    <path d="M100 161c-20 2-37 13-44 31l11 9c15-10 27-11 41-7M202 156c19 7 28 20 31 35l-11 7c-10-13-20-18-33-18" fill="none" stroke="#4e4640" strokeWidth="13" strokeLinecap="round" />
    <path d="M72 198l-7 23 18-7M223 194l12 17-20-1" fill="#2c2926" stroke="#8f6d57" strokeWidth="2" strokeLinejoin="round" />
    <circle cx="210" cy="73" r="5" fill="#ff7a30"/><circle cx="87" cy="91" r="3" fill="#cabeff"/>
  </svg>
}

export default function App() {
  const [view, setView] = useState<View>('home')
  const [studioPage, setStudioPage] = useState<StudioPage>('prompt')
  const [session, setSession] = useState<Session | null>(null)
  const [sessionLoading, setSessionLoading] = useState(true)
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin')
  const [recoveringPassword, setRecoveringPassword] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [authNotice, setAuthNotice] = useState('')
  const [authError, setAuthError] = useState('')
  const [instruction, setInstruction] = useState('')
  const [steps, setSteps] = useState<Step[]>([])
  const [planValidated, setPlanValidated] = useState(false)
  const [approved, setApproved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [run, setRun] = useState<Run | null>(null)
  const [savedWorkflows, setSavedWorkflows] = useState<SavedWorkflow[]>([])
  const [workflowsStatus, setWorkflowsStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [workflowsReload, setWorkflowsReload] = useState(0)
  const [savedPlan, setSavedPlan] = useState<SavedPlan | null>(null)
  const [pastRuns, setPastRuns] = useState<RunSummary[]>([])
  const [resuming, setResuming] = useState<{ runId: string; failedIndex: number } | null>(null)
  const [editingStep, setEditingStep] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [stepEditorError, setStepEditorError] = useState('')
  const [savedName, setSavedName] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Bumped on every plan change, so a slow response cannot apply to a newer plan.
  const planEpoch = useRef(0)
  const recovering = useRef(false)
  const lastUserId = useRef<string | null>(null)

  const configurationReady = Boolean(supabase)
  const plannerReady = Boolean(session && supabase)
  useEffect(() => {
    if (!supabase) {
      setSessionLoading(false)
      return
    }
    let mounted = true
    supabase.auth.getSession().then(({ data, error: sessionError }) => {
      if (!mounted) return
      applySession(data.session)
      setSessionLoading(false)
      if (sessionError) setAuthError('Could not restore your sign-in. Please sign in again.')
      if (data.session && !recovering.current) setView('studio')
    }).catch(() => {
      if (!mounted) return
      setAuthError('Could not reach Supabase Auth. Check the project URL and try again.')
      setSessionLoading(false)
    })
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      applySession(nextSession)
      // SIGNED_IN also fires whenever the tab regains focus.
      if (event === 'SIGNED_IN' && nextSession && !recovering.current) setView(current => current === 'auth' ? 'studio' : current)
      if (event === 'PASSWORD_RECOVERY') { recovering.current = true; setRecoveringPassword(true); setView('auth') }
      if (event === 'SIGNED_OUT') {
        setAuthMode('signin'); setAuthError('')
        setAuthNotice('Your session ended. Sign in again to pick up where you left off.')
        setView(current => current === 'studio' ? 'auth' : current)
      }
    })
    return () => { mounted = false; subscription.unsubscribe() }
  }, [])

  const userId = session?.user.id
  useEffect(() => {
    if (!session || view !== 'studio') return
    let current = true
    setWorkflowsStatus('loading')
    apiRequest<{ workflows: SavedWorkflow[] }>('/api/workflows?limit=30', session)
      .then(data => { if (current) { setSavedWorkflows(data.workflows || []); setWorkflowsStatus('ready') } })
      .catch(() => { if (current) setWorkflowsStatus('error') })
    return () => { current = false }
  }, [userId, view, workflowsReload])

  // Keep the plan when the same person signs back in, never for anyone else.
  function applySession(next: Session | null) {
    if (next) {
      if (lastUserId.current && lastUserId.current !== next.user.id) resetWorkspace()
      lastUserId.current = next.user.id
    }
    setSession(next)
  }

  function resetWorkspace() {
    startPlan([])
    setInstruction(''); setError(''); setSavedWorkflows([]); setEditingStep(null); setSettingsOpen(false); setStudioPage('prompt')
  }

  // Every change to the steps goes through here: approval never outlives the plan it was given for.
  function changePlan(next: Step[]) {
    planEpoch.current += 1
    setSteps(next); setPlanValidated(false); setApproved(false)
  }

  function startPlan(next: Step[], saved: SavedPlan | null = null) {
    changePlan(next)
    setSavedPlan(saved); setSavedName(saved?.name || ''); setPastRuns([]); setResuming(null); setRun(null); setEditingStep(null)
  }

  function enterStudio() {
    setError('')
    setView(session ? 'studio' : 'auth')
    setStudioPage('prompt')
  }

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAuthError('')
    setAuthNotice('')
    if (!supabase) {
      setAuthError('Sign-in is not configured yet. Add the Supabase URL and publishable key to the frontend environment.')
      return
    }
    setBusy(true)
    try {
      if (recoveringPassword) {
        const { error: passwordError } = await supabase.auth.updateUser({ password })
        if (passwordError) throw passwordError
        recovering.current = false
        setRecoveringPassword(false)
        setPassword('')
        setAuthNotice('Your password was updated. You can continue to your workspace.')
        setView('studio')
      } else if (authMode === 'signin') {
        const { data, error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
        if (signInError) throw signInError
        if (!data.session) throw new Error('Sign-in completed without an active session.')
        applySession(data.session)
        setView('studio')
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({ email: email.trim(), password })
        if (signUpError) throw signUpError
        if (data.session) {
          applySession(data.session)
          setView('studio')
        } else {
          setAuthNotice('Check your email to confirm your account, then return here to sign in.')
        }
      }
    } catch (cause) {
      setAuthError(cause instanceof Error ? cause.message : 'Sign-in failed. Please try again.')
    } finally { setBusy(false) }
  }

  async function signInWithGoogle() {
    setAuthError('')
    if (!supabase) {
      setAuthError('Sign-in is not configured yet. Add the Supabase URL and publishable key to the frontend environment.')
      return
    }
    setBusy(true)
    try {
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google', options: { redirectTo: window.location.origin },
      })
      if (oauthError) throw oauthError
    } catch (cause) {
      setAuthError(cause instanceof Error ? cause.message : 'Google sign-in could not start.')
    } finally { setBusy(false) }
  }

  async function sendPasswordReset() {
    setAuthError('')
    setAuthNotice('')
    if (!supabase) {
      setAuthError('Sign-in is not configured yet. Add the Supabase URL and publishable key to the frontend environment.')
      return
    }
    if (!email.trim()) {
      setAuthError('Enter your email address first.')
      return
    }
    setBusy(true)
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: window.location.origin })
      if (resetError) throw resetError
      setAuthNotice('If an account exists for this email, a password reset link will arrive shortly.')
    } catch (cause) {
      setAuthError(cause instanceof Error ? cause.message : 'Could not request a password reset.')
    } finally { setBusy(false) }
  }

  async function signOut() {
    if (supabase) await supabase.auth.signOut()
    setSession(null)
    lastUserId.current = null
    resetWorkspace()
    setAuthNotice('')
    setView('home')
  }

  async function createPlan() {
    if (!session || busy || !instruction.trim()) return
    const epoch = ++planEpoch.current
    setBusy(true); setError('')
    try {
      const result = await apiRequest<{ steps: Step[] }>('/api/workflows/plan', session, { instruction: instruction.trim() })
      if (planEpoch.current !== epoch) return
      startPlan(result.steps)
      setStudioPage('review')
    } catch (cause) {
      if (planEpoch.current === epoch) setError(cause instanceof Error ? cause.message : 'The workflow could not be planned.')
    } finally { setBusy(false) }
  }

  function useSamplePlan() {
    setInstruction('Read students.csv, find students who scored under 40, calculate the class average, and create a report.')
    startPlan(sampleSteps.map(step => ({ ...step, params: structuredClone(step.params) })))
    setError(''); setStudioPage('review')
  }

  async function validatePlan() {
    if (!session || busy || !steps.length) return
    const epoch = planEpoch.current
    setBusy(true); setError(''); setApproved(false)
    try {
      await apiRequest<{ valid: boolean }>('/api/workflows/validate', session, { approved: false, steps })
      if (planEpoch.current === epoch) setPlanValidated(true)
    } catch (cause) {
      if (planEpoch.current !== epoch) return
      setPlanValidated(false)
      setError(cause instanceof Error ? cause.message : 'This plan needs changes before it can run.')
    } finally { setBusy(false) }
  }

  async function executePlan() {
    if (!session || busy || !planValidated || !approved || !steps.length) return
    const epoch = planEpoch.current
    let started = false
    setBusy(true); setError(''); setRun(null); setStudioPage('running')
    try {
      let result: Run
      if (resuming) {
        started = true
        result = await apiRequest<Run>(`/api/runs/${resuming.runId}/resume`, session, { approved: true, workflow: { approved: true, steps } })
      } else {
        const name = savedName.trim() || instruction.trim().slice(0, 80) || `${brandName} workflow`
        let plan = savedPlan
        if (!plan || plan.name !== name || plan.steps !== JSON.stringify(steps)) {
          const saved = await apiRequest<{ workflow_id: string }>('/api/workflows', session, {
            name, workflow: { approved: false, steps },
          })
          plan = { id: saved.workflow_id, name, steps: JSON.stringify(steps) }
          setWorkflowsReload(count => count + 1)
          if (planEpoch.current !== epoch) return
          setSavedPlan(plan); setSavedName(name)
        }
        started = true
        result = await apiRequest<Run>(`/api/workflows/${plan.id}/runs`, session, { approved: true })
      }
      // Someone who moved on finds this run under My workflows instead.
      if (planEpoch.current !== epoch) return
      setRun(result)
      setStudioPage(current => current === 'running' ? 'results' : current)
    } catch (cause) {
      if (planEpoch.current !== epoch) return
      setApproved(false)
      setError(cause instanceof ConnectionError && started
        ? 'The connection dropped, so the outcome is unknown. Open this workflow under My workflows and check its past runs before running it again.'
        : cause instanceof Error ? cause.message : 'The workflow could not be run.')
      setStudioPage(current => current === 'running' ? 'review' : current)
    } finally { setBusy(false) }
  }

  async function openWorkflow(workflowId: string) {
    if (!session) return
    const epoch = ++planEpoch.current
    setBusy(true); setError('')
    try {
      const [record, history] = await Promise.all([
        apiRequest<{ name: string; definition: { steps: Step[] } }>(`/api/workflows/${workflowId}`, session),
        apiRequest<{ runs: RunSummary[] }>(`/api/workflows/${workflowId}/runs?limit=5`, session),
      ])
      if (planEpoch.current !== epoch) return
      startPlan(record.definition.steps, { id: workflowId, name: record.name, steps: JSON.stringify(record.definition.steps) })
      setPastRuns(history.runs)
      setInstruction(record.name)
      setStudioPage('review')
    } catch (cause) {
      if (planEpoch.current === epoch) setError(cause instanceof Error ? cause.message : 'Could not open this workflow.')
    } finally { setBusy(false) }
  }

  async function openRun(runId: string) {
    if (!session || busy) return
    const epoch = planEpoch.current
    setBusy(true); setError('')
    try {
      const result = await apiRequest<Run>(`/api/runs/${runId}`, session)
      if (planEpoch.current !== epoch) return
      setRun(result); setStudioPage('results')
    } catch (cause) {
      if (planEpoch.current === epoch) setError(cause instanceof Error ? cause.message : 'Could not open this run.')
    } finally { setBusy(false) }
  }

  function resumeRun(failed: Run) {
    const failedIndex = failed.definition.steps.findIndex(step => step.id === failed.failed_step_id)
    startPlan(failed.definition.steps)
    setResuming({ runId: failed.run_id, failedIndex })
    setError(''); setStudioPage('review')
  }

  function editStep(step: Step) {
    setEditingStep(step.id)
    setEditingText(JSON.stringify(step.params, null, 2))
    setStepEditorError('')
  }

  function saveStepEdit() {
    try {
      const parsed: unknown = JSON.parse(editingText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Enter a JSON object for this step’s settings.')
      changePlan(steps.map(step => step.id === editingStep ? { ...step, params: parsed as Record<string, unknown> } : step))
      setEditingStep(null); setStepEditorError('')
    } catch (cause) { setStepEditorError(cause instanceof Error ? cause.message : 'Invalid JSON.') }
  }

  function removeLastStep() {
    changePlan(steps.slice(0, -1))
  }

  function addStep(action: string) {
    if (!action || steps.length >= maxSteps) return
    const id = `step-${steps.length + 1}`
    const rowSource = steps.find(step => ['load_csv', 'filter_rows', 'sort_rows'].includes(step.action))?.id || 'step-1'
    const source = steps.length ? steps[steps.length - 1].id : 'step-1'
    const defaults: Record<string, Record<string, unknown>> = {
      load_csv: { filename: 'students.csv' },
      filter_rows: { source_step: rowSource, column: 'score', operator: 'lt', value: 40 },
      sort_rows: { source_step: rowSource, column: 'score', direction: 'asc' },
      calculate_stats: { source_step: rowSource, column: 'score' },
      generate_report: { source_steps: [source], title: 'Workflow report' },
    }
    changePlan([...steps, { id, action, params: defaults[action] || {} }])
  }

  function gotoStudioPage(page: StudioPage) {
    setError('')
    setStudioPage(page)
    if (page === 'prompt') startPlan([])
  }

  if (sessionLoading) return <div className="boot-screen"><FlowMark /><span>Preparing your workspace…</span></div>

  return <div className="app-shell">
    <div className="ambient ambient-one" /><div className="ambient ambient-two" />
    <header className="topbar">
      <a className="brand" href="#home" onClick={event => { event.preventDefault(); setView('home'); setStudioPage('prompt') }}><FlowMark /><span>{brandName}</span><span className="brand-tagline">{brandMotto}</span></a>
      <nav className="top-nav" aria-label="Main navigation">
        {view === 'home' ? <>
          <a href="#product" onClick={event => { event.preventDefault(); document.getElementById('product')?.scrollIntoView({ behavior: 'smooth' }) }}>Product</a>
          <a href="#how-it-works" onClick={event => { event.preventDefault(); document.getElementById('how-it-works')?.scrollIntoView({ behavior: 'smooth' }) }}>How it works</a>
          <a href="#security" onClick={event => { event.preventDefault(); document.getElementById('security')?.scrollIntoView({ behavior: 'smooth' }) }}>Security</a>
        </> : session ? <>
          <button className={studioPage === 'prompt' || studioPage === 'review' || studioPage === 'running' || studioPage === 'results' ? 'active' : ''} onClick={() => gotoStudioPage('prompt')}>Build</button>
          <button className={studioPage === 'workflows' ? 'active' : ''} onClick={() => gotoStudioPage('workflows')}>My workflows</button>
          <button onClick={() => setSettingsOpen(true)}>Settings</button>
        </> : <button onClick={() => setView('home')}>Home</button>}
      </nav>
      <div className="top-actions">
        {view === 'home' ? <>
          {!session && <button className="quiet-button" onClick={() => { setAuthMode('signin'); setView('auth') }}>Sign in</button>}
          <button className="primary-button compact" onClick={enterStudio}>Start building <Icon name="arrow" /></button>
        </> : session ? <>
          <span className="connected-pill"><i /> Connected</span>
          <button className="avatar-button" aria-label="Sign out" title="Sign out" onClick={signOut}>{session.user.email?.slice(0, 1).toUpperCase() || 'U'}</button>
        </> : <span className="connected-pill"><i className="offline-dot" /> Secure sign in</span>}
      </div>
    </header>

    {view === 'home' && <HomePage onStart={enterStudio} />}

    {view === 'auth' && <section className="auth-page">
      <div className="auth-shell">
        <div className="auth-art-panel">
          <div className="auth-version">{brandName} <span>· WORKFLOW ENGINE</span></div>
          <RobotIllustration />
          <div className="auth-art-copy"><h2>Ideas in. Busywork out.</h2><p>Good to see you again. Your work stays organized, reviewed, and ready when you are.</p></div>
          <div className="auth-orbit orbit-a"/><div className="auth-orbit orbit-b"/>
        </div>
        <div className="auth-form-panel">
          <div className="eyebrow"><span className="eyebrow-dot" /> {brandMotto}</div>
          <h1>{recoveringPassword ? 'Choose a new password.' : authMode === 'signin' ? 'Welcome back.' : 'Create your account.'}</h1>
          <p className="auth-subtitle">{recoveringPassword ? 'Choose a strong password for your account.' : authMode === 'signin' ? 'Sign in and pick up where you left off.' : 'A calm place for your next great workflow.'}</p>
          {!recoveringPassword && <button className="google-button" onClick={() => void signInWithGoogle()} disabled={busy || !configurationReady}><GoogleMark /> Continue with Google</button>}
          {!recoveringPassword && <div className="divider"><span /> <small>OR CONTINUE WITH EMAIL</small> <span /></div>}
          <form className="auth-form" onSubmit={submitAuth}>
            {!recoveringPassword && <><label htmlFor="email">Work email <small>REQUIRED</small></label><input id="email" type="email" autoComplete="email" placeholder="you@work.com" value={email} onChange={event => setEmail(event.target.value)} required /></>}
            <div className="password-label"><label htmlFor="password">{recoveringPassword ? 'New password' : 'Password'}</label>{!recoveringPassword && authMode === 'signin' && <button type="button" className="text-link" onClick={() => void sendPasswordReset()}>Forgot password?</button>}</div>
            <div className="password-input-wrap"><input id="password" type={showPassword ? 'text' : 'password'} autoComplete={recoveringPassword || authMode === 'signup' ? 'new-password' : 'current-password'} placeholder="At least 8 characters" minLength={8} value={password} onChange={event => setPassword(event.target.value)} required /><button type="button" className="password-visibility" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}><PasswordEye visible={showPassword}/></button></div>
            <button className="primary-button auth-submit" type="submit" disabled={busy || !configurationReady}>{busy ? <><span className="spinner"/> Connecting…</> : recoveringPassword ? 'Update password' : authMode === 'signin' ? 'Sign in' : 'Create account'}</button>
          </form>
          {authError && <p className="inline-alert" role="alert">{authError}</p>}
          {authNotice && <p className="inline-notice" role="status">{authNotice}</p>}
          {!configurationReady && <p className="setup-note">Supabase sign-in is not connected yet. The site owner adds the project URL and publishable key in the frontend environment.</p>}
          {!recoveringPassword && <p className="auth-switch">{authMode === 'signin' ? `New to ${brandName}?` : 'Already have an account?'} <button className="text-link strong" onClick={() => { setAuthMode(authMode === 'signin' ? 'signup' : 'signin'); setAuthError(''); setAuthNotice('') }}>{authMode === 'signin' ? 'Create an account' : 'Sign in'}</button></p>}
          <p className="auth-legal">By continuing, you agree to keep your workflows and connected data under your control.</p>
        </div>
      </div>
      <div className="auth-footer"><span>© 2026 {brandName} · {brandMotto}</span><span>Documentation&nbsp;&nbsp;&nbsp; Privacy</span></div>
    </section>}

    {view === 'studio' && session && <main className="studio-page">
      <div className="studio-shell">
        <div className="studio-topline"><span className="eyebrow"><span className="eyebrow-dot" /> WORKFLOW STUDIO <span className="muted-mono">· V2.4</span></span><span className="engine-pill"><i /> {plannerReady ? 'SESSION SECURE' : 'CONNECTING'}</span></div>

        {studioPage === 'prompt' && <section className="prompt-workspace">
          <div className="workspace-kicker"><span className="kicker-chip">{brandName} CORE</span><span>·</span><span>AUTOMATION ORCHESTRATION</span></div>
          <h1>What would you like to<br className="desktop-break" /> automate<span className="orange-period">?</span></h1>
          <p className="workspace-subtitle">Describe your objective in plain words. We’ll generate a verifiable execution plan.</p>
          <div className="composer-card">
            <label className="sr-only" htmlFor="workflow-prompt">Describe the workflow you want to automate</label>
            <textarea id="workflow-prompt" rows={4} maxLength={2000} placeholder="Read student scores from students.csv, find students who scored under 40, and create a summary report with recommendations…" value={instruction} onChange={event => setInstruction(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void createPlan() }} />
            <div className="composer-foot"><span className="composer-hint"><Icon name="lock" /> Your request is sent to the configured AI planner. Review the plan before it runs.</span><button className="primary-button" disabled={busy || !instruction.trim()} onClick={() => void createPlan()}>{busy ? <><span className="spinner"/> Planning…</> : <>Create workflow <Icon name="arrow" /></>}</button></div>
          </div>
          {error && <div className="inline-alert centered-alert" role="alert">{error}</div>}
          <div className="template-row"><span className="mono-label">TEMPLATES</span><button onClick={useSamplePlan}><Icon name="data" /> Analyze a spreadsheet</button><button onClick={useSamplePlan}><Icon name="file" /> Create a report</button></div>
          <div className="capability-row"><span><Icon name="bolt" /> Instant plan synthesis</span><span><Icon name="lock" /> Deterministic execution</span><span><Icon name="check" /> Review before run</span></div>
          <div className="stage-track"><b className="current"><i>1</i> Describe</b><span/><b><i>2</i> Review plan</b><span/><b><i>3</i> Run</b><span/><b><i>4</i> Results</b></div>
        </section>}

        {studioPage === 'review' && <ReviewPage
          steps={steps} name={savedName} instruction={instruction} onNameChange={setSavedName} validated={planValidated} approved={approved} busy={busy}
          onApprove={setApproved} onValidate={() => void validatePlan()} onRun={() => void executePlan()} onEdit={editStep}
          onAdd={addStep} onRemoveLast={removeLastStep} onBack={() => gotoStudioPage('prompt')} error={error}
          lockedCount={resuming?.failedIndex ?? 0} resuming={Boolean(resuming)} pastRuns={pastRuns} onOpenRun={runId => void openRun(runId)}
        />}

        {studioPage === 'running' && <section className="run-state"><div className="runtime-bar"><span>RUNTIME KERNEL V2.4</span><span><i/> Signed-in session active</span><span>SIMULATE <b>Running</b></span></div><span className="eyebrow"><span className="eyebrow-dot"/> WORKFLOW IN PROGRESS</span><h1>On it. Let me cook<span className="orange-period">.</span></h1><p>Your approved workflow is running. We’ll show the results as soon as it’s ready.</p><div className="run-spinner"><i/><b/></div><div className="run-steps">{steps.map((step,index)=><div className="run-step" key={step.id}><span className="run-step-number">{String(index+1).padStart(2,'0')}</span><span>{describeStep(step)}</span><b>{index===0?'Queued':'Waiting'}</b></div>)}</div><div className="runtime-note"><Icon name="lock"/> Only the actions you reviewed can run.</div></section>}

        {studioPage === 'results' && <ResultsPage run={run} session={session} onAgain={() => gotoStudioPage('prompt')} onResume={resumeRun} />}

        {studioPage === 'workflows' && <section className="saved-page"><div className="eyebrow"><span className="eyebrow-dot"/> YOUR WORKSPACE</div><h1>My workflows</h1><p className="workspace-subtitle">Saved workflows and their past runs, scoped to your account.</p>{error && <div className="inline-alert" role="alert">{error}</div>}{workflowsStatus === 'error' && <div className="inline-alert" role="alert">Your saved workflows could not be loaded. <button className="text-link strong" onClick={() => setWorkflowsReload(count => count + 1)}>Try again</button></div>}{savedWorkflows.length ? <div className="saved-list">{savedWorkflows.map(item=><button key={item.workflow_id} className="saved-card" onClick={()=>void openWorkflow(item.workflow_id)}><span className="saved-icon"><Icon name="branch"/></span><span><b>{item.name}</b><small>Updated {item.updated_at ? new Date(item.updated_at).toLocaleDateString() : 'recently'}</small></span><Icon name="arrow"/></button>)}</div> : workflowsStatus === 'loading' ? <p className="workspace-subtitle" role="status">Loading your workflows…</p> : workflowsStatus === 'ready' && <div className="empty-state"><span className="empty-icon"><Icon name="file"/></span><h2>No saved workflows yet</h2><p>Create a plan and run it once. Your workflow will show up here.</p><button className="primary-button" onClick={()=>gotoStudioPage('prompt')}>Start a workflow <Icon name="arrow"/></button></div>}</section>}

        {studioPage === 'settings' && <section className="saved-page"><div className="eyebrow"><span className="eyebrow-dot"/> WORKSPACE SETTINGS</div><h1>Settings</h1><p className="workspace-subtitle">Your account is managed by Supabase Auth.</p><div className="settings-card"><div className="settings-icon"><Icon name="user"/></div><div><span className="mono-label">SIGNED IN AS</span><strong>{session.user.email || session.user.id}</strong></div></div><div className="settings-card"><div className="settings-icon lavender"><Icon name="spark"/></div><div><span className="mono-label">AI PLANNER</span><strong>Gemini is configured by the service owner</strong><small>API keys are stored on the backend and never in this browser.</small></div><span className="status-tag">{error || 'Server setting'}</span></div><button className="danger-quiet" onClick={()=>void signOut()}>Sign out</button></section>}

        <footer className="studio-footer"><span>© 2026 {brandName} · {brandMotto}</span><span>Safe by design <i/></span></footer>
      </div>
      {editingStep && <div className="modal-scrim" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)setEditingStep(null)}}><section className="edit-modal" role="dialog" aria-modal="true" aria-labelledby="edit-title"><div className="modal-head"><div><span className="mono-label">EDIT STEP · {editingStep.toUpperCase()}</span><h2 id="edit-title">Step settings</h2></div><button className="icon-button" aria-label="Close" onClick={()=>setEditingStep(null)}>×</button></div><p>Update the parameters for this allowlisted action. The backend validates every field before execution.</p><label className="mono-label" htmlFor="step-params">PARAMETERS · JSON</label><textarea id="step-params" className="code-editor" value={editingText} onChange={event=>setEditingText(event.target.value)} spellCheck={false}/>{stepEditorError&&<p className="inline-alert">{stepEditorError}</p>}<div className="modal-actions"><button className="quiet-button" onClick={()=>setEditingStep(null)}>Cancel</button><button className="primary-button" onClick={saveStepEdit}>Save changes</button></div></section></div>}
      {settingsOpen && <div className="modal-scrim" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)setSettingsOpen(false)}}><section className="edit-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title"><div className="modal-head"><div><span className="mono-label">{brandName}</span><h2 id="settings-title">Connections</h2></div><button className="icon-button" aria-label="Close" onClick={()=>setSettingsOpen(false)}>×</button></div><div className="settings-card"><div className="settings-icon lavender"><Icon name="spark"/></div><div><span className="mono-label">GEMINI PLANNER</span><strong>Configured on the backend</strong><small>For your safety, API keys are never entered or stored in this browser.</small></div></div><div className="settings-card"><div className="settings-icon"><Icon name="lock"/></div><div><span className="mono-label">SUPABASE AUTH</span><strong>{configurationReady?'Connected to sign-in':'Setup required'}</strong><small>The service verifies your signed session before accessing workflows.</small></div></div><button className="primary-button modal-done" onClick={()=>setSettingsOpen(false)}>Done</button></section></div>}
    </main>}
  </div>
}

function HomePage({ onStart }: { onStart: () => void }) {
  return <main className="home-page">
    <section className="home-hero">
      <div className="hero-badge"><i/> AI AUTOMATION · REVIEW FIRST</div>
      <h1>Describe.<br/><span>Automate. Achieve.</span></h1>
      <p>Turn plain language into clear, reviewable workflows.</p>
      <div className="hero-actions"><button className="primary-button large" onClick={onStart}><Icon name="bolt"/> Start building</button><a className="secondary-button" href="#how-it-works">How it works <Icon name="arrow"/></a></div>
      <div className="hero-proof"><span><Icon name="check"/> Safe by design</span><span>·</span><span>Review before execution</span></div>
      <div className="pipeline-stage" aria-label="A workflow moves through four reviewed steps">
        <div className="pipeline-glow"/><div className="pipeline-grid"/>
        <div className="pipeline-cards">
          {[['01','Describe','Plain-language intent','✦'],['02','Shape the plan','Structured steps','⑂'],['03','Review','You stay in control','✓'],['04','Run safely','Trusted actions','▤']].map(([n,title,desc,icon])=><article className="pipeline-card" key={n}><span className="pipeline-kicker">STEP {n}<i/></span><b><span>{icon}</span>{title}</b><small>{desc}</small><span className="pipeline-code">{n==='01'?'natural language':n==='02'?'validated JSON':n==='03'?'human approval':'fixed actions'}</span></article>)}
        </div>
        <div className="orbit-line orbit-line-one"/><div className="orbit-line orbit-line-two"/>
      </div>
    </section>
    <section id="how-it-works" className="content-section process-section"><div className="section-eyebrow">PROCESS</div><h2>From prompt to artifact</h2><p className="section-lead">A deterministic execution loop engineered for clarity and control.</p><div className="process-grid">{[['01','Describe','Natural language becomes a structured plan with named actions.','⌕'],['02','Review','Inspect each step, validate the plan, and approve what runs.','⧉'],['03','Execute','Run a bounded workflow and inspect results with clear logs.','◈']].map(([n,title,copy,icon])=><article className="process-card" key={n}><div className="process-top"><span>PHASE {n}</span><i>{icon}</i></div><h3>{title}</h3><p>{copy}</p><div className="process-foot"><span>{n==='01'?'Intent compilation':n==='02'?'Human verification':'Deterministic runtime'}</span><b>{n==='01'?'Ready':n==='02'?'Gated':'Bounded'}</b></div></article>)}</div></section>
    <section id="product" className="content-section templates-section"><div className="section-eyebrow">TEMPLATES</div><h2>Start with a useful blueprint</h2><p className="section-lead">Small, focused workflows built from the actions SPRINIX supports.</p><div className="template-grid">{[['DATA PIPELINE','CSV analysis','Filter rows, sort values, and calculate useful summaries.','▤'],['REVIEW FLOW','Conditional checks','Branch on validated results and keep each decision visible.','⑂'],['DOCUMENTS','Report generation','Gather workflow outputs into a downloadable JSON report.','▧']].map(([tag,title,copy,icon])=><article className="template-card" key={title}><div className="template-icon"><span>{icon}</span><small>{tag}</small></div><h3>{title}</h3><p>{copy}</p><button onClick={onStart}>Inspect workflow <Icon name="arrow"/></button></article>)}</div></section>
    <section id="security" className="bottom-cta"><div className="section-eyebrow">READY TO BUILD?</div><h2>Make the next step clear.</h2><p>Start with plain language. Keep the final say.</p><button className="primary-button large" onClick={onStart}><Icon name="bolt"/> Start building</button></section>
    <footer className="home-footer"><a className="brand" href="#home"><FlowMark/><span>{brandName}</span></a><span><i/> All systems nominal</span><nav><a href="#security">Security</a><a href="#how-it-works">How it works</a><small>© 2026 {brandName}</small></nav></footer>
  </main>
}

function ReviewPage(props: {
  steps: Step[]; name: string; instruction: string; onNameChange: (name: string)=>void; validated: boolean; approved: boolean; busy: boolean;
  onApprove: (value: boolean)=>void; onValidate: ()=>void; onRun: ()=>void; onEdit: (step: Step)=>void;
  onAdd: (action: string)=>void; onRemoveLast: ()=>void; onBack: ()=>void; error: string;
  lockedCount: number; resuming: boolean; pastRuns: RunSummary[]; onOpenRun: (runId: string)=>void;
}) {
  const {steps,name,onNameChange,validated,approved,busy,onApprove,onValidate,onRun,onEdit,onAdd,onRemoveLast,onBack,error,lockedCount,resuming,pastRuns,onOpenRun}=props
  const [newAction,setNewAction]=useState('')
  return <section className="review-page">
    <div className="review-heading"><div className="workspace-kicker"><span className="kicker-chip">{resuming?'RUN STOPPED':'PLAN CREATED'}</span><span>·</span><span>REVIEW BEFORE RUNNING</span></div><h1>{resuming?'Fix and resume':'Your workflow'}</h1><p>{resuming?`Fix step-${lockedCount+1}, then validate and approve the plan again. Finished steps are kept and will not run twice.`:'Review the steps below. Nothing runs until you approve it.'}</p></div>
    <div className="request-summary"><Icon name="spark"/><div><span className="mono-label">INITIAL PROMPT</span><p>{props.instruction || 'Review the workflow plan generated from your request.'}</p></div><button className="text-link" onClick={onBack}>Edit request</button></div>
    <div className="review-step-list">{steps.map((step,index)=><article className="review-step" key={step.id}><span className="drag-handle">⠿</span><span className={`step-symbol symbol-${step.action}`}><ActionGlyph action={step.action}/></span><div className="review-step-copy"><span className="mono-label">{String(index+1).padStart(2,'0')} · {step.action.replaceAll('_',' ').toUpperCase()}</span><strong>{describeStep(step)}</strong><small>{summarizeParams(step.params)}</small></div><button className="step-menu" onClick={()=>onEdit(step)} disabled={index<lockedCount} title={index<lockedCount?'Already finished':undefined} aria-label={`Edit ${step.id}`}>⋮</button></article>)}</div>
    <div className="add-step-row"><select aria-label="Choose an action to add" value={newAction} onChange={event=>setNewAction(event.target.value)}><option value="">Choose an action…</option><option value="load_csv">Read a CSV file</option><option value="filter_rows">Filter rows</option><option value="sort_rows">Sort rows</option><option value="calculate_stats">Calculate statistics</option><option value="generate_report">Generate a report</option></select><button className="quiet-button" disabled={!newAction||steps.length>=maxSteps} onClick={()=>{onAdd(newAction);setNewAction('')}}><Icon name="check"/> Add step</button>{steps.length>lockedCount+1&&<button className="remove-last" onClick={onRemoveLast}>Remove last</button>}</div>
    {!resuming&&<label className="workflow-name"><span className="mono-label">SAVE AS</span><input value={name} onChange={event=>onNameChange(event.target.value)} placeholder="Name this workflow" maxLength={120}/></label>}
    {pastRuns.length>0&&<div className="past-runs"><span className="mono-label">PAST RUNS</span>{pastRuns.map(item=><button key={item.run_id} className="text-link" disabled={busy} onClick={()=>onOpenRun(item.run_id)}>{new Date(item.created_at).toLocaleString()} · {item.status}</button>)}</div>}
    <div className="review-safety"><span className="safety-icon"><Icon name="lock"/></span><div><strong>Estimated time · depends on the plan</strong><span>Runs only the reviewed actions on SPRINIX’s bundled sample CSV. No external files or services are changed.</span></div><span className="read-only-tag">SAMPLE DATA</span></div>
    {error&&<div className="inline-alert" role="alert">{error}</div>}
    <div className="review-actions"><button className="quiet-button" onClick={onBack}><Icon name="back"/> Edit request</button><button className="secondary-button" onClick={onValidate} disabled={busy}>{busy?'Checking…':validated?<><Icon name="check"/> Plan verified</>:'Validate plan'}</button><label className={`approve-check ${validated?'enabled':''}`}><input type="checkbox" checked={approved} onChange={event=>onApprove(event.target.checked)} disabled={!validated}/><span className="check-box">✓</span><span>I reviewed and approve this plan</span></label><button className="primary-button run-button" onClick={onRun} disabled={busy||!validated||!approved}>{busy?<><span className="spinner"/> Running…</>:resuming?'Resume run':'Run workflow'} <Icon name="arrow"/></button></div>
  </section>
}

function ResultsPage({run,session,onAgain,onResume}:{run:Run|null;session:Session;onAgain:()=>void;onResume:(run:Run)=>void}) {
  const [downloadError, setDownloadError] = useState('')
  const [downloading, setDownloading] = useState('')
  if (!run) return <section className="results-page"><p>No run results yet.</p><button className="primary-button" onClick={onAgain}>Back to builder</button></section>
  const {run_id: runId, results} = run
  const steps = run.definition.steps
  async function downloadReport(stepId: string, path: string) {
    setDownloading(stepId); setDownloadError('')
    try {
      const blob = await (await apiFetch(path, session)).blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `sprinix-report-${runId.slice(0, 8)}-${stepId}.json`
      document.body.appendChild(anchor); anchor.click(); anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) { setDownloadError(cause instanceof Error ? cause.message : 'Could not download the report.') }
    finally { setDownloading('') }
  }
  const finished = steps.filter(step => step.id in results).reverse()
  const statsStep = finished.find(step => step.action === 'calculate_stats')
  const stats = statsStep && results[statsStep.id] as { average: number; count: number }
  const filterStep = finished.find(step => step.action === 'filter_rows')
  const rowsStep = filterStep || finished.find(step => Array.isArray(results[step.id]))
  const reports = steps.filter(step => step.action === 'generate_report' && step.id in results)
  const succeeded = run.status === 'succeeded', running = run.status === 'running'
  return <section className="results-page">
    <div className="results-hero"><span className="eyebrow"><span className="eyebrow-dot"/> {succeeded?'EXECUTION COMPLETE':running?'STILL RUNNING':'RUN STOPPED'}</span><h1>{succeeded?'Your workflow is done.':running?'This run is not finished.':'A step needs attention.'}</h1><p>{succeeded?'Your results are ready to inspect.':running?'Open it again from My workflows in a moment.':run.failed_step_id?'Review the log below, then fix the step and resume. Finished steps are kept.':'This run cannot be resumed. Run the workflow again to start over.'}</p></div>
    <div className="result-summary-grid"><article><span className="mono-label">{filterStep?'MATCHING ROWS':'ROWS'}</span><strong>{rowsStep?(results[rowsStep.id] as unknown[]).length:'—'}</strong><small>{rowsStep?describeStep(rowsStep):'no rows produced'}</small></article><article><span className="mono-label">AVERAGE</span><strong>{stats?stats.average:'—'}</strong><small>{stats?`${stats.count} ${statsStep.params.column} values`:'no statistics calculated'}</small></article><article><span className="mono-label">REPORT</span>{reports.length?reports.map(step=><button key={step.id} className="report-link" type="button" onClick={()=>void downloadReport(step.id,(results[step.id] as { download_path: string }).download_path)} disabled={Boolean(downloading)}><Icon name="file"/> {downloading===step.id?'Preparing report…':reports.length>1?`Download ${step.params.title||step.id}`:'Download report'} <Icon name="arrow"/></button>):<strong>—</strong>}<small>Run {runId.slice(0,8)}</small>{downloadError&&<small className="download-error" role="alert">{downloadError}</small>}</article></div>
    <div className="execution-card"><div className="execution-card-head"><div><span className="mono-label">EXECUTION LOG</span><h2>{run.logs.length} log entries</h2></div><span className={`status-chip ${succeeded?'success':'failed'}`}><i/>{run.status}</span></div><ol className="execution-log">{run.logs.map((log,index)=><li key={`${log.step_id}-${index}`}><span className={`log-state ${log.status==='succeeded'||log.status==='skipped'?'ok':'bad'}`}>{log.status==='succeeded'?'✓':log.status==='skipped'?'–':'!'}</span><div><strong>{actionNames[log.action]||log.action}</strong><small>{log.step_id}{log.error?` · ${log.error}`:''}</small></div><span className="mono-label">{log.status.toUpperCase()}</span></li>)}</ol></div>
    <div className="results-bottom"><button className="quiet-button" onClick={onAgain}><Icon name="back"/> Build another workflow</button>{run.status==='failed'&&run.failed_step_id&&<button className="primary-button" onClick={()=>onResume(run)}>Fix and resume</button>}<span>{steps.length} reviewed actions · results belong to your account</span></div>
  </section>
}

function ActionGlyph({action}:{action:string}) {
  const glyph:Record<string,string>={load_csv:'▤',filter_rows:'⌕',sort_rows:'↕',calculate_stats:'∑',generate_report:'▧',if_else:'⑂'}
  return <span aria-hidden="true">{glyph[action]||'◇'}</span>
}

function summarizeParams(params:Record<string,unknown>) {
  return Object.entries(params).map(([key,value])=>`${key}: ${typeof value==='string'?value:JSON.stringify(value)}`).join(' · ')
}

function GoogleMark() {
  return <svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11c-.5 2.5-1.9 4.6-4.1 6v5h6.7c3.9-3.6 6-8.7 6-14.7Z"/><path fill="#FF3D00" d="M24 44c5.5 0 10.1-1.8 13.5-4.8l-6.7-5c-1.8 1.2-4.1 2-6.8 2-5.2 0-9.6-3.5-11.2-8.2H5.9v5.2A20 20 0 0 0 24 44Z"/><path fill="#4CAF50" d="M12.8 28a12 12 0 0 1 0-7.9v-5.2H5.9a20 20 0 0 0 0 18.3l6.9-5.2Z"/><path fill="#1976D2" d="M24 11.9c3 0 5.7 1 7.8 3l5.8-5.7A19.4 19.4 0 0 0 24 4 20 20 0 0 0 5.9 14.9l6.9 5.2c1.6-4.7 6-8.2 11.2-8.2Z"/></svg>
}

function PasswordEye({visible}:{visible:boolean}) {
  return <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {visible ? <><path d="M3 3l18 18"/><path d="M10.6 10.6a2 2 0 002.8 2.8"/><path d="M9.9 5.2A10.8 10.8 0 0112 5c5.2 0 8.8 4.1 9.5 6-.3 1-1.3 2.4-2.7 3.7M6.2 6.2C4.4 7.3 3.1 9 2.5 11c.7 2 4.3 6 9.5 6 1 0 2-.2 2.9-.5"/></> : <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></>}
  </svg>
}
