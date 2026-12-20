import { useEffect, useRef, useState } from 'react';
import { call, clock, type KernelOutputs, type UiClient } from './ui-base.js';
import { slurmEndMs, timeLeft } from './slurm-time.js';
import { Icon } from './ui-icons.js';

type Sample = KernelOutputs['kernel.session.resources'];
const mib = (n: number) => !n ? '0' : (n >= 1024 ? (n / 1024).toFixed(1) + ' GiB' : n.toFixed(1) + ' MiB');
const count = (value?: string) => value && /^\d+$/.test(value) ? Number(value) : null;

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
  return <div><dt>Remaining</dt><dd>
    <strong className={remaining <= 120000 ? 'nb-no-job' : undefined} style={{ fontVariantNumeric: 'tabular-nums' }}>{timeLeft(remaining)}</strong>
    <small> · {remaining <= 0 ? 'Check job status' : (estimated ? 'Estimated end ' : 'Ends around ') + clock(end, true)}</small>
  </dd></div>;
}

// A single sample when the card becomes visible, then on request. Scrolling through
// sessions or running a cell should not put a scheduler on a polling loop.
export function SessionResources({ client, projectId, sessionId, hasClock }: { client: UiClient; projectId: string; sessionId: string; hasClock: boolean }) {
  const [sample, setSample] = useState<Sample>();
  const [problem, setProblem] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    const read = () => {
      setLoading(true);
      setProblem('');
      call(client, 'kernel.session.resources', { projectId, sessionId }, abort.signal).then(result => {
        if (!abort.signal.aborted && result.sessionId === sessionId) setSample(result);
      }, error => {
        if (!abort.signal.aborted) setProblem(error instanceof Error ? error.message : 'Could not read the remote process.');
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
  const used = count(sample?.nodeMemAlloc), total = count(sample?.nodeMemTotal);
  return <section className="nb-resources" ref={section} aria-label="Remote resources">
    <header><strong>Remote resources</strong>
      <span role="status">{loading ? 'Checking…' : sample && <>{problem ? 'Last sample ' : 'Sampled '}<time dateTime={sample.at}>{new Date(sample.at).toLocaleTimeString()}</time></>}</span>
      <button className="text-button" disabled={loading} aria-label="Refresh remote resources" title="Read the process and Slurm again" onClick={() => setRefresh(n => n + 1)}><Icon name="refresh" size={14} />Refresh</button>
    </header>
    {problem && <p className="nb-resource-error" role="alert">{problem}</p>}
    {sample && <>
      {sample.rssBytes !== undefined && <div className="nb-resource-usage" aria-label="Runner process usage">
        <span title="Process CPU over a short sample. One fully used core is 100%."><small>CPU</small>{sample.cpuPercent}%</span>
        <span title="Resident memory of the runner process"><small>RSS</small>{mib(sample.rssBytes / 1048576)}</span>
        <span title="CPU time used by the runner since launch"><small>CPU time</small>{sample.cpuSeconds} s</span>
      </div>}
      <dl className="nb-proc-facts">
        {sample.threads !== undefined && <div><dt>Runner</dt><dd>{sample.threads} {sample.threads === 1 ? 'thread' : 'threads'} <small>· {sample.via === 'ssh' ? 'SSH' : 'Hoploom'}</small></dd></div>}
        <div><dt>Slurm</dt><dd>
          {sample.slurm === 'unknown' ? 'Scheduler status unavailable'
            : sample.slurm === 'not-detected' ? <strong className="nb-no-job">No Slurm allocation detected</strong>
            : <><strong>{sample.jobId ? 'Job ' + sample.jobId : 'Job'}</strong> · {sample.jobState ?? 'state unknown'}{sample.partition && ' · ' + sample.partition}</>}
        </dd></div>
        {sample.slurm === 'unverified' && <div><dt>Allocation</dt><dd>Could not verify job details</dd></div>}
        {sample.slurm === 'job' && <>
          <div><dt>Job nodes</dt><dd>{sample.nodes ?? 'Not reported'}</dd></div>
          <div><dt>Requested</dt><dd>{sample.requested ?? 'Not reported'}</dd></div>
          <div><dt>Allocated</dt><dd>{sample.allocated ?? (sample.jobCpus ? sample.jobCpus + ' CPUs' : 'Not reported')}</dd></div>
          {sample.tres && !sample.allocated && <div><dt>Job TRES</dt><dd>{sample.tres}</dd></div>}
          {!hasClock && end !== null && <SlurmRemaining end={end} />}
          <div><dt>Elapsed</dt><dd>{sample.elapsed ?? 'Unknown'}{sample.timeLimit && ' / ' + sample.timeLimit}</dd></div>
          <div><dt>Job steps</dt><dd>{sample.steps ?? 'Accounting unavailable'}</dd></div>
        </>}
        {(sample.nodeState || sample.controller || sample.jobId) && <div><dt>Node</dt><dd>{sample.nodeState ?? 'State unknown'}{sample.controller && ' · Slurm controller ' + sample.controller}{sample.nodeLoad && <small> · load {sample.nodeLoad}</small>}</dd></div>}
        {sample.nodeCpuAlloc && sample.nodeCpuTotal && <div><dt>Node CPUs</dt><dd>{sample.nodeCpuAlloc} / {sample.nodeCpuTotal} <small>allocated across all jobs</small></dd></div>}
        {used !== null && total !== null && <div><dt>Node RAM</dt><dd>{mib(used)} / {mib(total)} <small>allocated across all jobs</small></dd></div>}
      </dl>
    </>}
  </section>;
}
