import type { GameIndexEntry } from "../../shared/schemas.js";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
});

export const gameDateLabel = (date: string) => dateFormat.format(new Date(date));

type Matchup = Pick<GameIndexEntry, "away" | "home" | "finalScoreAway" | "finalScoreHome">;

export function FinalScore({ game }: { game: Matchup }) {
  const { away, home, finalScoreAway, finalScoreHome } = game;
  return (
    <span className="inline-flex items-baseline gap-2 font-display leading-none font-bold whitespace-nowrap">
      <span className={finalScoreAway > finalScoreHome ? "text-white" : "text-zinc-400"}>{away.tricode} {finalScoreAway}</span>
      <span className="font-sans text-[0.6em] font-normal text-zinc-500"> @ </span>
      <span className={finalScoreHome > finalScoreAway ? "text-white" : "text-zinc-400"}>{home.tricode} {finalScoreHome}</span>
    </span>
  );
}

/** The published peak is the eventual loser's largest signed fourth-quarter margin. */
export function leadSummary(game: Matchup, peak: number) {
  const loser = game.finalScoreAway < game.finalScoreHome ? game.away : game.home;
  return peak > 0 ? `${loser.tricode} led by ${peak}` : `${loser.tricode} never led`;
}
