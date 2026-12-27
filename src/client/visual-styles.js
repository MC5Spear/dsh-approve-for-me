export const visualStyles = `
.afm-visual { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; overflow-wrap: anywhere }
.afm-visual summary { cursor: pointer; color: var(--afm-muted) }
.afm-visual-tabs { flex-wrap: wrap; justify-self: start; max-width: 100% }
.afm-visual-thumb { display: grid; place-items: center; width: 100%; padding: 0; overflow: hidden; border: 1px solid var(--afm-line); border-radius: 8px; background: var(--afm-panel) }
.afm .afm-visual-thumb:enabled { cursor: zoom-in }
.afm-visual-thumb img { display: block; max-width: 100%; max-height: min(28dvh, 220px); object-fit: contain }
.afm-dock .afm-visual-thumb img { max-height: 120px }
.afm-visual-dialog { margin: auto; padding: 10px; border: 1px solid var(--afm-line); border-radius: 12px; background: var(--afm-bg); color: var(--afm-fg); max-width: 96vw; max-height: 96dvh }
.afm-visual-dialog::backdrop { background: #0009 }
.afm-visual-dialog img { display: block; margin: 8px auto 0; max-width: 100%; max-height: calc(96dvh - 72px); object-fit: contain }
`
