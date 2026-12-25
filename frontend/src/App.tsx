import WorkflowBuild from './WorkflowBuild'
import ReportTakeaway from './ReportTakeaway'
import SoundToggle from './SoundToggle'
import { useScenePresence } from './useScenePresence'
import { useEffect, useRef, useState, type FormEvent, type CSSProperties } from 'react'
import DemoWorkbench from './DemoWorkbench'
import ResultExplorer from './ResultExplorer'
import { demoRows, buildSample, downloadFile, maxDraftBytes, maxSteps, readDraft, type Row, type Step } from './workflows'
import { createClient, isAuthApiError, type Session } from '@supabase/supabase-js'

type WorkflowLog = { step_id: string; action: string; status: string; error?: string }
type Run = { run_id: string; status: string; failed_step_id: string | null; definition: { steps: Step[] }; results: Record<string, unknown>; logs: WorkflowLog[] }
type RunSummary = { run_id: string; status: string; created_at: string }
type SavedPlan = { id: string; name: string; steps: string }
type SavedWorkflow = { workflow_id: string; name: string; updated_at?: string }
type View = 'home' | 'auth' | 'studio'
type StudioPage = 'prompt' | 'review' | 'running' | 'results' | 'workflows' | 'settings'

const brandName = 'SPRINIX'
const brandMotto = 'Workflow Studio'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null
const apiBase = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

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
  const [workflowSearch, setWorkflowSearch] = useState('')
  const [saveNotice, setSaveNotice] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const savingOrRunning = useRef(false)
  const visibleWorkflows = savedWorkflows.filter(item => item.name.toLocaleLowerCase().includes(workflowSearch.trim().toLocaleLowerCase()))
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


  useEffect(() => {
    if (!editingStep && !settingsOpen) return
    const openedFrom = document.activeElement as HTMLElement | null
    const dialog = document.querySelector<HTMLElement>(editingStep ? '.edit-modal:not(.settings-modal)' : '.settings-modal')
    if (!dialog) return
    const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]'))
    const firstControl = dialog.querySelector<HTMLElement>('#step-params') ?? controls()[0]
    firstControl?.focus()
    function onModalKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (editingStep) setEditingStep(null)
        else setSettingsOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const items = controls()
      const start = items[0], end = items[items.length - 1]
      if (event.shiftKey && document.activeElement === start) {
        event.preventDefault(); end?.focus()
      } else if (!event.shiftKey && document.activeElement === end) {
        event.preventDefault(); start?.focus()
      }
    }
    document.addEventListener('keydown', onModalKey)
    return () => { document.removeEventListener('keydown', onModalKey); openedFrom?.focus() }
  }, [editingStep, settingsOpen])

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
    setInstruction(''); setError(''); setWorkflowSearch(''); setSavedWorkflows([]); setEditingStep(null); setSettingsOpen(false); setStudioPage('prompt')
  }

  // Every change to the steps goes through here: approval never outlives the plan it was given for.
  function changePlan(next: Step[]) {
    planEpoch.current += 1
    setSteps(next); setPlanValidated(false); setApproved(false); setSaveNotice('')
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

  function openSample(next: Step[], prompt: string) {
    setInstruction(prompt)
    startPlan(next)
    setError(''); setStudioPage('review')
  }

  function useSamplePlan() {
    openSample(buildSample(40), 'Read students.csv, find students who scored under 40, calculate the class average, and create a report.')
  }

  async function importPlan(file: File) {
    const epoch = ++planEpoch.current
    try {
      if (file.size > maxDraftBytes) throw new Error('Choose a JSON file smaller than 64 KB.')
      const draft = readDraft(await file.text())
      if (epoch !== planEpoch.current) return
      openSample(draft.steps, 'Imported workflow draft')
      setSavedName(draft.name)
    } catch (cause) {
      if (epoch === planEpoch.current) setError(cause instanceof Error ? cause.message : 'Could not import this plan.')
    }
  }

  function exportPlan() {
    downloadFile(JSON.stringify({ name: savedName.trim(), approved: false, steps }, null, 2), 'application/json', 'sprinix-workflow.json')
  }

  async function validatePlan() {
    if (!session || busy || !steps.length) return
    const epoch = planEpoch.current
    setBusy(true); setError(''); setApproved(false)
    try {
      const validation = await apiRequest<{ valid: boolean }>('/api/workflows/validate', session, { approved: false, steps })
      if (validation.valid !== true) throw new Error('The service did not confirm that this plan is valid.')
      if (planEpoch.current === epoch) setPlanValidated(true)
    } catch (cause) {
      if (planEpoch.current !== epoch) return
      setPlanValidated(false)
      setError(cause instanceof Error ? cause.message : 'This plan needs changes before it can run.')
    } finally { setBusy(false) }
  }

  async function saveCurrentPlan(active: Session) {
    const name = savedName.trim() || instruction.trim().slice(0, 80) || `${brandName} workflow`
    const definition = JSON.stringify(steps)
    if (savedPlan?.name === name && savedPlan.steps === definition) return savedPlan
    const saved = await apiRequest<{ workflow_id: string }>('/api/workflows', active, {
      name, workflow: { approved: false, steps },
    })
    return { id: saved.workflow_id, name, steps: definition }
  }

  async function saveDraft() {
    if (!session || busy || !planValidated || savingOrRunning.current) return
    const epoch = planEpoch.current
    savingOrRunning.current = true
    setBusy(true); setError(''); setSaveNotice('')
    try {
      const plan = await saveCurrentPlan(session)
      setWorkflowsReload(count => count + 1)
      if (epoch !== planEpoch.current) return
      setSavedPlan(plan)
      setSavedName(plan.name)
      setSaveNotice('Draft saved in My workflows.')
    } catch (cause) {
      if (epoch === planEpoch.current) setError(cause instanceof Error ? cause.message : 'Could not save draft.')
    } finally { savingOrRunning.current = false; setBusy(false) }
  }

  async function executePlan() {
    if (!session || busy || !planValidated || !approved || !steps.length || savingOrRunning.current) return
    savingOrRunning.current = true
    const epoch = planEpoch.current
    let started = false
    setBusy(true); setError(''); setRun(null); setStudioPage('running')
    try {
      let result: Run
      if (resuming) {
        started = true
        result = await apiRequest<Run>(`/api/runs/${resuming.runId}/resume`, session, { approved: true, workflow: { approved: true, steps } })
      } else {
        const plan = await saveCurrentPlan(session)
        setWorkflowsReload(count => count + 1)
        if (planEpoch.current !== epoch) return
        setSavedPlan(plan); setSavedName(plan.name)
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
    } finally { savingOrRunning.current = false; setBusy(false) }
  }

  async function openWorkflow(workflowId: string) {
    if (!session || busy) return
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
    if (failedIndex < 0) return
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
  }

  if (sessionLoading) return <main className="boot-screen"><LoadingSkeleton label="Preparing your workspace" kind="workspace" /></main>

  return <div className={`app-shell view-${view}`}>
    <header className="topbar">
      <a className="brand" href="#home" onClick={event => { event.preventDefault(); setView('home'); setStudioPage('prompt') }}><span>{brandName}</span></a>
      {view !== 'home' && <nav className="top-nav" aria-label="Main navigation">
        {session ? <>
          <button className={studioPage === 'prompt' || studioPage === 'review' || studioPage === 'running' || studioPage === 'results' ? 'active' : ''} onClick={() => gotoStudioPage('prompt')}>Build</button>
          <button className={studioPage === 'workflows' ? 'active' : ''} onClick={() => gotoStudioPage('workflows')}>My workflows</button>
          <button onClick={() => setSettingsOpen(true)}>Settings</button>
        </> : <button onClick={() => setView('home')}>Home</button>}
      </nav>}
      <div className="top-actions">
        {view === 'home' ? <>
          {!session && <button className="quiet-button" onClick={() => { setAuthMode('signin'); setView('auth') }}>Sign in</button>}
          <button className="primary-button compact" onClick={enterStudio}>Start building <Icon name="arrow" /></button>
          {view === 'home' && <SoundToggle />}
        </> : session ? <>
          <span className="connected-pill"><i /> Connected</span>
          <button className="avatar-button" aria-label="Sign out" title="Sign out" onClick={signOut}>{session.user.email?.slice(0, 1).toUpperCase() || 'U'}</button>
        </> : <span className="connected-pill"><i className="offline-dot" /> Account access</span>}
      </div>
    </header>

    {view === 'home' && <HomePage onStart={enterStudio} onUse={(plan, prompt) => { openSample(plan, prompt); setView(session ? 'studio' : 'auth') }} />}

    {view === 'auth' && <section className="auth-page">
      <div className="auth-shell">
        <aside className="auth-art-panel">
          <span className="brand"> SPRINIX</span>
          <div className="auth-art-copy">
            <h2>Your workflow, from draft to results</h2>
            <p>Sign in to save drafts, approve runs, and pick up where you left off.</p>
          </div>
          <ol className="auth-sequence">
            <li><span aria-hidden="true">01</span> Draft a plan</li>
            <li><span aria-hidden="true">02</span> Review and approve</li>
            <li><span aria-hidden="true">03</span> Inspect the results</li>
          </ol>
        </aside>
        <div className="auth-form-panel">
          <div className="eyebrow"><span className="eyebrow-dot" /> {brandMotto}</div>
          <h1>{recoveringPassword ? 'Choose a new password.' : authMode === 'signin' ? 'Sign in to Studio' : 'Create an account'}</h1>
          <p className="auth-subtitle">{recoveringPassword ? 'Choose a strong password for your account.' : authMode === 'signin' ? 'Sign in and pick up where you left off.' : 'Create an account to save your work.'}</p>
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
      <div className="auth-footer"><span>© 2026 {brandName} · {brandMotto}</span><a href="https://github.com/nitish496/SPRINIX-public/blob/main/README.md">Documentation</a></div>
    </section>}

    {view === 'studio' && session && <main className="studio-page">
      <div className="studio-shell">
        <div className="studio-topline"><span className="eyebrow"><span className="eyebrow-dot" /> WORKFLOW STUDIO</span><span className="engine-pill"><i /> {plannerReady ? 'SIGNED IN' : 'CONNECTING'}</span></div>

        {studioPage === 'prompt' && <section className="prompt-workspace">

          <h1>Build a workflow<span className="orange-period">.</span></h1>
          <p className="workspace-subtitle">Describe the CSV task, start from a sample, or import a workflow draft.</p>
          <div className="composer-card">
            <label className="sr-only" htmlFor="workflow-prompt">Describe the workflow you want to automate</label>
            <textarea id="workflow-prompt" rows={4} maxLength={2000} placeholder="Read students.csv, find scores below 40, and create a report…" value={instruction} onChange={event => setInstruction(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void createPlan() }} />
            <div className="composer-foot"><span className="composer-hint"><Icon name="lock" /> Your request is sent to the configured AI planner. Review the plan before it runs.</span><button className="primary-button" disabled={busy || !instruction.trim()} onClick={() => void createPlan()}>{busy ? <><span className="spinner"/> Planning…</> : <>Create workflow <Icon name="arrow" /></>}</button></div>
          </div>
          {error && <div className="inline-alert centered-alert" role="alert">{error}</div>}
          <div className="template-row"><span className="mono-label">TEMPLATES</span><button onClick={useSamplePlan}><Icon name="data" /> Analyze a spreadsheet</button><button onClick={() => fileInput.current?.click()}><Icon name="file" /> Import JSON draft</button>{steps.length > 0 && <button onClick={() => gotoStudioPage('review')}>Return to draft</button>}<input ref={fileInput} type="file" accept=".json,application/json" aria-label="Import workflow JSON file" className="sr-only" tabIndex={-1} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void importPlan(file) }} /></div>
          <div className="stage-track"><b className="current"><i>1</i> Describe</b><span/><b><i>2</i> Review plan</b><span/><b><i>3</i> Run</b><span/><b><i>4</i> Results</b></div>
        </section>}

        {studioPage === 'review' && <ReviewPage
          steps={steps} name={savedName} instruction={instruction} onNameChange={setSavedName} validated={planValidated} approved={approved} busy={busy}
          onApprove={setApproved} onValidate={() => void validatePlan()} onRun={() => void executePlan()} onEdit={editStep}
          onAdd={addStep} onRemoveLast={removeLastStep} onBack={() => gotoStudioPage('prompt')} error={error}
          lockedCount={resuming?.failedIndex ?? 0} resuming={Boolean(resuming)} pastRuns={pastRuns} onSave={() => void saveDraft()} onExport={exportPlan} saveNotice={saveNotice} onOpenRun={runId => void openRun(runId)}
        />}

        {studioPage === 'running' && <section className="run-state"><div className="runtime-bar"><span>Execution</span><span><i/> Signed-in session active</span></div><span className="eyebrow"><span className="eyebrow-dot"/> Execution in progress</span><h1>Running your workflow<span className="orange-period">.</span></h1><p>Your approved workflow is running. We’ll show the results as soon as it’s ready.</p><div className="run-spinner"><i/><b/></div><div className="run-steps">{steps.map((step,index)=><div className="run-step" key={step.id}><span className="run-step-number">{String(index+1).padStart(2,'0')}</span><span>{describeStep(step)}</span><b>{index===0?'Queued':'Waiting'}</b></div>)}</div><div className="runtime-note"><Icon name="lock"/> Only the actions you reviewed can run.</div></section>}

        {studioPage === 'results' && <ResultsPage run={run} session={session} onAgain={() => { startPlan([]); setInstruction(''); gotoStudioPage('prompt') }} onResume={resumeRun} />}

        {studioPage === 'workflows' && <section className="saved-page"><div className="eyebrow"><span className="eyebrow-dot"/> YOUR WORKSPACE</div><h1>My workflows</h1><p className="workspace-subtitle">Saved workflows and their past runs, scoped to your account.</p>{error && <div className="inline-alert" role="alert">{error}</div>}{workflowsStatus === 'error' && <div className="inline-alert" role="alert">Your saved workflows could not be loaded. <button className="text-link strong" onClick={() => setWorkflowsReload(count => count + 1)}>Try again</button></div>}{savedWorkflows.length ? <><label className="workflow-search">Search workflows<input type="search" value={workflowSearch} onChange={event => setWorkflowSearch(event.target.value)} placeholder="Find by name" /></label><div className="saved-list">{visibleWorkflows.map(item=><button key={item.workflow_id} className="saved-card" disabled={busy} onClick={()=>void openWorkflow(item.workflow_id)}><span className="saved-icon"><Icon name="branch"/></span><span><b>{item.name}</b><small>Updated {item.updated_at ? new Date(item.updated_at).toLocaleDateString() : 'recently'}</small></span><Icon name="arrow"/></button>)}{!visibleWorkflows.length && <p role="status">No workflows match your search.</p>}</div></> : workflowsStatus === 'loading' ? <LoadingSkeleton label="Loading your workflows" kind="list" /> : workflowsStatus === 'ready' && <div className="empty-state"><span className="empty-icon"><Icon name="file"/></span><h2>No saved workflows yet</h2><p>Create a plan and run it once. Your workflow will show up here.</p><button className="primary-button" onClick={()=>gotoStudioPage('prompt')}>Start a workflow <Icon name="arrow"/></button></div>}</section>}

        {studioPage === 'settings' && <section className="saved-page"><div className="eyebrow"><span className="eyebrow-dot"/> WORKSPACE SETTINGS</div><h1>Settings</h1><p className="workspace-subtitle">Your account is managed by Supabase Auth.</p><div className="settings-card"><div className="settings-icon"><Icon name="user"/></div><div><span className="mono-label">SIGNED IN AS</span><strong>{session.user.email || session.user.id}</strong></div></div><div className="settings-card"><div className="settings-icon lavender"><Icon name="spark"/></div><div><span className="mono-label">AI PLANNER</span><strong>Gemini is configured by the service owner</strong><small>API keys are stored on the backend and never in this browser.</small></div><span className="status-tag">{error || 'Server setting'}</span></div><button className="danger-quiet" onClick={()=>void signOut()}>Sign out</button></section>}

        <footer className="studio-footer"><span>© 2026 {brandName} · {brandMotto}</span><a href="https://github.com/nitish496/SPRINIX-public/blob/main/README.md" target="_blank" rel="noreferrer">Documentation ↗</a></footer>
      </div>
      {editingStep && <div className="modal-scrim" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)setEditingStep(null)}}><section className="edit-modal" role="dialog" aria-modal="true" aria-labelledby="edit-title"><div className="modal-head"><div><span className="mono-label">EDIT STEP · {editingStep.toUpperCase()}</span><h2 id="edit-title">Step settings</h2></div><button className="icon-button" aria-label="Close" onClick={()=>setEditingStep(null)}>×</button></div><p>Update the parameters for this allowlisted action. The backend validates every field before execution.</p><label className="mono-label" htmlFor="step-params">PARAMETERS · JSON</label><textarea id="step-params" className="code-editor" value={editingText} onChange={event=>setEditingText(event.target.value)} spellCheck={false}/>{stepEditorError&&<p className="inline-alert">{stepEditorError}</p>}<div className="modal-actions"><button className="quiet-button" onClick={()=>setEditingStep(null)}>Cancel</button><button className="primary-button" onClick={saveStepEdit}>Save changes</button></div></section></div>}
      {settingsOpen && <div className="modal-scrim" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)setSettingsOpen(false)}}><section className="edit-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title"><div className="modal-head"><div><span className="mono-label">{brandName}</span><h2 id="settings-title">Connections</h2></div><button className="icon-button" aria-label="Close" onClick={()=>setSettingsOpen(false)}>×</button></div><div className="settings-card"><div className="settings-icon lavender"><Icon name="spark"/></div><div><span className="mono-label">GEMINI PLANNER</span><strong>Configured on the backend</strong><small>For your safety, API keys are never entered or stored in this browser.</small></div></div><div className="settings-card"><div className="settings-icon"><Icon name="lock"/></div><div><span className="mono-label">SUPABASE AUTH</span><strong>{configurationReady?'Connected to sign-in':'Setup required'}</strong><small>The service verifies your signed session before accessing workflows.</small></div></div><button className="primary-button modal-done" onClick={()=>setSettingsOpen(false)}>Done</button></section></div>}
    </main>}
  </div>
}

