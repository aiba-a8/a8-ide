"""Build a macOS .icns file from the 1024px app icon."""

from pathlib import Path
from struct import pack
from subprocess import run
import sys
import tempfile

source = Path(sys.argv[1]).resolve()
output = Path(sys.argv[2]).resolve()
sizes = [
    ("icp4", 16),
    ("icp5", 32),
    ("icp6", 64),
    ("ic07", 128),
    ("ic08", 256),
    ("ic09", 512),
    ("ic10", 1024),
]

chunks = []
with tempfile.TemporaryDirectory() as directory:
    for kind, size in sizes:
        path = Path(directory) / f"{size}.png"
        run(
            ["sips", "-s", "format", "png", "-z", str(size), str(size),
             str(source), "--out", str(path)],
            check=True,
            capture_output=True,
        )
        data = path.read_bytes()
        chunks.append(pack(">4sI", kind.encode(), len(data) + 8) + data)

body = b"".join(chunks)
output.write_bytes(pack(">4sI", b"icns", len(body) + 8) + body)
