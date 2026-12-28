import {
  APP_SETTINGS_DOC_ID,
  COLLECTIONS,
  OPS_BRAND,
  type AppSettings,
  type Branding,
} from '@ops/shared';
import { useFirestoreDoc } from './useFirestoreDoc';

/** Branding with every field resolved. `logoUrl` / `iconUrl` are null to
 *  fall back to the packaged logo and icon. */
export type BrandingValues = Branding;

/**
 * Resolved app branding from /appSettings/global, with OPS defaults applied.
 * Requires an authenticated, Orono-domain user (the appSettings doc is not
 * publicly readable), so it is only safe to use inside the signed-in app
 * chrome — not on the pre-auth sign-in screen.
 */
export function useBranding(): BrandingValues {
  const { data } = useFirestoreDoc<AppSettings>(
    `${COLLECTIONS.appSettings}/${APP_SETTINGS_DOC_ID}`,
  );
  const b = data?.branding;
  return {
    appName: b?.appName ?? OPS_BRAND.defaultAppName,
    primaryColor: b?.primaryColor ?? OPS_BRAND.defaultPrimaryColor,
    logoUrl: b?.logoUrl ?? null,
    iconUrl: b?.iconUrl ?? null,
  };
}
