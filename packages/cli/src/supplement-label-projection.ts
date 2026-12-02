import type * as z from '@murphai/contracts/zod-runtime'

import type {
  hostedDataApiLabelSearchItemSchema,
} from './hosted-data-api-labels.js'

const MAX_ACTIVE_INGREDIENTS = 100
const MAX_NUTRITION_ROWS = 32
const MAX_OTHER_INGREDIENTS_CHARS = 500
const MAX_CONTAMINANT_ALERTS = 5
const MAX_CONTAMINANT_OBSERVATIONS = 5

type HostedLabelItem = z.infer<typeof hostedDataApiLabelSearchItemSchema>
type HostedContaminants = NonNullable<HostedLabelItem['contaminants']>
type HostedContaminantSummary = NonNullable<HostedLabelItem['contaminantSummary']>

export interface CompactSupplementIngredient {
  name: string
  amount?: number | string
  unit?: string
  form?: string
  note?: string
  nested?: CompactSupplementIngredient[]
}

export interface CompactSupplementNutritionRow {
  name: string
  amount?: number | string
  unit?: string
}

export interface CompactSupplementLabel {
  servingSize?: string
  servingsPerContainer?: string
  calories?: number
  activeIngredients?: CompactSupplementIngredient[]
  nutritionRows?: CompactSupplementNutritionRow[]
  otherIngredients?: string
}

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

