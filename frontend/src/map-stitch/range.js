// Sliders on the map expand page. The filled part of the track is drawn from --ms-fill, which has to
// follow the value: user input is handled once for the whole document, and code that sets a value
// directly calls paintRange afterwards.

/** Update the filled part of a slider to its current value. */
export function paintRange(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const value = Number(input.value);
  const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--ms-fill', `${Math.min(100, Math.max(0, percent))}%`);
}

/** Paint every .ms-range now and keep them painted while they are dragged. */
export function initRanges(root = document) {
  root.querySelectorAll('input.ms-range').forEach(paintRange);
  root.addEventListener('input', event => {
    if (event.target instanceof HTMLInputElement && event.target.classList.contains('ms-range')) paintRange(event.target);
  });
}
