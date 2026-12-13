// factory-status: Belegung der Vorschau-Plätze auf dem Server
//
//   factory-status          belegt/gesamt, welche Issues einen Platz halten und welche warten
//
// Belegte Plätze kommen live aus Docker, wartende Issues aus dem letzten Durchlauf des Runners
// (<dataDir>/previews.json).

import { formatPreviewStatus, listPreviews, loadConfig, readPreviewWaiting } from "../runner/main.ts";

const cfg = loadConfig();
if (!cfg.preview) {
  console.log("Vorschau ist ausgeschaltet (preview fehlt in der Config).");
  process.exit(0);
}
const { waiting, updatedAt } = readPreviewWaiting(cfg);
console.log(formatPreviewStatus({ max: cfg.preview.max ?? 1, previews: await listPreviews(), waiting, updatedAt }));
