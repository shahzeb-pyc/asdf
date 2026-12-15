"""Claim fairness for the ADU downloader loop (spec 327).

The loop claims from two platform-split RPCs: TikTok, and everything
else (YouTube/Instagram/Facebook). Claiming TikTok first with every
free slot starved the non-TikTok side completely while a TikTok
backlog existed — the non-TikTok RPC was simply never called.

This planner reserves a bounded share of claims for the non-TikTok
side while it is hungry, without ever idling a slot:

- Reserve-first: non-TikTok claims up to its reserved share first,
  TikTok claims the remaining slots, and if TikTok returns short
  (or fails) with slots still free, one top-up non-TikTok claim
  fills the leftover in the same loop. When the non-TikTok queue
  is empty, TikTok gets every slot in the same loop.
- The reserve is a cap, not strict priority: a continuously hungry
  non-TikTok side cannot take more than its share while TikTok is
  also hungry, so TikTok is never reverse-starved.
- Deficit accounting across loops: in steady state slots free one
  or a few at a time, so a per-loop percentage of free_slots would
  round to zero. Instead the planner carries a credit balance —
  ``share * actual_total_claimed - actual_non_tiktok_claimed`` —
  updated from what each loop actually claimed. At free_slots=1
  the reserve lands deterministically every Nth loop; partial
  returns (an RPC returning fewer rows than requested despite a
  backlog) carry their deficit forward and the share converges.
- Credit is capped at ``max_concurrent`` in both directions: a
  long-empty non-TikTok queue cannot bank an unbounded burst for
  when items arrive, and a long TikTok outage (non-TikTok filling
  every slot via top-up) cannot suppress the non-TikTok reserve
  for an unbounded stretch after TikTok returns.
- Per-side error isolation: each claim callable's exception is
  caught separately and surfaced on the outcome for the caller to
  log loudly; the other side still claims that loop. A side that
  already failed this loop is not retried within the same loop.

Pure orchestration only: no I/O beyond the two claim callables the
caller passes in, stdlib imports only, so the unit tests can import
this module without Supabase credentials (see tests/conftest.py).
The claim marking itself stays inside the existing RPCs; the
planner adds no new mutation.
"""

import math
import time
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Callable, Optional

# A claim callable takes a limit and returns up to that many rows
# (each row a mapping carrying at least ``source_platform``).
ClaimCallable = Callable[[int], list]

NON_TIKTOK_PLATFORMS = ("youtube", "instagram", "facebook")


@dataclass
class ClaimSideResult:
    """One side's claiming within a loop (reserve + any top-up combined)."""

    platform: str  # "non_tiktok" or "tiktok"
    requested: int = 0  # total limit asked across this side's calls
    rows: list = field(default_factory=list)
    duration_seconds: float = 0.0
    error: Optional[Exception] = None

    @property
    def count(self) -> int:
        return len(self.rows)


@dataclass
class ClaimOutcome:
    """Everything one loop's claiming produced, for logging + submit."""

    free_slots: int
    reserved: int  # non-TikTok reserve computed for this loop
    non_tiktok: ClaimSideResult
    tiktok: ClaimSideResult

    @property
    def rows(self) -> list:
        return self.non_tiktok.rows + self.tiktok.rows

    @property
    def total_claimed(self) -> int:
        return self.non_tiktok.count + self.tiktok.count


def platform_breakdown(rows: list) -> dict:
    """Per-platform counts of non-TikTok rows, for the claim_ok log.

    Always carries the three known non-TikTok platforms (zero when
    absent) so the log shape is stable; any unexpected
    ``source_platform`` value is counted under its own name rather
    than dropped, and a missing value under ``"unknown"`` — logging
    must never crash the loop or hide a row.
    """
    breakdown = {platform: 0 for platform in NON_TIKTOK_PLATFORMS}
    for row in rows:
        platform = row.get("source_platform") or "unknown"
        breakdown[platform] = breakdown.get(platform, 0) + 1
    return breakdown


