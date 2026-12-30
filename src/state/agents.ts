// Settings ▸ Plugins ▸ Coding Agents manages the OMG skill and hooks only.
// A Rex or Nex installation never enables this preference. After opt-in,
// fill in missing OMG files when an additional agent becomes available.

import { signal } from "nsh";
import { Nex } from "nex-native";
import { demoMode } from "./demo";
import { setSetting, settings } from "./settings";
import { showToast } from "./toasts";

type Answer = { installed: boolean; partly: boolean; changed: string[]; error: string | null };

// Keep the switch usable for removing a partial install. Never complete
// one on startup solely because Rex or another tool is present.
export const agentsInstalled = signal(false);
export const agentsPartial = signal(false);
export const agentsBusy = signal(false);

async function ask(action: "status" | "setup" | "remove"): Promise<Answer> {
  const answer = (await Nex.agentIntegration(action)) as Answer;
  agentsInstalled.set(answer.installed || answer.partly);
  agentsPartial.set(answer.partly && !answer.installed);
  return answer;
}

export function startAgentIntegration(settingsLoaded: Promise<void>) {
  if (demoMode) return;
  agentsBusy.set(true);
  void settingsLoaded.then(async () => {
    const now = await ask("status");
    if (settings().agentIntegration && now.partly && !now.installed) await ask("setup");
  }).finally(() => agentsBusy.set(false));
}

export async function setAgentIntegration(on: boolean) {
  if (agentsBusy()) return;
  agentsBusy.set(true);
  try {
    const answer = await ask(on ? "setup" : "remove");
    setSetting("agentIntegration", on && !answer.error);
    if (answer.error) {
      showToast({ kind: "error", title: on ? "Could not set up every agent" : "Could not remove everything", body: answer.error }, 8000);
    }
  } finally {
    agentsBusy.set(false);
  }
}
