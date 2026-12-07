import "server-only";
import { settleHealthReads } from "./input-authority";
import { Prisma } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { readRecordingAmounts } from "../health-time/recording-amounts";
import { readPairBoard } from "../game/board";
import { openGameTexts } from "../game/crypto";
import { assertGameMemberAuthCurrentForRead } from "../game/http/auth";
import { gameNotFound } from "../game/http/errors";
import { GameRequestTiming } from "../game/http/timing";
import { gameMediaUrl } from "../game/views";
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "../hosted-onboarding/shared";
import { hostedLaunchConsentGrantedSql } from "../legal/consent";
import { signedPrivateImage, type PrivateImageDelivery, type PrivateImageVariant } from "../private-images";
import { getPrisma } from "../prisma";
import { eligibleHealthAuthorsSql, findVisibleHealthPost, healthMemberAccessSql, healthPostAudienceSql, visibleHealthCommentOnPostSql, visibleHealthCommentSql, visibleHealthPersonSql, visibleHealthPostSql } from "./audience";
import { prepareExtendedProfile } from "../health-profile/profile";
import { openHealthPainting, openHealthPostCards, openHealthPostPageTexts, openHealthTexts } from "./crypto";
import { isPostedRouteMap, postedRouteMap, type FrozenHealthCard } from "./card-options";
import { withCardPicture } from "./pictures";
import { openHealthCursor, sealHealthCursor, type HealthPagePosition } from "./cursor";
import type { HealthPostPageQuery } from "./request";
import { parseStoredCard } from "./stored-cards";

const PAGE_SIZE = 20;
// Signed links last five minutes, so only the first screen comes signed, in one round beside the
// text decrypts. Further posts' images use the image GETs as they show.
const SIGNED_POSTS = 6;
// A link is optional: one not signed in time is left out, and the app asks the image's own GET.
const SIGNING_DEADLINE_MS = 2_000;
type Db = Prisma.TransactionClient;
type Auth = HostedNativeMemberAuth;
interface Identity { authorMemberId: string; firstNameEncrypted: string | null; photoKey: string | null }
interface PostAttachments {
  attachmentId: string | null; paintingId: string | null;
  photoImageKey?: string | null; paintingImageKey?: string | null;
}
interface PostRow extends Identity, HealthPagePosition, Partial<PostAttachments> {
  activityId?: string | null;
  receiptOnly: boolean;
  version: number; captionEncrypted: string | null; cardsEncrypted: string[]; cheered: boolean;
}
interface CurrentPostRow extends Pick<PostRow, "id" | "authorMemberId" | "version" | "receiptOnly">, PostAttachments {
  painted: boolean; activityId?: string | null;
}
interface CommentRow extends Identity, HealthPagePosition {
  postId: string; parentId: string | null; bodyEncrypted: string; visibility: "everyone" | "poster";
  recipientMemberId: string | null; recipientFirstNameEncrypted: string | null;
}

