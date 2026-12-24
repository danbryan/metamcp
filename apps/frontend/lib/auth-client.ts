import { createAuthClient } from "better-auth/react";

import { getAppUrl } from "./env";

// better-auth 1.7 signs in OIDC providers through `signIn.social`, so no
// generic OAuth client plugin is needed.
export const authClient = createAuthClient({
  baseURL: getAppUrl(),
});
