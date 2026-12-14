import schema from './navigationOptionSchema.js';

export const OPTIONS_VERSION = schema.version;
export const OPTION_RULES = schema.fields;
export const OPTION_DEFAULTS = Object.freeze(Object.fromEntries(
  Object.entries(OPTION_RULES).map(([field, rule]) => [field, rule.default])
));

export function optionIssue(values) {
  for (const [field, rule] of Object.entries(OPTION_RULES)) {
    // The offset is an additive v1 field. Old servers and cached snapshots omit it.
    if (field === 'guidance_local_north_offset_deg' && !Object.hasOwn(values ?? {}, field)) continue;
    const value = values?.[field];
    if (!Number.isFinite(value) || value < rule.min || value > rule.max) return {field, reason:'range'};
    if (rule.integer && !Number.isInteger(value)) return {field, reason:'integer'};
    if ((field === 'guidance_default_radius_m' || field === 'guidance_local_north_offset_deg')
        && Math.abs(100 * value - Math.round(100 * value)) > 1e-8) {
      return {field, reason:'precision'};
    }
  }
  return null;
}

export const hasOptions = settings => settings?.options_version === OPTIONS_VERSION && settings.options != null;
export const optionsPayload = settings => hasOptions(settings)
  ? {options_version: OPTIONS_VERSION, options: Object.fromEntries(
      Object.keys(OPTION_RULES).filter(field => Object.hasOwn(settings.options, field))
        .map(field => [field, settings.options[field]]))}
  : {};

// Never send server capabilities or synthetic defaults to an older installation.
export const settingsPayload = settings => ({
  version: settings.version, walk_speed_mps: settings.walk_speed_mps, policy: settings.policy,
  ...optionsPayload(settings)
});
