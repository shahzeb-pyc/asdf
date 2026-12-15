"""Spec 327 — downloader claim fairness (non-TikTok reserve).

The pre-fix loop claimed TikTok first with every free slot and
non-TikTok only for what was left, so with a TikTok backlog the
non-TikTok RPC was never called and YouTube/Instagram/Facebook
sources starved (3,164 TikTok vs 2 YouTube / 0 Instagram /
0 Facebook downloads in the 24h before the fix).

These tests exercise the real orchestration the worker runs
(claim_fairness.ClaimFairnessPlanner) against fake claim callables
backed by in-memory queues mimicking RPC semantics: return up to
``p_limit`` platform-tagged rows, decrement the backlog. A labelled
control implementing the pre-fix TikTok-first allocation proves the
starvation fixture can fail on the old allocation.
"""

import math
import os
from pathlib import Path

import pytest

import config
from claim_fairness import ClaimFairnessPlanner, platform_breakdown

SHARE = 25
MAX_CONCURRENT = 30


class FakeClaimQueue:
    """In-memory claim RPC: up to ``limit`` rows per call, decrementing.

    ``max_per_call`` (int, or a list consumed one entry per call with
    the last entry repeating) simulates partial returns — the RPC
    handing back fewer rows than requested despite a backlog.
    ``error`` makes every call raise; ``fail_first`` raises only on
    the first N calls.
    """

    def __init__(self, platforms, *, max_per_call=None, error=None, fail_first=0):
        self._rows = [
            {"source_platform": platform, "reel_id": f"{platform}-{index}"}
            for index, platform in enumerate(platforms)
        ]
        self._max_per_call = max_per_call
        self._error = error
        self._fail_first = fail_first
        self.calls = []

    @classmethod
    def backlog(cls, platform, count, **kwargs):
        return cls([platform] * count, **kwargs)

    def __len__(self):
        return len(self._rows)

    def add(self, platforms):
        start = len(self._rows)
        self._rows.extend(
            {"source_platform": platform, "reel_id": f"{platform}-late-{start + i}"}
            for i, platform in enumerate(platforms)
        )

    def __call__(self, limit):
        self.calls.append(limit)
        if self._error is not None:
            raise self._error
        if self._fail_first > 0:
            self._fail_first -= 1
            raise RuntimeError("transient claim failure")
        cap = limit
        if isinstance(self._max_per_call, list):
            cap = min(cap, self._max_per_call[0])
            if len(self._max_per_call) > 1:
                self._max_per_call.pop(0)
        elif self._max_per_call is not None:
            cap = min(cap, self._max_per_call)
        claimed, self._rows = self._rows[:cap], self._rows[cap:]
        return claimed


def make_planner(**kwargs):
    kwargs.setdefault("share_percent", SHARE)
    kwargs.setdefault("max_concurrent", MAX_CONCURRENT)
    return ClaimFairnessPlanner(**kwargs)


def run_starvation_fixture(claim_loop, *, max_loops=200):
    """Huge TikTok backlog, a few YT/IG/FB rows, trickling free_slots.

    ``claim_loop(free_slots, non_tiktok_queue, tiktok_queue)`` must
    return ``(non_tiktok_claimed, tiktok_claimed)`` counts for the
    loop. Returns run statistics.
    """
    non_tiktok = FakeClaimQueue(
        ["youtube", "instagram", "facebook"] * 3  # 9 rows, 3 per platform
    )
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    free_pattern = [1, 1, 1, 2, 1, 1, 3, 1, 1, 2]  # mostly 1, some larger
    stats = {
        "loops": 0,
        "first_non_tiktok_loop": None,
        "non_tiktok_claimed": 0,
        "tiktok_claimed": 0,
        "free_slots_total": 0,
    }
    for loop in range(1, max_loops + 1):
        if len(non_tiktok) == 0 and stats["non_tiktok_claimed"] > 0:
            break
        free_slots = free_pattern[(loop - 1) % len(free_pattern)]
        non_claimed, tiktok_claimed = claim_loop(free_slots, non_tiktok, tiktok)
        stats["loops"] = loop
        stats["free_slots_total"] += free_slots
        stats["non_tiktok_claimed"] += non_claimed
        stats["tiktok_claimed"] += tiktok_claimed
        if non_claimed > 0 and stats["first_non_tiktok_loop"] is None:
            stats["first_non_tiktok_loop"] = loop
    stats["non_tiktok_remaining"] = len(non_tiktok)
    return stats


