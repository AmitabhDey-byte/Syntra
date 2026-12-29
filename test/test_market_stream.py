import json
import unittest

from backend.market_stream import market_delta


class MarketStreamTest(unittest.TestCase):
    def test_delta_sends_only_changed_records_and_order(self):
        jobs = [{"key": f"job-{i}", "details": "x" * 1000} for i in range(90)]
        old = {"jobs": jobs, "events": [{"id": 1}], "economy": {"revision": 1, "nodes": [], "edges": [], "recentFlows": []}}
        new = {**old, "jobs": [{"key": "new", "details": "y" * 1000}, *jobs[:-1]],
               "events": [{"id": 2}, *old["events"]], "economy": {**old["economy"], "revision": 2}}
        patch = market_delta(old, new, 1, 2)
        self.assertEqual(patch["collections"]["jobs"]["upsert"], [new["jobs"][0]])
        self.assertEqual(patch["collections"]["jobs"]["order"], [job["key"] for job in new["jobs"]])
        self.assertEqual(patch["collections"]["events"]["upsert"], [{"id": 2}])
        self.assertEqual(patch["economy"]["replace"], {"revision": 2})
        self.assertLess(len(json.dumps(patch)), len(json.dumps(new)) // 10)


if __name__ == "__main__":
    unittest.main()
