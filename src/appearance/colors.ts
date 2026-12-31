/** Render user-selected colors on dark surfaces without changing stored values. */
export function coloredSurface(color: string, light = color): string {
  return `light-dark(${light}, color-mix(in srgb, ${color} 35%, var(--ui-surface)))`;
}

export function coloredInk(color: string): string {
  return `light-dark(${color}, color-mix(in srgb, ${color} 64%, white))`;
}
