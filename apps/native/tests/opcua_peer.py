"""The other end of the OPC UA checks: asyncua, an open-source stack that shares no code with ours.

`opcua_peer.py serve PORT` is a PLC. `opcua_peer.py visit PORT` is a SCADA that visits the simulator's server.
"""
import asyncio
import enum
import logging
import sys

from asyncua import Client, Server, ua

logging.disable(logging.CRITICAL)


class State(enum.IntEnum):
    Idle = 0
    Running = 1
    Fault = 2


async def serve(port):
    server = Server()
    await server.init()
    server.set_endpoint(f"opc.tcp://127.0.0.1:{port}")
    server.set_security_policy([ua.SecurityPolicyType.NoSecurity])
    ns = await server.register_namespace("urn:soft-plc")
    state = await server.nodes.enum_data_type.add_data_type(ns, "State")
    plc = await server.nodes.objects.add_folder(ns, "Soft PLC")
    main = await plc.add_object(ns, "Main")
    kinds = ua.VariantType
    for name, value, kind in [
        ("Run", False, kinds.Boolean),
        ("Int", -300, kinds.Int16),
        ("Word", 1, kinds.UInt16),
        ("Count", 1, kinds.Int32),
        ("Speed", 1.5, kinds.Float),
        ("Level", 0.5, kinds.Double),
        ("Name", "belt", kinds.String),
        ("Lane", [1, 2, 3], kinds.Int16),
    ]:
        await (await main.add_variable(ns, name, value, kind)).set_writable()
    await (await main.add_variable(ns, "State", State.Idle, kinds.Int32, state.nodeid)).set_writable()
    await main.add_variable(ns, "Eye", True, kinds.Boolean)
    # More than one page of references.
    many = await main.add_folder(ns, "Many")
    for i in range(1500):
        await many.add_variable(ns, f"V{i}", i, kinds.Int32)
    async with server:
        await asyncio.sleep(60)


class Follower:
    def __init__(self):
        self.values = asyncio.Queue()

    def datachange_notification(self, node, value, data):
        self.values.put_nowait((node.nodeid.Identifier, value))


def below(ns, *names):
    return ua.RelativePath.from_browse_names([ua.QualifiedName(name, ns) for name in names])


async def visit(port):
    async with Client(f"opc.tcp://127.0.0.1:{port}") as client:
        ns = await client.get_namespace_index("urn:open-industry-project:simulator")
        plc = await client.nodes.objects.get_child(below(ns, "PLC"))
        level = await plc.get_child(below(ns, "Main", "T1", "Level"))
        assert await level.read_value() == 0.1

        def node(name):
            return client.get_node(ua.NodeId(name, ns))

        for name, kind, value in [
            ("Run", "Boolean", False),
            ("Main.Small", "SByte", -5),
            ("Main.Byte", "Byte", 200),
            ("Main.Word", "UInt16", 60000),
            ("Main.Total", "UInt32", 4000000000),
            ("Main.Speed", "Float", 1.5),
            ("Main.Name", "String", "belt"),
        ]:
            read = (await node(name).read_data_value()).Value
            assert (read.VariantType.name, read.Value) == (kind, value), (name, read)
        assert await node("Main.Lane").read_value() == [10, 20, 30]
        assert await node("Main.Grid").read_value() == [[0, 1, 2], [3, 4, 5]]
        assert len(await node("Main.Big").read_value()) == 5000
        lane = ua.ReadValueId(NodeId=node("Main.Grid").nodeid, AttributeId=ua.AttributeIds.Value, IndexRange="0:1,1")
        block = (await client.uaclient.read(ua.ReadParameters(NodesToRead=[lane])))[0].Value
        assert block.Value == [[1], [4]], block

        follower = Follower()
        subscription = await client.create_subscription(50, follower)
        await subscription.subscribe_data_change_many([node("Main.Int"), node("Main.Count")])
        first = dict([await asyncio.wait_for(follower.values.get(), 5) for _ in range(2)])
        assert first == {"Main.Int": -300, "Main.Count": -70000}, first
        await node("Main.Int").write_value(-7, ua.VariantType.Int16)
        later = dict([await asyncio.wait_for(follower.values.get(), 5) for _ in range(2)])
        # Main.Int is this write, and Main.Count is the program's answer to it.
        assert later == {"Main.Int": -7, "Main.Count": 123}, later

        for name, value, kind in [("Main.Eye", False, ua.VariantType.Boolean), ("Main.Int", 1, ua.VariantType.Int32)]:
            try:
                await node(name).write_value(value, kind)
            except ua.UaStatusCodeError:
                continue
            raise AssertionError(f"{name} took a write")
        grid = [[10, 11, 12], [13, 14, 15]]
        await node("Main.Grid").write_value(grid, ua.VariantType.Int32)
        assert await node("Main.Grid").read_value() == grid
        await subscription.delete()


asyncio.run({"serve": serve, "visit": visit}[sys.argv[1]](int(sys.argv[2])))