function cursorWhere(cursor: HealthPagePosition | undefined, position: Prisma.Sql) {
  return cursor ? Prisma.sql`AND ${position} < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty;
}

function finishRead<T>(auth: Auth, read: (tx: Db) => Promise<T>) {
  return getPrisma().$transaction(async tx => {
    await assertGameMemberAuthCurrentForRead(auth, tx);
    return read(tx);
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

async function names(rows: readonly Identity[]) {
  const unique = [...new Map(rows.map(row => [row.authorMemberId, row])).values()];
  const opened = await openGameTexts(unique.map(row => ({ memberId: row.authorMemberId, table: "game_profile",
    rowId: row.authorMemberId, field: "first_name", value: row.firstNameEncrypted })));
  return new Map(unique.map((row, index) => [row.authorMemberId, {
    firstName: opened[index], avatarUrl: row.photoKey ? gameMediaUrl(row.photoKey) : null,
  }]));
}

interface PostFilter { author?: string; postId?: string; cursor?: HealthPagePosition; signed?: boolean; recordings?: boolean }
interface HealthPostReceipt { id: string; createdAt: string; version: number }
export interface PublishedHealthPost extends HealthPostReceipt {
  time?: { amount: number };
  authorMemberId: string; firstName: string | null; avatarUrl: string | null;
  caption: string | null; cheered: boolean; cards: Array<FrozenHealthCard & { spec: { picture?: string } }>;
  attachmentId: string | null; photoDelivery?: PrivateImageDelivery;
}

// A withdrawn author still needs an ID to delete a post. Its content stays sealed.
function ownerReceiptOnlySql(viewer: string) {
  return Prisma.sql`(p.author_member_id = ${viewer} AND NOT (${hostedLaunchConsentGrantedSql(Prisma.sql`${viewer}::text`)}))`;
}

const publishedAttachments = Prisma.sql`
  LEFT JOIN health_post_attachment photo ON photo.post_id = p.id AND photo.member_id = p.author_member_id
    AND photo.kind = 'photo' AND photo.status = 'published'
  LEFT JOIN health_post_attachment painting ON painting.post_id = p.id AND painting.member_id = p.author_member_id
    AND painting.kind = 'painting' AND painting.status = 'published'`;
const attachmentIds = Prisma.sql`photo.id AS "attachmentId", painting.id AS "paintingId"`;

// Like the painting GET, require the viewer's active access and launch consent as well as the post audience.
function imageKeysSql(viewer: string) {
  return Prisma.sql`photo.image_key AS "photoImageKey",
    CASE WHEN ${healthMemberAccessSql(Prisma.sql`${viewer}::text`)} THEN painting.image_key END AS "paintingImageKey"`;
}

function ownActivityJoin(viewer: string) {
  return Prisma.sql`LEFT JOIN health_activity activity ON activity.post_id = p.id
      AND activity.member_id = p.author_member_id AND p.author_member_id = ${viewer} AND activity.deleted_at IS NULL`;
}

export function healthPostPageSql(viewerId: string, filter: PostFilter) {
  const seek = cursorWhere(filter.cursor, Prisma.sql`(p.created_at, p.id)`);
  const limit = PAGE_SIZE + 1;
  // Seek each eligible author by index. An empty feed never walks other people's post histories.
  // deleted_at is always NULL here; naming that index column keeps the suffix ordered in PostgreSQL.
  const page = filter.postId || filter.author ? Prisma.sql`
    SELECT p.id, p.created_at FROM health_post p WHERE ${visibleHealthPostSql(viewerId, "includeOwnerReceipt")}
      ${filter.author ? Prisma.sql`AND p.author_member_id = ${filter.author}` : Prisma.empty}
      ${filter.postId ? Prisma.sql`AND p.id = ${filter.postId}::uuid` : Prisma.empty} ${seek}
    ORDER BY p.deleted_at, p.created_at DESC, p.id DESC LIMIT ${limit}` : Prisma.sql`
    SELECT recent.* FROM (${eligibleHealthAuthorsSql(viewerId)}) authors
    CROSS JOIN LATERAL (
      SELECT p.id, p.created_at FROM health_post p WHERE p.author_member_id = authors.member_id AND p.deleted_at IS NULL
        AND ${healthPostAudienceSql(viewerId)} ${seek}
      ORDER BY p.deleted_at, p.created_at DESC, p.id DESC LIMIT ${limit}
    ) recent ORDER BY recent.created_at DESC, recent.id DESC LIMIT ${limit}`;
  return Prisma.sql`WITH page AS MATERIALIZED (${page})
    SELECT p.id, p.author_member_id AS "authorMemberId", p.created_at AS "createdAt", p.version, ${ownerReceiptOnlySql(viewerId)} AS "receiptOnly",
      ${filter.recordings ? Prisma.sql`activity.id AS "activityId",` : Prisma.empty}
      p.caption_encrypted AS "captionEncrypted", p.cards_encrypted AS "cardsEncrypted",
      profile.first_name_encrypted AS "firstNameEncrypted", profile.photo_key AS "photoKey",
      ${filter.signed ? Prisma.sql`${attachmentIds}, ${imageKeysSql(viewerId)},` : Prisma.empty}
      EXISTS (SELECT 1 FROM health_post_cheer cheer WHERE cheer.post_id = p.id AND cheer.member_id = ${viewerId}) AS cheered
    FROM page picked JOIN health_post p ON p.id = picked.id
    LEFT JOIN game_profile profile ON profile.member_id = p.author_member_id
    ${filter.recordings ? ownActivityJoin(viewerId) : Prisma.empty}
    ${filter.signed ? publishedAttachments : Prisma.empty}
    ORDER BY p.created_at DESC, p.id DESC`;
}

/**
 * A run's map card carries its post's painting once it is stored, and for
 * the first five minutes while it is being made: until then the app asks
 * again every 15 seconds and draws its own map. Cards posted before
 * paintings were per post name a retired shared area painting.
 */
function withRoutePainting(spec: FrozenHealthCard["spec"], painting: string | undefined, paintingDelivery?: PrivateImageDelivery): FrozenHealthCard["spec"] {
  if (!isPostedRouteMap(spec)) return spec;
  const chart: typeof spec.chart & { art?: unknown } = { ...spec.chart };
  delete chart.art;
  delete chart.painting;
  delete chart.paintingDelivery;
  return { ...spec, chart: { ...chart, ...(painting && { painting }), ...(paintingDelivery && { paintingDelivery }) } };
}

function readFrozenCards(fields: readonly (string | null)[]): FrozenHealthCard[] | null {
  const cards: FrozenHealthCard[] = [];
  for (const field of fields) {
    if (field === null) return null;
    const card = parseStoredCard(field);
    if (!card) return null;
    cards.push(card);
  }
  return cards;
}

type PostImage = { id: string; postId: string; memberId: string; kind: "photo" | "painting"; imageKey: string };
type SignedPostImages = Map<string, PostImage & { delivery: PrivateImageDelivery }>;

/** A painting signed for a post whose map is not posted is never attached: see withRoutePainting. */
function postImages(row: PostRow): PostImage[] {
  const binding = { memberId: row.authorMemberId, postId: row.id };
  return [
    ...(row.attachmentId && row.photoImageKey
      ? [{ ...binding, kind: "photo" as const, id: row.attachmentId, imageKey: row.photoImageKey }] : []),
    ...(row.paintingId && row.paintingImageKey
      ? [{ ...binding, kind: "painting" as const, id: row.paintingId, imageKey: row.paintingImageKey }] : []),
  ];
}

async function signedInTime(image: PostImage) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => { timer = setTimeout(resolve, SIGNING_DEADLINE_MS, null); });
  const signing = signedPrivateImage(image.memberId, image.imageKey, "photo", SIGNING_DEADLINE_MS).catch(() => null);
  return Promise.race([signing, late]).finally(() => clearTimeout(timer));
}

async function signPostImages(images: PostImage[]) {
  const signed: SignedPostImages = new Map();
  await Promise.all(images.map(async image => {
    const delivery = await signedInTime(image);
    if (delivery) signed.set(image.id, { ...image, delivery });
  }));
  return signed;
}

/** A published slot can change without a post edit. Match its binding after signing. */
function currentDelivery(
  signed: SignedPostImages, row: Pick<PostRow, "id" | "authorMemberId">, kind: PostImage["kind"],
  id: string | null, key?: string | null,
) {
  const image = id && signed.get(id);
  if (image && image.kind === kind && image.imageKey === key && image.memberId === row.authorMemberId && image.postId === row.id) {
    return image.delivery;
  }
}

async function preparePosts(db: Db, viewer: string, filter: Omit<PostFilter, "recordings">, timing?: GameRequestTiming, auth?: Auth) {
  const measure = <T>(phase: string, work: () => Promise<T>) => timing ? timing.measure(phase, work) : work();
  const fetched = await measure("page", () => db.$queryRaw<PostRow[]>(healthPostPageSql(viewer, { ...filter, recordings: Boolean(auth) })));
  const rows = fetched.slice(0, PAGE_SIZE);
  const readable = rows.filter(row => !row.receiptOnly);
  const fields = readable.flatMap(row => {
    const target = { memberId: row.authorMemberId, table: "health_post", rowId: row.id } as const;
    const entries = row.cardsEncrypted.map((value, index) => ({ ...target, field: `card:${index}`, value }));
    if (row.captionEncrypted !== null) entries.unshift({ ...target, field: "caption", value: row.captionEncrypted });
    return entries;
  });
  const recordings = new Map(readable.flatMap(row => row.authorMemberId === viewer && row.activityId ? [[row.id, row.activityId] as const] : []));
  const signing = measure("sign", () => signPostImages(readable.slice(0, SIGNED_POSTS).flatMap(postImages)));
  const [identities, content, nextCursor, amounts, signed] = await measure("texts", () => settleHealthReads([names(readable),
    filter.postId ? openHealthTexts(fields) : openHealthPostPageTexts(fields),
    sealHealthCursor(viewer, filter.author ? `profile:${filter.author}` : "feed", fetched.length > PAGE_SIZE ? rows.at(-1) : undefined),
    auth && recordings.size ? readRecordingAmounts(auth, [...recordings.values()]) : undefined,
    signing,
  ]));
  let index = 0;
  const posts = rows.map(row => {
    const receipt = { id: row.id, createdAt: row.createdAt.toISOString(), version: row.version };
    if (row.receiptOnly) return { receipt };
    const caption = row.captionEncrypted === null ? null : content[index++];
    const cardFields = content.slice(index, index + row.cardsEncrypted.length);
    index += row.cardsEncrypted.length;
    const cards = readFrozenCards(cardFields);
    if (!cards || (row.captionEncrypted !== null && caption === null)) {
      if (filter.postId) throw new Error("Unreadable health post.");
      return null;
    }
    return { receipt, post: {
      ...receipt, authorMemberId: row.authorMemberId, ...identities.get(row.authorMemberId)!,
      cheered: row.cheered, caption, cards,
    } };
  });
  const available = posts.filter(row => row !== null);
  if (available.length < rows.length) {
    console.warn("Unreadable health posts omitted from page.", { count: rows.length - available.length });
  }
  return { posts: available, nextCursor, signed, amounts, recordings };
}

type PreparedPosts = Awaited<ReturnType<typeof preparePosts>>;

/** Reject edits, deletion, revoked consent and changed relationships after all slow work. */
async function currentPostRows(db: Db, viewer: string, page: PreparedPosts) {
  if (!page.posts.length) return [];
  const recordings = page.recordings.size > 0;
  const ids = page.posts.map(({ receipt }) => Prisma.sql`${receipt.id}::uuid`);
  return db.$queryRaw<CurrentPostRow[]>`
    SELECT p.id, p.author_member_id AS "authorMemberId", p.version, ${ownerReceiptOnlySql(viewer)} AS "receiptOnly",
      ${recordings ? Prisma.sql`activity.id AS "activityId",` : Prisma.empty}
      ${attachmentIds}, ${page.signed.size ? Prisma.sql`${imageKeysSql(viewer)},` : Prisma.empty}
      (painting.id IS NOT NULL OR p.painting_encrypted IS NOT NULL OR p.created_at > now() - interval '5 minutes') AS painted
    FROM health_post p ${publishedAttachments}
    ${recordings ? ownActivityJoin(viewer) : Prisma.empty}
    WHERE p.id IN (${Prisma.join(ids)}) AND ${visibleHealthPostSql(viewer, "includeOwnerReceipt")}`;
}

function finishPosts(viewer: string, page: PreparedPosts, rows: CurrentPostRow[]) {
  const current = new Map(rows.map(row => [row.id, row]));
  const posts = page.posts.flatMap<HealthPostReceipt | PublishedHealthPost>(({ receipt, post }) => {
    const row = current.get(receipt.id);
    if (row?.version !== receipt.version) return [];
    if (row.receiptOnly || !post) return [receipt];
    const photoDelivery = currentDelivery(page.signed, row, "photo", row.attachmentId, row.photoImageKey);
    const paintingDelivery = currentDelivery(page.signed, row, "painting", row.paintingId, row.paintingImageKey);
    const paintingVersion = row.paintingId ? `?v=${row.paintingId}` : "";
    const painting = row.painted ? `/api/game/v1/health/posts/${row.id}/painting${paintingVersion}` : undefined;
    const cards = post.cards.map(card => ({
      ...card, spec: withCardPicture(withRoutePainting(card.spec, painting, paintingDelivery), card.id, receipt.id),
    }));
    const amount = post.authorMemberId === viewer && row.authorMemberId === viewer && row.activityId && page.recordings.get(row.id) === row.activityId && page.amounts?.get(row.activityId);
    return [{ ...post, ...(amount && { time: { amount } }), attachmentId: row.attachmentId, ...(photoDelivery && { photoDelivery }), cards } satisfies PublishedHealthPost];
  });
  return { posts, nextCursor: page.nextCursor };
}

/** Vercel's cron, each minute: this route's pool open for the app's next feed. */
export async function warmHealthFeed() {
  await getPrisma().$queryRaw`SELECT 1`;
}

export async function readHealthFeed(auth: Auth, query: HealthPostPageQuery = {}) {
  const db = getPrisma(), viewer = auth.member.id, timing = new GameRequestTiming("game.health.feed.read.timing");
  const cursor = await timing.measure("cursor", () => openHealthCursor(viewer, "feed", query.cursor));
  const page = await preparePosts(db, viewer, { cursor, signed: query.delivery === "signed" }, timing, auth);
  const feed = await timing.measure("finish", () => finishRead(auth, async tx =>
    finishPosts(viewer, page, await currentPostRows(tx, viewer, page))));
  timing.log({ posts: feed.posts.length, signed: page.signed.size, next: Boolean(query.cursor) });
  return feed;
}

export async function readHealthPost(auth: Auth, postId: string, signed = false) {
  const db = getPrisma(), viewer = auth.member.id;
  const page = await preparePosts(db, viewer, { postId, signed });
  const rows = await finishRead(auth, tx => currentPostRows(tx, viewer, page));
  const { posts } = finishPosts(viewer, page, rows);
  if (!posts[0]) throw gameNotFound();
  return { post: posts[0] };
}

export async function readVisibleFrozenCard(viewer: string, postId: string, cardId: string, signal: AbortSignal) {
  const [post] = await getPrisma().$queryRaw<Pick<PostRow, "authorMemberId" | "cardsEncrypted" | "version">[]>`
    SELECT p.author_member_id AS "authorMemberId", p.cards_encrypted AS "cardsEncrypted", p.version
    FROM health_post p WHERE p.id = ${postId}::uuid AND ${visibleHealthPostSql(viewer)}`;
  if (!post) throw gameNotFound();
  const fields = post.cardsEncrypted.map((value, index) => ({
    memberId: post.authorMemberId, table: "health_post" as const, rowId: postId, field: `card:${index}`, value,
  }));
  const opened = await openHealthTexts(fields, signal);
  const card = readFrozenCards(opened)?.find(card => card.id === cardId);
  if (!card) throw gameNotFound();
  return { spec: card.spec, version: post.version, authorMemberId: post.authorMemberId };
}

export function assertVisibleFrozenCardCurrent(auth: Auth, postId: string, version: number) {
  return finishRead(auth, async tx => {
    const viewer = auth.member.id;
    await assertBrowserVaultMemberAuthority({ memberId: viewer, prisma: tx });
    if ((await findVisibleHealthPost(tx, viewer, postId))?.version !== version) throw gameNotFound();
  });
}

/** A run post's painting, for the post's audience only, while the post still carries its map. */
export async function readVisiblePostPainting(auth: Auth, postId: string, variant: PrivateImageVariant) {
  const db = getPrisma();
  const post = await findVisibleHealthPost(db, auth.member.id, postId);
  if (!post) throw gameNotFound();
  const row = await db.healthPost.findFirst({ where: { id: postId, version: post.version, deletedAt: null },
    select: { paintingEncrypted: true, cardsEncrypted: true, attachments: {
      where: { memberId: post.authorMemberId, kind: "painting", status: "published" }, select: { imageKey: true }, take: 1,
    } } });
  const imageKey = row?.attachments[0]?.imageKey;
  if (!row || (!imageKey && !row.paintingEncrypted)) throw gameNotFound();
  // An older Web that removed the map left its painting stored: never serve one without its route.
  if (!postedRouteMap(await openHealthPostCards(post.authorMemberId, postId, row.cardsEncrypted))) throw gameNotFound();
  const image = imageKey ? await signedPrivateImage(post.authorMemberId, imageKey, variant)
    : await openHealthPainting({ memberId: post.authorMemberId, postId, value: row.paintingEncrypted! });
  if (!image) throw gameNotFound();
  try {
    await assertVisibleFrozenCardCurrent(auth, postId, post.version);
    return image;
  } catch (error) {
    if (image instanceof Uint8Array) image.fill(0);
    throw error;
  }
}

function recipientFirstNameSql(viewerId: string) {
  // A poster still owns the reply after losing access to the recipient's profile.
  return Prisma.sql`CASE WHEN c.recipient_member_id IS NOT NULL THEN (
    SELECT recipient.first_name_encrypted FROM game_profile recipient
    WHERE recipient.member_id = c.recipient_member_id AND ${visibleHealthPersonSql(viewerId, Prisma.sql`recipient.member_id`)}
  ) END`;
}

function commentContentSql(viewerId: string) {
  return Prisma.sql`SELECT c.id, c.post_id AS "postId", c.parent_comment_id AS "parentId", c.author_member_id AS "authorMemberId",
      c.created_at AS "createdAt", c.body_encrypted AS "bodyEncrypted", c.visibility,
      c.recipient_member_id AS "recipientMemberId", ${recipientFirstNameSql(viewerId)} AS "recipientFirstNameEncrypted",
      profile.first_name_encrypted AS "firstNameEncrypted", profile.photo_key AS "photoKey"
    FROM health_post_comment c
    LEFT JOIN game_profile profile ON profile.member_id = c.author_member_id`;
}

export function healthCommentPageSql(viewerId: string, postId: string, posterId: string, position?: HealthPagePosition) {
  return Prisma.sql`${commentContentSql(viewerId)}
    WHERE c.post_id = ${postId}::uuid AND ${visibleHealthCommentOnPostSql(viewerId, Prisma.sql`${posterId}::text`)}
      ${cursorWhere(position, Prisma.sql`(c.created_at, c.id)`)}
    ORDER BY c.deleted_at, c.created_at DESC, c.id DESC LIMIT ${PAGE_SIZE + 1}`;
}

// Start only at missing parents of the selected page. UNION visits a shared ancestor once.
async function missingAncestorIds(db: Db, postId: string, page: CommentRow[]) {
  const onPage = new Set(page.map(row => row.id));
  const parents = page.flatMap(row => row.parentId && !onPage.has(row.parentId) ? [row.parentId] : []);
  if (!parents.length) return [];
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_comment_id FROM health_post_comment WHERE post_id = ${postId}::uuid AND id = ANY(${parents}::uuid[])
      UNION
      SELECT c.id, c.parent_comment_id FROM ancestors a JOIN health_post_comment c ON c.id = a.parent_comment_id
      WHERE c.post_id = ${postId}::uuid
    )
    SELECT id FROM ancestors`;
  return rows.map(row => row.id).filter(id => !onPage.has(id));
}

