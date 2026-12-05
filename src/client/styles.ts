/**
 * The settings card's stylesheet, injected at runtime.
 *
 * ## Why CSS lives in a TypeScript string
 *
 * The client half ships as ONE `lib/client.js`, registered through
 * `__ModuleLoader__.load`. A `.css` file beside it would never load: nothing
 * fetches it. And a CSS *import* is silently dropped by this build — measured,
 * `tsdown` emitted neither a sidecar nor an inline copy and the bundle's byte
 * size did not change, which is the worst possible failure because it looks
 * like success. So the rules are a string that the bundle carries and installs
 * itself.
 *
 * ## Responsive architecture
 *
 * Uses CSS Container Queries (`container-type: inline-size`) on `.wb-card` so
 * the layout adapts smoothly to the card's actual rendered width — whether
 * viewed inside a narrow phone WebView (320–420px), a DSH Desktop settings
 * drawer, a tablet split-view, or a widescreen desktop browser.
 *
 * @module dsh-workbuddy-oauth/client/styles
 */

import { PLUGIN_PACKAGE_NAME, STYLE_TAG_ID } from '../brand.ts'

/**
 * Card stylesheet.
 *
 * Class names are prefixed `wb-` so nothing here can collide with a host class
 * or another plugin's — the host's own sheets are not scoped against us.
 */
