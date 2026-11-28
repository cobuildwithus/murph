import * as z from "@murphai/contracts/zod-runtime";
import { athenaProfileSchema, ATHENA_INTEGRATION, type AthenaProfile } from "./athena-integration";
import { epicProfileSchema } from "./epic-import-config";
import { oracleProfileSchema, type OracleProfile } from "./oracle-integration";
import { ORACLE_INTEGRATION_ID } from "./oracle-policy";

export const clinicalGrantProfileSchema = z.union([epicProfileSchema, oracleProfileSchema, athenaProfileSchema]);
export type ClinicalGrantProfile = z.infer<typeof clinicalGrantProfileSchema>;

export function isOracleProfile(profile?: ClinicalGrantProfile): profile is OracleProfile {
  return !!profile && "integration" in profile && profile.integration === ORACLE_INTEGRATION_ID;
}

export function isAthenaProfile(profile?: ClinicalGrantProfile): profile is AthenaProfile {
  return !!profile && "integration" in profile && profile.integration === ATHENA_INTEGRATION;
}
