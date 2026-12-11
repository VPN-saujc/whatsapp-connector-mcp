import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("health_monitor", Path(__file__).parents[1] / "health-monitor.py")
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


class RecoveryTests(unittest.TestCase):
    def test_three_consecutive_failures_and_healthy_reset(self):
        state = {}
        for now in (10000, 10060):
            state, restart = monitor.decision(state, False, now, 900)
            self.assertFalse(restart)
        state, restart = monitor.decision(state, False, 10120, 900)
        self.assertTrue(restart)
        state, restart = monitor.decision(state, True, 10180, 900)
        self.assertEqual(state["failures"], 0)
        self.assertFalse(restart)

    def test_grace_and_stale_failures(self):
        state, restart = monitor.decision({"failures": 20, "checked_at": 10000}, False, 10060, 60)
        self.assertEqual(state["failures"], 0)
        self.assertFalse(restart)
        state, restart = monitor.decision({"failures": 20, "checked_at": 10000}, False, 10400, 900)
        self.assertEqual(state["failures"], 1)
        self.assertFalse(restart)

    def test_cooldown_and_six_hour_budget(self):
        old = {"failures": 3, "checked_at": 10000, "restarts": [9900]}
        self.assertFalse(monitor.decision(old, False, 10060, 900)[1])
        old = {"failures": 3, "checked_at": 10000, "restarts": [1000, 4000, 7000]}
        self.assertFalse(monitor.decision(old, False, 10060, 900)[1])
        old = {"failures": 3, "checked_at": 40000, "restarts": [1000, 4000, 7000]}
        self.assertTrue(monitor.decision(old, False, 40060, 900)[1])


class MemoryTests(unittest.TestCase):
    def test_sample_separates_node_ram_swap_and_heap_without_private_data(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            base=Path(directory)
            (base/"proc/42").mkdir(parents=True)
            (base/"proc/42/status").write_text("Name: node\nVmRSS: 100 kB\nVmSwap: 20 kB\n")
            (base/"cgroup/test").mkdir(parents=True)
            (base/"cgroup/test/memory.current").write_text("800000")
            (base/"cgroup/test/memory.swap.current").write_text("200000")
            sample=monitor.memory_sample({"MainPID":"42","ControlGroup":"/test"},
                {"memory":{"heapUsed":123,"private":"never"}},base/"proc",base/"cgroup")
            self.assertEqual(sample,{"pid":42,"service_ram_bytes":800000,
                "service_swap_bytes":200000,"node_rss_bytes":102400,
                "node_swap_bytes":20480,"node_heapUsed_bytes":123})
            self.assertEqual(monitor.memory_sample({"MainPID":"43","ControlGroup":"/../escape"},
                {},base/"proc",base/"cgroup"),{"pid":43})

    def test_history_cadence_retention_and_hard_cap(self):
        import tempfile,json
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/"memory.json"
            monitor.record_memory({"pid":1},1000,path)
            monitor.record_memory({"pid":1},1100,path)
            self.assertEqual(len(json.loads(path.read_text())),1)
            monitor.record_memory({"pid":2},1300,path)
            self.assertEqual(len(json.loads(path.read_text())),2)
            path.write_text(json.dumps([{"at":1000+i,"pid":1} for i in range(400)]))
            monitor.record_memory({"pid":2},2000,path)
            self.assertEqual(len(json.loads(path.read_text())),288)
            monitor.record_memory({"pid":2},90000,path)
            self.assertEqual(json.loads(path.read_text()),[{"at":90000,"pid":2}])
            path.write_text("bad")
            monitor.record_memory({"pid":3},90300,path)
            self.assertEqual(json.loads(path.read_text()),[{"at":90300,"pid":3}])


if __name__ == "__main__":
    unittest.main()