function LoadingSkeleton({ label, kind }: { label: string; kind: 'workspace' | 'list' }) {
  return <div className={`loading-layout loading-layout--${kind}`} role="status" aria-label={label}>
    <span className="sr-only">{label}</span>
    <div aria-hidden="true" className="loading-paper">
      {kind === 'workspace' && <div className="skeleton-line skeleton-heading" />}
      {[0, 1, 2].map(row => <div key={row} className="skeleton-row"><i className="skeleton-line" /><i className="skeleton-line" /><i className="skeleton-line" /></div>)}
    </div>
  </div>
}

const introWords = `${brandName} is a workflow builder for CSV files. It filters, sorts and reports on your rows, and nothing runs until you approve the plan.`.split(' ')
// CC0 photos; sources are listed in public/washes/CREDITS.md.
const washes = ['dubai', 'porsche', 'toronto-1', 'roadster', 'toronto-2', 'studebaker']
const underlines = ['#ff8fa3', '#7ee0ff', '#c7a6ff', '#ffa45c', '#8ef0b0', '#ffe394']

// Each word, with the space after it, underlines and puts its own photo behind the page. A click keeps it.
function IntroLine() {
  const [hovered, setHovered] = useState<number | null>(null)
  const [kept, setKept] = useState<number | null>(null)
  const shown = hovered ?? kept

  useEffect(() => {
    const shell = document.querySelector<HTMLElement>('.app-shell')
    if (!shell || shown === null) return
    shell.style.setProperty('--wash', `url("/washes/${washes[shown % washes.length]}.webp")`)
    shell.dataset.wash = ''
    if (kept !== null) shell.dataset.kept = ''
    return () => { delete shell.dataset.wash; delete shell.dataset.kept }
  }, [shown, kept])

  return <p className="product-what" onPointerLeave={() => setHovered(null)}>{introWords.map((word, index) => <span key={index} style={{ '--line': underlines[index % underlines.length] } as CSSProperties} data-on={index === shown} onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(index) }} onClick={() => { setKept(index === kept ? null : index); setHovered(null) }}>{index < introWords.length - 1 ? `${word} ` : word}</span>)}</p>
}

