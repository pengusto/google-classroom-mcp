import { google } from 'googleapis';
type OAuth2Client = InstanceType<typeof google.auth.OAuth2>;
type Credentials = OAuth2Client['credentials'];
import 'dotenv/config';
export declare const credentialsPath: string;
export declare const tokenPath: string;
export declare const scopes: string[];
/** Requested at login but not required: only the roster tools need them. */
export declare const optionalScopes: string[];
export declare function hasRequiredScopes(token: Credentials): boolean;
export declare function missingOptionalScopes(token: Credentials): string[];
export declare function saveToken(token: Credentials, destination?: string): void;
export declare function createAuthClient(): OAuth2Client;
export declare function loadAuthClient(): OAuth2Client;
export {};
//# sourceMappingURL=auth.d.ts.map