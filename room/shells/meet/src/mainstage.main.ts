import "./styles.css";
import { readConfig } from "./config.ts";
import { startMainStage } from "./meet/mainstage.ts";
import { loadMeetSdk } from "./meet/sdk.ts";

const root = document.getElementById("app")!;
try {
  await startMainStage(await loadMeetSdk(), readConfig(import.meta.env), root);
} catch (error) {
  const note = document.createElement("p");
  note.dataset.testid = "stage-error";
  note.textContent = `Could not open the Room in Meet: ${(error as Error).message}`;
  root.replaceChildren(note);
}
