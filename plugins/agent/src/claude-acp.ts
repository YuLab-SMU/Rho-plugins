import { AcpConversation, type AcpConversationOptions } from './acp-conversation.js';
import { acpCommand, acpEnvironment } from './acp-command.js';
export interface ClaudeAcpOptions extends Omit<AcpConversationOptions, 'command' | 'sessionMeta'> {
  claude?: string; command?: AcpConversationOptions['command'];
  allowedTools?: string[]; settingSources?: Array<'user' | 'project' | 'local'>;
  // Local Claude Code plugin directories (writeClaudePlugin) loaded into the session.
  plugins?: string[];
}
export class ClaudeAcpConversation extends AcpConversation {
  constructor(o: ClaudeAcpOptions) {
    const defaultRhoTools = [
      'rho_index', 'rho_resolve', 'rho_call', 'rho_read',
      ...(process.env.RHO_DISABLE_WORK_GRAPH === '1' ? [] : ['rho_graph_read']),
      ...(process.env.RHO_DISABLE_VISUAL_LENS === '1' ? [] : ['rho_visual_read']),
    ];
    super({ ...o, command: o.command ?? acpCommand('claude'), ...(o.command ? {} : { client: 'claude' as const }),
      // Expose native task tools on custom models; default ENABLE_TOOL_SEARCH=auto so Rho's compact 3 KB
      // progressive gateway pins cleanly in the Turn-1 prefix cache without mid-run ToolSearch cache busts,
      // while still respecting explicit user overrides and deferring large external MCP toolsets.
      env: acpEnvironment('claude', { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', ENABLE_TOOL_SEARCH: 'auto', ...process.env, ...o.env }, o.claude),
      sessionMeta: { claudeCode: { options: { ...(o.limits.maxAgentTurns !== undefined ? { maxTurns: o.limits.maxAgentTurns } : {}), promptSuggestions: false,
        ...(o.model ? { model: o.model } : {}), ...(o.settingSources ? { settingSources: o.settingSources } : {}),
        ...(o.plugins?.length ? { plugins: o.plugins.map(p => ({ type: 'local', path: p, skipMcpDiscovery: true })) } : {}),
        allowedTools: [...new Set([...defaultRhoTools.map(x => 'mcp__rho__' + x), ...(o.allowedTools ?? [])])]
      } } }
    });
  }
}
