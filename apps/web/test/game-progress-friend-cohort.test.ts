import { DatabaseSync } from "node:sqlite";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ query: vi.fn(), departure: vi.fn(), open: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ $queryRaw: mocks.query, gamePlayer: { findFirst: mocks.departure } }) }));
vi.mock("@/src/lib/game/crypto", async original => ({ ...await original<typeof import("@/src/lib/game/crypto")>(), openGameTexts: mocks.open }));
import { getPrisma } from "@/src/lib/prisma";
import { friendCohortIds, readFriendCohort } from "@/src/lib/game/progress/friend-cohort";

let db: DatabaseSync;
beforeEach(() => {
  vi.resetAllMocks();
  db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE hosted_member (id text PRIMARY KEY, suspended_at text);
    CREATE TABLE game_profile (member_id text PRIMARY KEY, first_name_encrypted text, photo_key text, created_at text, time_zone text);
    CREATE TABLE game (id text PRIMARY KEY, status text);
    CREATE TABLE game_player (game_id text, member_id text, joined_at text, left_at text);
    CREATE TABLE game_block (blocker_member_id text, blocked_member_id text);
    INSERT INTO hosted_member VALUES ('reader',NULL),('partner',NULL),('suspended','y'),('left',NULL),('unrelated',NULL);
    INSERT INTO game_profile SELECT id, 'cipher', NULL, '2026-08-19', 'UTC' FROM hosted_member;
    INSERT INTO game VALUES ('current','live'),('second','settled');
    INSERT INTO game_player VALUES ('current','reader','y',NULL),('current','partner','y',NULL),
      ('second','reader','y',NULL),('second','partner','y',NULL),('current','suspended','y',NULL),('current','left','y','y');
  `);
  mocks.query.mockImplementation((query: Prisma.Sql) => db.prepare(query.sql).all(...query.values.map(String))
    .map(row => row.createdAt ? { ...row, createdAt: new Date(String(row.createdAt)) } : row));
  mocks.open.mockImplementation((rows: { memberId: string }[]) => rows.map(row => row.memberId));
});
afterEach(() => db.close());

it.each([["reader", "partner"], ["partner", "reader"]])("filters a block by %s before opening names and on the final check", async (from, to) => {
  db.prepare("INSERT INTO game_block VALUES (?,?)").run(from, to);
  expect((await readFriendCohort("reader")).people.map(person => person.memberId)).toEqual(["reader"]);
  expect(mocks.open.mock.calls[0][0].map((row: { memberId: string }) => row.memberId)).toEqual(["reader"]);
  expect((await friendCohortIds("reader", getPrisma())).ids).toEqual(["reader"]);
});

it("reads distinct eligible profiles in one query, alongside the departure notice", async () => {
  expect((await readFriendCohort("reader")).people.map(person => person.memberId)).toEqual(["partner", "reader"]);
  expect(mocks.query).toHaveBeenCalledOnce();
  expect(mocks.departure).toHaveBeenCalledOnce();
});
