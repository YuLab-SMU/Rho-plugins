import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface McpProbeOptions {
  url: string;
  headers: Record<string, string>;
  transport: 'http' | 'sse';
  timeoutMs: number;
  maxResponseBytes: number;
  maxTools: number;
}

export interface McpProbeResult {
  ok: boolean;
  transport: 'http' | 'sse';
  status?: number;
  protocolVersion?: string;
  serverInfo?: { name: string; version: string };
  toolCount?: number;
  tools?: { name: string; description?: string }[];
  note?: string;
  error?: string;
}

// A one-shot probe owns no background event subscription and performs no tool calls.
// The SDK handles initialization, notification, negotiated headers and JSON/SSE framing.
export async function probeHttpMcp(options: McpProbeOptions): Promise<McpProbeResult> {
  const { url, headers, timeoutMs, maxResponseBytes, maxTools } = options;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = new AbortController();
  const signal = AbortSignal.any([deadline, stop.signal]);
  let exceeded = false;
  let status: number | undefined;
  const client = new Client({ name: 'rho-mcp-probe', version: '1.0.0' });
  const failure = () => exceeded ? 'MCP response exceeded the byte limit.'
    : deadline.aborted ? 'MCP probe timed out.' : undefined;
  try {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
      fetch: async (input, init) => {
        // Decline the optional passive GET after a 202 response. Only the explicit
        // legacy reachability check below needs a GET.
        if (init?.method === 'GET') return new Response(null, { status: 405 });
        const response = await fetch(input, { ...init, redirect: 'error', signal });
        status = response.status;
        if (!response.body) return response;
        let bytes = 0;
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, writer) {
            bytes += chunk.byteLength;
            if (bytes > maxResponseBytes) {
              exceeded = true;
              stop.abort();
              throw new Error('MCP response exceeded the byte limit.');
            }
            writer.enqueue(chunk);
          },
        }));
        return new Response(body, { status, headers: response.headers });
      },
    });
    await client.connect(transport, { signal, timeout: timeoutMs });
    const info = client.getServerVersion();
    const result: McpProbeResult = {
      ok: true, transport: options.transport, status, protocolVersion: transport.protocolVersion,
      ...(info ? { serverInfo: { name: info.name, version: info.version } } : {}),
    };
    if (!client.getServerCapabilities()?.tools) {
      return { ...result, note: 'Initialized. The server did not advertise tools.' };
    }
    try {
      const page = await client.listTools({}, { signal, timeout: timeoutMs });
      const tools = page.tools.slice(0, maxTools).map(({ name, description }) => ({
        name, ...(description?.trim() ? { description: description.trim().slice(0, 180) } : {}),
      }));
      return page.nextCursor !== undefined || page.tools.length > tools.length
        ? { ...result, tools, note: 'Only part of the tool list is shown.' }
        : { ...result, tools, toolCount: tools.length };
    } catch {
      return { ...result, note: 'Initialized. ' + (failure() ?? 'Could not list tools.') };
    }
  } catch {
    // Legacy SSE endpoints can be reachable without a Streamable HTTP handshake.
    if (!signal.aborted && (status === 405 || options.transport === 'sse')) {
      try {
        const response = await fetch(url, { headers: { ...headers, accept: 'text/event-stream' }, redirect: 'error', signal });
        await response.body?.cancel();
        if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
          return { ok: true, transport: 'sse', status: response.status, note: 'SSE endpoint reachable. MCP initialization was not verified.' };
        }
      } catch { /* report the original handshake failure */ }
    }
    return { ok: false, transport: options.transport, status,
      error: failure() ?? (status && status >= 400 ? 'HTTP ' + status : 'MCP initialization failed.') };
  } finally {
    stop.abort();
    await client.close().catch(() => {});
  }
}