const CSS = `
/* ============================================================
   Root card container & box-sizing guard
   ============================================================ */
.wb-card {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  container-type: inline-size;
  container-name: wbcard;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.wb-card *, .wb-card *::before, .wb-card *::after {
  box-sizing: border-box;
}

/* ============================================================
   Buttons — mirrors the host's Button.module.css
   ============================================================ */
.wb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 30px;
  padding: 4px 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.wb-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.wb-btn:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.wb-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-btn:disabled { cursor: not-allowed; opacity: 0.4; }

/* Compact action button variant inside dense cards. */
.wb-btn-sm {
  min-height: 30px !important;
  height: auto !important;
  min-width: 0 !important;
  padding: 4px 10px !important;
  font-size: 11px;
  line-height: 16px;
}

/* Filled variant: reserved for an irreversible action worth emphasising. */
.wb-btn-primary {
  border-color: var(--dsw-alias-button-primary-fill);
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}
.wb-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
  border-color: var(--dsw-alias-button-primary-hover);
}
.wb-btn-primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }

/* Destructive fill for the final sign-out confirmation. */
.wb-btn-danger {
  border-color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-state-error-primary);
  color: #fff;
}
.wb-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 85%, #fff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 85%, #fff);
}

/* ============================================================
   Header & brand icon
   ============================================================ */
.wb-header {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.wb-brand-icon {
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  overflow: hidden;
  display: block;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}
.wb-header-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.wb-titlerow {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.wb-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.wb-count {
  font-size: 12px;
  font-weight: 400;
  color: var(--dsw-alias-state-success-primary);
}
.wb-intro {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
}

/* ============================================================
   Toolbar & Tabs
   ============================================================ */
.wb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.wb-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.wb-toolbar-end {
  margin-left: 0;
}
@container wbcard (min-width: 520px) {
  .wb-toolbar-end {
    margin-left: auto;
  }
}

.wb-tabbar {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  overflow-x: auto;
  scrollbar-width: none;
}
.wb-tabbar::-webkit-scrollbar { display: none; }
.wb-tab {
  flex: 0 0 auto;
  min-height: 34px;
  padding: 6px 12px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.wb-tab:hover:not([aria-selected='true']) { background: var(--dsw-alias-interactive-bg-hover); }
.wb-tab:active:not([aria-selected='true']) { background: var(--dsw-alias-interactive-bg-active); }
.wb-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.wb-tab[aria-selected='true'] {
  border-bottom-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}

.wb-panel { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.wb-spacer { flex: 1; }
.wb-muted { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.wb-label { font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.wb-ok { font-size: 12px; color: var(--dsw-alias-state-success-primary); }
.wb-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.wb-link { color: var(--dsw-alias-brand-primary); font-size: 12px; word-break: break-all; }

.wb-region-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 2px 0;
}
.wb-region-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }

/* ============================================================
   Notices — colour carries the outcome
   ============================================================ */
.wb-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  overflow-wrap: anywhere;
}
.wb-note-ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-success-primary);
}
.wb-note-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-error-primary);
}
.wb-note-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 45%, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-state-warn-primary, #d97706);
}
.wb-note-busy {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, var(--dsw-alias-border-l2));
}

/* ============================================================
   Custom Toggle Switch & Setting Row (immune to mobile checkbox sizing)
   ============================================================ */
.wb-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-setting-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.wb-switch {
  position: relative;
  flex: 0 0 38px;
  width: 38px !important;
  height: 22px !important;
  min-width: 38px !important;
  min-height: 22px !important;
  max-height: 22px !important;
  padding: 0 !important;
  margin: 0 !important;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease, opacity 120ms ease;
}
.wb-switch[aria-checked='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.wb-switch:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.wb-switch:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.wb-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: transform 150ms ease;
}
.wb-switch[aria-checked='true'] .wb-switch-thumb {
  transform: translateX(16px);
}

/* ============================================================
   Accounts and credits — responsive card grid (1 col mobile, 2 cols wide)
   ============================================================ */
.wb-acct-cards {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
@container wbcard (min-width: 680px) {
  .wb-acct-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

.wb-acct-cards-collapsed .wb-acct-card,
.wb-acct-cards-collapsed .wb-credit-card { padding: 8px 10px; gap: 6px; }
.wb-acct-cards-collapsed .wb-acct-meta,
.wb-acct-cards-collapsed .wb-credit-meta,
.wb-acct-cards-collapsed .wb-pack-list { display: none; }

/*
 * Stacked card layout: identity + badges on row 1, metadata on row 2,
 * action buttons cleanly placed on row 3. Guarantees zero text-button
 * collisions at 320px mobile width as well as inside 2-column desktop grids.
 */
.wb-acct-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-acct-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.wb-acct-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
  min-width: 0;
}
.wb-acct-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-acct-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  min-width: 0;
}
.wb-acct-uid { font-family: ui-monospace, Menlo, monospace; flex: 0 0 auto; }
.wb-acct-sep { opacity: 0.5; flex: 0 0 auto; }
.wb-acct-exp { min-width: 0; }
.wb-acct-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 65%, transparent);
}
.wb-acct-cards-collapsed .wb-acct-actions {
  padding-top: 0;
  border-top: 0;
}

/* Region badge. */
.wb-badge {
  flex: 0 0 auto;
  padding: 0 6px;
  height: 18px;
  line-height: 16px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 4px;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.wb-tag-off { font-size: 11px; color: var(--dsw-alias-state-warn-primary, #d97706); flex: 0 0 auto; }
.wb-tag-warn { color: var(--dsw-alias-state-warn-primary, #d97706); flex: 0 0 auto; }

/* Destructive confirmation, filling the card it replaces the actions in. */
.wb-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l2));
}
.wb-confirm-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }

/* ============================================================
   Model grid
   ============================================================ */
.wb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr));
  gap: 6px 16px;
  align-items: center;
}
.wb-mrow {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 26px;
}
.wb-mrow input[type='checkbox'] {
  flex: 0 0 16px;
  width: 16px !important;
  height: 16px !important;
  min-width: 16px !important;
  min-height: 16px !important;
  margin: 0 !important;
  padding: 0 !important;
  cursor: pointer;
  accent-color: var(--dsw-alias-brand-primary);
}
.wb-mname {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-ctx {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.wb-ctx-up { color: var(--dsw-alias-state-success-primary); font-weight: 600; }

/* ============================================================
   Credits cards
   ============================================================ */
.wb-credit-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-credit-card-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2));
}
.wb-credit-main { display: flex; flex-direction: column; gap: 3px; flex: 1 1 170px; min-width: 0; }
.wb-credit-top { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 6px; min-width: 0; }
.wb-credit-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-credit-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  min-width: 0;
}
.wb-credit-slot {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin-left: auto;
}
.wb-credit-value {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  padding: 2px 8px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.wb-credit-value:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}
.wb-credit-value:active { background: var(--dsw-alias-interactive-bg-active); }
.wb-credit-value:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-credit-num {
  font-size: 18px;
  font-weight: 600;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}
.wb-credit-unit { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }
.wb-credit-unlimited { font-size: 14px; font-weight: 600; color: var(--dsw-alias-state-success-primary); }

/* ============================================================
   WorkBuddy Pro — Pool summary banner, controls & health pills
   ============================================================ */
.wb-pool-banner {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.wb-pool-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 96px), 1fr));
  gap: 10px 14px;
  align-items: start;
}
.wb-pool-stat { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wb-pool-stat-label {
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.wb-pool-stat-val {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-pool-controls {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px 10px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  align-items: end;
}
@container wbcard (min-width: 480px) {
  .wb-pool-controls {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.wb-control-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
}
.wb-select {
  width: 100%;
  min-width: 0;
  height: 34px !important;
  min-height: 34px !important;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.wb-pool-unpark {
  grid-column: 1 / -1;
  justify-self: start;
}
.wb-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
  flex: 0 0 auto;
}
.wb-pill-ready {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.wb-pill-low {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706)) 18%, transparent);
  color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706));
}
.wb-pill-empty {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
}
.wb-pill-cooling {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706)) 20%, transparent);
  color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d97706));
}
.wb-pill-restricted, .wb-pill-dead {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.wb-pill-pin {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.wb-pack-list { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.wb-pack-row { font-size: 11px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
`

/**
 * Install the stylesheet once per document.
 *
 * Idempotent by tag id: the slot can mount, collapse and remount, and each mount
 * would otherwise append another copy of every rule.
 */
export function installStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[data-plugin-css="${STYLE_TAG_ID}"]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset['plugin'] = PLUGIN_PACKAGE_NAME
  tag.dataset['pluginCss'] = STYLE_TAG_ID
  tag.textContent = CSS
  document.head.appendChild(tag)
}
