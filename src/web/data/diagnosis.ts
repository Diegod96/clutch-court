import { buildDossierClaims } from "../../shared/diagnosisClaims.js";
import type { GameBundle } from "../../shared/schemas.js";
import { type Provider, ProviderSchema } from "../../shared/schemas/core.js";

export function getDiagnosisView(bundle: GameBundle, requestedProvider: Provider) {
  const diagnoses = ProviderSchema.options.flatMap((provider) => {
    const diagnosis = bundle.diagnoses.find((entry) => entry.provider === provider);
    return diagnosis?.status === "diagnosed" ? [diagnosis] : [];
  });
  const activeDiagnosis = diagnoses.find((diagnosis) => diagnosis.provider === requestedProvider) ?? diagnoses[0];
  const claims = activeDiagnosis?.claims ?? buildDossierClaims(bundle.dossier, bundle.plays.map((play) => play.actionNumber));

  return { diagnoses, activeDiagnosis, claims };
}
