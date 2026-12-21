import { useId, useState } from 'react'
import { defineMessages, t } from '../../core/i18n'
import type { CheckpointIssue } from '../../sim/checkpointIssue'
import type { RunRecording } from '../controller/recording'

const M = defineMessages('replayInspector', {
  inspect: 'Inspect simulation step', checking: 'Checking…', sample: 'Sample', verified: 'Step {step}',
  time: '{time} s',
  checkingHint: 'Reconstructing the nearest physics step and checking it against the recording.',
  unavailable: 'Showing recorded samples. A verified simulation step is unavailable here.',
  mismatch: 'The simulation differed from the recording at the {time} s checkpoint. Showing the recorded sample.',
  matched: 'Verified step {step}', branch: 'Branch', branchStep: 'Branch · Step {step}', fork: 'Create branch',
  forkHint: 'Continue in a separate simulation. Original run stays unchanged; later recorded inputs and external connections are excluded.',
  earlier: 'Previous physics step', later: 'Next physics step',
  branchHint: 'Branched at {time} s. Seeking or leaving replay discards this branch.',
  back: 'Back to recording', play: 'Play branch', pause: 'Pause branch', advance: 'Step',
  plc: 'Branch program', apply: 'Apply to branch', accepted: 'The branch is running this program.',
  rejected: 'This edit could not be applied. Keep the same I/O and variable layout.',
  failed: 'The branch stopped. Seek to a verified step to try again.',
  variable: 'Variable', recorded: 'Sample', value: 'Verified', empty: 'No PLC values at this step.',
  pin: 'Pin values', clear: 'Clear comparison', pinned: 'Step {step}', pinnedChip: 'Pinned #{step}',
  filter: 'Filter variables…', filterLabel: 'Filter variables',
  changedOnly: 'Changed ({count})',
  noMatch: 'No matching variables.',
  noChanges: 'No variables changed since step {step}.',
  programHint: 'Edits affect only the branch. Pause it to change the program.',
  more: 'Showing 64 of {total} variables. Filter to narrow down.',
})

const fallbackMessages = defineMessages('replayFallback', {
  script: 'Rewinding requires input replay because part {part} keeps private script state.',
  device: 'Rewinding requires input replay because device {part} cannot be copied.',
  plan: 'Rewinding requires input replay until the device layout is ready.',
  grip: 'Rewinding requires input replay because the gripper holds an object outside this assembly.',
  parcel: 'Rewinding requires input replay while deformable parcels are present.',
  region: 'Rewinding requires input replay because cargo spans multiple physics regions.',
  pilot: 'Rewinding requires input replay while the operator is in the scene.',
  controller: 'Rewinding requires input replay because the controller state cannot be copied.',
  input: 'Rewinding requires input replay after the {command} command.',
  layout: 'Rewinding requires input replay because the current physics layout cannot be copied.',
  solver: 'This physics solver uses input replay for rewinding.',
  recording: 'Rewinding requires input replay because the local recording is incomplete.',
  verification: 'The saved step could not be verified. The simulation replayed inputs from the start.',
} satisfies Record<CheckpointIssue['reason'], string>)

function valueKind(v: unknown): 'true' | 'false' | 'empty' | 'value' {
  if (v === undefined || v === null) return 'empty'
  if (v === true) return 'true'
  if (v === false) return 'false'
  return 'value'
}

function formatValue(v: unknown): string {
  return v === undefined || v === null ? '—' : String(v)
}