interface CheckedComment extends HealthPagePosition {
  parentId: string | null;
  deleted: boolean;
  readable: boolean;
  recipientFirstNameEncrypted: string | null;
}

export async function readHealthComments(auth: Auth, postId: string, cursor?: string | null) {
  const db = getPrisma(), viewer = auth.member.id;
  const parent = await findVisibleHealthPost(db, viewer, postId);
  if (!parent) throw gameNotFound();
  const collection = `comments:${postId}`;
  const position = await openHealthCursor(viewer, collection, cursor);
  const fetched = await db.$queryRaw<CommentRow[]>(healthCommentPageSql(viewer, postId, parent.authorMemberId, position));
  const page = fetched.slice(0, PAGE_SIZE);
  const ancestorIds = await missingAncestorIds(db, postId, page);
  const ancestorsToOpen = ancestorIds.length ? await db.$queryRaw<CommentRow[]>`
    ${commentContentSql(viewer)} JOIN health_post p ON p.id = c.post_id
    WHERE c.id = ANY(${ancestorIds}::uuid[]) AND c.post_id = ${postId}::uuid AND ${visibleHealthCommentSql(viewer)}` : [];
  const rows = [...page, ...ancestorsToOpen];
  const recipients = rows.flatMap(row => row.recipientMemberId && row.recipientFirstNameEncrypted !== null ? [{
    authorMemberId: row.recipientMemberId, firstNameEncrypted: row.recipientFirstNameEncrypted, photoKey: null,
  }] : []);
  // Prefer the full author profile when a recipient also wrote a comment on this page.
  const [identities, content, nextCursor] = await settleHealthReads([names([...recipients, ...rows]), openHealthTexts(rows.map(row => ({
    memberId: row.authorMemberId, table: "health_post_comment", rowId: row.id, field: "body", value: row.bodyEncrypted,
  }))), sealHealthCursor(viewer, collection, fetched.length > PAGE_SIZE ? page.at(-1) : undefined)]);
  const ids = [...page.map(row => row.id), ...ancestorIds];
  const [post, current] = await finishRead(auth, tx => Promise.all([
    findVisibleHealthPost(tx, viewer, postId),
    ids.length ? tx.$queryRaw<CheckedComment[]>`
      SELECT c.id, c.parent_comment_id AS "parentId", c.created_at AS "createdAt", c.deleted_at IS NOT NULL AS deleted,
        (${visibleHealthCommentOnPostSql(viewer, Prisma.sql`p.author_member_id`)}) AS readable,
        ${recipientFirstNameSql(viewer)} AS "recipientFirstNameEncrypted"
      FROM health_post_comment c JOIN health_post p ON p.id = c.post_id
      WHERE c.post_id = ${postId}::uuid AND c.id = ANY(${ids}::uuid[]) AND ${visibleHealthPostSql(viewer)}` : [],
  ]));
  if (!post) throw gameNotFound();
  const structure = new Map(current.map(row => [row.id, row]));
  const readable = new Map(rows.flatMap((row, index) => {
    const checked = structure.get(row.id);
    if (!checked?.readable) return [];
    const recipientFirstName = row.recipientMemberId && checked.recipientFirstNameEncrypted !== null
      && checked.recipientFirstNameEncrypted === row.recipientFirstNameEncrypted
      ? identities.get(row.recipientMemberId)!.firstName : null;
    return [[row.id, {
      id: row.id, postId, parentId: checked.parentId, authorMemberId: row.authorMemberId, ...identities.get(row.authorMemberId)!,
      createdAt: row.createdAt.toISOString(), visibility: row.visibility, body: content[index],
      recipientMemberId: row.recipientMemberId, recipientFirstName,
    }] as const];
  }));
  const comments = page.flatMap(row => readable.get(row.id) ?? []);
  const included = new Set(comments.map(row => row.id));
  const ancestors = [];
  for (const comment of comments) {
    let id = comment.parentId;
    while (id && !included.has(id)) {
      const row = structure.get(id);
      if (!row) break;
      included.add(id);
      ancestors.push(readable.get(id) ?? {
        id, postId, parentId: row.parentId, createdAt: row.createdAt.toISOString(),
        ...(row.deleted ? { deleted: true } : { hidden: true }),
      });
      id = row.parentId;
    }
  }
  return { comments, ancestors, nextCursor };
}

