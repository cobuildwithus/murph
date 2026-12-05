"""Import a reviewed research catalog without changing its class IDs or content."""
import json
import re
import sys
from pathlib import Path

if __name__ == "__main__":
    raw = Path(sys.argv[1]).read_bytes()
    catalog = json.loads(raw)
    version = catalog["version"]
    ids = [row["id"] for row in catalog["classes"]]
    if not re.fullmatch(r"time-\d+", version) or len(set(ids)) != len(ids):
        raise ValueError("Invalid catalog version or duplicate class")
    dest = Path(__file__).resolve().parents[2] / "src/lib/health-time"
    (dest / f"catalog.{version}.json").write_bytes(raw)
