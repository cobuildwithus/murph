#!/usr/bin/env node

import { generateVoiceAssets } from "./generate-voice-assets.mjs";

const DEFAULT_CLASSIC_VOICE_ID = "tCM7x6cGUkyoHo8AMYRn";
const MEMO_TEXT =
  "Hey, quick heads-up. When Garmin opens, turn on Historical Data before you approve, so I can see the recent history Garmin shares.";

await generateVoiceAssets({
  description: "Garmin Historical Data voice memos",
  kind: "memo",
  directory: "garmin-historical-data-memos",
  text: MEMO_TEXT,
  defaultClassicVoiceId: DEFAULT_CLASSIC_VOICE_ID,
});
