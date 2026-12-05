#!/usr/bin/env python3
"""Nightly store-vs-ERP reconciliation script for SokoSeal Point.

Compares PAID/FULFILLED store orders against synced ERP journal entries using
exact integer minor-unit arithmetic (no floating-point rounding).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def reconcile(
    store_orders: list[dict[str, Any]],
    erp_entries: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compare paid store orders against ERP journal entries and report drift."""
    paid_orders = [
        o for o in store_orders if o.get("status") in {"PAID", "FULFILLED"}
    ]

    erp_by_order: dict[str, list[dict[str, Any]]] = {}
    for entry in erp_entries:
        oid = str(entry["order_id"])
        erp_by_order.setdefault(oid, []).append(entry)

    missing_in_erp: list[str] = []
    duplicate_in_erp: list[str] = []
    amount_mismatches: list[dict[str, Any]] = []

    store_total_minor = 0
    erp_total_minor = 0

    for order in paid_orders:
        oid = str(order["id"])
        expected_minor = int(order["total_minor"])
        store_total_minor += expected_minor

        matches = erp_by_order.get(oid, [])
        if not matches:
            missing_in_erp.append(oid)
            continue

        if len(matches) > 1:
            duplicate_in_erp.append(oid)

        actual_minor = sum(int(m["amount_minor"]) for m in matches)
        erp_total_minor += actual_minor

        if actual_minor != expected_minor:
            amount_mismatches.append(
                {
                    "order_id": oid,
                    "store_minor": expected_minor,
                    "erp_minor": actual_minor,
                    "delta_minor": actual_minor - expected_minor,
                }
            )

    balanced = (
        not missing_in_erp
        and not duplicate_in_erp
        and not amount_mismatches
        and store_total_minor == erp_total_minor
    )

    return {
        "paid_order_count": len(paid_orders),
        "erp_entry_count": len(erp_entries),
        "store_total_minor": store_total_minor,
        "erp_total_minor": erp_total_minor,
        "missing_in_erp": missing_in_erp,
        "duplicate_in_erp": duplicate_in_erp,
        "amount_mismatches": amount_mismatches,
        "balanced": balanced,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Reconcile SokoSeal Point paid orders against ERP postings."
    )
    parser.add_argument("--orders", required=True, type=Path, help="Orders JSON file")
    parser.add_argument("--erp", required=True, type=Path, help="ERP postings JSON file")
    args = parser.parse_args(argv)

    orders = json.loads(args.orders.read_text(encoding="utf-8"))
    erp_entries = json.loads(args.erp.read_text(encoding="utf-8"))
    report = reconcile(orders, erp_entries)

    print(json.dumps(report, indent=2))
    return 0 if report["balanced"] else 1


if __name__ == "__main__":
    sys.exit(main())
