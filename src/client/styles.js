export const styles = `
.afm {
  --afm-bg: var(--dsw-alias-bg-layer-1, #fff);
  --afm-panel: var(--dsw-alias-bg-module-platform, #f6f8fb);
  --afm-fg: var(--dsw-alias-label-primary, #111827);
  --afm-muted: var(--dsw-alias-label-secondary, #4b5563);
  --afm-accent: var(--dsw-alias-link, #2563eb);
  --afm-line: var(--dsw-alias-border-l3, #0f172a20);
  --afm-head: color-mix(in srgb, var(--afm-fg) 4%, var(--afm-panel));
  --afm-control: color-mix(in srgb, var(--afm-fg) 6%, var(--afm-bg));
  --afm-soft: color-mix(in srgb, var(--afm-accent) 11%, var(--afm-bg));
  --afm-warn: #92400e; --afm-danger: #b91c1c; --afm-ok: #047857;
  color: var(--afm-fg); min-width: 0; line-height: 1.5;
}
body[data-ds-dark-theme] .afm {
  --afm-warn: #fbbf24; --afm-danger: #fca5a5; --afm-ok: #6ee7b7;
}
.afm, .afm * { box-sizing: border-box }
.afm :where(button, input, select) { color: inherit; font: inherit; max-width: 100% }
.afm :where(button, select):enabled { cursor: pointer }
.afm :where(button):disabled { cursor: default; opacity: .55 }
.afm :is(button, input, select):focus-visible, .afm-review-trigger:focus-visible {
  outline: 2px solid var(--afm-accent); outline-offset: -2px;
}
.afm-muted { color: var(--afm-muted) }
.afm-err { color: var(--afm-danger) }
.afm-btn, .afm-segment > button {
  background: var(--afm-bg); border: 1px solid var(--afm-line); border-radius: 8px;
  padding: 5px 11px; font-size: 12px; font-weight: 500; overflow-wrap: anywhere;
}
.afm-btn:hover:enabled, .afm-head:hover { background: var(--afm-head) }
.afm-btn.afm-primary { color: var(--afm-bg); background: var(--afm-fg); border-color: transparent }
.afm-btn.afm-primary:enabled:hover { background: color-mix(in srgb, var(--afm-fg) 85%, var(--afm-bg)) }
.afm-segment { display: inline-flex; gap: 2px; padding: 3px; background: var(--afm-control); border-radius: 10px }
.afm-segment > button { background: none; color: var(--afm-muted); border-color: transparent; padding: 4px 10px }
.afm-segment > button[aria-pressed=true] { color: var(--afm-fg); background: var(--afm-bg); box-shadow: 0 1px 4px #0002 }
.afm-card { min-width: 0; border-radius: 13px; border: 1px solid var(--afm-line); background: var(--afm-panel); box-shadow: 0 1px 2px #00000008 }
.afm-head { background: transparent; border: none; border-radius: 12px }
.afm-head[aria-expanded=true] { background: var(--afm-head); border-radius: 12px 12px 0 0 }
.afm-body { min-width: 0; border-top: 1px solid var(--afm-line); background: var(--afm-bg); border-radius: 0 0 12px 12px }
.afm-action-title { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center }
.afm-action pre {
  white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.55 ui-monospace, monospace;
  padding: 10px 12px; margin: 6px 0; background: var(--afm-control); border-radius: 8px;
}
.afm-guard {
  color: var(--afm-danger); border: 1px solid color-mix(in srgb, currentColor 40%, transparent); border-radius: 12px;
  background: color-mix(in srgb, currentColor 7%, var(--afm-bg)); padding: 12px 14px; overflow-wrap: anywhere;
}
.afm-guard > div { margin-top: 5px }

.afm-settings { container: afm-settings / inline-size; width: 100%; min-width: 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere }
.afm-settings fieldset { display: grid; grid-template-columns: minmax(0,1fr); gap: 12px; min-inline-size: 0; border: 0; margin: 0; padding: 0 0 18px }
.afm-settings .afm-muted { font-size: 12px }
.afm-settings strong { font-weight: 600 }
.afm-intro { display: flex; gap: 12px; align-items: flex-start; padding: 4px 0 14px; margin-bottom: 12px; border-bottom: 1px solid var(--afm-line) }
.afm-intro > span { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border-radius: 12px; color: var(--afm-accent); background: var(--afm-soft) }
.afm-intro strong { font-size: 16px }
.afm-intro .afm-muted { margin-top: 3px }
.afm-repair { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; border-radius: 12px; padding: 12px; background: var(--afm-soft); margin-bottom: 12px }
.afm-settings .afm-head { display: grid; width: 100%; grid-template-columns: auto auto minmax(0,1fr); gap: 8px; align-items: center; padding: 12px 14px; text-align: start }
.afm-settings .afm-head .afm-muted { text-align: end; white-space: normal }
.afm-settings .afm-body { padding: 3px 14px }
.afm-sfield { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; padding: 13px 0 }
.afm-sfield + .afm-sfield, :is(.afm-parallel, .afm-manual) + .afm-sfield { border-top: 1px solid var(--afm-line) }
.afm-caption { flex: 1 1 180px; min-width: 0 }
.afm-caption .afm-muted { margin-top: 3px }
.afm-switch { display: inline-flex; flex: none; align-items: center; width: 38px; height: 22px; border: none; padding: 2px; border-radius: 999px; background: color-mix(in srgb, var(--afm-fg) 24%, transparent); transition: background .16s }
.afm-switch span { display: block; width: 18px; height: 18px; border-radius: 50%; background: white; box-shadow: 0 1px 3px #0003; transition: transform .16s }
.afm-switch[aria-checked="true"] { background: var(--afm-accent) }
.afm-switch[aria-checked="true"] span { transform: translateX(16px) }
.afm-settings .afm-segment { max-width: 100%; flex-wrap: wrap }
.afm-settings .afm-segment > button { flex: 1 1 auto; white-space: normal }
.afm-vision-settings .afm-segment > button:disabled { color: var(--afm-fg); opacity: .65 }
.afm-model, .afm-rules { display: grid; grid-template-columns: minmax(0,1fr); gap: 6px }
.afm-model > strong { position: relative }
.afm-help button { display: inline-grid; place-items: center; margin-left: 6px; border: none; border-radius: 50%; width: 20px; height: 20px; padding: 0; color: var(--afm-muted); background: var(--afm-control) }
.afm-help > span { position: absolute; z-index: 2; top: calc(100% + 5px); left: 0; width: min(340px,100%); border: 1px solid var(--afm-line); border-radius: 12px; padding: 12px; background: var(--afm-bg); box-shadow: 0 6px 22px #0002; font-size: 12px; font-weight: 400 }
.afm-help strong { display: block; margin-bottom: 5px }
.afm-pair { display: grid; grid-template-columns: minmax(0,2fr) minmax(0,1fr); gap: 8px }
.afm-settings :is(input,select) { min-width: 0; max-width: 100%; width: 100%; padding: 7px 9px; background: var(--afm-control); border: 1px solid var(--afm-line); border-radius: 8px; color: var(--afm-fg); font: inherit; font-size: 12px; text-overflow: ellipsis }
.afm-settings option { background: var(--afm-bg); color: var(--afm-fg) }
.afm-settings select:disabled { opacity: .6 }
.afm-numeric, .afm-rule-title, .afm-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; max-width: 100%; font-size: 12px }
.afm-numeric input { width: 86px }
.afm-numeric input[aria-invalid="true"] { border-color: var(--afm-danger) }
.afm-experiment { color: var(--afm-accent); background: var(--afm-soft); font-size: 11px; padding: 2px 5px; border-radius: 5px; margin-left: 6px }
.afm-parallel, .afm-manual { margin-bottom: 12px; border-radius: 10px; padding: 12px; animation: afm-expand .2s ease-out }
.afm-manual { background: var(--afm-panel); padding-block: 2px }
.afm-vision-settings .afm-sfield:has(.afm-segment) { display: grid; grid-template-columns: minmax(0,1fr); gap: 8px }
.afm-vision-settings .afm-segment { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)) }
.afm-vision-settings .afm-segment > button { text-wrap: balance; min-width: 0; padding-inline: 6px }
.afm-vision-pair { padding: 10px; margin-bottom: 8px; background: var(--afm-panel); border-radius: 10px; animation: afm-expand .2s ease-out }
.afm-vision-status { border-radius: 8px; background: var(--afm-soft); padding: 8px 10px; font-size: 12px }
.afm-vision-status strong { display: block; text-wrap: balance }
.afm-vision-status > div { margin-top: 3px }
.afm-visual-notes { display: grid; gap: 5px; border-top: 1px solid var(--afm-line); padding: 12px 0 }
.afm-visual-notes > div { display: flex; gap: 7px }
.afm-visual-notes > div::before { content: '•'; color: var(--afm-muted) }
.afm-parallel { background: color-mix(in srgb,var(--afm-warn) 10%, transparent) }
.afm-parallel [role="note"] { font-size: 12px; color: var(--afm-warn) }
.afm-parallel .afm-sfield { padding: 9px 0 0 }
@keyframes afm-expand { from { opacity: 0; transform: translateY(-4px) } to { opacity: 1; transform: translateY(0) } }
.afm-rule-title { justify-content: space-between; font-size: inherit }
.afm-rule { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 8px; padding: 10px; border-radius: 10px; background: var(--afm-panel) }
.afm-rule label { display: grid; gap: 4px; flex: 1 1 200px; min-width: 0; color: var(--afm-muted); font-size: 12px }
.afm-rule .afm-delete { margin-left: auto; color: var(--afm-danger) }
.afm-save { position: sticky; bottom: 0; z-index: 3; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; border-top: 1px solid var(--afm-line); padding: 12px 2px; background: color-mix(in srgb, var(--afm-bg) 91%, transparent); backdrop-filter: blur(14px); font-size: 12px }
.afm-save::after { content: ""; position: absolute; inset: 100% 0 auto; height: 24px; background: var(--afm-bg) }
.afm-message { flex: 1 1 135px; color: var(--afm-muted) }
.afm-message[data-status="sDirty"] span { color: var(--afm-accent); font-weight: 600 }
.afm-message[data-status="sDirty"] span:before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%; background: currentColor; vertical-align: middle }
.afm-message[data-status="sSaved"] { color: var(--afm-ok) }
.afm-actions { margin-left: auto }
@container afm-settings (max-width: 500px) {
  .afm-settings .afm-head { grid-template-columns: auto minmax(0,1fr); gap: 3px 8px; padding: 10px 12px }
  .afm-settings .afm-head .afm-muted { grid-column: 2; text-align: start }
  .afm-settings .afm-body { padding-inline: 12px }
  .afm-pair { grid-template-columns: minmax(0,1fr) }
  .afm-sfield:has(> .afm-segment) .afm-caption, .afm-manual .afm-caption, .afm-rule label { flex-basis: 100% }
  .afm-settings .afm-segment { width: 100% }
  .afm-settings .afm-segment > button { flex: 1 1 0; min-width: 0; padding-inline: 5px }
}
@media (prefers-reduced-motion: reduce) {
  .afm-parallel, .afm-manual, .afm-vision-pair { animation: none }
  .afm-switch, .afm-switch span { transition: none }
}

.afm.afm-review-trigger {
  display: inline-flex; align-items: center; gap: 4px; flex: 0 1 auto; min-width: 0; max-width: 210px;
  height: 28px; padding: 0 8px; overflow: hidden; font-size: 13px; line-height: 20px; white-space: nowrap;
  background: var(--afm-control); color: var(--afm-fg); border: 0; border-radius: 8px; cursor: pointer;
}
.afm-review-trigger > :first-child { color: var(--afm-accent); }
.afm-review-long, .afm-review-short { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.afm-review-short { display: none; }
.afm.afm-review-menu {
  position: fixed; z-index: 1100; display: flex; flex-direction: column; gap: 4px;
  overflow: auto; overscroll-behavior: contain; padding: 8px; border-radius: 14px;
  border: 1px solid var(--afm-line); background: var(--afm-bg); font-size: 13px;
  box-shadow: 0 10px 28px #0002, 0 1px 4px #0001; overflow-wrap: anywhere;
}
.afm-review-head, .afm-review-menu .afm-model-option {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 9px;
}
.afm-review-head { border-bottom: 1px solid var(--afm-line); padding-bottom: 9px; font-size: 12px; }
.afm-review-list { min-height: 48px; max-height: min(48dvh, 460px); overflow: auto; overscroll-behavior: contain; }
.afm-review-menu button { border: 0; background: transparent; color: inherit; cursor: pointer; font: inherit; }
.afm-review-menu .afm-model-option { width: 100%; text-align: left; border-radius: 8px; font-weight: 500; }
.afm-provider { font-size: 12px; padding: 8px 9px 2px; }
.afm-efforts { display: flex; gap: 4px; flex-wrap: wrap; padding: 0 9px 6px; }
.afm-review-menu .afm-effort { font-size: 12px; border: 1px solid var(--afm-line); border-radius: 20px; padding: 2px 9px; }
.afm-review-trigger:is(:hover,[aria-expanded=true]), .afm-review-menu button:hover,
.afm-review-menu .afm-model-option[aria-pressed=true] { background: var(--afm-soft); }
.afm-review-menu .afm-effort[aria-pressed=true] { background: var(--afm-soft); color: var(--afm-accent); border-color: currentColor; }
@container (min-width: 660px) {
  .afm.afm-review-trigger { max-width: 260px; }
}
@container (max-width: 460px) {
  .afm.afm-review-trigger { max-width: 102px; padding: 0 5px; font-size: 12px; }
  .afm-review-long { display: none; }
  .afm-review-short { display: block; }
}
@container (max-width: 330px) {
  .afm.afm-review-trigger { max-width: 74px; }
  .afm-review-trigger > :last-child { display: none; }
}

.afm-dock {
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 0px) - 2 * var(--dsh-composer-dock-inset, 0px));
  max-width: var(--dsh-composer-card-max-width, 100%); margin: 0 auto;
  max-height: min(50dvh, var(--dsh-composer-text-max-height, 336px)); overflow: auto;
  overscroll-behavior: contain; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere;
}
.afm-dock > * + * { margin-top: 6px }
.afm-dock[data-manual] { max-height: 50dvh }
.afm-pending { display: flex; flex-direction: column; max-height: inherit; overflow: hidden }
.afm-pending:focus-visible { outline: 2px solid var(--afm-accent); outline-offset: -2px }
.afm-pending-head, .afm-pending-actions {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 9px 13px;
}
.afm-pending-title { display: flex; flex: 1 1 150px; gap: 8px; align-items: center; font-weight: 500 }
.afm-pending-title i { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--afm-muted) }
.afm-pending[data-stage=reviewing] i { background: var(--afm-accent); animation: afm-pulse 1.6s ease-in-out infinite }
@keyframes afm-pulse { 50% { opacity: .35 } }
@media (prefers-reduced-motion: reduce) { .afm-pending[data-stage=reviewing] i { animation: none } }
.afm-pending-summary {
  margin: 0 13px 10px; font-family: ui-monospace, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.afm-pending-body { overflow: auto; padding: 12px 13px; background: var(--afm-bg); border-top: 1px solid var(--afm-line) }
.afm-pending[data-stage=manual] .afm-pending-body {
  background:
    linear-gradient(var(--afm-bg), var(--afm-bg)) bottom / 100% 12px no-repeat local,
    linear-gradient(transparent, var(--afm-line)) bottom / 100% 12px no-repeat scroll,
    var(--afm-bg);
}
.afm-pending-actions { justify-content: flex-end; border-top: 1px solid var(--afm-line) }
.afm-pending-actions > span { margin-right: auto }
.afm-pending:not(:focus) .afm-keys, .afm-pending:focus .afm-focus { display: none }
.afm-pending[data-stage=manual], .afm-pending .afm-reason { border-color: color-mix(in srgb, #e99e19 60%, var(--afm-line)) }
.afm-pending[data-stage=manual] i { background: #e99e19 }
.afm-pending[data-stage=manual] .afm-pending-title { flex-basis: auto }
.afm-countdown {
  display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px;
  min-width: 0; margin-inline-start: auto;
}
.afm-countdown > span { text-wrap: balance }
.afm-countdown .afm-btn { padding: 3px 8px }
.afm-pending[data-stage=manual] .afm-pending-head, .afm-reason {
  color: var(--afm-warn); background: color-mix(in srgb, #ffb418 13%, var(--afm-bg)); font-variant-numeric: tabular-nums;
}
.afm-reason { margin-bottom: 10px; padding: 9px 11px; border: 1px solid; border-radius: 8px }
.afm-reason > div + div { margin-top: 4px }

.afm-records { width:100%;min-width:0;max-width:min(960px,var(--dsh-composer-card-max-width,960px));margin:0 auto;padding:16px;padding-bottom:96px;isolation:isolate;container:afm-records / inline-size;font-size:12px;overflow-wrap:anywhere }
.afm-records > * + * { margin-top:10px }
.afm-record-line { display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0 }
.afm-record-filters .afm-btn { border-radius:999px;padding:5px 12px }
.afm-record-filters .afm-btn:last-child { margin-inline-start:auto }
.afm-record-filters .afm-btn[aria-pressed=true] { background:var(--afm-fg);color:var(--afm-bg);border-color:transparent }
.afm-record .afm-record-head { display:grid;grid-template-columns:minmax(0,1fr);gap:4px;padding:10px 14px;width:100%;text-align:start;font-size:12px }
.afm-record-head .afm-record-line { gap:8px }
.afm-record-head time { font-variant-numeric:tabular-nums }
.afm-record-summary { flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500 }
.afm-record-tag { border-radius:6px;padding:2px 7px;background:var(--afm-control);font-weight:500 }
.afm-record-tag[data-tone] { background:color-mix(in srgb,currentColor 11%,transparent) }
.afm-record-tag[data-tone=ok] { color:var(--afm-ok) }
.afm-record-tag[data-tone=warn] { color:var(--afm-warn) }
.afm-record-tag[data-tone=danger] { color:var(--afm-danger) }
.afm-record-tag[data-tone=agent] { color:var(--afm-accent) }
.afm-record .afm-record-detail { display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:12px 14px }
.afm-record-reason,.afm-record-text { white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 0 }
.afm-record-text { padding:10px;border-radius:8px;background:var(--afm-control);font:12px/1.55 ui-monospace,monospace }
.afm-record-detail .afm-btn[aria-expanded=true] { background:var(--afm-head);border-color:var(--afm-muted) }
.afm-metrics { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;font-variant-numeric:tabular-nums }
.afm-metric { display:grid;gap:3px;align-content:start;padding:10px;background:var(--afm-panel);border:1px solid var(--afm-line);border-radius:8px }
.afm-metric strong,.afm-record-detail strong { font-weight:550 }
@container afm-records (width <= 460px) {
  .afm-metrics { grid-template-columns:minmax(0,1fr) }
  .afm-record-summary { flex-basis:100%;order:1 }
  .afm-record-head time { margin-inline-start:auto }
  .afm-record-filters { gap:4px }
  .afm-record-filters .afm-btn { padding-inline:5px }
}
`
