// The PLCopen motion blocks (a subset of the Function Blocks for Motion Control, version 2.0: single axis), written in Structured Text over the motion kernel
// block AXIS_KERNEL (engine/axis). A program that names one of them, or AXIS_REF, gets these definitions
// merged into its AST when it is parsed (parser.ts `parse`), marked `library` so no exporter writes them out as the
// program's own: on a real controller they come from that controller's motion library, and docs/motion-control.md says
// what an export needs.
//
// See docs/motion-control.md for the block behavior verified by plc/motionBlocks.test.ts.
// A command acts in the scan its Execute rises; Done / CommandAborted / Error
// are held while Execute is held, and shown for one scan when Execute is already low (PLCopen's output rules);
// MC_MoveVelocity's InVelocity is a status (it stays while the move runs). BufferMode: Aborting (the default) and
// Buffered (a buffered block is Busy and not Active while it waits); the four Blending modes are not modelled, so a block
// given one raises Error (MOTION_ERROR.blendingNotSupported) instead of quietly aborting. MC_Halt and MC_Home run
// Aborting only and take no BufferMode; MC_Stop has no Active output. MC_Power's EnablePositive / EnableNegative are
// accepted, TRUE by default; direction-restricted power is not modelled, so either FALSE raises Error
// (MOTION_ERROR.directionEnableNotSupported) and leaves the axis unpowered.
//
// AXIS_REF (which PLCopen leaves to the implementation) carries the status a program reads (State, set and actual
// position and velocity, the axis error), and what it may set: the software limits, the deceleration a limit stop brakes
// at. Every move uses a trapezoid (engine/axis/src/profile.rs). The blocks' Jerk input is PLCopen's and is accepted
// so a program that sets it still compiles, but it is ignored (a trapezoid has no jerk limit). Every block refreshes
// the status after its call.

import { AXIS_ERROR } from '../core/motionAxis'
import motion from '../../engine/plc-compiler/src/motion.st?raw'

/** The names a program has to use for the library to be merged in. */
export const MOTION_LIBRARY_NAMES = [
  'AXIS_REF', 'AXIS_STATE', 'MC_DIRECTION', 'MC_BUFFER_MODE', 'MC_POWER', 'MC_MOVEABSOLUTE', 'MC_MOVERELATIVE', 'MC_MOVEVELOCITY', 'MC_HALT', 'MC_STOP',
  'MC_RESET', 'MC_HOME', 'MC_READACTUALPOSITION', 'MC_READACTUALVELOCITY', 'MC_READSTATUS',
] as const

/**
 * The ErrorID a motion block (and AXIS_REF.ErrorID) reports: this engine's own table, documented in
 * docs/motion-control.md. 1-7 are the kernel's refusal and fault codes (core/motionAxis.ts AXIS_ERROR), passed through;
 * 8 and 9 are the blocks' own.
 */
export const MOTION_ERROR = {
  /** a motion command on an axis that is not powered (MC_Power) */
  axisNotPowered: AXIS_ERROR.notPowered,
  /** a motion command while the axis is in ErrorStop: MC_Reset first */
  axisInErrorStop: AXIS_ERROR.inErrorStop,
  /** a motion command while an MC_Stop holds the axis */
  axisStopping: AXIS_ERROR.stopActive,
  /** a target that is not a finite number */
  invalidTarget: AXIS_ERROR.targetOutOfRange,
  /** a velocity, acceleration or deceleration that is not a positive number */
  invalidDynamics: AXIS_ERROR.badDynamics,
  /** the axis would have crossed an enabled software limit, and stopped short of it in ErrorStop */
  softwareLimit: AXIS_ERROR.limitReached,
  /** MC_Home while the axis is moving */
  axisMoving: AXIS_ERROR.stillMoving,
  /** a Blending BufferMode, which this engine does not model */
  blendingNotSupported: 8,
  /** MC_Power with EnablePositive or EnableNegative FALSE, which this engine does not model */
  directionEnableNotSupported: 9,
} as const

export const MOTION_LIBRARY_SOURCE = motion