def planner_claim_loop(planner):
    def claim_loop(free_slots, non_tiktok, tiktok):
        outcome = planner.claim(
            free_slots,
            claim_non_tiktok=non_tiktok,
            claim_tiktok=tiktok,
        )
        assert outcome.non_tiktok.error is None
        assert outcome.tiktok.error is None
        return outcome.non_tiktok.count, outcome.tiktok.count

    return claim_loop


def prefix_tiktok_first_claim_loop(free_slots, non_tiktok, tiktok):
    """CONTROL — the pre-fix allocation, labelled as such.

    TikTok first with the full free_slots, non-TikTok only for the
    remainder. This is the allocation that starved non-TikTok in
    production; the fixture must fail against it.
    """
    tiktok_claimed = len(tiktok(free_slots))
    remaining = free_slots - tiktok_claimed
    non_claimed = len(non_tiktok(remaining)) if remaining > 0 else 0
    return non_claimed, tiktok_claimed


# --- Acceptance 1 + 2: starvation fixture, and the control starves ---


def test_starvation_fixture_non_tiktok_claims_promptly_and_fully():
    stats = run_starvation_fixture(planner_claim_loop(make_planner()))
    # First non-TikTok row within ceil(1/share)+1 loops despite
    # free_slots trickling at mostly 1.
    assert stats["first_non_tiktok_loop"] is not None
    assert stats["first_non_tiktok_loop"] <= math.ceil(100 / SHARE) + 1
    # All 9 non-TikTok rows claimed within a bounded total: at a 25%
    # share, 9 rows need at most ~36 claims; 48 leaves pattern slack.
    assert stats["non_tiktok_remaining"] == 0
    assert stats["non_tiktok_claimed"] == 9
    total_claimed = stats["non_tiktok_claimed"] + stats["tiktok_claimed"]
    assert total_claimed <= 48
    # No slot idled while both sides were hungry.
    assert total_claimed == stats["free_slots_total"]
    # Non-TikTok share of claims >= target share minus one row.
    assert stats["non_tiktok_claimed"] >= (SHARE / 100) * total_claimed - 1


def test_control_prefix_allocation_starves_non_tiktok_on_same_fixture():
    stats = run_starvation_fixture(prefix_tiktok_first_claim_loop)
    # The old allocation never reaches the non-TikTok side: TikTok
    # fills every slot, non-TikTok claims zero across the whole run.
    assert stats["non_tiktok_claimed"] == 0
    assert stats["non_tiktok_remaining"] == 9
    assert stats["first_non_tiktok_loop"] is None
    assert stats["tiktok_claimed"] == stats["free_slots_total"]


