# Six-Axis Robot

Use this example to connect an OIP Script robot controller to a six-joint
rig, teach jobs in the Inspector and run them from a PLC.

## What's here

- [`behavior.oips`](behavior.oips) declares the parameters, PLC signals and
  `controller robot;`. The [robot controller](../../../src/core/robot/robotController.ts)
  can move to a waypoint, blend through it, move the tool along a straight line,
  operate the gripper, wait for an input or timer and set an output.
- [`rig.json`](rig.json) defines six revolute joints. Frame links place the
  pivots, and mesh links select individual nodes from the GLB. The `sixaxis`
  material uses the arm's base colour and packed occlusion, roughness and
  metalness texture.
- [`robotTools.ts`](../../../src/core/robot/robotTools.ts) draws the selected
  tool on the `eoat` frame. The vacuum plate's size determines its pickup
  area. Cup pitch and margins control the grid of suction cups. The clamp
  gripper moves its paddles on `fingerA` and `fingerB`.

## Running a job

1. Teach waypoints and job steps in the Inspector. Jobs are numbered from 1.
   Without jobs, the command selects a waypoint for a single move.
2. Wait for **Ready**, write the job number to the command tag and send a
   rising edge on **Execute**. Monitor **Busy**, **Done** and **Fault**.
3. Dropping a driven **Enable** input brakes the arm and pauses the job,
   including its timers. Restoring **Enable** resumes it. A failed **Must hold**
   check or a timed-out **Wait for** raises **Fault**. Pulse the configured
   **Reset** input to clear the fault.

See [the job tests](../../../src/sim/sixAxisRobotJobs.test.ts) and
[the palletizer cell](../../../src/editor/palletizerCell.test.ts).

## How it's built

Edit `behavior.oips` and `rig.json` directly. The arm model and textures live
under `public/models/` at `SixAxisRobot.glb` and `sixaxis/`. After changing
the part, refresh the generated compiler cache and record the new version.

```sh
npm run build-parts
npm run parts:record
```

[The kinematics test](../../../src/render/parts/sixAxisRigParity.test.ts)
compares the gripper's world position with `robotForwardKinematics` for
five poses, including pick and place.

Browser smoke tests (each starts its own server, see [e2e/_server.mjs](../../../e2e/_server.mjs)):

```sh
node e2e/verify-robot-cycle.mjs            # the arm articulates and picks a layer in the running demo
node e2e/verify-robot-jobs-inspector.mjs   # the Inspector's job editor: named steps, pose preview, live step
node e2e/verify-prod-draco-rigs.mjs        # meshes decode and textures load from the production build
```
