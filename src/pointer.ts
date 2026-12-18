// InteractivePointer: a bounded cursor over an index range — the TypeScript
// analogue of .NET's IInteractivePointer / InteractivePointer (the internal
// cursor type behind the stream contexts; exported here directly so protocol
// walkers can reuse the same boundary semantics).

import { PointerOverflowError } from './errors.js';

/**
 * A cursor confined to [start, stop]. Moves that would leave the range throw
 * PointerOverflowError and leave the cursor untouched.
 */
export class InteractivePointer {
  private cur: number;

  constructor(
    private startBound: number,
    private stopBound: number,
  ) {
    this.cur = startBound;
  }

  /** Current position. */
  get current(): number {
    return this.cur;
  }

  /** Start (lower) boundary. */
  get start(): number {
    return this.startBound;
  }

  /** Stop (upper) boundary. */
  get stop(): number {
    return this.stopBound;
  }

  /** Moves the cursor by +1. */
  advance(): void {
    this.projected(1);
  }

  /** Moves the cursor by -1. */
  regress(): void {
    this.projected(-1);
  }

  /** Moves the cursor by a signed offset. */
  setOffset(offset: number): void {
    this.projected(offset);
  }

  /** Sets the absolute cursor position. */
  setPosition(position: number): void {
    this.projected(position, true);
  }

  /** Changes both boundaries; the current position must stay inside. */
  setBoundaries(start: number, stop: number): void {
    this.validateBoundaries(start, stop);
    this.startBound = start;
    this.stopBound = stop;
  }

  /** Changes the start boundary; the current position must stay >= it. */
  setStartBoundary(start: number): void {
    this.validateBoundaries(start, this.stopBound);
    this.startBound = start;
  }

  /** Changes the stop boundary; the current position must stay <= it. */
  setStopBoundary(stop: number): void {
    this.validateBoundaries(this.startBound, stop);
    this.stopBound = stop;
  }

  private projected(value: number, absolute = false): void {
    const projectedValue = absolute ? value : this.cur + value;
    if (projectedValue < this.startBound || projectedValue > this.stopBound) {
      throw new PointerOverflowError(
        `Value of ${this.cur} has to be contained within the range of ${this.startBound}..${this.stopBound}.`,
      );
    }
    this.cur = projectedValue;
  }

  private validateBoundaries(start: number, stop: number): void {
    if (this.cur < start || stop < this.cur) {
      throw new PointerOverflowError(
        `Setting boundaries to range of ${start}..${stop} will cause the value of ${this.cur} to overflow.`,
      );
    }
  }
}

/** The .NET interface name, as a type alias for discoverability when porting code. */
export type IInteractivePointer = InteractivePointer;
