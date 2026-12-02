import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generateElevenLabsSpeechMp3 } from "./elevenlabs-speech-generation.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function generateVoiceAssets({ description, kind, directory, text, defaultClassicVoiceId }) {
  await loadLocalEnvFile(".env.local");
  await loadLocalEnvFile(".env");

  const apiKey = normalizeEnvString(process.env.ELEVENLABS_API_KEY);
  if (!apiKey) {
    throw new Error(`ELEVENLABS_API_KEY is required to generate ${description}.`);
  }

  const options = await readAssistantVoiceOptions(kind);
  const classicVoiceId = normalizeEnvString(process.env.MURPH_ELEVENLABS_VOICE_ID) ?? defaultClassicVoiceId;
  const modelId = normalizeEnvString(process.env.MURPH_ELEVENLABS_MODEL_ID) ?? "eleven_v4";
  const outputDir = path.join(REPO_ROOT, "apps/web/public/audio", directory);
  await mkdir(outputDir, { recursive: true });

  for (const option of options) {
    const voiceId = option.elevenLabsVoiceId ?? classicVoiceId;
    if (!voiceId && !defaultClassicVoiceId) {
      throw new Error(`MURPH_ELEVENLABS_VOICE_ID is required to generate the classic ${kind}.`);
    }
    const bytes = await generateElevenLabsSpeechMp3({ apiKey, modelId, text, voiceId });
    const outputPath = path.join(outputDir, `${option.id}.mp3`);
    await writeFile(outputPath, bytes);
    console.log(`wrote ${path.relative(REPO_ROOT, outputPath)}`);
  }
}

async function readAssistantVoiceOptions(kind) {
  const contractsEntry = path.join(REPO_ROOT, "packages/contracts/dist/index.js");
  if (!existsSync(contractsEntry)) {
    throw new Error(
      `Build packages/contracts before generating ${kind}s: pnpm --dir packages/contracts build`,
    );
  }

  const contracts = await import(pathToFileURL(contractsEntry).href);
  if (!Array.isArray(contracts.assistantVoiceOptions)) {
    throw new Error("packages/contracts did not export assistantVoiceOptions.");
  }

  return contracts.assistantVoiceOptions;
}

async function loadLocalEnvFile(relativePath) {
  const envPath = path.join(REPO_ROOT, relativePath);
  if (!existsSync(envPath)) {
    return;
  }

  const body = await readFile(envPath, "utf8");
  for (const line of body.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(trimmed);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) {
      continue;
    }
    process.env[key] = unquoteEnvValue(rawValue);
  }
}

function unquoteEnvValue(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeEnvString(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}
