import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useRef, useState } from 'react';
import { call, clock, type KernelOutputs, type UiClient } from './ui-base.js';
import { slurmEndMs, timeLeft } from './slurm-time.js';
import { Icon } from './ui-icons.js';

export type ResourceSample = KernelOutputs['kernel.session.resources'];
export const formatMiB = (n: number) => !n ? '0 MiB' : (n >= 1024 ? (n / 1024).toFixed(1) + ' GiB' : n.toFixed(1) + ' MiB');
export const formatCores = (cpuPercent: number) => (cpuPercent / 100).toFixed(1) + uiText(" cores");
export const parseMetricCount = (value?: string) => value && /^\d+$/.test(value) ? Number(value) : null;
const clampPct = (ratio: number) => Math.max(0, Math.min(100, Number.isFinite(ratio) ? ratio * 100 : 0));

// Count locally from a single observation. A zero estimate cannot confirm job exit.
export function SlurmRemaining({ end, estimated = false }: { end: number; estimated?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= end) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [end]);
  const remaining = end - now;
  return <div><dt>{uiText("Remaining")}</dt><dd>
    <strong className={remaining <= 120000 ? 'nb-no-job' : undefined} style={{ fontVariantNumeric: 'tabular-nums' }}>{timeLeft(remaining)}</strong>
    <small> · {remaining <= 0 ? uiText("Check job status") : (estimated ? (uiText("Estimated end") + " ") : (uiText("Ends around") + " ")) + clock(end, true)}</small>
  </dd></div>;
}

