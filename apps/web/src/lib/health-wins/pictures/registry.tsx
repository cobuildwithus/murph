import type { ReactElement } from "react";
import type { FrozenHealthCard } from "../card-options";
import { combineShapePicture, combineTestsPicture } from "./combine";

export type PictureSpec = FrozenHealthCard["spec"];
export type ChartType = PictureSpec["chart"]["type"];

/** Charts supported by the first iOS build that can display card pictures. */
export const NATIVE_CHART_TYPES = [
  "trend", "bars", "monthly_bars", "record", "map", "lab_trend", "gauge", "percentile", "two_bars",
  "skyline", "ladder", "week_dots", "sessions", "heart_rate", "duration", "route_map", "splits",
  "tally", "game_result", "medal", "hidden",
] as const satisfies readonly ChartType[];

type NativeChartType = typeof NATIVE_CHART_TYPES[number];
type PictureChartType = Exclude<ChartType, NativeChartType>;
export type CardPictureRenderer<T extends ChartType> = (
  spec: PictureSpec & { chart: { type: T } },
) => { element: ReactElement; width: number; height: number };

export const cardPictureRenderers: { [T in PictureChartType]: CardPictureRenderer<T> } = {
  combine_shape: spec => combineShapePicture(spec.chart),
  combine_tests: spec => combineTestsPicture(spec.chart),
};
