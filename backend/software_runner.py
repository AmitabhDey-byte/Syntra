"""Execute bounded Python function tests in CPython WASI, never host Python."""

import json
import platform
import sys
from pathlib import Path

import wasmtime


RUNTIME = Path(__file__).resolve().parents[1] / "node_modules" / "@antonz" / "python-wasi" / "dist" / "python.wasm"
PRECOMPILED = RUNTIME.with_suffix(".cwasm")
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
    # Close the WASI store while the interpreter and its output callbacks are live.
    with wasmtime.Store(engine) as store, wasmtime.Linker(engine) as linker:
        store.set_limits(memory_size=96 * 1024 * 1024, instances=1, memories=1, tables=4)
        store.set_fuel(1_000_000_000)
        store.set_wasi(config)
        linker.define_wasi()
        try:
            instance = linker.instantiate(store, module)
            instance.exports(store)["_start"](store)
            if overflow:
                return {"ok": False}
            return {"ok": True, "result": json.loads(output)}
        except (wasmtime.Trap, wasmtime.WasmtimeError, ValueError, UnicodeError):
            return {"ok": False}


def create_engine():
    config = wasmtime.Config()
    config.consume_fuel = True
    # Docker's build CPU can differ from the smaller deployment host. Use
    # a generic target on supported Linux architectures in both processes.
    if sys.platform == "linux":
        targets = {"x86_64": "x86_64-unknown-linux-gnu", "aarch64": "aarch64-unknown-linux-gnu"}
        target = targets.get(platform.machine())
        if target:
            config.target = target
    return wasmtime.Engine(config)


def precompile_runtime():
    engine = create_engine()
    module = wasmtime.Module.from_file(engine, str(RUNTIME))
    PRECOMPILED.write_bytes(module.serialize())


def load_runtime(engine):
    # Deserialization trusts native compiled code. This fixed, build-owned
    # artifact comes only from our pinned CPython WASM, never a job or request.
    if PRECOMPILED.is_file():
        return wasmtime.Module.deserialize_file(engine, str(PRECOMPILED))
    return wasmtime.Module.from_file(engine, str(RUNTIME))


def main():
    if sys.argv[1:] == ["--precompile"]:
        precompile_runtime()
        return
    cases = json.load(sys.stdin)
    if not isinstance(cases, list) or len(cases) > 8:
        raise ValueError("Invalid verifier batch.")
    engine = create_engine()
    module = load_runtime(engine)
    print(json.dumps([evaluate(engine, module, case) for case in cases], allow_nan=False))


if __name__ == "__main__":
    main()
