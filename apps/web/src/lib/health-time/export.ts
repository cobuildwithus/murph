import "server-only";
import { getPrisma } from "../prisma";
import { openTimeReceipts } from "./receipt";

/** Settings approval permits export of the owner's retained receipts, including after withdrawal. */
export async function exportTime(memberId: string, assertCurrent: () => Promise<void>) {
  const readPage = (after?: string) => getPrisma().healthTimeEntry.findMany({
    where: { memberId, lookup: after ? { gt: after } : undefined },
    orderBy: { lookup: "asc" }, take: 64,
  });
  const first = await readPage();
  if (!first.length) return null;
  return async function* records() {
    let page = first;
    while (page.length) {
      await assertCurrent();
      const receipts = await openTimeReceipts(memberId, page);
      await assertCurrent();
      yield JSON.stringify({ healthTimeEntries: receipts }) + "\n";
      if (page.length < 64) return;
      page = await readPage(page[page.length - 1].lookup);
    }
  };
}
