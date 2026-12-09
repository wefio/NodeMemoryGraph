"""PR #225: Reachability upper bounds, perturbation curves, and direction navigation."""
from __future__ import annotations

from pathlib import Path
import sys

DIR_NAV_DIR = Path(__file__).resolve().parent
PROD_DIR = DIR_NAV_DIR.parent / "prod-enhancement"
RANKING_DIR = DIR_NAV_DIR.parent / "ranking-study"
SCORECARD_DIR = DIR_NAV_DIR.parent / "scorecard-study"

for _p in (DIR_NAV_DIR, PROD_DIR, RANKING_DIR, SCORECARD_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))
