// The table view's own styles, written against Rho's design tokens and injected once per document.
const styles = `/* Rho table view: crisp data density, aligned toolbar controls, subtle scroll depth cue. */
.rho-table {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  font-family: var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
}

/* Single compact toolbar seamlessly aligned with the grid header. */
.rho-table-bar {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-height: 36px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--color-divider, #edf0ee);
  background: var(--color-surface, #ffffff);
  font-size: 12px;
  color: var(--color-muted, #596560);
}

.rho-table-meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.rho-table-count {
  font-variant-numeric: tabular-nums;
  color: var(--color-muted, #596560);
  white-space: nowrap;
}

.rho-table-count strong {
  font-weight: 600;
  color: var(--color-ink, #202927);
}

.rho-table-jump-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.rho-table-count-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 2px 7px;
  margin-left: -7px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted, #596560);
  font: inherit;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}

.rho-table-count-btn:hover,
.rho-table-count-btn[aria-expanded="true"] {
  background: var(--color-hover, #eef2ef);
  color: var(--color-ink, #202927);
}

.rho-table-count-btn strong {
  font-weight: 600;
  color: var(--color-ink, #202927);
}

.rho-table-count-caret {
  margin-left: 1px;
  font-size: 10px;
  color: var(--color-meta, #68736f);
  opacity: 0.7;
}

.rho-table-jump-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 32;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 224px;
  padding: 10px 12px;
  border: 1px solid var(--color-hairline, #e1e6e3);
  border-radius: 10px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  box-shadow: 0 14px 36px rgba(20, 30, 25, 0.16);
}

.rho-table-jump-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.rho-table-jump-row input {
  flex: 1;
  min-width: 0;
  min-height: 30px;
  padding: 4px 8px;
  border: 1px solid var(--color-control-border, #cbd3ce);
  border-radius: 7px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  font: inherit;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}

.rho-table-jump-row input:focus {
  outline: none;
  border-color: var(--color-accent, #1e6b52);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent, #1e6b52) 18%, transparent);
}

.rho-table-jump-quick {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.rho-table-sel {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.rho-table-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-height: 26px;
  padding: 2px 6px 2px 9px;
  border: 1px solid color-mix(in srgb, var(--color-accent, #1e6b52) 28%, var(--color-hairline, #e1e6e3));
  border-radius: 999px;
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
  font-size: 12px;
  font-weight: 500;
}

.rho-table-chip-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rho-table-chip-clear {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.rho-table-chip-clear:hover {
  background: color-mix(in srgb, var(--color-accent, #1e6b52) 16%, transparent);
}

.rho-table-actions {
  order: 1;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.rho-table-bar .rho-table-actions {
  margin-left: auto;
}

@container (max-width: 560px) {
  .rho-table-actions .rho-table-density-btn > span {
    display: none;
  }
  .rho-table-actions .rho-table-density-btn {
    padding: 2px 6px;
  }
}

.rho-table-clear-icon {
  display: none;
}

@container (max-width: 480px) {
  .rho-table-meta {
    gap: 5px;
  }
  .rho-table-scope button {
    padding: 1px 6px;
    font-size: 11px;
  }
  .rho-table-ask-extra {
    display: none;
  }
  .rho-table-ask-btn {
    padding: 2px 7px;
  }
  .rho-table-clear-text {
    display: none;
  }
  .rho-table-clear-icon {
    display: inline;
    font-size: 14px;
    line-height: 1;
  }
  .rho-table-clear-btn {
    padding: 2px 5px;
  }
}

@container (max-width: 445px) {
  .rho-table-actions {
    gap: 3px;
  }
  .rho-table-actions .rho-table-btn > span {
    display: none;
  }
  .rho-table-actions .rho-table-btn {
    padding: 2px 5px;
  }
}

.rho-table-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 26px;
  padding: 2px 7px;
  border: 1px solid var(--color-control-border, #cbd3ce);
  border-radius: 6px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

.rho-table-btn:hover:not(:disabled) {
  background: var(--color-hover, #eef2ef);
  border-color: var(--color-hairline-strong, #bcc8c1);
}

.rho-table-btn:active:not(:disabled) {
  background: var(--color-pressed, #d5e4dc);
}

.rho-table-btn.active {
  border-color: var(--color-accent, #1e6b52);
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
}

.rho-table-btn.primary {
  border-color: var(--color-accent, #1e6b52);
  background: var(--color-accent, #1e6b52);
  color: #ffffff;
}

.rho-table-btn.primary:hover:not(:disabled) {
  border-color: var(--color-accent-hover, #17553f);
  background: var(--color-accent-hover, #17553f);
}

.rho-table-btn.quiet {
  border-color: transparent;
  background: transparent;
  color: var(--color-muted, #596560);
  padding: 3px 8px;
}

.rho-table-btn.quiet:hover:not(:disabled) {
  background: var(--color-hover, #eef2ef);
  border-color: transparent;
  color: var(--color-ink, #202927);
}

.rho-table-density {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--color-well, #f3f5f5);
}

.rho-table-density button {
  min-height: 22px;
  padding: 1px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-muted, #596560);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
}

.rho-table-density button:hover {
  color: var(--color-ink, #202927);
}

.rho-table-density button[aria-pressed="true"] {
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(20, 30, 25, 0.1);
}

/* Floating popovers: never push the data grid down or crush selects in narrow panes. */
.rho-table-filter-wrap,
.rho-table-cols-wrap {
  position: relative;
}

.rho-table-cols-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 32;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(308px, calc(100vw - 32px));
  max-height: min(400px, 68vh);
  padding: 10px;
  border: 1px solid var(--color-hairline, #e1e6e3);
  border-radius: 10px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  box-shadow: 0 14px 36px rgba(20, 30, 25, 0.16);
}

.rho-table-cols-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-ink, #202927);
}

.rho-table-cols-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.rho-table-cols-link {
  min-height: 22px;
  padding: 1px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-accent-strong, #164e3c);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.rho-table-cols-link:hover {
  background: var(--color-hover, #eef2ef);
}

.rho-table-cols-search {
  width: 100%;
  min-width: 0;
  min-height: 30px;
  padding: 4px 9px;
  border: 1px solid var(--color-control-border, #cbd3ce);
  border-radius: 7px;
  background: var(--color-well, #f3f5f5);
  color: var(--color-ink, #202927);
  font: inherit;
  font-size: 12.5px;
}

.rho-table-cols-search:focus {
  outline: none;
  background: var(--color-surface, #ffffff);
  border-color: var(--color-accent, #1e6b52);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent, #1e6b52) 18%, transparent);
}

.rho-table-cols-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow-y: auto;
  overscroll-behavior: contain;
  min-height: 0;
  scrollbar-width: thin;
}

.rho-table-col-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 4px;
  border-radius: 6px;
}

.rho-table-col-row:hover {
  background: var(--color-hover, #eef2ef);
}

.rho-table-col-row input[type="checkbox"] {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 0 2px;
  accent-color: var(--color-accent, #1e6b52);
  cursor: pointer;
}

.rho-table-col-jump {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  min-height: 26px;
  padding: 2px 4px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-ink, #202927);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.rho-table-col-jump.hidden {
  color: var(--color-meta, #68736f);
}

.rho-table-col-jump > span:first-child {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rho-table-col-badge {
  flex: none;
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 10px;
  color: var(--color-meta, #68736f);
}

.rho-table-col-pin {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-meta, #68736f);
  opacity: 0.55;
  cursor: pointer;
}

.rho-table-col-row:hover .rho-table-col-pin,
.rho-table-col-pin.on {
  opacity: 1;
}

.rho-table-col-pin:hover {
  background: var(--color-pressed, #d5e4dc);
  color: var(--color-ink, #202927);
}

.rho-table-col-pin.on {
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
}

.rho-table-cols-empty {
  padding: 12px 6px;
  text-align: center;
  font-size: 12px;
  color: var(--color-meta, #68736f);
}

.rho-table-filter-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(300px, calc(100vw - 32px));
  padding: 12px;
  border: 1px solid var(--color-hairline, #e1e6e3);
  border-radius: 10px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  box-shadow: 0 14px 36px rgba(20, 30, 25, 0.16);
}

.rho-table-filter-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-ink, #202927);
}

.rho-table-filter-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--color-meta, #68736f);
}

.rho-table-filter-field select,
.rho-table-filter-field input {
  width: 100%;
  min-width: 0;
  min-height: 32px;
  padding: 5px 9px;
  border: 1px solid var(--color-control-border, #cbd3ce);
  border-radius: 7px;
  background: var(--color-surface, #ffffff);
  color: var(--color-ink, #202927);
  font: inherit;
  font-size: 12.5px;
  font-weight: 400;
}

.rho-table-filter-field select:focus,
.rho-table-filter-field input:focus {
  outline: none;
  border-color: var(--color-accent, #1e6b52);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent, #1e6b52) 18%, transparent);
}

.rho-table-filter-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  padding-top: 2px;
}

.rho-table-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-divider, #edf0ee);
  background: color-mix(in srgb, var(--color-failed, #b13f38) 8%, var(--color-surface, #ffffff));
  color: var(--color-failed, #b13f38);
  font-size: 12.5px;
}

.rho-table-unavailable {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 20px 24px;
  max-width: 520px;
  color: var(--color-ink, #1f2328);
  font-size: 13px;
}
.rho-table-unavailable-msg {
  margin: 0;
  color: var(--color-meta, #68736f);
  line-height: 1.55;
}
.rho-table-unavailable-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.rho-table-unavailable-details {
  font-size: 12px;
  color: var(--color-meta, #68736f);
}
.rho-table-unavailable-details summary {
  cursor: pointer;
  user-select: none;
}
.rho-table-unavailable-details dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 12px;
  margin: 8px 0 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--color-well, #f3f5f5);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
}
.rho-table-unavailable-details dt { opacity: 0.75; }
.rho-table-unavailable-details dd { margin: 0; word-break: break-all; }

.rho-table-status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--color-divider, #edf0ee);
  background: var(--color-well, #f3f5f5);
  color: var(--color-meta, #68736f);
  font-size: 12px;
}

/* Grid stage + crisp right-edge scroll depth indicator (replaces maskImage text fade). */
.rho-table-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}

.rho-table-stage.has-more::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 14px;
  pointer-events: none;
  z-index: 3;
  background: linear-gradient(to left, rgba(32, 41, 39, 0.085), transparent);
}

.rho-table-stage.has-left-scroll .ag-header-cell-last-left-pinned,
.rho-table-stage.has-left-scroll .ag-cell-last-left-pinned,
.rho-table-stage.has-left-scroll .ag-pinned-left-header,
.rho-table-stage.has-left-scroll .ag-pinned-left-cols-container {
  border-right: 1px solid var(--color-hairline-strong, #bcc8c1) !important;
  box-shadow: 4px 0 10px -4px rgba(32, 41, 39, 0.16);
}

.rho-table-stage.has-left-scroll .ag-header-cell-last-left-pinned {
  z-index: 4;
}

.rho-table-stage.has-left-scroll .ag-cell-last-left-pinned {
  z-index: 2;
}

.rho-table-stage .rho-th-flash {
  background: var(--color-accent-soft, #e5f1e9) !important;
  color: var(--color-accent-strong, #164e3c) !important;
  transition: background 0.35s ease;
}

.rho-table-skel {
  display: inline-block;
  width: 68%;
  max-width: 110px;
  height: 10px;
  border-radius: 4px;
  background: var(--color-well, #f3f5f5);
}

/* Header visual hierarchy: sharp bottom rule, subtle inline type badges and key tag. */
.rho-table-stage .ag-header {
  border-bottom: 1px solid var(--color-hairline-strong, #bcc8c1);
}

.rho-table-stage .ag-header-cell-text {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  letter-spacing: -0.005em;
}

.rho-table-stage .rho-th-number .ag-header-cell-text::before,
.rho-table-stage .rho-th-boolean .ag-header-cell-text::before {
  flex: none;
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 10px;
  font-weight: 500;
  color: var(--color-meta, #68736f);
  opacity: 0.78;
}

.rho-table-stage .rho-th-number .ag-header-cell-text::before { content: '#'; }
.rho-table-stage .rho-th-boolean .ag-header-cell-text::before { content: 'T/F'; }

.rho-table-stage .rho-th-key .ag-header-cell-text::after {
  content: 'key';
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
  font-family: var(--font-ui, sans-serif);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
}

/* Body cells: crisp tabular mono numbers, clean truncation, distinct selected row accent. */
.rho-table-stage .ag-cell {
  display: flex;
  align-items: center;
  font-variant-numeric: tabular-nums;
}

.rho-table-stage .ag-right-aligned-cell {
  justify-content: flex-end;
}

.rho-table-num {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.rho-table-bool {
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 12px;
  color: var(--color-muted, #596560);
}

.rho-table-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rho-table-empty {
  font-style: italic;
  color: var(--color-meta, #68736f);
  opacity: 0.72;
}

.rho-table-stage .ag-row-selected {
  box-shadow: inset 3px 0 0 var(--color-accent, #1e6b52);
}

.rho-table.is-agent-sel .rho-table-stage .ag-row-selected,
.rho-table-stage .rho-row-fig-agent {
  background: color-mix(in srgb, var(--color-amber-soft, #fdf3de) 65%, var(--color-surface, #ffffff)) !important;
  box-shadow: inset 3px 0 0 var(--color-amber-text, #9c5b10);
}

.rho-table-stage .rho-row-fig-linked {
  background: color-mix(in srgb, var(--color-selected, #e2eee7) 65%, var(--color-surface, #ffffff)) !important;
  box-shadow: inset 3px 0 0 var(--color-accent, #1e6b52);
}

/* Segmented Selected | All scope pill in figure-linked tables. */
.rho-table-scope {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--color-well, #f3f5f5);
  border: 1px solid var(--color-divider, #edf0ee);
  flex: none;
}

.rho-table-scope button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 22px;
  padding: 1px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-muted, #596560);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
  cursor: pointer;
}

.rho-table-scope button strong {
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.rho-table-scope button:hover {
  color: var(--color-ink, #202927);
}

.rho-table-scope button[aria-pressed="true"] {
  background: var(--color-surface, #ffffff);
  color: var(--color-accent-strong, #164e3c);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(20, 30, 25, 0.1);
}

.rho-table-scope.agent button[aria-pressed="true"] {
  background: var(--color-amber-soft, #fdf3de);
  color: var(--color-amber-text, #9c5b10);
}

.rho-table-agent-bar {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-amber-line, #e6c78c);
  background: var(--color-amber-soft, #fdf3de);
  color: var(--color-ink, #202927);
  font-size: 12.5px;
  line-height: 1.4;
}

.rho-table-agent-bar strong {
  flex: none;
  color: var(--color-amber-text, #9c5b10);
  font-weight: 650;
}

.rho-table-link-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 240px;
  min-height: 24px;
  padding: 1px 6px 1px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--color-accent, #1e6b52) 30%, var(--color-hairline, #e1e6e3));
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
  font-size: 11.5px;
  font-weight: 550;
  white-space: nowrap;
}

.rho-table-link-pill.agent {
  border-color: var(--color-amber-line, #e6c78c);
  background: var(--color-amber-soft, #fdf3de);
  color: var(--color-amber-text, #9c5b10);
}

.rho-table-link-pill > span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.rho-table-stage .ag-body-horizontal-scroll-viewport,
.rho-table-stage .ag-body-vertical-scroll-viewport,
.rho-table-stage .ag-body-viewport {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--color-meta, #68736f) 70%, transparent) transparent;
}

.rho-table-stage ::-webkit-scrollbar-corner,
.rho-table-stage .ag-body-horizontal-scroll-viewport::-webkit-scrollbar-corner,
.rho-table-stage .ag-body-vertical-scroll-viewport::-webkit-scrollbar-corner,
.rho-table-stage .ag-body-viewport::-webkit-scrollbar-corner {
  background: transparent;
}

.rho-table-none {
  padding: 16px;
  color: var(--color-meta, #68736f);
  font-size: 13px;
}

/* First-Principles Figure/Ground Collaboration Styles:
 * - Zero extra horizontal pill strips above headers.
 * - Zero strikethrough over scientific numbers.
 * - Zero full-column or full-row tint washes at rest.
 * - Far-left hover checkboxes + tactile sticky-note gutter pins + inline column header chips. */

.rho-table-stage .rho-th-check,
.rho-table-stage .rho-col-check,
.rho-table-stage .rho-th-gutter,
.rho-table-stage .rho-col-gutter {
  padding-left: 4px !important;
  padding-right: 4px !important;
  justify-content: center !important;
}

.rho-table:not(.has-selection) .ag-row:not(:hover):not(.ag-row-selected) .rho-col-check .ag-selection-checkbox {
  opacity: 0;
  transition: opacity 0.12s ease;
}

.rho-table .ag-row:hover .rho-col-check .ag-selection-checkbox,
.rho-table.has-selection .rho-col-check .ag-selection-checkbox {
  opacity: 1;
}

.rho-th-inner {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-width: 0;
  cursor: pointer;
}

.rho-table-stage .ag-right-aligned-header .rho-th-inner {
  justify-content: flex-end;
}

.rho-th-sort {
  flex: none;
  font-size: 11px;
  color: var(--color-ink, #202927);
  font-weight: 700;
}

.ag-header-cell.rho-th-locus {
  box-shadow: inset 0 2px 0 #4f63d2;
}

.rho-th-locus-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 18px;
  padding: 0 6px;
  border: 1px solid #c7d2fe;
  border-radius: 999px;
  background: #eef2ff;
  color: #3b4cc0;
  font-family: var(--font-ui, sans-serif);
  font-size: 10.5px;
  font-weight: 650;
  line-height: 16px;
  white-space: nowrap;
}

.rho-th-plan-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 19px;
  min-height: 19px;
  padding: 0 6px;
  border: 1px dashed #6374d8;
  border-radius: 5px;
  background: rgba(79, 99, 210, 0.06);
  color: #3f51b5;
  font-family: var(--font-ui, sans-serif);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 17px;
  white-space: nowrap;
  cursor: pointer;
}

.rho-th-plan-chip:hover {
  background: rgba(79, 99, 210, 0.14);
  border-style: solid;
}

.rho-th-sticky-pin,
.rho-row-sticky-pin {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  flex: none;
  min-width: 19px;
  height: 19px;
  min-height: 19px;
  padding: 0 3px;
  border-radius: 3px 6px 6px 6px;
  border: 1px solid #e5c66b;
  background: linear-gradient(180deg, #fef3c7 0%, #fde68a 100%);
  color: #92400e;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(146, 64, 14, 0.12);
  transition: transform 0.12s ease, box-shadow 0.12s ease, border-color 0.12s ease;
}

.rho-th-sticky-pin:hover,
.rho-row-sticky-pin:hover,
.rho-row-sticky-pin.active {
  transform: translateY(-1px);
  border-color: #d97706;
  box-shadow: 0 3px 7px rgba(180, 83, 9, 0.22);
}

.rho-th-sticky-pin.agent,
.rho-row-sticky-pin.agent {
  border-color: #c3d0fb;
  background: linear-gradient(180deg, #eef2ff 0%, #e0e7ff 100%);
  color: #3b4cc0;
  box-shadow: 0 1px 2px rgba(59, 76, 192, 0.12);
}

.rho-th-sticky-pin.agent:hover,
.rho-row-sticky-pin.agent:hover,
.rho-row-sticky-pin.agent.active {
  border-color: #4f63d2;
  box-shadow: 0 3px 7px rgba(79, 99, 210, 0.22);
}

.rho-th-sticky-add,
.rho-row-sticky-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 19px;
  height: 19px;
  min-height: 19px;
  padding: 0;
  border: 1px dashed transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--color-meta, #68736f);
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.12s ease, background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.ag-header-cell:hover .rho-th-sticky-add,
.ag-row:hover .rho-row-sticky-add,
.rho-th-sticky-add:focus-visible,
.rho-row-sticky-add:focus-visible {
  opacity: 0.72;
}

.rho-th-sticky-add:hover,
.rho-row-sticky-add:hover {
  opacity: 1 !important;
  border-color: #e5c66b;
  background: #fffbeb;
  color: #b45309;
}

.ag-row.rho-row-exclude .rho-table-text,
.ag-row.rho-row-exclude .rho-table-num,
.ag-row.rho-row-exclude .rho-table-bool {
  opacity: 0.62;
  text-decoration: none;
}

.ag-row.rho-row-highlight {
  background: color-mix(in srgb, #4f63d2 6%, transparent) !important;
}

.rho-disp-tag {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid #d5dcf4;
  border-radius: 4px;
  background: #f4f6fc;
  color: #4b5996;
  font-family: var(--font-ui, sans-serif);
  font-size: 10px;
  font-weight: 600;
  line-height: 15px;
  white-space: nowrap;
}

.ag-row.rho-row-note-open {
  background: rgba(254, 243, 199, 0.34) !important;
  box-shadow: inset 2.5px 0 0 #d97706;
}

.ag-row.rho-row-note-open-agent {
  background: rgba(224, 231, 255, 0.32) !important;
  box-shadow: inset 2.5px 0 0 #4f63d2;
}

.ag-row.rho-row-picked {
  background: color-mix(in srgb, var(--color-accent, #1e6b52) 8%, transparent) !important;
  box-shadow: inset 2px 0 0 var(--color-accent, #1e6b52);
}

.rho-plan-pop {
  position: fixed;
  z-index: 70;
  width: 256px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 12px;
  border: 1px dashed #8292e6;
  border-radius: 9px;
  background: #f8f9ff;
  color: #1e2538;
  font-family: var(--font-ui, sans-serif);
  box-shadow: 0 12px 28px rgba(45, 62, 148, 0.16);
}

.rho-plan-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  font-weight: 650;
  color: #4353b3;
}

.rho-plan-pop-title {
  font-size: 12.5px;
  font-weight: 650;
}

.rho-plan-pop-desc {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: #54607e;
}

.rho-plan-pop-foot {
  display: flex;
  justify-content: flex-end;
  padding-top: 3px;
}

.rho-table-sel-float {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 25;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px 4px 12px;
  border: 1px solid #e5c66b;
  border-radius: 999px;
  background: linear-gradient(180deg, #fffef7 0%, #fef3c7 100%);
  color: #78350f;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 10px 26px rgba(120, 72, 12, 0.18);
}

.rho-table-sel-stick-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 23px;
  padding: 2px 10px;
  border: 0;
  border-radius: 999px;
  background: #d97706;
  color: #fff;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 650;
  cursor: pointer;
}

.rho-table-sel-stick-btn:hover {
  background: #b45309;
}

.rho-table-sel-clear {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: #92400e;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.rho-table-sel-clear:hover {
  background: rgba(217, 119, 6, 0.15);
}

.rho-table-ctx-menu {
  position: fixed;
  z-index: 76;
  min-width: 192px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px;
  border: 1px solid var(--color-hairline, #e1e6e3);
  border-radius: 9px;
  background: var(--color-surface, #fff);
  box-shadow: 0 14px 32px rgba(20, 30, 26, 0.16);
}

.rho-table-ctx-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 28px;
  padding: 4px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-ink, #202927);
  font-family: var(--font-ui, sans-serif);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.rho-table-ctx-item:hover {
  background: var(--color-hover, #eef2ef);
  color: var(--color-ink, #202927);
}

.rho-table-minimap {
  position: absolute;
  top: 34px;
  right: 1px;
  bottom: 4px;
  width: 6px;
  z-index: 15;
  pointer-events: none;
}

.rho-table-minimap-tick {
  position: absolute;
  left: 1px;
  right: 1px;
  height: 3px;
  min-height: 3px;
  padding: 0;
  border: 0;
  border-radius: 2px;
  background: #8a97dc;
  pointer-events: auto;
  cursor: pointer;
}

.rho-table-minimap-tick.note {
  background: #d97706;
  height: 4px;
}

.rho-table-minimap-tick.note-agent {
  background: #4f63d2;
  height: 4px;
}

.rho-table-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 25px;
  padding: 0 12px;
  border-top: 1px solid var(--color-divider, #edf0ee);
  background: var(--color-surface, #fff);
  font-size: 11px;
  color: var(--color-meta, #68736f);
  white-space: nowrap;
  overflow: hidden;
}

.rho-table-foot-accent {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-muted, #596560);
  font-weight: 500;
}

.rho-table-col-note-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 20px; padding: 0 5px; border: 0; border-radius: 5px;
  background: transparent; color: var(--color-meta, #68736f); font-size: 11px; cursor: pointer;
}
.rho-table-col-note-btn:hover { background: var(--color-hover, #eef2ef); color: var(--color-accent-strong, #164e3c); }
.rho-table-col-note-btn.has-note { color: #d97706; font-weight: 650; }
.rho-table-col-note-btn.agent-note { color: #4f63d2; font-weight: 650; }
.ag-row.rho-row-flash {
  background-color: rgba(254, 243, 199, 0.55) !important;
  box-shadow: inset 3px 0 0 #d97706;
  transition: background-color 0.35s ease;
}

.rho-obj-table.stale .rho-table-stage {
  opacity: 0.62;
}

.rho-obj-meta-extra {
  font-size: 11.5px;
  color: var(--color-meta, #68736f);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

@container (max-width: 480px) {
  .rho-obj-meta-extra {
    display: none;
  }
}

.rho-obj-use-btn {
  order: 2;
}

@container (max-width: 420px) {
  .rho-obj-action-btn > span {
    display: none;
  }
  .rho-obj-action-btn {
    padding-inline: 5px;
  }
}

.rho-obj-trail {
  display: inline-flex;
  align-items: baseline;
  gap: 2px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.rho-obj-crumb {
  min-height: 0;
  padding: 0 2px;
  border: 0;
  background: none;
  color: var(--color-accent-strong, #164e3c);
  font: inherit;
  cursor: pointer;
}

.rho-obj-crumb:hover:not(:disabled) {
  text-decoration: underline;
}

.rho-obj-crumb:disabled {
  color: var(--color-ink, #202927);
  cursor: default;
}

.rho-obj-sep {
  padding: 0 2px;
  color: var(--color-meta, #68736f);
  font-weight: 400;
}

.rho-obj-col-jump {
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
}

.rho-obj-col-jump-main {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.rho-obj-col-jump-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rho-table-col-meta {
  font-size: 11px;
  font-weight: 400;
  color: var(--color-meta, #68736f);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.rho-col-rowlabel {
  color: var(--color-muted, #596560);
  font-weight: 500;
}

.rho-table-copied-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-accent-soft, #e5f1e9);
  color: var(--color-accent-strong, #164e3c);
  font-size: 11px;
  font-weight: 600;
}
`;

let added = false;
export function ensureTableStyles() {
  if (added || typeof document === 'undefined') return;
  added = true;
  const style = document.createElement('style');
  style.dataset.owner = 'rho-plugins.tables';
  style.textContent = styles;
  document.head.appendChild(style);
}
