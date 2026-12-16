// A field is left the moment a mouse button or finger goes down somewhere else. An error message inserted
// right then moves whatever is being pressed, and the click is lost. So blur results wait for the press to end.

let pressed = false;
const waiting: (() => void)[] = [];

const press = () => { pressed = true; };
const release = () => {
  pressed = false;
  setTimeout(() => waiting.splice(0).forEach((run) => run()), 0); // after the click event
};

/** Listen on `target` (the document). Safe to call again: the same listeners are only added once. */
export function watchPresses(target: EventTarget): void {
  target.addEventListener("pointerdown", press, true);
  // "mouseup", not "pointerup": a tap sends pointerup before the mousedown that moves focus.
  for (const type of ["mouseup", "pointercancel", "contextmenu"]) target.addEventListener(type, release, true);
}

/** Runs now, or once the current press has been delivered as a click. */
export function afterPress(run: () => void): void {
  if (pressed) waiting.push(run);
  else run();
}
