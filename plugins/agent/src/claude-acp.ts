import { AcpConversation, type AcpConversationOptions } from './acp-conversation.js';
import { acpCommand, acpEnvironment } from './acp-command.js';
export interface ClaudeAcpOptions extends Omit<AcpConversationOptions, 'command' | 'sessionMeta'> {
  claude?: string; command?: AcpConversationOptions['command'];
  allowedTools?: string[]; disallowedTools?: string[]; settingSources?: Array<'user' | 'project' | 'local'>;
  // Local Claude Code plugin directories (writeClaudePlugin) loaded into the session.
  plugins?: string[];
}
// Interactive CLI/TUI-only built-in tools that have no ACP/Rho integration and add ~49 KB
// (~13k tokens/turn) to every request when ENABLE_TOOL_SEARCH=auto disables deferral on 1M models.
export const defaultClaudeDisallowedTools = [
  'DesignSync', 'Monitor', 'SendMessage',
  'CronCreate', 'CronDelete', 'CronList',
  'EnterWorktree', 'ExitWorktree',
  'EnterPlanMode', 'ExitPlanMode',
  'ScheduleWakeup',
] as const;
export class ClaudeAcpConversation extends AcpConversation {
  constructor(o: ClaudeAcpOptions) {
    const defaultRhoTools = [
      'rho_index', 'rho_resolve', 'rho_call', 'rho_read',
      ...(process.env.RHO_DISABLE_WORK_GRAPH === '1' ? [] : ['rho_graph_read']),
      ...(process.env.RHO_DISABLE_VISUAL_LENS === '1' ? [] : ['rho_visual_read']),
      ...(process.env.RHO_DISABLE_KERNEL_TOOL === '1' ? [] : ['rho_kernel_run']),
    ];
    const disallowedTools = process.env.RHO_CLAUDE_KEEP_ALL_TOOLS === '1'
      ? (o.disallowedTools ?? [])
      : [...new Set([...defaultClaudeDisallowedTools, ...(o.disallowedTools ?? [])])];
    super({ ...o, supportsSessionSystemPrompt: o.supportsSessionSystemPrompt ?? true, command: o.command ?? acpCommand('claude'), ...(o.command ? {} : { client: 'claude' as const }),
      // Default ENABLE_TOOL_SEARCH=auto so Rho's compact progressive gateway pins cleanly in the
      // Turn-1 prefix cache without mid-run ToolSearch cache busts, while disallowedTools keeps
      // unused CLI-TUI schemas (~49 KB) out of every turn and CLAUDE_CODE_ENABLE_TODO_TOOLS stays
      // opt-in (avoiding ~9.3 KB schema tax and redundant todo turns on short sessions).
      env: acpEnvironment('claude', { ENABLE_TOOL_SEARCH: 'auto', ...process.env, ...o.env }, o.claude),
      sessionMeta: { claudeCode: { options: { ...(o.limits.maxAgentTurns !== undefined ? { maxTurns: o.limits.maxAgentTurns } : {}), promptSuggestions: false,
        ...(o.model ? { model: o.model } : {}), ...(o.settingSources ? { settingSources: o.settingSources } : {}),
        ...(o.plugins?.length ? { plugins: o.plugins.map(p => ({ type: 'local', path: p, skipMcpDiscovery: true })) } : {}),
        ...(disallowedTools.length ? { disallowedTools } : {}),
        allowedTools: [...new Set([...defaultRhoTools.map(x => 'mcp__rho__' + x), ...(o.allowedTools ?? [])])]
      } } }
    });
  }
}
