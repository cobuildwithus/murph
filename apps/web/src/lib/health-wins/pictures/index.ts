import { cardPictureRenderers, type CardPictureRenderer, type ChartType, type PictureSpec } from "./registry";

export { NATIVE_CHART_TYPES } from "./registry";

export function cardPictureRenderer<T extends ChartType>(type: T): CardPictureRenderer<T> | undefined {
  const registry: { [K in ChartType]?: CardPictureRenderer<K> } = cardPictureRenderers;
  return Object.hasOwn(registry, type) ? registry[type] : undefined;
}

export function hasCardPicture(spec: PictureSpec) {
  return cardPictureRenderer(spec.chart.type) !== undefined;
}

/** Project the link only at a response boundary. Frozen post IDs can differ from spec IDs. */
export function withCardPicture<T extends PictureSpec>(spec: T, cardId: string, postId?: string) {
  if (!hasCardPicture(spec)) return spec;
  const id = encodeURIComponent(cardId);
  const path = postId === undefined ? `wins/${id}` : `posts/${postId}/cards/${id}`;
  return { ...spec, picture: `/api/game/v1/health/${path}/picture` };
}
