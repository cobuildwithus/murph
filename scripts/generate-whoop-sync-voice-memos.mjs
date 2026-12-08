#!/usr/bin/env node

import { generateVoiceAssets } from "./generate-voice-assets.mjs";

// Played from the WHOOP Apple Health fallback card on /connect, in the voice
// the member picked during onboarding.
const MEMO_TEXT =
  "Hey, it's Murph. Sorry about this one. WHOOP is weirdly annoying about "
  + "sharing your data, and I want the full picture. Sleep, strain, recovery, "
  + "all of it. Never fear, the fix is easy: grab the Murph app, sign in, and "
  + "I'll walk you through the rest. Two minutes, tops. See you in there.";

await generateVoiceAssets({
  description: "WHOOP sync voice memos",
  kind: "memo",
  directory: "whoop-sync-memos",
  text: MEMO_TEXT,
});
