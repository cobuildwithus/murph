interface RegistryLink<T extends string> {
  type: T;
  targetId: string;
}

export function createRegistryLinks<const T extends string>(types: readonly T[]) {
  const ranks = new Map(types.map((type, rank) => [type, rank]));
  return {
    read(extracted: readonly RegistryLink<string>[]): RegistryLink<T>[] {
      return extracted.flatMap((link) => {
        const type = types.find((candidate) => candidate === link.type);
        return type === undefined ? [] : [{ type, targetId: link.targetId }];
      });
    },
    sortedUnique(links: readonly RegistryLink<T>[]): RegistryLink<T>[] {
      const sorted = [...links].sort((left, right) => {
        const leftRank = ranks.get(left.type);
        const rightRank = ranks.get(right.type);
        if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) {
          return leftRank - rightRank;
        }
        return left.targetId.localeCompare(right.targetId);
      });
      const seen = new Set<string>();
      return sorted.filter((link) => {
        const key = `${link.type}:${link.targetId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    },
  };
}

export function linksFromIds<T extends string>(type: T, ids: readonly string[] | null | undefined): RegistryLink<T>[] {
  return (ids ?? []).map((targetId) => ({ type, targetId }));
}

export function linkTargetIds<T extends string>(
  links: readonly RegistryLink<T>[],
  type?: T,
): string[] | undefined {
  const ids = links.filter((link) => type === undefined || link.type === type).map((link) => link.targetId);
  return ids.length ? ids : undefined;
}
