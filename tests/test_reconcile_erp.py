import unittest

from scripts.reconcile_erp import reconcile


class TestReconcileErp(unittest.TestCase):
    def test_balanced_when_all_paid_orders_match_erp(self) -> None:
        orders = [
            {"id": "ord_1", "status": "PAID", "total_minor": 25000},
            {"id": "ord_2", "status": "DRAFT", "total_minor": 10000},
        ]
        erp = [
            {"order_id": "ord_1", "posting_key": "erp:ord_1:ERP_POST", "amount_minor": 25000},
        ]
        report = reconcile(orders, erp)
        self.assertTrue(report["balanced"])
        self.assertEqual(report["store_total_minor"], 25000)
        self.assertEqual(report["erp_total_minor"], 25000)

    def test_detects_missing_duplicate_and_amount_mismatch(self) -> None:
        orders = [
            {"id": "ord_missing", "status": "PAID", "total_minor": 15000},
            {"id": "ord_dup", "status": "FULFILLED", "total_minor": 30000},
        ]
        erp = [
            {"order_id": "ord_dup", "posting_key": "erp:ord_dup:1", "amount_minor": 30000},
            {"order_id": "ord_dup", "posting_key": "erp:ord_dup:2", "amount_minor": 30000},
        ]
        report = reconcile(orders, erp)
        self.assertFalse(report["balanced"])
        self.assertEqual(report["missing_in_erp"], ["ord_missing"])
        self.assertEqual(report["duplicate_in_erp"], ["ord_dup"])
        self.assertEqual(len(report["amount_mismatches"]), 1)
        self.assertEqual(report["amount_mismatches"][0]["delta_minor"], 30000)


if __name__ == "__main__":
    unittest.main()