def test_share_converges_at_free_slots_one():
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("youtube", 100_000)
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    non_claimed = tiktok_claimed = 0
    for _ in range(400):
        outcome = planner.claim(
            1, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
        non_claimed += outcome.non_tiktok.count
        tiktok_claimed += outcome.tiktok.count
    assert non_claimed + tiktok_claimed == 400
    # 25% of 400 = 100, within one row either way.
    assert abs(non_claimed - 100) <= 1


def test_reserve_is_a_cap_not_strict_priority():
    # Both sides continuously hungry at full concurrency: non-TikTok
    # takes its share, TikTok keeps the rest — no reverse starvation.
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("instagram", 100_000)
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    non_claimed = tiktok_claimed = 0
    for _ in range(20):
        outcome = planner.claim(
            MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
        assert outcome.total_claimed == MAX_CONCURRENT
        assert outcome.non_tiktok.count <= outcome.reserved
        assert outcome.tiktok.count >= MAX_CONCURRENT - outcome.reserved
        non_claimed += outcome.non_tiktok.count
        tiktok_claimed += outcome.tiktok.count
    total = non_claimed + tiktok_claimed
    assert abs(non_claimed - (SHARE / 100) * total) <= 1


# --- Acceptance 3: empty non-TikTok, no throughput loss, credit capped ---


def test_empty_non_tiktok_tiktok_claims_every_slot_and_credit_caps():
    planner = make_planner()
    non_tiktok = FakeClaimQueue([])
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    for free_slots in [1, 3, MAX_CONCURRENT, 2, MAX_CONCURRENT] * 10:
        outcome = planner.claim(
            free_slots, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
        # Same-loop fallback: exactly free_slots TikTok rows, no idle slot.
        assert outcome.tiktok.count == free_slots
        assert outcome.non_tiktok.count == 0
        assert planner.credit <= MAX_CONCURRENT
    # A long-empty non-TikTok queue banks at most max_concurrent credit.
    assert planner.credit == MAX_CONCURRENT


def test_credit_cap_bounds_burst_when_non_tiktok_arrives():
    planner = make_planner()
    non_tiktok = FakeClaimQueue([])
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    for _ in range(50):
        planner.claim(
            MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
    assert planner.credit == MAX_CONCURRENT
    # Non-TikTok items arrive after the long-empty stretch: the catch-up
    # burst above the ongoing share is bounded by the credit cap.
    non_tiktok.add(["youtube"] * 100_000)
    burst_non = burst_total = 0
    for _ in range(4):
        outcome = planner.claim(
            MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
        burst_non += outcome.non_tiktok.count
        burst_total += outcome.total_claimed
    excess_over_share = burst_non - (SHARE / 100) * burst_total
    assert excess_over_share <= MAX_CONCURRENT + 1


# --- Acceptance 4: empty TikTok, both short/empty, partial returns ---


def test_empty_tiktok_non_tiktok_fills_all_slots_via_top_up():
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("facebook", 100_000)
    tiktok = FakeClaimQueue([])
    outcome = planner.claim(
        MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
    )
    assert outcome.non_tiktok.count == MAX_CONCURRENT
    assert outcome.tiktok.count == 0
    # Reserve first, then exactly one top-up for the leftover.
    assert non_tiktok.calls == [
        outcome.reserved,
        MAX_CONCURRENT - outcome.reserved,
    ]
    # Debt is capped too: a long TikTok outage cannot suppress the
    # reserve unboundedly once TikTok returns.
    for _ in range(50):
        planner.claim(
            MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
    assert planner.credit == -MAX_CONCURRENT


def test_both_short_and_both_empty():
    planner = make_planner()
    outcome = planner.claim(
        MAX_CONCURRENT,
        claim_non_tiktok=FakeClaimQueue(["youtube", "instagram"]),
        claim_tiktok=FakeClaimQueue.backlog("tiktok", 3),
    )
    assert outcome.non_tiktok.count == 2
    assert outcome.tiktok.count == 3
    assert outcome.total_claimed == 5

    planner = make_planner()
    outcome = planner.claim(
        MAX_CONCURRENT,
        claim_non_tiktok=FakeClaimQueue([]),
        claim_tiktok=FakeClaimQueue([]),
    )
    # Both empty claims zero, so the worker's idle backoff still triggers.
    assert outcome.total_claimed == 0
    assert outcome.rows == []
    assert outcome.non_tiktok.error is None
    assert outcome.tiktok.error is None


def test_partial_returns_fill_same_loop_and_deficit_carries():
    # Non-TikTok returns fewer than requested despite a backlog:
    # TikTok fills the unfilled reserve in the same loop (no idle
    # slot), and the deficit carries into a larger later reserve.
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog(
        "youtube", 100_000, max_per_call=[1, 1, 1, 1, 1, 100_000]
    )
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    reserves = []
    non_claimed = total_claimed = 0
    for _ in range(40):
        outcome = planner.claim(
            10, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
        )
        assert outcome.total_claimed == 10
        reserves.append(outcome.reserved)
        non_claimed += outcome.non_tiktok.count
        total_claimed += outcome.total_claimed
    # The carried deficit pushed a later reserve above the plain
    # per-loop share (25% of 10 = 2.5) once full returns resumed.
    assert max(reserves) > 3
    # And the share converges to target (within one row) over the run.
    assert non_claimed >= (SHARE / 100) * total_claimed - 1


# --- Acceptance 5: per-side error isolation ---


def test_non_tiktok_error_tiktok_still_claims_and_error_surfaces():
    failure = RuntimeError("claim_non_tiktok_buffer_downloads: 57014")
    planner = make_planner()
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    outcome = planner.claim(
        MAX_CONCURRENT,
        claim_non_tiktok=FakeClaimQueue.backlog("youtube", 100, error=failure),
        claim_tiktok=tiktok,
    )
    assert outcome.non_tiktok.error is failure
    assert outcome.non_tiktok.count == 0
    assert outcome.tiktok.error is None
    assert outcome.tiktok.count == MAX_CONCURRENT


def test_tiktok_error_non_tiktok_still_claims_and_fills_via_top_up():
    failure = RuntimeError("claim_tiktok_buffer_downloads: 57014")
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("instagram", 100_000)
    outcome = planner.claim(
        MAX_CONCURRENT,
        claim_non_tiktok=non_tiktok,
        claim_tiktok=FakeClaimQueue.backlog("tiktok", 100, error=failure),
    )
    assert outcome.tiktok.error is failure
    assert outcome.tiktok.count == 0
    assert outcome.non_tiktok.error is None
    # Reserve plus top-up: the failing side does not idle the slots.
    assert outcome.non_tiktok.count == MAX_CONCURRENT


def test_both_sides_error_both_surface_and_nothing_claimed():
    non_failure = RuntimeError("non-tiktok rpc down")
    tiktok_failure = RuntimeError("tiktok rpc down")
    planner = make_planner()
    outcome = planner.claim(
        10,
        claim_non_tiktok=FakeClaimQueue.backlog("youtube", 10, error=non_failure),
        claim_tiktok=FakeClaimQueue.backlog("tiktok", 10, error=tiktok_failure),
    )
    assert outcome.non_tiktok.error is non_failure
    assert outcome.tiktok.error is tiktok_failure
    assert outcome.total_claimed == 0


def test_failed_side_not_retried_within_same_loop():
    # Non-TikTok fails and TikTok comes back short: the leftover slots
    # stay unfilled this loop rather than hammering the failing RPC a
    # second time; the next loop retries with carried credit.
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("youtube", 100_000, fail_first=1)
    tiktok = FakeClaimQueue.backlog("tiktok", 3)
    outcome = planner.claim(
        MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
    )
    assert outcome.non_tiktok.error is not None
    assert len(non_tiktok.calls) == 1
    assert outcome.tiktok.count == 3
    # Next loop the side recovers and claims again.
    tiktok.add(["tiktok"] * 100)
    outcome = planner.claim(
        MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
    )
    assert outcome.non_tiktok.error is None
    assert outcome.non_tiktok.count > 0
    assert outcome.total_claimed == MAX_CONCURRENT


# --- Acceptance 6: TikTok-disabled ---


def test_tiktok_disabled_non_tiktok_gets_all_slots_tiktok_never_called():
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("youtube", 100_000)
    tiktok = FakeClaimQueue.backlog("tiktok", 100_000)
    for free_slots in [1, 5, MAX_CONCURRENT]:
        outcome = planner.claim(
            free_slots,
            claim_non_tiktok=non_tiktok,
            claim_tiktok=tiktok,
            tiktok_enabled=False,
        )
        assert outcome.reserved == free_slots
        assert outcome.non_tiktok.count == free_slots
        assert outcome.tiktok.count == 0
        assert outcome.tiktok.requested == 0
    assert tiktok.calls == []


# --- Acceptance 7: logging data carried on the outcome ---


def test_outcome_carries_logging_fields_and_durations():
    ticks = iter([100.0, 100.25, 200.0, 200.5])
    planner = make_planner(clock=lambda: next(ticks))
    non_tiktok = FakeClaimQueue(["youtube", "instagram", "facebook", "youtube"])
    tiktok = FakeClaimQueue.backlog("tiktok", 100)
    outcome = planner.claim(
        MAX_CONCURRENT, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
    )
    # Both sides expose platform/count/requested/duration; the outcome
    # carries reserved + free_slots — everything claim_ok logs.
    assert outcome.free_slots == MAX_CONCURRENT
    assert outcome.reserved > 0
    assert outcome.non_tiktok.platform == "non_tiktok"
    assert outcome.tiktok.platform == "tiktok"
    assert outcome.non_tiktok.count == len(outcome.non_tiktok.rows)
    assert outcome.non_tiktok.requested >= outcome.reserved
    assert outcome.non_tiktok.duration_seconds == pytest.approx(0.25)
    assert outcome.tiktok.duration_seconds == pytest.approx(0.5)
    # Per-platform breakdown of the non-TikTok rows actually claimed.
    breakdown = platform_breakdown(outcome.non_tiktok.rows)
    assert sum(breakdown.values()) == outcome.non_tiktok.count
    assert set(breakdown) >= {"youtube", "instagram", "facebook"}


def test_platform_breakdown_counts_and_never_drops_rows():
    rows = [
        {"source_platform": "youtube"},
        {"source_platform": "youtube"},
        {"source_platform": "instagram"},
        {"source_platform": "facebook"},
        {"source_platform": "something_new"},
        {},
    ]
    assert platform_breakdown(rows) == {
        "youtube": 2,
        "instagram": 1,
        "facebook": 1,
        "something_new": 1,
        "unknown": 1,
    }
    assert platform_breakdown([]) == {
        "youtube": 0,
        "instagram": 0,
        "facebook": 0,
    }


# --- Boundaries: validation, zero slots, config knob, Dockerfile ---


def test_zero_free_slots_calls_nothing():
    planner = make_planner()
    non_tiktok = FakeClaimQueue.backlog("youtube", 10)
    tiktok = FakeClaimQueue.backlog("tiktok", 10)
    outcome = planner.claim(
        0, claim_non_tiktok=non_tiktok, claim_tiktok=tiktok
    )
    assert outcome.total_claimed == 0
    assert non_tiktok.calls == []
    assert tiktok.calls == []


def test_invalid_inputs_fail_loud():
    with pytest.raises(ValueError):
        ClaimFairnessPlanner(share_percent=0, max_concurrent=MAX_CONCURRENT)
    with pytest.raises(ValueError):
        ClaimFairnessPlanner(share_percent=91, max_concurrent=MAX_CONCURRENT)
    with pytest.raises(ValueError):
        ClaimFairnessPlanner(share_percent=SHARE, max_concurrent=0)
    planner = make_planner()
    with pytest.raises(ValueError):
        planner.claim(
            -1,
            claim_non_tiktok=FakeClaimQueue([]),
            claim_tiktok=FakeClaimQueue([]),
        )


def test_share_config_knob_default_and_bounds(monkeypatch):
    # Default 25 when the env var is unset (CI/dev); always bounded
    # 1–90 so neither side can be configured into starvation.
    if "ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT" not in os.environ:
        assert config.NON_TIKTOK_CLAIM_SHARE_PERCENT == 25
    assert 1 <= config.NON_TIKTOK_CLAIM_SHARE_PERCENT <= 90
    monkeypatch.setenv("ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT", "0")
    assert (
        config._bounded_int(
            "ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT",
            "25",
            minimum=1,
            maximum=90,
        )
        == 1
    )
    monkeypatch.setenv("ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT", "100")
    assert (
        config._bounded_int(
            "ADU_DOWNLOADER_NON_TIKTOK_CLAIM_SHARE_PERCENT",
            "25",
            minimum=1,
            maximum=90,
        )
        == 90
    )


def test_dockerfile_copies_every_downloader_module():
    # The explicit COPY list (Sonar S6470) must name every module the
    # worker imports, or the Docker image crashes on import. This
    # guards the stale-list regression fixed alongside spec 327.
    downloader_dir = Path(__file__).resolve().parent.parent
    dockerfile = (downloader_dir / "Dockerfile").read_text()
    copy_line = next(
        line for line in dockerfile.splitlines() if line.startswith("COPY worker.py")
    )
    copied = set(copy_line.split()[1:-1])  # drop COPY and the "." target
    modules = {path.name for path in downloader_dir.glob("*.py")}
    assert modules <= copied
    assert "claim_fairness.py" in copied
