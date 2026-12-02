import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import { assertVisibleFrozenCardCurrent, readVisibleFrozenCard } from "../read";
import { cardPictureResponse, renderCardPicture } from "./render";

export async function visiblePostCardPicture(auth: HostedNativeMemberAuth, postId: string, cardId: string, signal: AbortSignal) {
  const { spec, version } = await readVisibleFrozenCard(auth.member.id, postId, cardId, signal);
  const png = await renderCardPicture(spec, signal);
  await assertVisibleFrozenCardCurrent(auth, postId, version);
  return cardPictureResponse(png);
}