function Chevron({ back }: { back?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d={back ? 'M10 3.5 5.5 8 10 12.5' : 'M6 3.5 10.5 8 6 12.5'} />
  </svg>
}

export function ReplayInspector({ recording: r }: { recording: RunRecording }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState<{ step: number; values: Record<string, number | string | boolean | null> }>()
  const [filter, setFilter] = useState('')
  const [changedOnly, setChangedOnly] = useState(false)
  const review = r.review
  const { branch, state, busy } = review
  const label = branch ? t(M.branch) : review.checking ? t(M.checking)
    : state ? t(M.verified, { step: state.step }) : t(M.sample)
  const values = branch?.watch ?? review.variables
  const names = open && values ? Object.keys(values) : []
  const recorded = pinned?.values ?? (open && branch ? r.history.sample(r.time)?.watch : r.preview?.watch)
  const showCompare = Boolean(pinned) || (recorded != null && names.some(name => recorded[name] !== undefined))
  const changedCount = pinned
    ? names.reduce((n, name) => n + (Object.is(pinned.values[name], values?.[name]) ? 0 : 1), 0)
    : 0
  const query = filter.trim().toLowerCase()
  const visible = names.filter(name => {
    if (query && !name.toLowerCase().includes(query)) return false
    if (pinned && changedOnly && Object.is(pinned.values[name], values?.[name])) return false
    return true
  })
  return <>
    <button className="rec-inspect" data-verified={review.verified} data-branch={!!branch}
      popoverTarget={id} title={t(M.inspect)} aria-label={t(M.inspect)}>{label}</button>
    <div className="rec-details rec-inspector" popover="auto" id={id} role="dialog" aria-label={t(M.inspect)}
      onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}>
      {review.failed && <p className="rec-ins-alert" role="alert">{t(M.failed)}</p>}
      {review.checking && <p>{t(M.checkingHint)}</p>}
      {!review.checking && !state && <p>{review.divergedBy === undefined ? t(M.unavailable)
        : t(M.mismatch, { time: review.divergedBy.toFixed(3) })}</p>}
      {state && !review.failed && <>
        <header className="rec-ins-head" data-branch={!!branch}>
          <div className="rec-ins-title">
            <span className="rec-ins-dot" aria-hidden="true" />
            <strong>{branch ? t(M.branchStep, { step: branch.step }) : t(M.matched, { step: state.step })}</strong>
            <time>{t(M.time, { time: state.time.toFixed(3) })}</time>
          </div>
          {!branch && <div className="rec-ins-stepper">
            <button disabled={busy || (state.step - 1) / review.hz < r.history.start}
              title={t(M.earlier)} aria-label={t(M.earlier)}
              onClick={() => r.seek((state.step - 1) / review.hz)}><Chevron back /></button>
            <button disabled={busy || (state.step + 1) / review.hz > r.history.end}
              title={t(M.later)} aria-label={t(M.later)}
              onClick={() => r.seek((state.step + 1) / review.hz)}><Chevron /></button>
          </div>}
        </header>
        {branch ? <>
          <div className="rec-ins-branch" data-active="true">
            <p>{t(M.branchHint, { time: state.time.toFixed(3) })}</p>
            <div className="rec-actions">
              <button className={r.playing ? undefined : 'rec-ins-primary'} onClick={() => r.togglePlayback()}>{t(r.playing ? M.pause : M.play)}</button>
              <button disabled={busy || r.playing} onClick={() => review.step()}>{t(M.advance)}</button>
              <button onClick={() => r.seek(state.time)}>{t(M.back)}</button>
            </div>
          </div>
          {review.source !== undefined && <BranchProgram key={state.step} recording={r} source={review.source} />}
        </> : <>
          {review.fallback && <p className="rec-ins-note">{t(fallbackMessages[review.fallback.reason], {
            part: review.fallback.partId ?? '', command: review.fallback.input ?? '',
          })}</p>}
          <div className="rec-ins-branch">
            <p>{t(M.forkHint)}</p>
            <button className="rec-ins-primary" disabled={busy} onClick={() => review.fork()}>{t(M.fork)}</button>
          </div>
        </>}
        {names.length ? <section className="rec-ins-vars">
          <div className="rec-ins-bar">
            <input type="search" value={filter} onChange={e => setFilter(e.target.value)}
              placeholder={t(M.filter)} aria-label={t(M.filterLabel)} />
            {pinned ? <>
              <button className="rec-ins-chip" aria-pressed={changedOnly}
                onClick={() => setChangedOnly(c => !c)}>{t(M.changedOnly, { count: changedCount })}</button>
              <button className="rec-ins-chip" title={t(M.clear)}
                onClick={() => { setPinned(undefined); setChangedOnly(false) }}>{t(M.pinnedChip, { step: pinned.step })} ×</button>
            </> : <button disabled={busy || r.playing}
              onClick={() => setPinned({ step: branch?.step ?? state.step, values: values! })}>{t(M.pin)}</button>}
          </div>
          {visible.length ? <div className="rec-ins-table-wrap">
            <table className="rec-ins-table">
              <thead><tr>
                <th>{t(M.variable)}</th>
                {showCompare && <th className="rec-ins-num">{pinned ? t(M.pinned, { step: pinned.step }) : t(M.recorded)}</th>}
                <th className="rec-ins-num">{t(branch ? M.branch : M.value)}</th>
              </tr></thead>
              <tbody>{visible.slice(0, 64).map(name => {
                const current = values?.[name]
                const prev = recorded?.[name]
                const changed = Boolean(pinned) && !Object.is(prev, current)
                return <tr key={name} data-changed={changed}>
                  <td className="rec-ins-name" title={name}>{name}</td>
                  {showCompare && <td className="rec-ins-val" data-val={valueKind(prev)}>{formatValue(prev)}</td>}
                  <td className="rec-ins-val" data-val={valueKind(current)} data-changed={changed}>{formatValue(current)}</td>
                </tr>
              })}</tbody>
            </table>
          </div> : <p className="rec-ins-empty">{pinned && changedOnly && !query ? t(M.noChanges, { step: pinned.step }) : t(M.noMatch)}</p>}
          {visible.length > 64 && <p className="rec-ins-more">{t(M.more, { total: visible.length })}</p>}
        </section> : <p>{t(M.empty)}</p>}
      </>}
    </div>
  </>
}

function BranchProgram({ recording: r, source }: { recording: RunRecording; source: string }) {
  const [text, setText] = useState(source)
  const [submitted, setSubmitted] = useState(false)
  return <details>
    <summary>{t(M.plc)}</summary>
    <p>{t(M.programHint)}</p>
    <textarea aria-label={t(M.plc)} spellCheck={false} rows={10} value={text}
      disabled={r.playing || r.review.busy} onChange={e => { setSubmitted(false); setText(e.target.value) }} />
    <button disabled={r.playing || r.review.busy || source === text}
      onClick={() => { setSubmitted(true); r.review.edit(text) }}>{t(M.apply)}</button>
    {submitted && !r.review.busy && <p role="status">{t(r.review.rejected ? M.rejected : M.accepted)}</p>}
  </details>
}
