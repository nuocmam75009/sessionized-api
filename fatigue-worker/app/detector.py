"""Détection de fatigue à partir de la charge des sept derniers jours.

Module pur, sans Redis ni Postgres. Les seuils sont des conventions
d'entraînement, pas des seuils médicaux : le résultat est une estimation.
"""

from dataclasses import dataclass, field
from statistics import fmean, pstdev

HISTORY_DAYS = 7

# Seuils de la famille « Charge » du Warning Engine (cf. README).
FRESHNESS_LOW = -25
LOAD_RATIO_HIGH = 1.3
# Foster : des journées qui se ressemblent toutes, sans jour facile.
MONOTONY_HIGH = 2


@dataclass(frozen=True)
class Assessment:
    status: str
    reasons: list[str] = field(default_factory=list)
    freshness: float | None = None
    load_ratio: float | None = None
    monotony: float | None = None


def detect_fatigue(points: list[dict]) -> Assessment:
    """`points` : un élément par jour, le dernier étant le jour de la séance."""
    if len(points) < HISTORY_DAYS or not points[-1]["settled"]:
        return Assessment(status="INSUFFICIENT_DATA")

    recent = points[-HISTORY_DAYS:]
    ctl, atl = recent[-1]["ctl"], recent[-1]["atl"]
    if ctl <= 0:
        return Assessment(status="INSUFFICIENT_DATA")

    # Fraîcheur au soir de la séance, donc séance comprise : c'est le TSB que
    # training-load.ts affichera le lendemain.
    freshness = ctl - atl
    load_ratio = atl / ctl

    loads = [point["load"] for point in recent]
    average, deviation = fmean(loads), pstdev(loads)
    monotony = average / deviation if deviation > 0 else None

    reasons = []
    if freshness < FRESHNESS_LOW:
        reasons.append("LOW_FRESHNESS")
    if load_ratio > LOAD_RATIO_HIGH:
        reasons.append("LOAD_SPIKE")
    # Comparaison sans division : sept charges identiques sont le cas extrême.
    if average > MONOTONY_HIGH * deviation:
        reasons.append("HIGH_MONOTONY")

    status = ("OK", "WARNING", "CRITICAL")[min(len(reasons), 2)]
    return Assessment(status, reasons, freshness, load_ratio, monotony)
