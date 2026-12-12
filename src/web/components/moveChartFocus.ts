import type { KeyboardEvent } from "react";

/** Keep dense charts to one tab stop. Arrow keys visit marks in data order. */
export function moveChartFocus(event: KeyboardEvent<SVGElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const current = event.currentTarget;
  const next = event.key === "ArrowRight" || event.key === "ArrowDown";
  if (!next && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const target = next ? current.nextElementSibling : current.previousElementSibling;
  if (target instanceof SVGElement) target.focus();
}
