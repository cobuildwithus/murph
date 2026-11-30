"""Exercise the importer with Python assertions disabled."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch


class ReleaseImportTest(unittest.TestCase):
    def test_invalid_release_is_rejected_before_writing(self):
        importer = Path(__file__).with_name("reference.py")
        optimized = compile(importer.read_text(), str(importer), "exec", optimize=1)
        cases = [{"case": i, "history": [1]} for i in range(1071)]
        for version, rows, message in (
            ("r23.0", cases, "r24.0"),
            ("r24.0", cases[:-1], "1071"),
            ("r24.0", cases[:-1] + [cases[0]], "1071"),
            ("r24.0", [*cases[:-1], {"case": 1070, "history": []}], "history"),
        ):
            with self.subTest(version=version, message=message), tempfile.TemporaryDirectory() as folder:
                golden = Path(folder, "golden")
                golden.mkdir()
                (golden / "cases.json").write_text(json.dumps(rows))
                age = MagicMock()
                age.M = {"version": version, "knots": [], "prob": [], "ref": {}, "grip_ref": {},
                         "fit": {"coef": {}, "strength": {}}}
                with (
                    patch.dict(sys.modules, age=age, hazard=MagicMock()),
                    patch.object(sys, "argv", [str(importer), folder]),
                    patch.object(sys, "path", sys.path.copy()),
                    patch.object(sys, "dont_write_bytecode", True),
                    patch.object(Path, "write_text") as write,
                ):
                    with self.assertRaisesRegex(ValueError, message):
                        exec(optimized, {"__name__": "__main__", "__file__": str(importer)})
                    write.assert_not_called()


if __name__ == "__main__":
    unittest.main()