function HomePage({ onStart, onUse }: { onStart: () => void; onUse: (steps: Step[], instruction: string) => void }) {
  const hero = useRef<HTMLElement>(null)
  const rowBand = useRef<HTMLDivElement>(null)
  const { near } = useScenePresence(hero)
  const exampleThreshold = 40
  const [threshold, setThreshold] = useState(exampleThreshold)
  const [runAt, setRunAt] = useState<number | null>(null)
  const reportThreshold = runAt ?? exampleThreshold
  const hasRun = runAt !== null
  useEffect(() => {
    if (typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const section = hero.current
    const band = rowBand.current
    if (!section || !band) return
    let frame = 0
    let lastHero = -1
    let lastBand = -1
    let bandLimit = section.offsetHeight + window.innerHeight
    const paint = () => {
      frame = 0
      const offset = Math.max(0, window.scrollY)
      const heroOffset = Math.min(offset, 700)
      if (heroOffset !== lastHero) {
        section.style.setProperty('--drift', `${Math.min(heroOffset, 420) * .3}px`)
        section.style.setProperty('--tilt', `${heroOffset / 700 * 16}deg`)
        section.style.setProperty('--zoom', `${1 - heroOffset / 700 * .08}`)
        lastHero = heroOffset
      }
      const bandOffset = Math.min(offset, bandLimit)
      if (bandOffset !== lastBand) {
        band.style.setProperty('--scroll', `${bandOffset}px`)
        lastBand = bandOffset
      }
    }
    const wake = () => { if (!frame) frame = requestAnimationFrame(paint) }
    const measure = () => {
      bandLimit = section.offsetHeight + window.innerHeight
      wake()
    }
    const layout = 'ResizeObserver' in window ? new ResizeObserver(measure) : null
    layout?.observe(section)
    wake()
    window.addEventListener('scroll', wake, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      layout?.disconnect()
      window.removeEventListener('scroll', wake)
      window.removeEventListener('resize', measure)
    }
  }, [])

  return <main id="home" className="product-home">
    <section ref={hero} className="product-hero" data-scene-active={near} aria-labelledby="hero-heading" onPointerMove={event => { if (event.pointerType !== 'mouse') return; const box = event.currentTarget.getBoundingClientRect(); event.currentTarget.style.setProperty('--px', `${(event.clientX - box.left) / box.width - .5}`); event.currentTarget.style.setProperty('--py', `${(event.clientY - box.top) / box.height - .5}`) }} onPointerLeave={event => { event.currentTarget.style.removeProperty('--px'); event.currentTarget.style.removeProperty('--py') }}>
      <div className="float-field" aria-hidden="true">{[82, 37, 91, 28, 65, 33].map(score => <div key={score} className="float-cube">{['front', 'back', 'left', 'right', 'top', 'bottom'].map(face => <i key={face} className={face}>{score}</i>)}</div>)}</div>
      <IntroLine />
      <div className="product-copy">
        <h1 id="hero-heading" aria-label={brandName}>{[...brandName].map((letter, index) => { const Letter = index === brandName.length - 1 ? 'em' : 'span'; return <Letter key={index} aria-hidden="true" style={{ '--i': index } as CSSProperties}>{letter}</Letter> })}</h1>
      </div>
      <div id="product" className="product-preview"><DemoWorkbench onUse={onUse} threshold={threshold} onThreshold={setThreshold} runAt={runAt} onRun={setRunAt} /></div>
      <div className="product-intro">
        <p>Build a CSV workflow. Review each step. Decide when it runs.</p>
        <button className="product-studio-link" onClick={onStart}>Open Studio <span aria-hidden="true">↗</span></button>
      </div>
    </section>
    <div ref={rowBand} className="row-band" aria-hidden="true">{[0, 1].map(line => <div key={line}>{[...demoRows, ...demoRows, ...demoRows].map((row, index) => <span key={index} data-match={row.score < threshold}><small>row {row.name.slice(-2)}</small>{row.score}</span>)}</div>)}</div>
    <WorkflowBuild threshold={threshold} reportThreshold={reportThreshold} hasRun={hasRun} onThreshold={setThreshold} />
    <ReportTakeaway threshold={reportThreshold} draftThreshold={threshold} hasRun={hasRun} onStart={onStart} />
    <footer className="product-footer">
      <a className="brand" href="#home">{brandName}</a>
      <nav aria-label="Footer">
        <a href="#product">Demo</a>
        <a href="#how-it-works">How it works</a>
        <a href="https://github.com/nitish496/SPRINIX-public#readme">Documentation</a>
        <a href="https://github.com/nitish496/SPRINIX-public">Source</a>
        <a href="https://github.com/nitish496/SPRINIX-public/blob/main/LICENSE">License</a>
      </nav>
    </footer>
  </main>
}

function ReviewPage(props: {
  steps: Step[]; name: string; instruction: string; onNameChange: (name: string)=>void; validated: boolean; approved: boolean; busy: boolean;
  onApprove: (value: boolean)=>void; onValidate: ()=>void; onRun: ()=>void; onEdit: (step: Step)=>void;
  onAdd: (action: string)=>void; onRemoveLast: ()=>void; onBack: ()=>void; error: string;
  lockedCount: number; resuming: boolean; pastRuns: RunSummary[]; onOpenRun: (runId: string)=>void;
  onSave: ()=>void; onExport: ()=>void; saveNotice: string;
}) {
  const {steps,name,onNameChange,validated,approved,busy,onApprove,onValidate,onRun,onEdit,onAdd,onRemoveLast,onBack,error,lockedCount,resuming,pastRuns,onOpenRun}=props
  const [newAction,setNewAction]=useState('')
  return <section className="review-page">
    <div className="review-heading"><div className="workspace-kicker"><span className="kicker-chip">{resuming?'RUN STOPPED':'PLAN CREATED'}</span><span>·</span><span>REVIEW BEFORE RUNNING</span></div><h1>{resuming?'Fix and resume':'Your workflow'}</h1><p>{resuming?`Fix step-${lockedCount+1}, then validate and approve the plan again. Finished steps are kept and will not run twice.`:'Review the steps below. Nothing runs until you approve it.'}</p></div>
    <div className="request-summary"><Icon name="spark"/><div><span className="mono-label">INITIAL PROMPT</span><p>{props.instruction || 'Review the workflow plan generated from your request.'}</p></div><button className="text-link" onClick={onBack}>Edit request</button></div>
    <div className="review-step-list">{steps.map((step,index)=><article className="review-step" key={step.id}><span className={`step-symbol symbol-${step.action}`}><ActionGlyph action={step.action}/></span><div className="review-step-copy"><span className="mono-label">{String(index+1).padStart(2,'0')} · {step.action.replaceAll('_',' ').toUpperCase()}</span><strong>{describeStep(step)}</strong><small>{summarizeParams(step.params)}</small></div><button className="step-menu" onClick={()=>onEdit(step)} disabled={index<lockedCount} title={index<lockedCount?'Already finished':undefined} aria-label={`Edit ${step.id}`}>⋮</button></article>)}</div>
    <div className="add-step-row"><select aria-label="Choose an action to add" value={newAction} onChange={event=>setNewAction(event.target.value)}><option value="">Choose an action…</option><option value="load_csv">Read a CSV file</option><option value="filter_rows">Filter rows</option><option value="sort_rows">Sort rows</option><option value="calculate_stats">Calculate statistics</option><option value="generate_report">Generate a report</option></select><button className="quiet-button" disabled={!newAction||steps.length>=maxSteps} onClick={()=>{onAdd(newAction);setNewAction('')}}><Icon name="check"/> Add step</button>{steps.length>lockedCount+1&&<button className="remove-last" onClick={onRemoveLast}>Remove last</button>}</div>
    {!resuming&&<label className="workflow-name"><span className="mono-label">SAVE AS</span><input value={name} onChange={event=>onNameChange(event.target.value)} placeholder="Name this workflow" maxLength={120}/></label>}
    <div className="review-draft-tools"><button className="secondary-button" onClick={props.onExport} disabled={!steps.length}>Export JSON</button>{!resuming && <button className="secondary-button" onClick={props.onSave} disabled={!validated || busy}>Save draft</button>}{props.saveNotice && <span role="status">{props.saveNotice}</span>}</div>
    {pastRuns.length>0&&<div className="past-runs"><span className="mono-label">PAST RUNS</span>{pastRuns.map(item=><button key={item.run_id} className="text-link" disabled={busy} onClick={()=>onOpenRun(item.run_id)}>{new Date(item.created_at).toLocaleString()} · {item.status}</button>)}</div>}
    <div className="review-safety"><span className="safety-icon"><Icon name="lock"/></span><div><strong>Run scope</strong><span>The runner uses files in the configured data folder and writes reports for your account.</span></div></div>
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
      if (!/^\/api\/reports\/[a-f0-9-]+$/i.test(path)) throw new Error('The service returned an invalid report link.')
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
  const filterStep = finished.find(step => step.action === 'filter_rows' && Array.isArray(results[step.id]))
  const rowsStep = filterStep || finished.find(step => Array.isArray(results[step.id]))
  const outputs = steps.flatMap(step => {
    const rows = results[step.id]
    if (!Array.isArray(rows) || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return []
    return [{ id: step.id, label: describeStep(step), rows: rows as Row[] }]
  })
  const reports = steps.filter(step => step.action === 'generate_report' && step.id in results)
  const succeeded = run.status === 'succeeded', running = run.status === 'running'
  return <section className="results-page">
    <div className="results-hero"><span className="eyebrow"><span className="eyebrow-dot"/> {succeeded?'EXECUTION COMPLETE':running?'STILL RUNNING':'RUN STOPPED'}</span><h1>{succeeded?'Your workflow is done.':running?'This run is not finished.':'A step needs attention.'}</h1><p>{succeeded?'Your results are ready to inspect.':running?'Open it again from My workflows in a moment.':run.failed_step_id?'Review the log below, then fix the step and resume. Finished steps are kept.':'This run cannot be resumed. Run the workflow again to start over.'}</p></div>
    <div className="result-summary-grid"><article><span className="mono-label">{filterStep?'MATCHING ROWS':'ROWS'}</span><strong>{rowsStep?(results[rowsStep.id] as unknown[]).length:'—'}</strong><small>{rowsStep?describeStep(rowsStep):'no rows produced'}</small></article><article><span className="mono-label">AVERAGE</span><strong>{stats?stats.average:'—'}</strong><small>{stats?`${stats.count} ${statsStep.params.column} values`:'no statistics calculated'}</small></article><article><span className="mono-label">REPORT</span>{reports.length?reports.map(step=><button key={step.id} className="report-link" type="button" onClick={()=>void downloadReport(step.id,(results[step.id] as { download_path: string }).download_path)} disabled={Boolean(downloading)}><Icon name="file"/> {downloading===step.id?'Preparing report…':reports.length>1?`Download ${step.params.title||step.id}`:'Download report'} <Icon name="arrow"/></button>):<strong>—</strong>}<small>Run {runId.slice(0,8)}</small>{downloadError&&<small className="download-error" role="alert">{downloadError}</small>}</article></div>
    <ResultExplorer key={runId} outputs={outputs} />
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
