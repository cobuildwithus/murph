import {
  HOSTED_RUNTIME_GROUP_SHARED_READ_MAX_PROJECTION_SCOPES,
} from '@murphai/hosted-execution/runtime-control'
// Keep a single-scope ceiling so a 256 KiB history page or 56-record zone read
// still fits while multi-scope / multi-member reads cannot emit >1 MiB blobs
// only for Codex to middle-truncate them.
const GROUP_SHARED_READ_MODEL_PROJECTION_MAX_CODE_UNITS = 320 * 1024

export {
  HOSTED_RUNTIME_GROUP_SHARED_READ_MAX_PROJECTION_SCOPES as ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_PROJECTION_SCOPES,
}

const GROUP_SHARED_READ_MODEL_FIXED_ENVELOPE_MAX_CODE_UNITS = 4 * 1024

// Oversized ordinary reads omit whole members explicitly; retry one participant
// and one requested scope instead of dropping dates or sources.
export const ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS =
  GROUP_SHARED_READ_MODEL_PROJECTION_MAX_CODE_UNITS
  + GROUP_SHARED_READ_MODEL_FIXED_ENVELOPE_MAX_CODE_UNITS
