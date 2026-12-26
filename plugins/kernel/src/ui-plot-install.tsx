import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { createContext, useContext, useState } from 'react';
import { call, type KernelOutputs, type UiClient } from './ui-base.js';
import { plotInstallRequest, plotPackages } from './plot-install.js';

type Read = KernelOutputs['kernel.read'];
export const PlotSessions = createContext<Read | null>(null);

export function PlotIssue({ client, projectId, cell, problem }: {
  client: UiClient; projectId: string; cell: Read['cells'][number]; problem: string;
}) {
  const read = useContext(PlotSessions);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const packages = plotPackages(cell.language, problem);
  if (!packages.length) return <p className="nb-note">{uiText("Static plot.")} {problem}</p>;
  const names = packages.join(', ');
  const session = read?.sessions.find(s => s.sessionId === cell.sessionId && s.language === 'r');
  const install = session && read && plotInstallRequest(session, packages, read.cells);
  if (!session || !install) return <p className="nb-note">{uiText("Static plot. R could not load")} {names} {uiText("when this was drawn. Draw it again in an R session with the required packages.")}</p>;

  const { last, input } = install;
  const busy = sending || last?.state === 'queued' || last?.state === 'running';
  const ready = last?.state === 'done' && last.number > cell.number;
  const uncertain = last?.state === 'unknown';
  const failed = last && !busy && !uncertain && last.state !== 'done';
  const target = session.place?.label ?? uiText("this computer");
  const submit = async () => {
    setSending(true);
    setError('');
    try {
      // A tab can be stale. Never offer to start a new runtime from an old plot.
      const fresh = await call(client, 'kernel.read', { projectId, cellId: cell.cellId });
      const active = fresh.sessions.find(s => s.sessionId === cell.sessionId);
      if (!fresh.cells.some(c => c.sessionId === cell.sessionId && c.cellId === cell.cellId)
        || active?.state !== 'idle' || active.pid !== session.pid || active.notebook !== session.notebook
        || active.place?.placeId !== session.place?.placeId) throw new Error(uiText("The original R session is no longer idle. Check Sessions before retrying."));
      await call(client, 'kernel.run', { projectId, ...input });
    } catch (e) {
      setError(e instanceof Error ? e.message : uiText("Could not reach the R session."));
    } finally {
      setSending(false);
    }
  };
  return <div className="nb-plot-issue" role="status">
    <span>{ready ? uiText("{0} ready. Run the plotting command again to select points.", names)
      : uncertain ? uiText("Check the installation of {0} in R. Its outcome is unknown.", names)
      : failed ? uiText("Could not verify {0}. Check the installation cell on {1}.", names, target)
      : uiText("Static plot. R needs {0} on {1}.", names, target)}</span>
    {!ready && !uncertain && <button type="button" className="text-button" disabled={busy || session.state !== 'idle'}
      title={session.state !== 'idle' && !busy ? uiText("Wait for R to be idle") : uiText("Install {0} from CRAN in your personal R library on {1}", names, target)}
      onClick={() => void submit()}>{busy ? uiText("Installing…") : failed ? uiText("Retry installation") : uiText("Install {0}", names)}</button>}
    {error && !busy && !ready && <span role="alert">{error}</span>}
  </div>;
}
