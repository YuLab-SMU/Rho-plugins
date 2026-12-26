import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import type { SessionObservation } from './session-observation.js';

/** Agent-owned interpretation; the application supplies navigation and layout. */
export function SessionProgress({ observation }: { observation: SessionObservation }) {
  const { plan, usage, info } = observation;
  return <div className="session-progress">
    {info?.title && <p className="session-title">{info.title}</p>}
    {plan && <div className="session-plan">
      <p className="session-caption">{uiText("Agent plan ·")} {new Date(plan.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}{plan.origin === 'history' ? (" " + uiText("· loaded history")) : ''}</p>
      {plan.entries.length ? <ol>{plan.entries.map((e, i) => <li key={i} data-status={e.status}><span aria-label={e.status.replace('_', ' ')}>{e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '◉' : '○'}</span><span>{e.content}</span></li>)}</ol> : <p>{uiText("No entries in the latest plan.")}</p>}
      {plan.omitted > 0 && <p>{plan.omitted} {uiText("plan entries were not kept.")}</p>}
    </div>}
    {usage && <p className="session-usage">{uiText("Context:")} {usage.used.toLocaleString()} / {usage.size.toLocaleString()} {uiText("tokens")}{usage.cost ? ` · ${usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${usage.cost.currency}` : ''}{usage.origin === 'history' ? (" " + uiText("· loaded history")) : ''}</p>}
    <details className="session-basis"><summary>{uiText("Observation details")}</summary>
      <p>{observation.connected ? uiText("Connected. Session updates remain visible between messages.") : uiText("Disconnected. Retained observations are shown; no message is sent by reading this view.")}</p>
      <p>{uiText("Plans and tool outcomes are Agent reports. File observations and managed run results are checked separately.")}</p>
      <p>{observation.updates} {uiText("updates observed ·")} {observation.historyUpdates} {uiText("from loaded history ·")} {observation.omitted} {uiText("items cut or omitted ·")} {observation.unrepresented} {uiText("updates without a display here.")}</p>
      <p>{uiText("Reasoning and raw tool content are not retained. Mode, command, configuration, notice and compaction updates have no display here.")}</p>
    </details>
  </div>;
}
