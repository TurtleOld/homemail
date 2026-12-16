export interface AccessibilityPreferences {
  fontSize?: number;
  highContrast?: boolean;
  reducedMotion?: boolean;
  screenReaderMode?: boolean;
}

export const DEFAULT_ACCESSIBILITY_PREFERENCES = {
  fontSize: 16,
  highContrast: false,
  reducedMotion: false,
  screenReaderMode: false,
} as const;

/**
 * Applies accessibility preferences to the document root.
 *
 * Screen reader mode is stored as a preference only: marking the whole
 * document as an application or live region changes how assistive technology
 * announces ordinary page content, so no root ARIA attributes are set here.
 *
 * Args:
 *   preferences: Saved or previewed accessibility preferences.
 *   root: Element that carries the accessibility classes and custom property.
 */
export function applyAccessibilityPreferences(
  preferences: AccessibilityPreferences | undefined,
  root: HTMLElement = document.documentElement
): void {
  const fontSize = preferences?.fontSize ?? DEFAULT_ACCESSIBILITY_PREFERENCES.fontSize;
  root.style.setProperty('--font-size-base', `${fontSize}px`);
  root.classList.toggle('high-contrast', Boolean(preferences?.highContrast));
  root.classList.toggle('reduced-motion', Boolean(preferences?.reducedMotion));
  root.removeAttribute('role');
  root.removeAttribute('aria-live');
}
