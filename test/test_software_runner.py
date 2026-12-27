"""The production Python verifier loads the trusted build-time WASM artifact."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class PrecompiledRuntimeTest(unittest.TestCase):
    def test_precompiled_runtime_preserves_guest_results_and_limits(self):
        with tempfile.TemporaryDirectory() as directory:
            artifact = Path(directory) / "python.cwasm"
            # The runtime uses a memory-mapped native module. Exercise it in
            # a subprocess, exactly as production does, so Windows can unlink
            # the temporary artifact after the process exits.
            result = subprocess.run([sys.executable, "-c", r"""
import json
import sys
from pathlib import Path
from unittest.mock import patch
from backend import software_runner

with patch.object(software_runner, "PRECOMPILED", Path(sys.argv[1])):
    software_runner.precompile_runtime()
    engine = software_runner.create_engine()
    with patch.object(software_runner.wasmtime.Module, "from_file", side_effect=AssertionError("Unexpected JIT compile")):
        module = software_runner.load_runtime(engine)
        cases = [
            {"code": "def add(a, b): return a + b", "function": "add", "args": [2, 3]},
            {"code": "def leak(): return open('/etc/passwd').read()", "function": "leak", "args": []},
            {"code": "def spin():\n while True: pass", "function": "spin", "args": []},
        ]
        print(json.dumps([software_runner.evaluate(engine, module, case) for case in cases]))
""", str(artifact)], capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(artifact.is_file())
            self.assertEqual(json.loads(result.stdout),
                             [{"ok": True, "result": 5}, {"ok": False}, {"ok": False}])
