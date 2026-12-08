"""Versioned catalogue imports preserve outstanding pins."""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class CatalogImportTest(unittest.TestCase):
    def test_existing_label_requires_identical_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "scripts/health-time/catalog.py"
            dest = root / "src/lib/health-time"
            script.parent.mkdir(parents=True)
            dest.mkdir(parents=True)
            shutil.copyfile(Path(__file__).with_name("catalog.py"), script)
            source = root / "input.json"
            raw = b'{"version":"time-2","classes":[{"id":"running"}]}'
            source.write_bytes(raw)

            def run():
                return subprocess.run([sys.executable, str(script), str(source)], capture_output=True).returncode

            self.assertEqual(run(), 0)
            self.assertEqual(run(), 0)
            source.write_bytes(raw + b"\n")
            self.assertNotEqual(run(), 0)
            self.assertEqual((dest / "catalog.time-2.json").read_bytes(), raw)
            source.write_bytes(raw.replace(b"time-2", b"time-3"))
            self.assertEqual(run(), 0)
            self.assertEqual((dest / "catalog.time-3.json").read_bytes(), source.read_bytes())


if __name__ == "__main__":
    unittest.main()
