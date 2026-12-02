#!/usr/bin/env node

import { generateVoiceAssets } from "./generate-voice-assets.mjs";

const PREVIEW_TEXT = "hey, it's murph. i'll send you voice memos that sound like this.";

await generateVoiceAssets({
  description: "Murph voice previews",
  kind: "preview",
  directory: "murph-voices",
  text: PREVIEW_TEXT,
});
