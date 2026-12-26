/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { GameBundleSchema } from "../../src/shared/schemas.js";
import { HalfCourtSvg } from "../../src/web/components/HalfCourtSvg.js";
import { MarginStintTimeline, getStintKey } from "../../src/web/components/MarginStintTimeline.js";
import { RevisionClient } from "../../src/web/data/revisionClient.js";
import { createAppRouter } from "../../src/web/router.js";
import { clutchRange, isFilmClutch } from "../../src/web/routes/game.$gameId.js";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../../public", "." + path), "utf8");
const revision = JSON.parse(read("/manifest.json")).revision;
const game = GameBundleSchema.parse(JSON.parse(read(`/revisions/${revision}/games/0022600110.json`)));
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
let unmount: () => void;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => unmount?.());
  vi.restoreAllMocks();
});

async function mount(ui: ReactElement) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  unmount = () => { root.unmount(); container.remove(); };
  await act(async () => root.render(ui));
}

async function openGame(path: string) {
  const client = new RevisionClient({
    fetchFn: async (url) => new Response(read(String(url)), { headers: { "Content-Type": "application/json" } }),
    onSchemaMismatch: () => {},
  });
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: ["/game/" + path] }));
  await router.load();
  await mount(<RouterProvider router={router} />);
  expect(byId("film-room")).toBeTruthy();
  return router;
}

it("keeps the brush continuous through overtime and counts only pre-play qualifying attempts", async () => {
  const router = await openGame("0022600110?play=540");
  expect(byId("preset-full-q4").textContent).toBe("Q4 + OT");
  const port = byId("timeline-scroll");
  Object.defineProperties(port, { clientWidth: { value: 300 }, scrollWidth: { value: 760 } });
  vi.spyOn(port, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 180));
  vi.spyOn(byId("timeline-needle").querySelector("rect")!, "getBoundingClientRect").mockReturnValue(new DOMRect(540, 0, 60, 15));
  await act(async () => byId("preset-clutch").click());
  expect(router.state.location.search.range).toBe("661-801");
  expect(port.scrollLeft).toBe(308);
  expect(byId("timeline-scroll").parentElement?.textContent).toContain("96 of 105 plays qualify");
  expect(document.querySelector("#Shots h2")?.textContent).toBe("NOP shot chart · 10 FGA");
  expect(document.querySelector("#Shots")?.textContent).toContain("4 games through 2026-12-02");
  expect(byId("play-row-671").textContent).toContain("Context");
  expect(byId("play-row-713").textContent).toContain("Clutch");
  expect(document.querySelectorAll('[data-testid^="shot-marker-"]')).toHaveLength(10);
  await act(async () => byId("play-row-671").click());
  expect(byId("selected-shot").textContent).toContain("DEN shot outside the NOP chart");
  await act(async () => byId("play-row-713").click());
  expect(byId("shot-marker-713").getAttribute("aria-pressed")).toBe("true");
  expect(byId("timeline-needle").textContent).toContain("#713");
  await act(async () => byId("citation-chip-534").click());
  expect(router.state.location.search.range).toBe("530-807");
  expect(byId("play-row-534").getAttribute("aria-selected")).toBe("true");
  const key = () => new KeyboardEvent("keydown", { key: "j", bubbles: true });
  await act(async () => { byId("preset-clutch").dispatchEvent(key()); });
  expect(router.state.location.search.play).toBe("534");
  byId("play-row-534").focus();
  await act(async () => { byId("play-row-534").dispatchEvent(key()); });
  expect(document.activeElement).toBe(byId("play-row-535"));
  expect(byId("selected-shot").textContent).toContain("non-shot play");
  expect(document.querySelector("#Shots")?.textContent).toContain("cited");
});

it("restores Atlanta's two qualifying shots and two contextual marks from a link", async () => {
  await openGame("0022600203?range=645-672&play=647");
  expect(document.querySelector("#Shots h2")?.textContent).toBe("ATL shot chart · 2 FGA");
  expect(document.querySelectorAll('[data-testid^="shot-marker-"]')).toHaveLength(4);
  expect(byId("selected-shot").textContent).toContain("Context only");
  expect(byId("shot-marker-664").getAttribute("aria-label")).toContain("Context only");
  expect(byId("shot-marker-658").getAttribute("aria-label")).not.toContain("Context only");
  expect(byId("play-row-647").getAttribute("aria-selected")).toBe("true");
});

