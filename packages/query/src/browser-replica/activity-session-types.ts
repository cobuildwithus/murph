export interface ProjectedActivitySession {
  type: "run" | "walk" | "sauna" | "hiit" | "basketball" | "other";
  date: string;
  minutes: number;
  zones?: {
    provider: "whoop" | "garmin" | "apple_watch" | "apple_health" | "fitbit" | "google_health";
    first: number;
    minutes: number[];
    reportedAt?: string;
  };
}

export const DETAILED_WORKOUT_TYPES = [
  "cycling",
  "swimming",
  "walking",
  "functional_fitness",
  "hiking",
  "yoga",
  "dance",
  "sports",
  "strength_training",
] as const;
export type DetailedWorkout = Omit<ProjectedActivitySession, "type"> & {
  type: (typeof DETAILED_WORKOUT_TYPES)[number];
};

/** Qualified source sessions retain their availability for private age history. */
export interface StrengthSession {
  type?: string;
  date: string;
  minutes: number;
  provider: string;
  id?: string;
  reportedAt?: string;
  receivedAt?: string;
}