class ClaimFairnessPlanner:
    """Stateful reserve planner; one instance per downloader loop."""

    def __init__(
        self,
        *,
        share_percent: int,
        max_concurrent: int,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if not 1 <= share_percent <= 90:
            raise ValueError(
                f"share_percent must be within 1..90, got {share_percent!r}"
            )
        if max_concurrent < 1:
            raise ValueError(
                f"max_concurrent must be at least 1, got {max_concurrent!r}"
            )
        self._share = Fraction(share_percent, 100)
        self._credit_cap = max_concurrent
        self._clock = clock
        # Deficit balance: share * actual total claimed minus actual
        # non-TikTok claimed, capped at +/- max_concurrent. Exact
        # Fraction arithmetic so floor() at a whole-number boundary
        # never flips on float error (e.g. a 33% share).
        self._credit = Fraction(0)

    @property
    def credit(self) -> float:
        """Current deficit balance (positive = non-TikTok is owed claims)."""
        return float(self._credit)

    def _reserve_for(self, free_slots: int, *, tiktok_enabled: bool) -> int:
        if not tiktok_enabled:
            return free_slots
        anticipated = self._credit + self._share * free_slots
        return max(0, min(free_slots, math.floor(anticipated)))

    def _call_side(
        self, side: ClaimSideResult, claim: ClaimCallable, limit: int
    ) -> None:
        """One claim call, error-isolated: failures land on the side
        result for the caller to log, never propagate into the loop."""
        if limit <= 0:
            return
        side.requested += limit
        started = self._clock()
        try:
            rows = claim(limit)
        except Exception as exc:  # surfaced on the outcome, not swallowed
            side.error = exc
        else:
            # Rows are already marked processing by the RPC, so every
            # returned row is kept even if a callable ever returned
            # more than the limit — truncating would orphan claims.
            side.rows.extend(rows or [])
        finally:
            side.duration_seconds += self._clock() - started

    def claim(
        self,
        free_slots: int,
        *,
        claim_non_tiktok: ClaimCallable,
        claim_tiktok: ClaimCallable,
        tiktok_enabled: bool = True,
    ) -> ClaimOutcome:
        """Claim up to ``free_slots`` rows across the two sides.

        Order: non-TikTok up to its reserve, TikTok for the slots
        still free, then one non-TikTok top-up only if TikTok came
        back short (or failed) and slots remain. With TikTok
        disabled the non-TikTok side gets every slot and the TikTok
        callable is never invoked.
        """
        if free_slots < 0:
            raise ValueError(f"free_slots must not be negative, got {free_slots!r}")
        non_tiktok = ClaimSideResult(platform="non_tiktok")
        tiktok = ClaimSideResult(platform="tiktok")
        reserved = self._reserve_for(free_slots, tiktok_enabled=tiktok_enabled)
        if free_slots == 0:
            return ClaimOutcome(
                free_slots=free_slots,
                reserved=reserved,
                non_tiktok=non_tiktok,
                tiktok=tiktok,
            )

        self._call_side(non_tiktok, claim_non_tiktok, reserved)

        if tiktok_enabled:
            self._call_side(
                tiktok, claim_tiktok, free_slots - non_tiktok.count
            )
            leftover = free_slots - non_tiktok.count - tiktok.count
            # Top-up fills slots TikTok could not use. Skipped when
            # the non-TikTok side already failed this loop: the error
            # is surfaced and the next loop retries, rather than
            # hammering a failing RPC twice in one loop.
            if leftover > 0 and non_tiktok.error is None:
                self._call_side(non_tiktok, claim_non_tiktok, leftover)

        self._record_actuals(non_tiktok.count, tiktok.count)
        return ClaimOutcome(
            free_slots=free_slots,
            reserved=reserved,
            non_tiktok=non_tiktok,
            tiktok=tiktok,
        )

    def _record_actuals(self, non_tiktok_claimed: int, tiktok_claimed: int) -> None:
        total_claimed = non_tiktok_claimed + tiktok_claimed
        self._credit += self._share * total_claimed - non_tiktok_claimed
        if self._credit > self._credit_cap:
            self._credit = Fraction(self._credit_cap)
        elif self._credit < -self._credit_cap:
            self._credit = Fraction(-self._credit_cap)
