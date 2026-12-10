/** Same support destination the Account menu already uses. Never invent a new address. */
export const PROVIDER_SUPPORT_MAILTO = "mailto:dev@cosmaneura.com";

export function providerSupportHelpLink(label = "Get help"): string {
  return `<a href="${PROVIDER_SUPPORT_MAILTO}">${label}</a>`;
}

/** Non-secret package stamp line for pre-sign-in / startup fault screens. */
export function providerBuildLine(build: string, marker: string): string {
  return `Build ${build} · ${marker}`;
}
