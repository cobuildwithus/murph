import {
  projectCompactSupplementLabel,
  type CompactSupplementIngredient,
  type CompactSupplementLabel,
  type CompactSupplementNutritionRow,
} from '@murphai/contracts/supplement-label'
import type * as z from '@murphai/contracts/zod-runtime'

import type {
  hostedDataApiLabelSearchItemSchema,
} from './hosted-data-api-labels.js'

const MAX_CONTAMINANT_ALERTS = 5
const MAX_CONTAMINANT_OBSERVATIONS = 5

type HostedLabelItem = z.infer<typeof hostedDataApiLabelSearchItemSchema>
type HostedContaminants = NonNullable<HostedLabelItem['contaminants']>
type HostedContaminantSummary = NonNullable<HostedLabelItem['contaminantSummary']>

export function projectCompactSupplementLabelItem(
  item: HostedLabelItem,
): HostedLabelItem {
  const { contaminants, contaminantSummary, label, ...base } = item
  const projectedSummary = contaminantSummary
    ?? (contaminants ? projectSupplementContaminantSummary(contaminants) : undefined)

  return {
    ...base,
    ...(label !== undefined
      ? { label: toJsonObject(projectCompactSupplementLabel(label)) }
      : {}),
    ...(projectedSummary ? { contaminantSummary: projectedSummary } : {}),
  }
}

function projectSupplementContaminantSummary(
  contaminants: HostedContaminants,
): HostedContaminantSummary {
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
    }))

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
    }))

  return {
    status: contaminants.status,
    murphConcernLevel: contaminants.murphConcernLevel,
    alertCount: contaminants.alertCount,
    alertsTruncated: contaminants.alertCount > alerts.length,
    alerts,
    observationCount: contaminants.observationCount,
    observationsTruncated: contaminants.observationCount > observations.length,
    observations,
  }
}

function toJsonObject(label: CompactSupplementLabel): NonNullable<HostedLabelItem['label']> {
  const result: Record<string, NonNullable<HostedLabelItem['label']>> = {}
  if (label.servingSize !== undefined) result.servingSize = label.servingSize
  if (label.servingsPerContainer !== undefined) result.servingsPerContainer = label.servingsPerContainer
  if (label.calories !== undefined) result.calories = label.calories
  if (label.activeIngredients !== undefined) {
    result.activeIngredients = label.activeIngredients.map(ingredientToJsonValue)
  }
  if (label.nutritionRows !== undefined) {
    result.nutritionRows = label.nutritionRows.map(nutritionRowToJsonValue)
  }
  if (label.otherIngredients !== undefined) result.otherIngredients = label.otherIngredients
  return result
}

function ingredientToJsonValue(
  ingredient: CompactSupplementIngredient,
): NonNullable<HostedLabelItem['label']> {
  const result: Record<string, NonNullable<HostedLabelItem['label']>> = {
    name: ingredient.name,
  }
  if (ingredient.amount !== undefined) result.amount = ingredient.amount
  if (ingredient.unit !== undefined) result.unit = ingredient.unit
  if (ingredient.form !== undefined) result.form = ingredient.form
  if (ingredient.note !== undefined) result.note = ingredient.note
  if (ingredient.nested !== undefined) {
    result.nested = ingredient.nested.map(ingredientToJsonValue)
  }
  return result
}

function nutritionRowToJsonValue(
  row: CompactSupplementNutritionRow,
): NonNullable<HostedLabelItem['label']> {
  const result: Record<string, NonNullable<HostedLabelItem['label']>> = {
    name: row.name,
  }
  if (row.amount !== undefined) result.amount = row.amount
  if (row.unit !== undefined) result.unit = row.unit
  return result
}