export function projectCompactSupplementLabel(rawLabel: unknown): CompactSupplementLabel {
  if (!isRecord(rawLabel)) {
    return {}
  }

  const servingSize = extractServingSize(rawLabel)
  const servingsPerContainer = extractServingsPerContainer(rawLabel)
  const calories = readNonnegativeNumber(rawLabel.calories)
  const activeIngredients = extractActiveIngredients(rawLabel)
  const nutritionRows = extractNutritionRows(rawLabel)
  const otherIngredients = extractOtherIngredients(rawLabel)

  return {
    ...(servingSize ? { servingSize } : {}),
    ...(servingsPerContainer ? { servingsPerContainer } : {}),
    ...(calories !== undefined ? { calories } : {}),
    ...(activeIngredients.length > 0 ? { activeIngredients } : {}),
    ...(nutritionRows.length > 0 ? { nutritionRows } : {}),
    ...(otherIngredients ? { otherIngredients } : {}),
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

function extractServingSize(label: Record<string, unknown>): string | undefined {
  const direct = readTrimmedString(label.servingSize)
  if (direct) return direct

  if (isRecord(label.supplementFacts)) {
    const factsServing = readTrimmedString(label.supplementFacts.servingSize)
    if (factsServing) return factsServing
  }

  if (Array.isArray(label.servingSizes)) {
    for (const candidate of label.servingSizes.slice(0, 10)) {
      const formatted = formatServingSizeCandidate(candidate)
      if (formatted) return formatted
    }
  }

  return undefined
}

function formatServingSizeCandidate(candidate: unknown): string | undefined {
  const text = readTrimmedString(candidate)
  if (text) return text
  if (!isRecord(candidate)) return undefined

  const description = firstTrimmedString(
    candidate.description,
    candidate.servingSize,
    candidate.text,
  )
  if (description) return description

  const unit = readTrimmedString(candidate.unit)
  const amount = readQuantityScalar(candidate.amount)
  const grams = readNonnegativeNumber(candidate.grams)
  if (amount !== undefined && unit) {
    return grams !== undefined && unit.toLowerCase() !== 'g'
      ? `${amount} ${unit} (${grams} g)`
      : `${amount} ${unit}`
  }

  return formatDsldServingRange(candidate, unit)
}

function formatDsldServingRange(
  candidate: Record<string, unknown>,
  unit: string | undefined,
): string | undefined {
  const minQty = readQuantityScalar(candidate.minQuantity)
  const maxQty = readQuantityScalar(candidate.maxQuantity)
  if (minQty === undefined && maxQty === undefined) return undefined

  const qtyText =
    minQty !== undefined && maxQty !== undefined && String(minQty) !== String(maxQty)
      ? `${minQty}-${maxQty}`
      : String(minQty ?? maxQty)
  return unit ? `${qtyText} ${unit}` : qtyText
}

function extractServingsPerContainer(label: Record<string, unknown>): string | undefined {
  const direct = readScalarText(label.servingsPerContainer)
  if (direct) return direct

  if (Array.isArray(label.servingSizes) && isRecord(label.servingSizes[0])) {
    return readScalarText(label.servingSizes[0].servingsPerContainer)
  }

  return undefined
}

function extractActiveIngredients(
  label: Record<string, unknown>,
): CompactSupplementIngredient[] {
  const sourceRows = Array.isArray(label.activeIngredients)
    ? label.activeIngredients
    : Array.isArray(label.ingredientRows)
      ? label.ingredientRows
      : Array.isArray(label.ingredients)
        ? label.ingredients
        : []

  return projectIngredientRows(sourceRows, 0)
}

function projectIngredientRows(
  rows: readonly unknown[],
  depth: number,
): CompactSupplementIngredient[] {
  const result: CompactSupplementIngredient[] = []
  for (const row of rows.slice(0, MAX_ACTIVE_INGREDIENTS)) {
    const projected = projectIngredientRow(row, depth)
    if (projected) result.push(projected)
  }
  return result
}

function projectIngredientRow(
  row: unknown,
  depth: number,
): CompactSupplementIngredient | undefined {
  const plainName = readTrimmedString(row)
  if (plainName) return { name: plainName }
  if (!isRecord(row)) return undefined

  const name = readTrimmedString(row.name)
  if (!name) return undefined

  const { amount, unit } = readIngredientAmountAndUnit(row)
  const form = extractIngredientForm(row)
  const note = extractIngredientNote(row, form)
  const nestedSource = Array.isArray(row.nested)
    ? row.nested
    : Array.isArray(row.nestedRows)
      ? row.nestedRows
      : []
  const nested = depth < 2 && nestedSource.length > 0
    ? projectIngredientRows(nestedSource, depth + 1)
    : []

  return {
    name,
    ...(amount !== undefined ? { amount } : {}),
    ...(unit ? { unit } : {}),
    ...(form ? { form } : {}),
    ...(note ? { note } : {}),
    ...(nested.length > 0 ? { nested } : {}),
  }
}

function readIngredientAmountAndUnit(row: Record<string, unknown>): {
  amount?: number | string
  unit?: string
} {
  const directAmount = readQuantityScalar(row.amount ?? row.value)
  const directUnit = readTrimmedString(row.unit)
  if (directAmount !== undefined || directUnit) {
    return {
      ...(directAmount !== undefined ? { amount: directAmount } : {}),
      ...(directUnit ? { unit: directUnit } : {}),
    }
  }

  if (Array.isArray(row.quantity)) {
    for (const entry of row.quantity) {
      if (!isRecord(entry)) continue
      const qty = readQuantityScalar(entry.quantity ?? entry.amount ?? entry.value)
      const unit = readTrimmedString(entry.unit)
      if (qty !== undefined || unit) {
        return {
          ...(qty !== undefined ? { amount: qty } : {}),
          ...(unit ? { unit } : {}),
        }
      }
    }
  }

  return {}
}

function extractIngredientForm(row: Record<string, unknown>): string | undefined {
  const direct = readTrimmedString(row.form)
  if (direct) return direct

  if (!Array.isArray(row.forms)) return undefined
  const names = row.forms
    .map((entry) =>
      readTrimmedString(entry) ?? (isRecord(entry) ? readTrimmedString(entry.name) : undefined),
    )
    .filter((entry): entry is string => entry !== undefined)
  return names.length > 0 ? [...new Set(names)].join(', ') : undefined
}

function extractIngredientNote(
  row: Record<string, unknown>,
  form: string | undefined,
): string | undefined {
  const note = firstTrimmedString(row.note, row.notes)
  if (!note || note === form || note.length > 160) return undefined
  return note
}

function extractNutritionRows(
  label: Record<string, unknown>,
): CompactSupplementNutritionRow[] {
  if (!Array.isArray(label.nutritionRows)) return []

  const rows: CompactSupplementNutritionRow[] = []
  for (const row of label.nutritionRows.slice(0, MAX_NUTRITION_ROWS)) {
    if (!isRecord(row)) continue
    const name = readTrimmedString(row.name)
    if (!name) continue
    const amount = readQuantityScalar(row.amount ?? row.value)
    const unit = readTrimmedString(row.unit)
    rows.push({
      name,
      ...(amount !== undefined ? { amount } : {}),
      ...(unit ? { unit } : {}),
    })
  }
  return rows
}

function extractOtherIngredients(label: Record<string, unknown>): string | undefined {
  const raw = label.otherIngredients ?? label.otheringredients ?? label.ingredientText
  const formatted = formatOtherIngredientsValue(raw)
  if (!formatted) return undefined
  return formatted.length <= MAX_OTHER_INGREDIENTS_CHARS
    ? formatted
    : `${formatted.slice(0, MAX_OTHER_INGREDIENTS_CHARS - 3).trimEnd()}...`
}

function formatOtherIngredientsValue(value: unknown): string | undefined {
  const direct = readCollapsedText(value)
  if (direct) return direct

  if (Array.isArray(value)) {
    return joinUniqueIngredientNames(value)
  }

  if (isRecord(value)) {
    const text = readCollapsedText(value.text)
    if (text) return text
    if (Array.isArray(value.ingredients)) {
      return joinUniqueIngredientNames(value.ingredients)
    }
  }

  return undefined
}

function joinUniqueIngredientNames(values: readonly unknown[]): string | undefined {
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of values) {
    const name = readCollapsedText(entry)
      ?? (isRecord(entry) ? readCollapsedText(entry.name) : undefined)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names.length > 0 ? names.join(', ') : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readCollapsedText(value: unknown): string | undefined {
  const trimmed = readTrimmedString(value)
  return trimmed ? trimmed.replace(/\s+/gu, ' ') : undefined
}

function firstTrimmedString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = readTrimmedString(value)
    if (text) return text
  }
  return undefined
}

function readScalarText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return readTrimmedString(value)
}

function readQuantityScalar(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  return readTrimmedString(value)
}

function readNonnegativeNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  return undefined
}