async function profileIdentity(db: Db, viewer: string, memberId: string) {
  const rows = await db.$queryRaw<(Identity & { allowed: boolean })[]>`SELECT (${visibleHealthPersonSql(viewer, Prisma.sql`person.id`)}) AS allowed, person.id AS "authorMemberId",
      profile.first_name_encrypted AS "firstNameEncrypted", profile.photo_key AS "photoKey"
    FROM hosted_member person LEFT JOIN game_profile profile ON profile.member_id = person.id
    WHERE person.id = ${memberId} AND ${visibleHealthPersonSql(viewer, Prisma.sql`person.id`, "includeOwnerReceipt")}`;
  if (!rows[0]) throw gameNotFound();
  return rows[0];
}

async function profileNumbers(viewer: string, memberId: string) {
  if (viewer === memberId) return null;
  try {
    const board = await readPairBoard(viewer, memberId);
    return board?.people.find(person => person.memberId === memberId)?.numbers ?? null;
  } catch {
    // Shared numbers are optional. The profile performs its own final access check.
    return null;
  }
}

export async function readHealthProfile(auth: Auth, memberId: string, query: HealthPostPageQuery = {}, signal = AbortSignal.timeout(15000)) {
  const db = getPrisma(), viewer = auth.member.id;
  const [identity, position] = await settleHealthReads([
    profileIdentity(db, viewer, memberId), openHealthCursor(viewer, `profile:${memberId}`, query.cursor),
  ]);
  const [opened, prepared, finishProfile, fallback] = await settleHealthReads([
    names([identity]), preparePosts(db, viewer, { author: memberId, cursor: position, signed: query.delivery === "signed" }),
    identity.allowed ? prepareExtendedProfile(auth, memberId, signal) : null,
    identity.allowed ? null : profileNumbers(viewer, memberId),
  ]);
  const [page, extended] = await db.$transaction(async tx => {
    const page = finishPosts(viewer, prepared, await currentPostRows(tx, viewer, prepared));
    if (finishProfile) return [page, await finishProfile(tx)] as const;
    await assertGameMemberAuthCurrentForRead(auth, tx);
    await profileIdentity(tx, viewer, memberId);
    return [page, null] as const;
  }, { ...HOSTED_ONBOARDING_TRANSACTION_OPTIONS, isolationLevel: "RepeatableRead" });
  return { memberId, ...opened.get(memberId)!, numbers: extended ? extended.numbers : fallback, ...page, ...extended?.extras };
}
