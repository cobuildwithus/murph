import "server-only";

import {
  projectCompactSupplementLabel,
  type CompactSupplementLabel,
} from "@murphai/contracts/supplement-label";

import type {
  ProductContaminantSummary,
  ProductLabelSearchItem,
} from "./product-labels";

const MAX_CONTAMINANT_ALERTS = 5;
const MAX_CONTAMINANT_OBSERVATIONS = 5;

export type CompactSupplementContaminantSummary = {
  status: ProductContaminantSummary["status"];
  murphConcernLevel: ProductContaminantSummary["murphConcernLevel"];
  alertCount: number;
  alertsTruncated: boolean;
  alerts: Array<{
    contaminantKey: string;
    contaminantName: string;
    concernLevel: "low" | "medium" | "high";
    result: {
      operator: ProductContaminantSummary["alerts"][number]["result"]["operator"];
      value: number;
      unit: string;
      basis: string;
    };
    threshold: {
      value: number;
      unit: string;
      basis: string;
      authority: string;
      name: string;
    };
    screeningPolicy?: {
      id: string;
      assumedBodyWeightKg: number;
      assumedServingsPerDay: number;
      servingGrams: number;
      exposure: {
        value: number;
        unit: string;
        basis: string;
      };
      ratio: number;
    };
    source: {
      name: string;
      reportDate: string | null;
    };
  }>;
  observationCount: number;
  observationsTruncated: boolean;
  observations: Array<{
    contaminantKey: string;
    contaminantName: string;
    result: {
      operator: ProductContaminantSummary["observations"][number]["result"]["operator"];
      value: number | null;
      upperValue: number | null;
      unit: string;
      basis: string;
    };
    source: {
      name: string;
      reportDate: string | null;
    };
  }>;
};

export type CompactSupplementSearchItem = Omit<
  ProductLabelSearchItem,
  "contaminants" | "label"
> & {
  contaminantSummary?: CompactSupplementContaminantSummary;
  label?: CompactSupplementLabel;
};

export function toCompactSupplementSearchItem(
  item: ProductLabelSearchItem,
): CompactSupplementSearchItem {
  const { contaminants, label, ...base } = item;
  return {
    ...base,
    ...(label !== undefined ? { label: projectCompactSupplementLabel(label) } : {}),
    ...(contaminants
      ? { contaminantSummary: toCompactSupplementContaminantSummary(contaminants) }
      : {}),
  };
}

function toCompactSupplementContaminantSummary(
  contaminants: ProductContaminantSummary,
): CompactSupplementContaminantSummary {
  const alerts = contaminants.alerts
    .slice(0, MAX_CONTAMINANT_ALERTS)
    .map((alert) => ({
      contaminantKey: alert.contaminantKey,
      contaminantName: alert.contaminantName,
      concernLevel: alert.concernLevel,
      result: {
        operator: alert.result.operator,
        value: alert.result.value,
        unit: alert.result.unit,
        basis: alert.result.basis,
      },
      threshold: {
        value: alert.threshold.value,
        unit: alert.threshold.unit,
        basis: alert.threshold.basis,
        authority: alert.threshold.authority,
        name: alert.threshold.name,
      },
      ...(alert.screeningPolicy
        ? {
            screeningPolicy: {
              id: alert.screeningPolicy.id,
              assumedBodyWeightKg: alert.screeningPolicy.assumedBodyWeightKg,
              assumedServingsPerDay: alert.screeningPolicy.assumedServingsPerDay,
              servingGrams: alert.screeningPolicy.servingGrams,
              exposure: {
                value: alert.screeningPolicy.exposure.value,
                unit: alert.screeningPolicy.exposure.unit,
                basis: alert.screeningPolicy.exposure.basis,
              },
              ratio: alert.screeningPolicy.ratio,
            },
          }
        : {}),
      source: {
        name: alert.source.name,
        reportDate: alert.source.reportDate,
      },
    }));

  const observations = contaminants.observations
    .slice(0, MAX_CONTAMINANT_OBSERVATIONS)
    .map((observation) => ({
      contaminantKey: observation.contaminantKey,
      contaminantName: observation.contaminantName,
      result: {
        operator: observation.result.operator,
        value: observation.result.value,
        upperValue: observation.result.upperValue ?? null,
        unit: observation.result.unit,
        basis: observation.result.basis,
      },
      source: {
        name: observation.source.name,
        reportDate: observation.source.reportDate,
      },
    }));

  return {
    status: contaminants.status,
    murphConcernLevel: contaminants.murphConcernLevel,
    alertCount: contaminants.alertCount,
    alertsTruncated: contaminants.alertCount > alerts.length,
    alerts,
    observationCount: contaminants.observationCount,
    observationsTruncated: contaminants.observationCount > observations.length,
    observations,
  };
}
