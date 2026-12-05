"""Import a reviewed research catalog without changing its class IDs or content."""
import json
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

if __name__ == "__main__":
    raw = Path(sys.argv[1]).read_bytes()
    catalog = json.loads(raw)
    version = catalog["version"]
    ids = [row["id"] for row in catalog["classes"]]
    if not re.fullmatch(r"time-\d+", version) or len(set(ids)) != len(ids):
        raise ValueError("Invalid catalog version or duplicate class")
    dest = Path(__file__).resolve().parents[2] / "src/lib/health-time"
    target = dest / f"catalog.{version}.json"
    # Publish a complete file exclusively, even if two importers race.
    with NamedTemporaryFile(dir=dest) as staged:
        staged.write(raw)
        staged.flush()
        try:
            target.hardlink_to(staged.name)
        except FileExistsError:
            if target.read_bytes() != raw:
                raise ValueError("Changed catalog bytes require a new version") from None
