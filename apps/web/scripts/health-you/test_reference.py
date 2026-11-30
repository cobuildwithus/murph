"""Exercise the importer with Python assertions disabled."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path


class ReleaseImportTest(unittest.TestCase):
    def test_invalid_release_is_rejected_before_import(self):
        importer = Path(__file__).with_name("reference.py")
        module = {"__name__": "reference"}
        exec(compile(importer.read_text(), str(importer), "exec", optimize=1), module)
        model_hash = hashlib.sha256(b"").hexdigest()
        module["MODEL_SHA256"] = model_hash
        cases = [{"case": i, "history": {"age": 60}, "expected": {"version": "r25.0"}} for i in range(1218)]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for sub in ("qa", "model", "golden"):
                (root / sub).mkdir()
            for rows, receipt_changes, message in (
                (cases, {"version": "r24.0"}, "r25.0"),
                (cases, {"model_content_sha256": "changed"}, "model fingerprint"),
                (cases, {"reference_sha256": "changed"}, "reference fingerprint"),
                (cases[:-1], {}, "1218"),
                ([*cases[:-1], cases[0]], {}, "1218"),
                (cases, {"new_reference_histories": 1}, "147"),
                ([*cases[:-1], {**cases[-1], "history": {}}], {}, "history"),
                ([*cases[:-1], {**cases[-1], "expected": {"version": "r24.0"}}], {}, "R25"),
            ):
                with self.subTest(message=message):
                    golden = {"old.json": rows[:1071], "round25.json": rows[1071:]}
                    raw = json.dumps(golden).encode()
                    (root / "reference.json").write_bytes(raw)
                    for name, group in golden.items():
                        (root / "golden" / name).write_text(json.dumps(group))
                    receipt = dict(version="r25.0", model_content_sha256=model_hash,
                                   reference_sha256=hashlib.sha256(raw).hexdigest(),
                                   reference_histories=1218, new_reference_histories=147)
                    (root / "qa/freeze.json").write_text(json.dumps(receipt | receipt_changes))
                    with self.assertRaisesRegex(ValueError, message):
                        module["main"](root)


if __name__ == "__main__":
    unittest.main()
