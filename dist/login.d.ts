import type { google } from 'googleapis';
type OAuth2Client = InstanceType<typeof google.auth.OAuth2>;
/** Desktop-only browser login. Token verification and persistence stay with the caller. */
export type LoginOptions = {
    openBrowser?: (url: string) => Promise<unknown>;
    timeoutMs?: number;
    /** Pre-selects this Google account on the consent screen. */
    loginHint?: string;
    /** Opens the consent screen in a private Chrome window instead of the default browser profile. */
    incognito?: boolean;
};
export declare function authorizeDesktop(auth: OAuth2Client, scopes: string[], options?: LoginOptions): Promise<OAuth2Client>;
export {};
//# sourceMappingURL=login.d.ts.map