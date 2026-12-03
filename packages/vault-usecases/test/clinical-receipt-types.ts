// Compile this consumer with --ignoreConfig to exercise installed package
// declarations without the workspace's source-path aliases.
import type { ClinicalChangeReceipt, ClinicalRetrievalBinding } from "@murphai/core";

type Witness = NonNullable<ClinicalChangeReceipt["witnesses"]>[number];
type Presentation = NonNullable<ClinicalChangeReceipt["presentation"]>;
type IsAny<T> = 0 extends (1 & T) ? true : false;
type AssertFalse<T extends false> = T;

export type ClinicalReceiptDeclarations = AssertFalse<
  | IsAny<ClinicalRetrievalBinding>
  | IsAny<ClinicalRetrievalBinding["parents"][number]["type"]>
  | IsAny<NonNullable<ClinicalChangeReceipt["binding"]>["representation"]>
  | IsAny<Witness>
  | IsAny<Witness["direct"]["sourceSystem"]>
  | IsAny<Witness["apple"]["version"]>
  | IsAny<Presentation>
  | IsAny<Presentation["visibleChanges"][number]["action"]>
  | IsAny<ClinicalChangeReceipt["identity"]["unit"]["kind"]>
  | IsAny<ClinicalChangeReceipt["changes"][number]["externalRef"]["system"]>
>;
