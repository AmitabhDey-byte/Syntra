"""Execute bounded Python function tests in CPython WASI, never host Python."""

import json
import sys
from pathlib import Path

import wasmtime


RUNTIME = Path(__file__).resolve().parents[1] / "node_modules" / "@antonz" / "python-wasi" / "dist" / "python.wasm"
BOOTSTRAP = """
import json, sys
case = json.loads(sys.argv[1])
namespace = {"__name__": "__syntra__"}
exec(compile(case["code"], "<submission>", "exec"), namespace)
result = namespace[case["function"]](*case["args"])
print(json.dumps(result, allow_nan=False, separators=(",", ":")))
"""


def evaluate(engine, module, case):
    output = bytearray()
    overflow = False

    def capture(data):
        nonlocal overflow
        if len(output) + len(data) > 16384:
            overflow = True
            return -1
        output.extend(data)
        return len(data)

    config = wasmtime.WasiConfig()
    config.argv = ["python", "-I", "-c", BOOTSTRAP, json.dumps(case)]
    config.stdout_custom = capture
    config.stderr_custom = lambda data: len(data)
    store = wasmtime.Store(engine)
    store.set_limits(memory_size=96 * 1024 * 1024, instances=1, memories=1, tables=4)
    store.set_fuel(1_000_000_000)
    store.set_wasi(config)
    linker = wasmtime.Linker(engine)
    linker.define_wasi()
    try:
        instance = linker.instantiate(store, module)
        instance.exports(store)["_start"](store)
        if overflow:
            return {"ok": False}
        return {"ok": True, "result": json.loads(output)}
    except (wasmtime.Trap, wasmtime.WasmtimeError, ValueError, UnicodeError):
        return {"ok": False}


def main():
    cases = json.load(sys.stdin)
    if not isinstance(cases, list) or len(cases) > 8:
        raise ValueError("Invalid verifier batch.")
    config = wasmtime.Config()
    config.consume_fuel = True
    engine = wasmtime.Engine(config)
    module = wasmtime.Module.from_file(engine, str(RUNTIME))
    print(json.dumps([evaluate(engine, module, case) for case in cases], allow_nan=False))


if __name__ == "__main__":
    main()
