export const STYLE_ID = 'dsh-tarven-native-styles';

export const TARVEN_STYLES_CSS = `
/* Only finalized story replies containing our Slot contribution are customized. */
[data-clock="end"]:has(> .tv-message-actions) {
  height: auto;
  min-height: calc(28px + var(--dsh-content-font-delta, 0px));
  flex-wrap: wrap;
  gap: 4px;
}

/* Stable sprite identifiers cover both recorded and unrecorded native ratings. */
[data-clock="end"]:has(> .tv-message-actions) > button:has(> svg:is(
  [data-icon="dsw-icon-branch-outline-regular"],
  [data-icon="dsw-icon-like-outline-regular"],
  [data-icon="dsw-icon-like-fill-regular"],
  [data-icon="dsw-icon-dislike-outline-regular"],
  [data-icon="dsw-icon-dislike-fill-regular"]
)) {
  display: none;
}

.tv-message-actions {
  display: inline-flex;
  align-items: center;
  flex: none;
  flex-wrap: nowrap;
  gap: 4px;
}

[data-clock="end"]:has(> .tv-message-actions) .tv-message-action {
  flex: none;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-tertiary);
}

.tv-message-action svg {
  width: calc(17px + var(--dsh-content-font-delta, 0px));
  height: calc(17px + var(--dsh-content-font-delta, 0px));
}

@media (hover: hover) {
  [data-clock="end"]:has(> .tv-message-actions) .tv-message-action:hover:not(:disabled) {
    color: var(--dsw-alias-label-secondary);
  }
}

@media (pointer: coarse) {
  [data-clock="end"]:has(> .tv-message-actions) > button,
  [data-clock="end"]:has(> .tv-message-actions) .tv-message-action {
    width: max(36px, calc(28px + var(--dsh-content-font-delta, 0px)));
    height: max(36px, calc(28px + var(--dsh-content-font-delta, 0px)));
    flex-shrink: 0;
  }
}

/* Hide chat composer when a Tarven full-workspace peer tab view is active */
:has(.tv-peer-tab-view) [data-composer-seat],
.tv-peer-tab-view ~ [data-composer-seat] {
  display: none !important;
}

.tv-peer-tab-view {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  padding: 20px 28px;
  overflow-y: auto;
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-base, transparent);
  gap: 16px;
}

.tv-subtab-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.2));
  padding-bottom: 10px;
  flex-wrap: wrap;
}

.tv-subtab-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  padding: 6px 14px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.tv-subtab-btn[aria-selected="true"] {
  background: var(--dsw-alias-bg-surface-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, inherit);
  border-color: var(--dsw-alias-border-default, rgba(128, 128, 128, 0.28));
}

.tv-split-layout {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 20px;
  min-height: 420px;
  align-items: start;
}

@media (max-width: 820px) {
  .tv-split-layout {
    grid-template-columns: 1fr;
  }
}

.tv-list-pane {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-surface, rgba(128, 128, 128, 0.04));
}

.tv-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  cursor: pointer;
  font-size: 13px;
}

.tv-list-item[data-active="true"] {
  background: var(--dsw-alias-bg-surface-hover, rgba(128, 128, 128, 0.14));
  border-color: var(--dsw-alias-border-default, rgba(128, 128, 128, 0.28));
  font-weight: 500;
}

.tv-detail-pane {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 18px 22px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-surface, rgba(128, 128, 128, 0.04));
}

.tv-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, inherit);
  background: var(--dsw-alias-bg-surface-hover, rgba(128, 128, 128, 0.14));
}

.tv-pref-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-base, transparent);
}

.tv-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.tv-chip {
  appearance: none;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.28));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  cursor: pointer;
}

.tv-chip[aria-pressed="true"] {
  background: var(--dsw-alias-accent-bg, rgba(59, 130, 246, 0.16));
  border-color: var(--dsw-alias-accent-primary, #3b82f6);
  font-weight: 500;
}

.tv-textarea,
.tv-input,
.tv-select {
  width: 100%;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  padding: 8px 10px;
  font-size: 13px;
  font-family: inherit;
}

.tv-textarea {
  min-height: 68px;
  resize: vertical;
}

.tarven-dock-container {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--dsh-composer-stack-gap, 6px);
  width: 100%;
  padding: 0 var(--dsh-composer-side-clearance, 16px);
}

.tarven-dock,
.tv-dock-bar {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 952px);
  min-height: 38px;
  margin: 0 auto;
  padding: 5px 14px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06)));
  box-shadow: var(--dsw-elevation-panel, inset 0 0 0 0.5px rgba(128, 128, 128, 0.2));
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary, inherit);
}

.tv-dock-banner-error {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--dsw-alias-state-error-primary, var(--dsw-alias-status-error, #ef4444));
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-status-error, #ef4444));
  font-size: 12px;
}

.tarven-dock-container > .tv-dock-banner-error {
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 952px);
  margin: 0 auto;
}

.tv-delete-save-action:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
}

.tv-event-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-base, transparent);
}

.tv-source-viewer {
  max-height: 360px;
  overflow-y: auto;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.28));
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.65;
  background: var(--dsw-alias-bg-base, transparent);
}

.tv-source-line {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  gap: 10px;
  padding: 2px 6px;
  border-radius: 4px;
  white-space: pre-wrap;
}

.tv-source-line[data-highlighted="true"] {
  background: var(--dsw-alias-accent-bg, rgba(59, 130, 246, 0.15));
}

.tv-consultation-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-default, rgba(128, 128, 128, 0.28)));
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-surface, rgba(128, 128, 128, 0.06)));
}

.tv-consultation-composer {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px));
  max-width: var(--dsh-composer-card-max-width, 952px);
  margin: 0 auto 8px;
  padding: 14px 16px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  border-radius: var(--dsw-radius-xl, 20px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06)));
  box-shadow: var(--dsw-elevation-panel, inset 0 0 0 0.5px rgba(128, 128, 128, 0.28));
}

.tv-consultation-generating-hint {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px;
  line-height: 18px;
}

.tv-consultation-generating-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-state-business-primary, #4176e6);
  animation: tv-pulse-dot 1s ease-in-out infinite alternate;
}

@keyframes tv-pulse-dot {
  from {
    opacity: 0.35;
  }
  to {
    opacity: 1;
  }
}

.tv-textarea:disabled {
  opacity: 0.55;
  cursor: not-allowed;
  color: var(--dsw-alias-label-tertiary, inherit);
}

.tv-consultation-actions button:disabled,
.tv-approval-btn:disabled {
  opacity: 0.45 !important;
  cursor: not-allowed !important;
  filter: grayscale(1);
  color: var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.7)) !important;
  background: var(--dsw-alias-button-primary-dimmed, rgba(128, 128, 128, 0.14)) !important;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22)) !important;
}

.tv-md-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  line-height: 1.7;
  font-size: 14px;
  color: var(--dsw-alias-label-primary, inherit);
}

.tv-md-body h1,
.tv-md-body h2,
.tv-md-body h3,
.tv-md-body h4 {
  margin: 6px 0 2px;
  line-height: 1.35;
}

.tv-md-body p,
.tv-md-body ul,
.tv-md-body ol,
.tv-md-body blockquote {
  margin: 0;
}

.tv-md-body blockquote {
  padding-left: 12px;
  border-left: 3px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.35));
  color: var(--dsw-alias-label-secondary, inherit);
}

.tv-model-settings-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tv-model-settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 8px 0;
  border-bottom: 1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.16));
}
`;

export function ensureStylesInjected(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): () => void {
  if (!doc || !doc.head) return () => {};
  const existing = doc.getElementById(STYLE_ID);
  if (existing) return () => {};
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = TARVEN_STYLES_CSS;
  doc.head.appendChild(style);
  return () => {
    style.remove();
  };
}
