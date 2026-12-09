"""PR #226: Spherical optimization, training-inference alignment, and query-adaptive navigation."""
from __future__ import annotations

from pathlib import Path
import sys

SPHERICAL_DIR = Path(__file__).resolve().parent
DIR_NAV_DIR = SPHERICAL_DIR.parent / "direction-navigation"
PROD_DIR = SPHERICAL_DIR.parent / "prod-enhancement"
RANKING_DIR = SPHERICAL_DIR.parent / "ranking-study"
SCORECARD_DIR = SPHERICAL_DIR.parent / "scorecard-study"

for _p in (SPHERICAL_DIR, DIR_NAV_DIR, PROD_DIR, RANKING_DIR, SCORECARD_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))
