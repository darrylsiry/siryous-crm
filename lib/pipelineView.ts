/** Cookie that remembers, per browser, which pipeline columns are hidden: their stage keys, comma-separated. */
export const HIDE_COLUMNS_COOKIE = "crm_pipeline_hide";

/**
 * The stage keys a cookie value hides, limited to `hideable` ones and in their order.
 * Anything else (the old "1", a stage since removed or no longer hideable) is ignored.
 */
export function hiddenColumns(value: string | undefined, hideable: readonly string[]): string[] {
  const listed = new Set((value ?? "").split(","));
  return hideable.filter((k) => listed.has(k));
}
