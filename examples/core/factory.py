"""Run from any directory with Python 3 and Node on PATH."""
import json
from pathlib import Path
from subprocess import PIPE, Popen

root = Path(__file__).resolve().parents[2]
with Popen(["node", "scripts/core.mjs"], cwd=root, stdin=PIPE, stdout=PIPE,
           text=True, encoding="utf-8") as engine:
    session = None

    def call(op, **args):
        if session is not None:
            args["session"] = session
        engine.stdin.write(json.dumps(dict(op=op, **args)) + "\n")
        engine.stdin.flush()
        reply = json.loads(engine.stdout.readline())
        if not reply["ok"]:
            raise RuntimeError(reply["error"])
        return reply["value"]

    session = call("open")["session"]
    draft = call("begin", revision=0)["draft"]
    edits = [
        dict(op="add", packageId="oip.belt-conveyor", id=f"belt{i}",
             position=[0, 0.75, 2 * i], params={"speed": 1.0})
        for i in range(20)
    ]
    edits.append(dict(op="program", source=(
        "PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR "
        "Count := Count + 1; END_PROGRAM")))
    call("edit", draft=draft, edits=edits)
    verification = call("test", draft=draft, specs=[{
        "duration": 1, "checks": [{"at": 1, "tag": "Count", "min": 1}]
    }], trace=["Count"])
    if not verification["passed"]:
        call("rollback", draft=draft)
        raise RuntimeError(verification["results"])
    call("commit", draft=draft)
    run = call("start")["run"]
    print(call("step", run=run, steps=60, tags=["Count"]))
    call("close")
    engine.stdin.close()
    if engine.wait() != 0:
        raise RuntimeError("Engine stopped unexpectedly")
