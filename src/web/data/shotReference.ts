import type { Manifest, SeasonBaselines } from "../../shared/schemas.js";

export const clutchRule = "Final 5:00 of Q4 and each OT, within 5 points before each play.";

export function shotReference(data: SeasonBaselines, manifest: Manifest | null) {
  if (!data.gameCount) return "No reference games available";
  const source = manifest?.revision === data.revision ? manifest : null;
  const sample = source?.upstreamTag.startsWith("fixtures:");
  const synthetic = source && Object.keys(source.fileSha256).some((path) => path.includes("synthetic-anomalies/"));
  const label = sample ? (synthetic ? "Fixture sample (includes synthetic data)" : "Fixture sample") : "Published sample";
  const through = source ? ` through ${source.latestGameDate}` : "";
  return `${label} · ${data.gameCount} game${data.gameCount === 1 ? "" : "s"}${through} · all periods`;
}
