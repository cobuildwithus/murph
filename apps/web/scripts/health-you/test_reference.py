"""Exercise the importer with Python assertions disabled."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path


class ReleaseImportTest(unittest.TestCase):
    def setUp(self):
        importer = Path(__file__).with_name("reference.py")
        self.module = {"__name__": "reference"}
        exec(compile(importer.read_text(), str(importer), "exec", optimize=1), self.module)

    def test_changed_list_targets_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            targets = root / "r26.3/targets.json"
            targets.parent.mkdir(parents=True)
            targets.write_text("{}")
            with self.assertRaisesRegex(ValueError, "List target fingerprint"):
                self.module["list_targets"](root / "r26.3", {})

    def test_a_matching_receipt_still_requires_the_pinned_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "qa").mkdir()
            (root / "model").mkdir()
            (root / "model/parameters.json").write_bytes(b"{}")
            (root / "reference.json").write_bytes(b"[]")
            model_hash = hashlib.sha256(b"parameters.json\0{}").hexdigest()
            receipt = dict(version="r26.3", model_content_sha256=model_hash,
                           reference_sha256=hashlib.sha256(b"[]").hexdigest())
            (root / "qa/freeze.json").write_text(json.dumps(receipt))
            with self.assertRaisesRegex(ValueError, "model fingerprint"):
                self.module["release_cases"](root)
            self.module["MODEL_SHA256"] = model_hash
            with self.assertRaisesRegex(ValueError, "reference fingerprint"):
                self.module["release_cases"](root)

    def test_invalid_release_is_rejected_before_import(self):
        module = self.module
        model_hash = hashlib.sha256(b"").hexdigest()
        module["MODEL_SHA256"] = model_hash
        cases = [{"case": i, "history": {"age": 60}, "expected": {"version": "r26.3"}} for i in range(3286)]

        def groups(rows, move_from=None):
            result = {"old.json": rows[:1071], "round25.json": rows[1071:1218],
                      "round26.json": rows[1218:1316], "round261.json": rows[1316:2084],
                      "round262.json": rows[2084:2444], "round263.json": rows[2444:]}
            if move_from:
                result["old.json"].append(result[move_from].pop())
            return result

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for sub in ("qa", "model", "golden"):
                (root / sub).mkdir()
            for golden, receipt_changes, message in (
                (groups(cases), {"version": "r26.2"}, "r26.3"),
                (groups(cases), {"model_content_sha256": "changed"}, "model fingerprint"),
                (groups(cases), {"reference_sha256": "changed"}, "reference fingerprint"),
                (groups(cases[:-1]), {}, "3286"),
                (groups([*cases[:-1], cases[0]]), {}, "3286"),
                (groups(cases), {"new_reference_histories": 1}, "842"),
                (groups(cases, "round25.json"), {}, "147"),
                (groups(cases, "round26.json"), {}, "98"),
                (groups(cases, "round261.json"), {}, "768"),
                (groups(cases, "round262.json"), {}, "360"),
                (groups(cases, "round263.json"), {}, "842"),
                (groups([*cases[:-1], {**cases[-1], "history": {"checkins": []}}]), {}, "history"),
                (groups([*cases[:-1], {**cases[-1], "expected": {"version": "r26.2"}}]), {}, "r26.3"),
            ):
                with self.subTest(message=message):
                    raw = json.dumps(golden).encode()
                    module["REFERENCE_SHA256"] = hashlib.sha256(raw).hexdigest()
                    (root / "reference.json").write_bytes(raw)
                    for name, group in golden.items():
                        (root / "golden" / name).write_text(json.dumps(group))
                    receipt = dict(version="r26.3", model_content_sha256=model_hash,
                                   reference_sha256=hashlib.sha256(raw).hexdigest(),
                                   reference_histories=3286, new_reference_histories=842)
                    (root / "qa/freeze.json").write_text(json.dumps(receipt | receipt_changes))
                    with self.assertRaisesRegex(ValueError, message):
                        module["main"](root)


if __name__ == "__main__":
    unittest.main()