it("keeps unknown coordinates off the court and never colors a missing comparison", async () => {
  const shot = { ...game.shots[0]!, xLegacy: null, yLegacy: null, zone: "unknown" as const };
  await mount(<HalfCourtSvg shots={[shot]} focusTeamTricode="NOP" windowLabel="Window"
    activePlayActionNumber={shot.actionNumber} citedActionNumbers={[]} onSelectPlay={vi.fn()} />);
  expect(byId("selected-shot").textContent).toContain("Location unavailable");
  expect(document.querySelector("h2")?.textContent).toContain("1 FGA");
  expect(document.body.textContent).toContain("0 FGA in half-court zones");
  expect(document.querySelector('[data-testid^="shot-marker-"]')).toBeNull();
  expect(document.querySelectorAll('[data-zone][fill="transparent"]')).toHaveLength(5);
  expect(document.body.textContent).toContain("Zone comparison unavailable");
});

it("keeps an empty chart honest and leaves no unusable shot controls", async () => {
  await mount(<HalfCourtSvg shots={[]} focusTeamTricode="NOP" windowLabel="Window"
    activePlayActionNumber={null} citedActionNumbers={[]} onSelectPlay={vi.fn()} />);
  expect(document.body.textContent).toContain("No NOP attempts");
  expect(document.body.textContent).not.toContain("Select a shot");
  expect(document.querySelector('[role="button"], button')).toBeNull();
});

it("keeps coincident attempts individually selectable and suppresses empty reference zones", async () => {
  const shot = game.shots.find((s) => s.zone === "rim")!;
  const other = { ...shot, actionNumber: 9999 };
  const onSelectPlay = vi.fn();
  await mount(<HalfCourtSvg shots={[shot, other]} focusTeamTricode="NOP" windowLabel="Window"
    activePlayActionNumber={shot.actionNumber} citedActionNumbers={[]} onSelectPlay={onSelectPlay}
    leagueZoneFg={{ rim: 0.6, non_rim_paint: 0.4, midrange: 0.4, corner_3: 0.3, above_break_3: 0.3 }}
    referenceZones={[{ zone: "rim", fga: 0 }]} />);
  expect(document.querySelector('[data-zone="rim"]')?.getAttribute("fill")).toBe("transparent");
  const choices = document.querySelectorAll<HTMLButtonElement>("details button");
  expect(choices).toHaveLength(2);
  expect(choices[0]?.getAttribute("aria-pressed")).toBe("true");
  choices[1]!.click();
  expect(onSelectPlay).toHaveBeenCalledExactlyOnceWith(9999);
});

it("disables absent clutch windows, supports keyboard markers and uses neutral null on/off language", async () => {
  const play = game.plays[0]!;
  const atLimit = { ...play, period: 4, secondsRemaining: 300, preScoreHome: 85, preScoreAway: 90 };
  expect(isFilmClutch(atLimit)).toBe(true);
  expect(isFilmClutch({ ...atLimit, period: 6 })).toBe(true);
  expect(clutchRange([{ ...atLimit, secondsRemaining: 301 }, { ...atLimit, preScoreAway: 91 }])).toBeNull();
  const stint = game.stints.find((s) => s.verified && s.teamId === game.collapseWindow.loserTeamId && s.period === 4)!;
  const onSelectPlay = vi.fn();
  const bundle = { ...game, stints: [{ ...stint, onOffNet: null }] };
  await mount(<MarginStintTimeline bundle={bundle} range={[0, game.plays.length - 1]} jump={0}
    activePreset="custom" clutchActions={new Set()} selectedStintKey={getStintKey(stint)}
    activePlayActionNumber={null} citedActionNumbers={[]} onRangeChange={vi.fn()}
    onSelectPlay={onSelectPlay} onSelectStint={vi.fn()} onApplyPreset={vi.fn()} />);
  expect(byId("preset-clutch").hasAttribute("disabled")).toBe(true);
  expect(byId("stint-detail").textContent).toContain("Unavailable");
  const markers = document.querySelectorAll<SVGElement>('[data-testid^="timeline-marker-"]');
  expect([...markers].filter((m) => m.getAttribute("tabindex") === "0")).toHaveLength(1);
  markers[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(document.activeElement).toBe(markers[1]);
  markers[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onSelectPlay).toHaveBeenCalledWith(Number(markers[1]!.dataset.testid!.split("-").at(-1)));
});
