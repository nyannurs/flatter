/**
 * Whether the designer is using the panel with the mouse (2026-12-03). The typing watcher and the dev command channel
 * call into InDesign several times a second; the designer found clicks in the panel lost (a grabbing-hand cursor, a few
 * clicks needed). Nobody types in the document while the mouse is in the panel, so both pause meanwhile.
 */
let pointerAt = 0;

export function trackPointer(): void {
  const seen = () => {
    pointerAt = Date.now();
  };
  for (const name of ['mousemove', 'mousedown', 'mouseup', 'pointermove', 'pointerdown', 'pointerup', 'wheel', 'click']) {
    try {
      document.addEventListener(name, seen, true);
    } catch {
      /* event not supported in this UXP version */
    }
  }
}

/** The mouse moved or clicked in the panel within the last `ms` milliseconds. */
export function pointerRecent(ms = 1500): boolean {
  return Date.now() - pointerAt < ms;
}