// A single sample when the card becomes visible, then on request. Scrolling through
// sessions or running a cell should not put a scheduler on a polling loop.
export function SessionResources({ client, projectId, sessionId, hasClock, slurmCpus, slurmMemoryMiB, onSample }: {
  client: UiClient;
  projectId: string;
  sessionId: string;
  hasClock: boolean;
  slurmCpus?: number;
  slurmMemoryMiB?: number;
  onSample?: (sample: ResourceSample) => void;
}) {
  const [sample, setSample] = useState<ResourceSample>();
  const [problem, setProblem] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const section = useRef<HTMLElement>(null);
  const onSampleRef = useRef(onSample);
  onSampleRef.current = onSample;
  useEffect(() => {
    const abort = new AbortController();
    const read = () => {
      setLoading(true);
      setProblem('');
      call(client, 'kernel.session.resources', { projectId, sessionId }, abort.signal).then(result => {
        if (!abort.signal.aborted && result.sessionId === sessionId) {
          setSample(result);
          onSampleRef.current?.(result);
        }
      }, error => {
        if (!abort.signal.aborted) setProblem(error instanceof Error ? error.message : uiText("Could not read the remote process."));
      }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    };
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting) || abort.signal.aborted) return;
      observer.disconnect();
      read();
    });
    if (section.current) observer.observe(section.current);
    return () => { observer.disconnect(); abort.abort(); };
  }, [client, projectId, sessionId, refresh]);

  const end = sample?.slurm === 'job' && sample.jobState === 'RUNNING' ? slurmEndMs(Date.parse(sample.at), sample.elapsed, sample.timeLimit) : null;
  const memUsed = parseMetricCount(sample?.nodeMemAlloc), memTotal = parseMetricCount(sample?.nodeMemTotal);
  const cpuUsed = parseMetricCount(sample?.nodeCpuAlloc), cpuTotal = parseMetricCount(sample?.nodeCpuTotal);
  const rssMiB = sample?.rssBytes !== undefined ? sample.rssBytes / 1048576 : undefined;
  const rssCapMiB = slurmMemoryMiB ?? (memTotal ?? undefined);
  const rssPct = rssMiB !== undefined && rssCapMiB ? clampPct(rssMiB / rssCapMiB) : (rssMiB ? Math.min(100, Math.max(8, Math.log2(rssMiB + 1) * 7)) : 0);
  const cpuCap = slurmCpus ?? (cpuTotal ?? 1);
  const cpuPct = sample?.cpuPercent !== undefined ? clampPct((sample.cpuPercent / 100) / Math.max(1, cpuCap)) : 0;

  return <section className="nb-resources" ref={section} aria-label={uiText("Remote resources")}>
    <header className="nb-res-head">
      <strong>{uiText("Remote resources")}</strong>
      <span role="status">{loading ? uiText("Checking…") : sample && <>{problem ? (uiText("Last sample") + " ") : (uiText("Sampled") + " ")}<time dateTime={sample.at}>{new Date(sample.at).toLocaleTimeString()}</time></>}</span>
      <button type="button" className="text-button" disabled={loading} aria-label={uiText("Refresh remote resources")} title={uiText("Read the process and Slurm again")} onClick={() => setRefresh(n => n + 1)}><Icon name="refresh" size={13} />{uiText("Refresh")}</button>
    </header>
    {problem && <p className="nb-resource-error" role="alert">{problem}</p>}
    {sample && <>
      {sample.rssBytes !== undefined && <div className="nb-resource-usage" aria-label={uiText("Runner process usage")}>
        <div className="nb-res-meter" title={uiText("Resident memory of the runner process")}>
          <div className="nb-res-meter-top">
            <small>RSS</small>
            <strong>{formatMiB(rssMiB!)}</strong>
          </div>
          <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill mem" style={{ width: `${rssPct}%` }} /></span>
        </div>
        <div className="nb-res-meter" title={uiText("Process CPU over a short sample. One fully used core is 100%.")}>
          <div className="nb-res-meter-top">
            <small>CPU</small>
            <strong>{sample.cpuPercent}%</strong>
          </div>
          <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill cpu" style={{ width: `${cpuPct}%` }} /></span>
        </div>
        <div className="nb-res-meter" title={uiText("CPU time used by the runner since launch")}>
          <div className="nb-res-meter-top">
            <small>{uiText("CPU time")}</small>
            <strong>{sample.cpuSeconds} s</strong>
          </div>
          <span className="nb-res-meter-sub">{sample.threads !== undefined ? `${sample.threads} ${sample.threads === 1 ? 'thread' : 'threads'} · ` : ''}{sample.via === 'ssh' ? 'SSH' : 'Hoploom'}</span>
        </div>
      </div>}

      {((cpuUsed !== null && cpuTotal !== null && cpuTotal > 0) || (memUsed !== null && memTotal !== null && memTotal > 0)) && (
        <div className="nb-res-node-bars">
          {memUsed !== null && memTotal !== null && memTotal > 0 && (
            <div className="nb-res-meter">
              <div className="nb-res-meter-top">
                <small>{uiText("Node RAM")}</small>
                <strong>{formatMiB(memUsed)} / {formatMiB(memTotal)}</strong>
              </div>
              <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill mem" style={{ width: `${clampPct(memUsed / memTotal)}%` }} /></span>
            </div>
          )}
          {cpuUsed !== null && cpuTotal !== null && cpuTotal > 0 && (
            <div className="nb-res-meter">
              <div className="nb-res-meter-top">
                <small>{uiText("Node CPUs")}</small>
                <strong>{sample.nodeCpuAlloc} / {sample.nodeCpuTotal}</strong>
              </div>
              <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill cpu" style={{ width: `${clampPct(cpuUsed / cpuTotal)}%` }} /></span>
            </div>
          )}
        </div>
      )}

      <dl className="nb-proc-facts nb-res-facts">
        <div><dt>Slurm</dt><dd>
          {sample.slurm === 'unknown' ? uiText("Scheduler status unavailable")
            : sample.slurm === 'not-detected' ? <strong className="nb-no-job">{uiText("No Slurm allocation detected")}</strong>
            : <><strong>{sample.jobId ? (uiText("Job") + " ") + sample.jobId : uiText("Job")}</strong> · {sample.jobState ?? uiText("state unknown")}{sample.partition && ' · ' + sample.partition}</>}
        </dd></div>
        {sample.slurm === 'unverified' && <div><dt>{uiText("Allocation")}</dt><dd>{uiText("Could not verify job details")}</dd></div>}
        {sample.slurm === 'job' && <>
          <div><dt>{uiText("Job nodes")}</dt><dd>{sample.nodes ?? uiText("Not reported")}</dd></div>
          <div><dt>{uiText("Requested")}</dt><dd>{sample.requested ?? uiText("Not reported")}</dd></div>
          <div><dt>{uiText("Allocated")}</dt><dd>{sample.allocated ?? (sample.jobCpus ? sample.jobCpus + ' CPUs' : uiText("Not reported"))}</dd></div>
          {sample.tres && !sample.allocated && <div><dt>{uiText("Job TRES")}</dt><dd>{sample.tres}</dd></div>}
          {!hasClock && end !== null && <SlurmRemaining end={end} />}
          <div><dt>{uiText("Elapsed")}</dt><dd>{sample.elapsed ?? uiText("Unknown")}{sample.timeLimit && ' / ' + sample.timeLimit}</dd></div>
          <div><dt>{uiText("Job steps")}</dt><dd>{sample.steps ?? uiText("Accounting unavailable")}</dd></div>
        </>}
        {(sample.nodeState || sample.controller || sample.jobId) && <div><dt>{uiText("Node")}</dt><dd>{sample.nodeState ?? uiText("State unknown")}{sample.controller && (" " + uiText("· Slurm controller") + " ") + sample.controller}{sample.nodeLoad && <small> {uiText("· load")} {sample.nodeLoad}</small>}</dd></div>}
      </dl>
    </>}
  </section>;
}
