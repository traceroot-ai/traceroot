/**
 * Cost for one evaluation case or run.
 *
 * `toFixed(4)` alone rounds anything under $0.00005 to `$0.0000`, which reads as
 * a genuine zero. Sub-cent amounts keep significant digits instead; zero keeps
 * its own four-decimal display so "free" stays distinguishable.
 */
export function formatCaseCost(cost: number): string {
  if (cost > 0 && cost < 0.01) {
    return `$${Intl.NumberFormat("en", { maximumSignificantDigits: 2 }).format(cost)}`;
  }
  return `$${cost.toFixed(4)}`;
}
