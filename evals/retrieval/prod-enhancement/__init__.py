"""PR #223: Production ranking enhancement & unified retrieval math-operator study."""
from __future__ import annotations

from pathlib import Path
import sys

PROD_DIR = Path(__file__).resolve().parent
RANKING_DIR = PROD_DIR.parent / "ranking-study"
SCORECARD_DIR = PROD_DIR.parent / "scorecard-study"

for _p in (PROD_DIR, RANKING_DIR, SCORECARD_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))
