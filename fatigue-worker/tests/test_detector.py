import pytest

from app.detector import detect_fatigue


def week(loads=(80, 0, 60, 0, 90, 0, 60), ctl=50.0, atl=50.0, settled=True):
    return [
        {"date": f"2026-01-{day:02}", "load": load, "ctl": ctl, "atl": atl, "settled": settled}
        for day, load in enumerate(loads, start=1)
    ]


def test_ok_when_load_is_balanced():
    result = detect_fatigue(week())
    assert (result.status, result.reasons) == ("OK", [])
    assert result.freshness == 0
    assert result.load_ratio == 1


@pytest.mark.parametrize("points", [[], week()[:6], week(settled=False), week(ctl=0, atl=0)])
def test_insufficient_data(points):
    result = detect_fatigue(points)
    assert result.status == "INSUFFICIENT_DATA"
    assert result.freshness is None


@pytest.mark.parametrize(
    ("ctl", "atl", "reasons"),
    [
        (100, 125, []),  # seuil exact : pas d'alerte
        (100, 126, ["LOW_FRESHNESS"]),
        (50, 65, []),
        (50, 66, ["LOAD_SPIKE"]),
        (60, 90, ["LOW_FRESHNESS", "LOAD_SPIKE"]),
    ],
)
def test_load_thresholds(ctl, atl, reasons):
    result = detect_fatigue(week(ctl=ctl, atl=atl))
    assert result.reasons == reasons
    assert result.status == ("OK", "WARNING", "CRITICAL")[len(reasons)]


def test_identical_days_are_monotonous():
    result = detect_fatigue(week(loads=[60] * 7))
    assert result.reasons == ["HIGH_MONOTONY"]
    assert result.monotony is None  # écart-type nul


def test_full_rest_week_is_not_monotonous():
    assert detect_fatigue(week(loads=[0] * 7)).reasons == []
