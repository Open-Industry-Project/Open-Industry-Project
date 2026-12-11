/** Which axis of an imported robot's tool frame points out of the flange, away from the wrist. ROS-Industrial's tool0
 *  (REP 199) and a TCP frame use +Z, the default. A description that says its flange normal is another axis names it
 *  on import (core/urdfRig.ts turns the tool mount to it). */
export type UrdfToolAxis = '+x' | '-x' | '+y' | '-y' | '+z' | '-z'

export const URDF_TOOL_AXES: readonly UrdfToolAxis[] = ['+x', '-x', '+y', '-y', '+z', '-z']
