/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Settings shared by background and UI pages.

export const DEFAULTS = {
  ollamaUrl: "http://127.0.0.1:11434",
  model: "qwen3.5:9b", // main agent model (needs tool calling)
  fastModel: "qwen3.5:4b", // used for automatic triage of new mail
  numCtx: 16384,
  temperature: 0.3,
  think: false,
  userName: "",
  language: "italiano",
  confirmActions: true, // ask before creating events, moving/archiving mail
  autoTriage: false, // classify and tag new incoming mail
  notifyUrgent: true,
  defaultCalendarId: "", // empty = first writable synced calendar
  workdayStart: "09:00",
  workdayEnd: "18:00",
  defaultMeetingMinutes: 60,
  reminderMinutes: 15,
  maxBodyChars: 4000,
  maxSteps: 8,
};

export async function getSettings() {
  const { settings } = await messenger.storage.local.get("settings");
  return { ...DEFAULTS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await messenger.storage.local.set({ settings: next });
  return next;
}
