"""Write the FastAPI OpenAPI schema to a file (used to generate frontend TypeScript types)."""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app.core.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402

out = Path(sys.argv[1])
app = create_app(Settings(database_url=f"sqlite:///{tempfile.mkdtemp()}/x.db", _env_file=None))
out.write_text(json.dumps(app.openapi(), indent=2, sort_keys=True) + "\n")
print(f"wrote {out}")
