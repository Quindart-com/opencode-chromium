export const GESTURE_CLEANUP_TIMEOUT_MS = 250;

const mouseMethod = "Input.dispatchMouseEvent";
const keyMethod = "Input.dispatchKeyEvent";
const touchMethod = "Input.dispatchTouchEvent";
const mouseButtons = new Map([["left", 1], ["right", 2], ["middle", 4], ["back", 8], ["forward", 16]]);

type InputCommand = Record<string, unknown>;
type Release = { method: string; command: InputCommand };

function keyId(command: InputCommand) {
  return command.code || command.windowsVirtualKeyCode || command.nativeVirtualKeyCode || command.key || "";
}

export class PressedInput {
  private readonly buttons = new Map<string, InputCommand>();
  private readonly keys = new Map<unknown, InputCommand>();
  private readonly pendingPresses = new Set<Promise<unknown>>();
  private touch = false;
  private pointer: InputCommand = {};

  dispatched(method: string, command: InputCommand, task: Promise<unknown>) {
    const press = this.rememberPress(method, command);
    if (press) this.pendingPresses.add(task);
    void task.then(() => {
      this.pendingPresses.delete(task);
      this.completed(method, command);
    }, error => {
      this.pendingPresses.delete(task);
      if (record(error).executionState === "not_started") press?.undo?.();
    });
  }

  waitForPresses() {
    return Promise.allSettled(this.pendingPresses);
  }

  private rememberPress(method: string, command: InputCommand): { undo?: () => void } | undefined {
    const { type, button } = command;
    if (method === mouseMethod && type === "mousePressed" && typeof button === "string" && mouseButtons.has(button)) {
      if (this.buttons.has(button)) return {};
      this.buttons.set(button, command);
      return { undo: () => this.buttons.delete(button) };
    }
    if (method === keyMethod && (type === "keyDown" || type === "rawKeyDown")) {
      const id = keyId(command);
      if (this.keys.has(id)) return {};
      this.keys.set(id, command);
      return { undo: () => this.keys.delete(id) };
    }
    if (method === touchMethod && type === "touchStart") {
      if (this.touch) return {};
      this.touch = true;
      return { undo: () => { this.touch = false; } };
    }
  }

  private completed(method: string, command: InputCommand) {
    if (method === mouseMethod) {
      this.pointer = { x: command.x, y: command.y };
      if (command.type === "mouseReleased" && typeof command.button === "string") this.buttons.delete(command.button);
    }
    if (method === keyMethod && command.type === "keyUp") this.keys.delete(keyId(command));
    if (method === touchMethod && (command.type === "touchCancel" || (command.type === "touchEnd" && Array.isArray(command.touchPoints) && !command.touchPoints.length))) this.touch = false;
  }

  releases(): Release[] {
    const releases: Release[] = [];
    let buttons = [...this.buttons.keys()].reduce((mask, button) => mask | (mouseButtons.get(button) ?? 0), 0);
    for (const [button, press] of this.buttons) {
      buttons &= ~(mouseButtons.get(button) ?? 0);
      releases.push({ method: mouseMethod, command: {
        x: this.pointer.x ?? press.x, y: this.pointer.y ?? press.y, type: "mouseReleased", button, buttons,
        clickCount: press.clickCount, pointerType: press.pointerType, modifiers: press.modifiers,
      } });
    }
    for (const press of [...this.keys.values()].reverse()) {
      const { key, code, windowsVirtualKeyCode, nativeVirtualKeyCode, isKeypad, location } = press;
      releases.push({ method: keyMethod, command: { type: "keyUp", key, code, windowsVirtualKeyCode, nativeVirtualKeyCode, isKeypad, location } });
    }
    if (this.touch) releases.push({ method: touchMethod, command: { type: "touchCancel", touchPoints: [] } });
    return releases;
  }
}
import { record } from "../../../src/shared/values.ts";

