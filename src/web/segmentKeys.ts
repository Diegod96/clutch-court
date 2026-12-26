import type { KeyboardEvent } from "react";

/** Navigate exclusive button groups without adding a Tab stop for every choice. */
export function segmentKeys(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const count = buttons.length;
  let next: number;
  switch (event.key) {
    case "Home": next = 0; break;
    case "End": next = count - 1; break;
    case "ArrowRight": case "ArrowDown": next = (index + 1) % count; break;
    case "ArrowLeft": case "ArrowUp": next = (index + count - 1) % count; break;
    default: return;
  }
  event.preventDefault();
  buttons[next]?.focus();
  buttons[next]?.click();
}
